// Architecture rules for every source file (ARCHITECTURE.md s.2), checked with the TypeScript
// compiler's parser rather than regexes (security-auditor condition C3):
// - each top-level folder may import only the folders listed in ALLOWED (same folder: always);
// - `import type` is erased at runtime and always allowed; `import { type X }` is NOT type-only
//   (the import statement itself survives type stripping), so it counts as a runtime import;
// - third-party packages only where PACKAGES allows them (each one reviewed first);
// - no `require`, `createRequire`, `import x = require()` or dynamic import of a non-literal;
// - no wall clock or randomness outside core/clock.ts and core/rng.ts, so tests stay
//   deterministic: Date only as new Date(x), Date.UTC or Date.parse; Math never random;
//   Temporal never Now; no performance; no zero-argument format() (it formats "now");
// - node:crypto only as named imports from an allowlist, never re-exported (its random
//   functions live in core/rng.ts only, which imports randomBytes and nothing else from it and is
//   held to the pure rules like the rest of core/);
// - pure folders (PURE) import no Node built-in beyond their list, no dynamic import, and
//   core/clock.ts or core/rng.ts only as types; every global they name must be a plain
//   ECMAScript global (ES_GLOBALS: no console, process, fetch, timers, Buffer, ...), and
//   "constructor" never appears, so "pure" is enforced, not only reviewed (security-auditor,
//   REVIEWS.md entries D, E and F).
// Step 3j (PHASE3_DESIGN s.23.3 and s.23.4), readings:
// - R486: app/owner.ts may import telegram/auth.ts, for isOwnerUpdate alone; the check stays refused there by the named
//   list, so the older canary of that import names this reason now.
// - R487: "held to the rules of calls" is taken as written: `new Map<string, OwnerUpdate>()`, empty, is refused too; and a
//   function named with its type argument (`id<OwnerUpdate>`) is held like a call of it.
// - R488: the brand of a result can come from an input when that input carries it in a parameter that names the type
//   parameter the result gets it from, or, for a type parameter of the receiver's type, from the receiver.
// - R489: "a bare type parameter" is also one inside the target (`x as T[]`, `x as T | null`), and a value of type any into
//   a T makes one as well as `as T` does. A constraint admits the brand when an OwnerUpdate, one of its kinds or a
//   PairClaim fits it, or it carries the brand. "May only shrink": the list is exactly the helpers met, and at most one.
// - R490: "assignable to the kind it names" leaves null and undefined aside (`x !== null` makes nothing) and never takes
//   any, which fits everything; `OwnerUpdate | PairClaim` to OwnerUpdate is refused.
// - R491: (e) looks through further assertions and parentheses (`h as unknown as ...`); a target without the parameter, or
//   with the other kind there, takes raw values too.
// - R492: (a) also finds `x.d.json.ts`, and any case of the name (Windows and macOS ignore it).
// The security review of step 3j, readings:
// - R493: a raw list narrowed by a predicate of checked updates is one case of a wider hole: any fits the parameter of every
//   function (`raw.map(same)`, `raw.forEach(take)`, `Promise<any>.then(same)` too). So the function is judged by the slot it
//   is put in, as (e) judges a cast, and a real list of checked updates keeps passing, also through a generic pick.
// - R494: the global object is never named at run time in src/, not even to read a member: two older passing cases
//   (`globalThis.encodeURIComponent`, `globalThis.JSON`) are bad cases now. In a type it is erased and stays fine.
// Step 3k-2 (PHASE3_DESIGN s.24.19), readings:
// - R541: app/owner-stop.ts may import storage/repo-owner.ts too: s.24.19 gives it the pause of the message, and its list of
//   importers names only the new repository. telegram/format.ts is under no such list today, so nothing is added for it.
// - R542: "sets confirmed_at, covers_to, audit_id" is an UPDATE that assigns one of them; a SET that cannot be read column by
//   column, or sets one twice, is refused in both files. The two repositories' reads are free.
// - R495: a bare name is a global unless the same file binds it at run time; a `declare` line, an interface or a binding in
//   another file does not make it a local one.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const SRC = path.resolve(import.meta.dirname, '../../src');

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  core: [],
  config: ['core', 'storage'],
  storage: ['core'],
  // pure, and only the pure core/ (step 7, CHAIN_DESIGN s.10 rule 3): nothing in chain/ needs config/
  chain: ['core'],
  venues: ['core'],
  ingest: ['core', 'chain', 'venues', 'fomo'],
  fomo: ['core', 'venues'],
  // 3e-3 (PHASE3_DESIGN s.18.10, A13, P58): ingest/ too, but at run time only safety/vet.ts and only ingest/pools.ts
  // (the A13 rule in checkSource); ingest/ is pure, so the meta-test below still holds
  safety: ['core', 'chain', 'venues', 'ingest'],
  strategies: ['core'],
  exits: ['core'],
  // risk/ and portfolio/ are pure: at runtime they may import only pure folders (a meta-test below
  // enforces it), so purity holds across imports and not only file by file. They reach storage and
  // config through types and values the composition root (app/) hands in.
  risk: ['core', 'portfolio'],
  // pure since step 8c (ENGINE_DESIGN s.1.2): the paper model, the planner and the executor take readers, timers
  // and the gate as interfaces, so at runtime they reach only pure folders and never storage/; nor chain/ (review
  // AH, security F2): the executor gets its reads through the PoolReader interface, never a transport
  execution: ['core', 'venues', 'risk'],
  signer: [],
  portfolio: ['core'],
  research: ['core', 'storage', 'portfolio', 'exits'],
  telegram: ['core'],
  'ai-review': ['core', 'research', 'config'],
  reports: ['core', 'portfolio'],
  ops: ['core', 'storage'],
  app: ['*'],
  cli: ['*'],
};

/** Runtime third-party imports per folder. Empty until a package is approved in REVIEWS.md. */
const PACKAGES: Readonly<Record<string, readonly string[]>> = {};

/**
 * Folders whose files only some folders may import at runtime (types are always fine). risk/ holds
 * the means to mint approval tokens: only risk/ itself and the composition root may use it at
 * runtime, so the executor is handed a verifier and can never make a token ("the constructor is
 * not exported from risk/", ARCHITECTURE.md s.3). The whole folder is restricted, not one file, so
 * a re-export cannot launder the issuer through another risk/ file. Folder names are compared in
 * lower case: Windows and macOS file systems ignore case.
 */
const RUNTIME_ONLY_FROM: Readonly<Record<string, readonly string[]>> = {
  risk: ['risk', 'app'],
  // the composition root is reached only from the process entry (cli/) and from itself, so nothing else can pick up what it holds
  app: ['app', 'cli'],
  // the process entry and the owner's terminal commands: nothing outside cli/ reaches them, so the
  // engine cannot pick up a command that wraps the server's writers (review Q, security finding 1a)
  cli: ['cli'],
};
/**
 * The approval authority holds the token key and binds the single-use store and the slot source
 * (REVIEWS.md K, security findings 2 and 3): it is created in exactly one place, the composition
 * root's authority file, which hands the executor only the verifier. Its own module defines it.
 */
const AUTHORITY_FILES = new Set(['risk/approval.ts', 'app/authority.ts']);
/** A relative import: a plain path of letters, digits, dots, slashes, underscores and dashes, ending in .ts. */
const RELATIVE_SPEC = /^\.{1,2}\/[./A-Za-z0-9_-]*\.ts$/;
/**
 * The database module is opened in one file, which checks every statement, parameter and cell
 * (STORAGE_DESIGN.md s.1.1); everything else, types included, goes through that wrapper. Only the
 * schema runner may run multi-statement SQL (tx.script), which skips the one-statement checks.
 */
const SQLITE_FILE = 'storage/sqlite.ts';
const SCRIPT_FILES = new Set([SQLITE_FILE, 'storage/migrations.ts']);
/** P287 (s.24.28). */
const PROGRAM_RULE = 'is a program: of src/cli/ only cli/terminal.ts may be imported at runtime, by any file, in any form (types are fine)';
/** The bot's own process (step 3k-8c, s.24.27): it holds no owner's writer; a name in another case is held to the same. */
const isStart = (rel: string): boolean => rel.toLowerCase() === 'cli/start.ts';
/**
 * Files only some files may import at runtime (types are always fine), with a static import, and that
 * no file may re-export (reviews P, the audit writers): the chain's row writer, used by the three files
 * that decide who may write which action; the owner's writers, for the Telegram commands after the
 * owner check (app/owner.ts) and the server's terminal (cli/); the server's writers, for cli/ only;
 * and app/owner.ts itself, which only its Telegram wiring file may import (none yet: Phase 3 names it;
 * review Q, security finding 1b). Their functions are only called where they are imported, never handed
 * on (the typed rule below), and nothing outside cli/ imports cli/. So the engine can never write an
 * owner's or a server's audit row, and with it lift a halt or clear KILL. Keys and the allowed
 * importers are compared exactly (a look-alike name is another file on Linux).
 */
const RESTRICTED_FILES: Readonly<Record<string, { readonly allows: (rel: string) => boolean; readonly who: string }>> = {
  'storage/audit-chain.ts': {
    allows: (rel) => ['storage/repo-audit.ts', 'storage/repo-owner.ts', 'storage/repo-server.ts', 'storage/repo-telegram.ts', 'storage/repo-pairing.ts'].includes(rel),
    who: 'storage/repo-audit.ts, repo-owner.ts, repo-server.ts, repo-telegram.ts and repo-pairing.ts',
  },
  // Telegram's records (step 8g part 2, ENGINE_DESIGN s.1.1): the claim, the offset, the confirmations and the outbox
  // only from the Telegram loop and the owner's handler; a new pairing code only from the server's terminal
  'storage/repo-telegram.ts': {
    allows: (rel) => ['app/telegram-loop.ts', 'app/owner.ts', 'app/owner-stop.ts', 'storage/repo-owner-requests.ts'].includes(rel),
    who: 'app/telegram-loop.ts and app/owner.ts (step 8h), app/owner-stop.ts and storage/repo-owner-requests.ts (readOwnerId only; s.24.19)',
  },
  // step 3k-2 (PHASE3_DESIGN s.24.19, P199): what confirms a request of the owner is out of the engine's reach; what the
  // engine may do with one (read, finish, prune) is a file of its own, which holds no audit writer
  'storage/repo-owner-requests.ts': {
    allows: (rel) => rel === 'app/owner.ts' || rel === 'app/owner-stop.ts',
    who: "app/owner.ts and app/owner-stop.ts (the owner's own questions and buttons, s.24.19)",
  },
  'storage/repo-requests.ts': {
    // step 3k-5a (s.24.23, C144): the owner's handler reads the running orders for /status, by NAMED_IMPORTS_ONLY; it ends none
    allows: (rel) => ['app/approve-tx.ts', 'app/exit-loop.ts', 'app/run-loop.ts', 'app/owner.ts'].includes(rel),
    who: 'app/approve-tx.ts, app/exit-loop.ts and app/run-loop.ts (the orders the engine carries out, s.24.19), and app/owner.ts (activeOrders and requestCovers only, for /status; s.24.23)',
  },
  // step 3k-3 (PHASE3_DESIGN s.24.20): the pool a position may be sold in, asked by T1 and by the exit step, each on its own;
  // the exit loop reads the record to choose the pool it asks for
  'app/exit-pool.ts': {
    allows: (rel) => ['app/approve-tx.ts', 'app/exit-step.ts', 'app/exit-loop.ts'].includes(rel),
    who: 'app/approve-tx.ts (T1), app/exit-step.ts and app/exit-loop.ts',
  },
  // step 3k-4 (PHASE3_DESIGN s.24.22): the exit rules and the marks. The marks ask the rules for the liquidity drop only, the
  // exit loop asks both, and the start makes the one book: by name, so no step, no engine file and no setup command judges
  'exits/universal.ts': {
    allows: (rel) => rel === 'app/exit-loop.ts' || rel === 'app/marks.ts',
    who: 'app/exit-loop.ts and app/marks.ts',
  },
  'app/marks.ts': {
    allows: (rel) => rel === 'app/exit-loop.ts' || rel === 'cli/start.ts',
    who: 'app/exit-loop.ts and cli/start.ts (which makes the one book)',
  },
  // review R7 (PHASE3_DESIGN s.24.25, P285): one seller in the code. What sells is the exit loop, so the two steps it sells
  // through are run by nothing else; Phase 4 adds its one named buy file for the paper step (C138)
  'app/exit-step.ts': { allows: (rel) => rel === 'app/exit-loop.ts', who: 'app/exit-loop.ts (one seller, s.24.25)' },
  // step 3k-8c (s.24.27): the start makes the exit step's overlay source, and gets no more of it than that (NAMED_IMPORTS_ONLY)
  'app/paper-step.ts': {
    allows: (rel) => rel === 'app/exit-loop.ts' || rel === 'cli/start.ts',
    who: 'app/exit-loop.ts (one seller, s.24.25; Phase 4 adds its buy file, C138) and cli/start.ts (createOverlaySource only, s.24.27)',
  },
  // step 3k-5b (s.24.23): the exit loop is made once, by the start; neither the engine nor the run loop makes a second one
  'app/exit-loop.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (one exit loop per process, s.24.23)' },
  // step 3k-7a (s.24.26, 3.6): the run loop and the process's own breakers are made once, by the start: the engine is handed the
  // breakers, and nobody makes a second pair that nothing feeds
  'app/run-loop.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (one run loop per process, s.24.26)' },
  'app/own-breakers.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (made before the engine, s.24.26)' },
  'app/owner-stop.ts': { allows: (rel) => rel === 'app/owner.ts', who: 'app/owner.ts (after the owner check, s.24.19)' },
  'storage/repo-pairing.ts': { allows: (rel) => rel === 'cli/pair.ts', who: 'cli/pair.ts (`fomo pair` at the server, s.24.27)' },
  'storage/repo-owner.ts': {
    allows: (rel) => ['app/owner.ts', 'app/owner-tx.ts', 'app/owner-stop.ts', 'storage/repo-owner-requests.ts'].includes(rel) || (rel.startsWith('cli/') && !isStart(rel)),
    who: 'app/owner.ts (Telegram, after the owner check), app/owner-tx.ts (the owner\'s transactions), app/owner-stop.ts and storage/repo-owner-requests.ts (the stop commands, s.24.19) and cli/ without cli/start.ts (s.24.27)',
  },
  // the owner's transactions write the owner's rows, so they are restricted like the writer itself
  // (6e-4, STORAGE_DESIGN s.17.3): if any app/ file could call them, the engine could forge an owner command
  'app/owner-tx.ts': { allows: (rel) => rel === 'app/owner.ts' || (rel.startsWith('cli/') && !isStart(rel)), who: 'app/owner.ts (Telegram, after the owner check) and cli/ without cli/start.ts (s.24.27)' },
  'storage/repo-server.ts': { allows: (rel) => rel === 'cli/setup.ts' || rel === 'cli/reset-halt.ts', who: 'cli/setup.ts and cli/reset-halt.ts (the owner at the server, s.24.27)' },
  // step 8h: the handler of the owner's checked updates, only from the Telegram loop (review Q, security 1b; C37)
  'app/owner.ts': { allows: (rel) => rel === 'app/telegram-loop.ts', who: 'app/telegram-loop.ts (its one Telegram wiring file, step 8h)' },
  // the money path (6c-2b-2, STORAGE_DESIGN s.15.11): T1 lives in app/; only the token store bound into
  // the verifier uses a token, so nothing else can consume one with a slot of its own choosing (K finding 3)
  'storage/repo-redeem.ts': { allows: (rel) => rel === 'app/token-store.ts', who: 'app/token-store.ts (the token store bound into the verifier)' },
  // and the token store itself only where it is bound into the authority: anything else could call
  // its consume directly, past the verifier's MAC and its slot (review S, security 4)
  'app/token-store.ts': { allows: (rel) => rel === 'app/authority.ts', who: 'app/authority.ts (where the store is bound into the verifier)' },
  'storage/repo-orders.ts': { allows: (rel) => rel.startsWith('app/'), who: 'app/ (T1)' },
  // randomness has one door, and only the composition root and the process entry use it: other code
  // takes an Rng or random data as an argument, so tests stay deterministic (6d-1, STORAGE_DESIGN s.16.7.4)
  'core/rng.ts': { allows: (rel) => rel.startsWith('app/') || rel.startsWith('cli/'), who: 'app/ and cli/ (other code takes an Rng)' },
  // one authority, one boot and one engine per process: no other app/ file can make a second authority
  // or start a second engine, and only the process entry starts one (6d, STORAGE_DESIGN s.16.3, D14)
  'app/authority.ts': { allows: (rel) => rel === 'app/engine.ts', who: 'app/engine.ts (one authority per process)' },
  // step 3k-8a (s.24.27): the programs that open the database without the engine check its folder with the boot's own function
  'app/storage-boot.ts': { allows: (rel) => rel === 'app/engine.ts' || rel === 'cli/terminal.ts', who: 'app/engine.ts (the boot runs once, before the authority) and cli/terminal.ts (checkDataPath and BootError only, s.24.27)' },
  // step 3k-8a (s.24.27, P260): one bot per data folder; pair and kill work beside a running bot and take no lock
  'storage/run-lock.ts': { allows: (rel) => ['cli/start.ts', 'cli/setup.ts', 'cli/reset-halt.ts'].includes(rel), who: 'cli/start.ts, cli/setup.ts and cli/reset-halt.ts (the programs that hold the lock, s.24.27)' },
  'app/engine.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (the process entry; by name since step 3k-8c, s.24.27, C42)' },
  // one time guard per process, made by the engine (step 7g; CHAIN_DESIGN s.10, rule 6): the guarded
  // clock and the guard's verdict are the engine's to hand out, never a second guard's
  'app/time-guard.ts': { allows: (rel) => rel === 'app/engine.ts', who: 'app/engine.ts (one time guard per process)' },
  // clearing a held equity jump: no strategy, Telegram or AI path may (contract 3; 6e-2, STORAGE_DESIGN
  // s.17.3); the server's confirm command is cli/, and Phase 3 adds its verification file by name
  'app/jump-tx.ts': { allows: (rel) => rel.startsWith('cli/') && !isStart(rel), who: 'cli/ without cli/start.ts (the server confirms; Phase 3 names the verification file; s.24.27)' },
  // and its writer underneath, so contract 3 holds even for code that skips app/jump-tx.ts (review W1,
  // security 1); the observation's writes (the day state, the snapshots T1's freshness rule trusts) only
  // from the observation itself (review W1, risk 1 and security 1)
  'storage/repo-jump.ts': { allows: (rel) => rel === 'app/jump-tx.ts', who: 'app/jump-tx.ts (the jump confirmation)' },
  'storage/repo-observe.ts': { allows: (rel) => rel === 'app/day-tx.ts', who: 'app/day-tx.ts (the equity observation)' },
  'storage/repo-book.ts': {
    allows: (rel) =>
      rel.startsWith('app/') || rel === 'storage/repo-orders.ts' || rel === 'storage/repo-redeem.ts' || rel === 'storage/repo-settle.ts' || rel === 'storage/repo-reconcile.ts',
    who: 'app/, storage/repo-orders.ts, storage/repo-redeem.ts, storage/repo-settle.ts and storage/repo-reconcile.ts',
  },
  // the reconciler's and the exit fee budget's reads (step 8f): reads only, from app/ alone
  'storage/repo-reconcile.ts': { allows: (rel) => rel.startsWith('app/'), who: 'app/ (the reconciler and T1, step 8f)' },
  // T3's writers (step 8a, ENGINE_DESIGN s.1.1): the order status moves, the settlement record, the position's
  // moves and the paper SOL, only from T3's own transaction file (STORAGE_DESIGN s.15.15, review S risk 5)
  'storage/repo-settle.ts': { allows: (rel) => rel === 'app/settle-tx.ts', who: 'app/settle-tx.ts (T3, step 8e)' },
  // the 2x shadow (step 8i, ENGINE_DESIGN s.36): its record only from the shadow step, and the shadow step only from the
  // process entry, which makes the runner and hands it to the paper step (types are fine everywhere)
  'storage/repo-shadow.ts': { allows: (rel) => rel === 'app/shadow-step.ts', who: 'app/shadow-step.ts (the 2x shadow, step 8i)' },
  'app/shadow-step.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (the process entry makes the shadow runner; by name since step 3k-8c, s.24.27, C42)' },
  // and T3 itself only from the paper step and the reconciler (ENGINE_DESIGN s.1.2): nothing else can book a fill
  'app/settle-tx.ts': {
    allows: (rel) => rel === 'app/paper-step.ts' || rel === 'app/reconcile-tx.ts',
    who: 'app/paper-step.ts and app/reconcile-tx.ts (step 8e and 8f)',
  },
  // the decision log (step 8b, ENGINE_DESIGN s.1.1): app/ alone writes lines, after its own commits, and
  // turns the log's outcomes into alerts and the entry latch (ops/ cannot reach app/'s alert sink)
  // only through the builders (review AG, security 3): 8e adds the one wiring file by name
  'ops/decision-log.ts': { allows: (rel) => rel === 'app/decisions.ts' || rel === 'app/log-wiring.ts', who: 'app/decisions.ts (the decision lines, step 8b) and app/log-wiring.ts (which opens the log, s.24.26, 4.5)' },
  // step 3k-7b (s.24.26, 4.5): the start opens the one log, keeps what comes before it, and hands /status its facts
  'app/log-wiring.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (one log per process, s.24.26)' },
  'app/late.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (before the queue and the log exist, s.24.26)' },
  'app/status-facts.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (the facts of /status, s.24.26)' },
  // the network doors (review AH, security F2): only the process entry wires a transport into the chain client,
  // so no other file can send a request or open a socket of its own choosing, past the client's budget and checks
  'chain/http.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (the process entry wires the transport; by name since step 3k-8c, s.24.27, C42)' },
  'chain/ws-socket.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (the process entry wires the socket; by name since step 3k-8c, s.24.27, C42)' },
  // step 3k-10 (PHASE3_DESIGN s.24.32): the data plane holds one group of connections, and one connection is made by the group
  // alone: a stream beside it would take a place of the node's few and more of its bytes
  'chain/ws-group.ts': { allows: (rel) => rel === 'app/data-plane.ts', who: 'app/data-plane.ts (one group of connections per process, s.24.32)' },
  'chain/ws.ts': { allows: (rel) => rel === 'chain/ws-group.ts', who: 'chain/ws-group.ts (which makes every connection, s.24.32)' },
  // step 3k-15 (PHASE3_DESIGN s.24.39): a transaction's bytes are read where an answer of a node is decoded, nowhere else
  'chain/tx-wire.ts': { allows: (rel) => rel === 'chain/decode.ts', who: 'chain/decode.ts (a node\'s answers are decoded in one file, s.24.39)' },
  // the Telegram door (step 8g, ENGINE_DESIGN s.1.2): the transport gets the bot token, so only the process entry
  // makes it and hands it to the loop; the decoder and the owner check (the only maker of an OwnerUpdate) only from
  // the loop; the loop itself only from the process entry
  'telegram/transport.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (the process entry holds the token; by name since step 3k-8c, s.24.27, C42)' },
  'telegram/updates.ts': { allows: (rel) => rel === 'app/telegram-loop.ts', who: 'app/telegram-loop.ts (the poller, step 8h)' },
  // step 3j (PHASE3_DESIGN s.23.3), widened by step 3k-2 (s.24.19): the owner's handler asks isOwnerUpdate and takeOwnerUpdate
  // itself, and takes nothing else of it
  // (NAMED_IMPORTS_ONLY): the check, the claim and the code functions stay the loop's
  'telegram/auth.ts': {
    allows: (rel) => rel === 'app/telegram-loop.ts' || rel === 'app/owner.ts' || rel === 'cli/pair.ts',
    who: 'app/telegram-loop.ts (the poller, step 8h), app/owner.ts (isOwnerUpdate and takeOwnerUpdate only, s.23.3 and s.24.19) and cli/pair.ts (pairCodeFrom and pairCodeHash only, s.24.27)',
  },
  'app/telegram-loop.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (the process entry starts Telegram; by name since step 3k-8c, s.24.27, C42)' },
  // the real clocks and timers: only the process entry holds them and hands them in, so every other
  // file takes the interfaces and its tests stay deterministic (step 7, CHAIN_DESIGN s.10 rule 5)
  'core/clock.ts': { allows: (rel) => rel.startsWith('cli/'), who: 'cli/ (the process entry hands the clocks in)' },
  // step 3k-14 (PHASE3_DESIGN s.24.37, P304): the bot's own connections are made once, by the process entry; the network files
  // are handed them
  'core/connections.ts': { allows: (rel) => rel === 'cli/start.ts', who: 'cli/start.ts (the process entry makes the connections and hands them in, s.24.37)' },
  // Phase 3 (PHASE3_DESIGN s.10, A4): the per-boot tagger (it holds the boot key), the data plane and the pool reader
  // are made once, by the engine or the process entry; the probe's transaction builder only from the probe; FOMO's
  // addresses only where FOMO's activity is read (fomo/, ingest/) and wired (app/)
  'app/tags.ts': { allows: (rel) => rel === 'app/engine.ts' || rel.startsWith('cli/'), who: 'app/engine.ts and cli/ (one boot key per process, A4)' },
  'app/data-plane.ts': { allows: (rel) => rel === 'app/engine.ts' || rel.startsWith('cli/'), who: 'app/engine.ts and cli/ (one data plane per process, A4)' },
  'app/pool-reader.ts': {
    allows: (rel) => rel === 'app/data-plane.ts' || rel === 'app/engine.ts' || rel.startsWith('cli/'),
    who: 'app/data-plane.ts, app/engine.ts and cli/ (one pool reader per process, made by the data plane: P136, A4)',
  },
  // step 3k-6b (s.24.24): the held probe is made by createSafety, on the one probe; the exit loop is handed the plane's
  'safety/held.ts': { allows: (rel) => rel === 'app/data-plane.ts', who: 'app/data-plane.ts (createSafety makes the one held probe, s.24.24)' },
  'safety/probe-tx.ts': { allows: (rel) => rel === 'safety/probe.ts', who: 'safety/probe.ts (the sell probe builds its unsigned transactions, A4)' },
  'fomo/addresses.ts': {
    allows: (rel) => rel.startsWith('fomo/') || rel.startsWith('ingest/') || rel.startsWith('app/'),
    who: "fomo/, ingest/ and app/ (FOMO's addresses, A4 and A8)",
  },
  // step 3g-1 (PHASE3_DESIGN s.20.1, decision 1): the two router labels (MEDIUM, VERIFIED_FACTS s.19) name a frame for
  // reporting and the no-user rule only; no builder, quote or check may use them, so only the log parser imports them
  'venues/labels.ts': { allows: (rel) => rel === 'ingest/logs.ts', who: 'ingest/logs.ts (router labels, never money; s.20.1, A4)' },
  // step 3g-2 (PHASE3_DESIGN s.20.1 and s.20.11, A4): the stream's first-seen book is made once, by the engine, and wired
  // into the vet by the data plane; the reader gets it as a Pick<FirstSeenBook, 'see'> (types only), so nothing else can
  // make a second book or reach its class at run time
  'fomo/first-seen.ts': {
    allows: (rel) => rel === 'app/data-plane.ts' || rel === 'app/engine.ts',
    who: 'app/data-plane.ts and app/engine.ts (one first-seen book per process, wired into the vet; s.20.1, A4)',
  },
  // step 3h-4 (PHASE3_DESIGN s.21.12, A4): what the reading loops ask next and the rents they learned are made once, by
  // the data plane; the engine gets the rents through it, never the book
  'app/data-jobs.ts': { allows: (rel) => rel === 'app/data-plane.ts', who: 'app/data-plane.ts (one set of read plans per process; s.21.12, A4)' },
  // step 3h-2 (PHASE3_DESIGN s.21.12, A4): the loops and the breakers are made once, by the data plane; the engine gets
  // the breakers through it, so no second health can answer "nothing is wrong". What the reads said is counted once, by
  // the health that judges it (the data plane may name its rules)
  // step 3k-5a (s.24.23): the exit loop and the run loop each have one of their own, with a name of their own
  'app/loops.ts': {
    allows: (rel) => ['app/data-plane.ts', 'app/exit-loop.ts', 'app/run-loop.ts'].includes(rel),
    who: 'app/data-plane.ts (one set of its loops per process; s.21.12, A4), app/exit-loop.ts and app/run-loop.ts (one loop each; s.24.23)',
  },
  'app/health.ts': { allows: (rel) => rel === 'app/data-plane.ts', who: 'app/data-plane.ts (one health per process; s.21.12, A4)' },
  'app/chain-health.ts': {
    allows: (rel) => rel === 'app/data-plane.ts' || rel === 'app/health.ts',
    who: 'app/data-plane.ts and app/health.ts (one count of the reads per process; s.21.12, A4)',
  },
  // step 3h-3 (PHASE3_DESIGN s.21.12, A4): the owner's messages have one limiter, made by the data plane and shared by
  // health and the loops: a second one would send each message twice as often. The vets are counted once, by the data
  // plane's wrap, so no second tally counts a verdict again
  'app/health-alerts.ts': {
    allows: (rel) => rel === 'app/data-plane.ts' || rel === 'app/health.ts',
    who: 'app/data-plane.ts and app/health.ts (one limiter of the messages per process; s.21.12, A4)',
  },
  // step 3k-15d (s.24.40): the live feed and each provider's reads are counted once, by the data plane
  'app/feed-counts.ts': { allows: (rel) => rel === 'app/data-plane.ts', who: 'app/data-plane.ts (one count of the feed per process; s.24.40, A4)' },
  'app/vet-tally.ts': { allows: (rel) => rel === 'app/data-plane.ts', who: 'app/data-plane.ts (one count of the vets per process; s.21.12, A4)' },
  // step 3i-2 (PHASE3_DESIGN s.22.8, A4): the two record files write only through the one recorder, which asks the time guard,
  // pauses and sorts the faults; the recorder is made once, by the engine, and handed to the data plane as an interface
  'storage/repo-safety.ts': { allows: (rel) => rel === 'app/records.ts', who: 'app/records.ts (one recorder per process; s.22.8, A4)' },
  'storage/repo-flow.ts': { allows: (rel) => rel === 'app/records.ts', who: 'app/records.ts (one recorder per process; s.22.8, A4)' },
  'app/records.ts': { allows: (rel) => rel === 'app/engine.ts', who: 'app/engine.ts (one recorder per process; s.22.8, A4)' },
};
/**
 * Files that may import at runtime only the files listed (types are fine): the 2x shadow (step 8i, invariant 23) runs a
 * frozen plan and stores a shadow, so it never reaches the planner, T1, T2, T3, a token or the books; its storage file
 * imports only the storage plumbing, so it calls no other file's writer on its transaction (the per-file write rule
 * sees only its own SQL: AK re-check, security 4). Compared in lower case (a look-alike name on Windows or macOS is the
 * same file); a node: module or a package only where it is listed.
 */
/**
 * A13 (PHASE3_DESIGN s.18.10, widened by s.19.12, P73, and by s.24.24, P236: safety/held.ts to ingest/pools.ts): the only
 * runtime edges from safety/ to ingest/, exactly three (compared exactly: a look-alike is refused). The second is a static named import of `parseLogs` alone (`names`):
 * never a namespace, a default, a bare import or another value of ingest/logs.ts.
 */
const SAFETY_INGEST: readonly { readonly from: string; readonly to: string; readonly names: readonly string[] | null }[] = Object.freeze([
  Object.freeze({ from: 'safety/vet.ts', to: 'ingest/pools.ts', names: null }),
  Object.freeze({ from: 'safety/probe.ts', to: 'ingest/logs.ts', names: Object.freeze(['parseLogs']) }),
  Object.freeze({ from: 'safety/held.ts', to: 'ingest/pools.ts', names: null }),
]);
const SAFETY_INGEST_RULE =
  'A13: safety/ imports ingest/ at runtime only as safety/vet.ts and safety/held.ts importing ingest/pools.ts and safety/probe.ts importing parseLogs by name from ingest/logs.ts, statically (types are fine)';
/** A11 (PHASE3_DESIGN s.17.6): what the safety checks may import at run time besides each other. */
const SAFETY_JUDGE_IMPORTS: readonly string[] = ['core/encode.ts', 'core/solana.ts', 'venues/bytes.ts', 'venues/spl.ts', 'venues/programs.ts'];
const RUNTIME_IMPORTS_ONLY: Readonly<Record<string, { readonly files: readonly string[]; readonly why: string }>> = {
  // step 3k-4 (PHASE3_DESIGN s.24.22): the rules are arithmetic over what they are handed; the marks are handed the slot
  // feed, both clocks, the position and the overlay, and reach no storage, no reader and no other step (types are free)
  'exits/universal.ts': {
    files: ['config/caps.ts', 'core/time.ts'],
    why: 'the exit rules judge what they are handed and read the hard caps and what a timestamp is, only (s.24.22)',
  },
  'app/marks.ts': {
    files: ['execution/paper-model.ts', 'exits/universal.ts', 'config/caps.ts', 'core/time.ts', 'core/units.ts', 'app/caps.ts'],
    why: 'a mark is worked out from what it is handed: no storage, no pool reader, no clock, no step (s.24.22)',
  },
  // step 3k-5b (s.24.23): the exit loop reaches a sale only through the exit step and the paper step: not T1 itself (of
  // app/approve-tx.ts it takes alertSafely alone, NAMED_IMPORTS_ONLY), not T2 or T3, no real clock, nothing of Telegram's
  'app/exit-loop.ts': {
    files: [
      'app/loops.ts', 'app/marks.ts', 'app/exit-step.ts', 'app/exit-pool.ts', 'app/paper-step.ts', 'app/approve-tx.ts', 'app/caps.ts', 'app/faults.ts', 'app/snapshot.ts',
      'exits/universal.ts', 'storage/repo-book.ts', 'storage/repo-orders.ts', 'storage/repo-requests.ts', 'config/caps.ts', 'core/day.ts', 'core/solana.ts', 'core/time.ts',
      'venues/pda.ts', 'venues/programs.ts',
    ],
    why: 'it decides when an exit is tried, and sells only through the exit step and the paper step (s.24.23)',
  },
  // step 3k-7a (s.24.26, 3.6): the run loop looks after the engine and trades nothing: it is handed the exit loop's look(), the
  // breakers and the clocks, and takes by name (NAMED_IMPORTS_ONLY) what stops, observes, reconciles and cleans up
  'app/run-loop.ts': {
    files: ['app/loops.ts', 'app/approve-tx.ts', 'app/day-tx.ts', 'app/reconcile-tx.ts', 'app/faults.ts', 'storage/repo-flags.ts', 'storage/repo-requests.ts'],
    why: 'it stops, observes, reconciles and cleans up; it cannot lift, sell or buy (s.24.26)',
  },
  'app/own-breakers.ts': { files: [], why: 'its clock, its sinks and Telegram are handed to it (s.24.26)' },
  // step 3k-7b (s.24.26, 4.5)
  'app/late.ts': { files: [], why: 'it keeps what it is given and hands it on (s.24.26)' },
  'app/status-facts.ts': { files: [], why: 'it asks what it is handed, and reads nothing itself (s.24.26)' },
  'app/log-wiring.ts': {
    files: ['ops/decision-log.ts', 'app/decisions.ts', 'app/faults.ts', 'app/approve-tx.ts'],
    why: 'it opens the log and writes lines: no storage, no clock of its own (s.24.26)',
  },
  'app/shadow-step.ts': {
    files: ['execution/paper-exec.ts', 'execution/paper-model.ts', 'portfolio/shadow.ts', 'storage/repo-shadow.ts', 'app/faults.ts'],
    why: 'it never builds a plan, gets a token or writes the books (invariant 23)',
  },
  'storage/repo-shadow.ts': {
    files: ['storage/codec.ts', 'storage/repo-util.ts', 'storage/schema-v2.ts', 'storage/sqlite.ts'],
    why: 'it calls no other writer on its transaction: the 2x shadow writes shadow_fills only (AK re-check, security 4)',
  },
  // Phase 3 (PHASE3_DESIGN s.10, A9; ES s.36.1 item 4, s.36.2 item 4; s.22.8): the safety verdicts and the crowd flow
  // write their own tables of migration 4 and call no other writer on their transaction. The error class comes from its
  // own file (C125), so the database itself (storage/sqlite.ts) is named for its types only
  'storage/repo-safety.ts': {
    files: ['storage/codec.ts', 'storage/repo-util.ts', 'storage/schema-v4.ts', 'core/storage-error.ts'],
    why: 'it calls no other writer on its transaction: the safety record writes its own tables only (A9)',
  },
  'storage/repo-flow.ts': {
    files: ['storage/codec.ts', 'storage/repo-util.ts', 'storage/schema-v4.ts', 'core/storage-error.ts'],
    why: 'it calls no other writer on its transaction: the crowd flow writes its own tables only (A9)',
  },
  // Phase 3 step 3d (PHASE3_DESIGN s.17.6, A11): the safety checks only judge what the vet read, so they reach no
  // client, no config and no other part of the bot at run time; holders.ts (and mint.ts, 3d-3) nothing of policy.ts
  'safety/holders.ts': {
    files: [...SAFETY_JUDGE_IMPORTS, 'safety/mint.ts'],
    why: 'the safety checks only judge what the vet read: no client, no config (A11)',
  },
  'safety/policy.ts': {
    files: [...SAFETY_JUDGE_IMPORTS, 'safety/mint.ts', 'safety/holders.ts'],
    why: 'the safety checks only judge what the vet read: no client, no config (A11)',
  },
  'safety/mint.ts': {
    files: [...SAFETY_JUDGE_IMPORTS, 'safety/holders.ts'],
    why: 'the safety checks only judge what the vet read: no client, no config (A11)',
  },
  // Phase 3 step 3e-1 (PHASE3_DESIGN s.18.10, A12): the cost rule prices only through the injected Pricer (P50, C98),
  // so it reaches the venue rules, the hard caps and the units at run time and nothing of execution/ (types are free)
  'safety/cost.ts': {
    files: ['venues/math.ts', 'venues/fees.ts', 'config/caps.ts', 'core/units.ts'],
    why: 'the cost rule prices only through the injected Pricer, never a copy of the fill (A12, P50)',
  },
  // Phase 3 step 3e-2 (PHASE3_DESIGN s.18.1 and s.18.10, A12): the deploy watch reads through the injected client and
  // judges with its decoder and policy.ts's checkResult, so at run time it reaches no other safety/ file, no ingest/
  // file, no clock and no config; the two new decoders reach only the byte readers, the PDAs and the address type (the
  // Metaplex decoder also core/encode.ts: metadataPda turns the mint and the program id into seed bytes, as pda.ts
  // does; the main session's correction of s.18.1's list, 2026-12-14). Types are free.
  'safety/deploy.ts': {
    files: ['venues/program-data.ts', 'venues/pda.ts', 'venues/programs.ts', 'core/solana.ts', 'safety/policy.ts'],
    why: 'the deploy watch reads through the injected client and judges with its decoder only (A12)',
  },
  // Phase 3 step 3e-3 (PHASE3_DESIGN s.18.10, A12): the vet reads only through the injected client and judges with
  // the safety checks, the cost rule, the deploy watch's type, the pool-read rules of ingest/pools.ts (A13) and the
  // three venue decoders; the cache and service reach only the vet, the checks' result maker, the deploy types and the
  // address and unit types. No client, no clock, no tunables, no execution/ file at run time (types are free).
  'safety/vet.ts': {
    files: [
      ...SAFETY_JUDGE_IMPORTS,
      'core/units.ts',
      'core/redact.ts',
      'config/caps.ts',
      'safety/mint.ts',
      'safety/holders.ts',
      'safety/policy.ts',
      'safety/cost.ts',
      'safety/deploy.ts',
      'ingest/pools.ts',
      'venues/metaplex.ts',
      'venues/pump-curve.ts',
      'venues/pumpswap.ts',
    ],
    why: 'the vet reads through the injected client and judges with the safety checks and the pool-read rules only (A12)',
  },
  // Phase 3 step 3k-6b (PHASE3_DESIGN s.24.24, P236): the held probe reads through its injected client and sells, in a
  // simulation only, through its injected probe. Not safety/probe.ts, safety/cost.ts, safety/vet.ts or chain/ (types are free)
  'safety/held.ts': {
    files: ['ingest/pools.ts', 'safety/mint.ts', 'safety/holders.ts', 'venues/pump-curve.ts', 'venues/pumpswap.ts', 'core/encode.ts'],
    why: 'the held probe reads through the injected client, and only the injected probe can simulate (s.24.24, P236)',
  },
  'safety/cache.ts': {
    files: ['safety/vet.ts', 'safety/policy.ts', 'safety/deploy.ts', 'core/solana.ts', 'core/units.ts'],
    why: 'the verdict cache and the service run the vet and nothing else: no client, no clock (A12)',
  },
  'venues/program-data.ts': {
    files: ['venues/bytes.ts', 'venues/pda.ts', 'core/solana.ts'],
    why: 'a ProgramData decoder reads bytes only: no other venue file, no node: module (s.18.1, A12)',
  },
  'venues/metaplex.ts': {
    files: ['venues/bytes.ts', 'venues/pda.ts', 'core/solana.ts', 'core/encode.ts'],
    why: 'the Metaplex decoder reads bytes only and derives its PDA through pda.ts: no node: module of its own (s.18.1, s.18.10, A12)',
  },
  // Phase 3 step 3f-1 (PHASE3_DESIGN s.19.12, A12): the two sell-event decoders read bytes only; no PDA, no other venue
  // file, no node: module (pure, A1). Types are free (the unit types of core/units.ts included).
  'venues/events.ts': {
    files: ['venues/bytes.ts', 'core/solana.ts'],
    why: 'the sell-event decoders read bytes only: no PDA, no other venue file, no node: module (s.19.12, A12)',
  },
  // Phase 3 step 3f-2 (PHASE3_DESIGN s.19.12, A12): the probe's builder derives its accounts with venues/pda.ts and
  // writes bytes; it never checks itself through chain/rpc.ts (calls.simulate checks it again), reads no venue
  // account and reaches no node: module of its own (pure, A1). Types are free (the unit and token-program types too).
  'safety/probe-tx.ts': {
    files: ['venues/pda.ts', 'venues/programs.ts', 'core/encode.ts', 'core/solana.ts'],
    why: "the probe's builder derives with venues/pda.ts and writes bytes only: no chain/ check of its own, no venue decoder, no node: module (s.19.12, A12)",
  },
  // Phase 3 step 3f-3 (PHASE3_DESIGN s.19.12, A12): the probe reads through its injected client and prices through its
  // injected Pricer; at run time it reaches only its builder, the check maker, the log parser (A13's named edge), the
  // decoders, the PDAs, the encoders, the units, the address scan and the hard caps. Never chain/ (types only),
  // execution/ (the zero overlay is its own), safety/vet.ts (the ProbeStep types only: the seam stays injected),
  // safety/cost.ts or ingest/pools.ts.
  'safety/probe.ts': {
    files: [
      'safety/probe-tx.ts',
      'safety/policy.ts',
      'ingest/logs.ts',
      'venues/events.ts',
      'venues/pump-curve.ts',
      'venues/pumpswap.ts',
      'venues/spl.ts',
      'venues/pda.ts',
      'venues/programs.ts',
      'core/encode.ts',
      'core/solana.ts',
      'core/units.ts',
      'core/redact.ts',
      'config/caps.ts',
    ],
    why: 'the probe reads only through its injected client and prices only through its injected Pricer: no chain/, execution/, safety/vet.ts, safety/cost.ts or ingest/pools.ts at run time (s.19.12, A12)',
  },
  // step 3g-1 (PHASE3_DESIGN s.20.1's import table, A12): the router labels are two addresses and nothing else.
  // Reading R8: s.20.1 lists no imports for venues/labels.ts beyond the `address` it needs (as venues/programs.ts
  // does), so the entry allows core/solana.ts only; a type-only import is free as everywhere else in A12.
  'venues/labels.ts': {
    files: ['core/solana.ts'],
    why: 'the router labels are two addresses: no other venue file, no other core file, no node: module (s.20.1, A12)',
  },
  // step 3g-2 (PHASE3_DESIGN s.20.1's import table, A12; reading R13): the first-seen book takes its clock by injection
  // and imports nothing at run time (types only); FOMO's addresses are three literals through `address`; the tagger is
  // node:crypto's createHmac (FILE_CRYPTO below) over a key from core/rng.ts and nothing else
  'fomo/first-seen.ts': {
    files: [],
    why: 'the first-seen book takes its clock by injection and imports nothing at run time (s.20.1, A12)',
  },
  'fomo/addresses.ts': {
    files: ['core/solana.ts'],
    why: "FOMO's addresses are three literals: no other core file, no venue file, no node: module (s.20.1, A12)",
  },
  'app/tags.ts': {
    files: ['node:crypto', 'core/rng.ts'],
    why: 'the tagger is an HMAC under a key from core/rng.ts: nothing else at run time (s.20.1, A12)',
  },
  // step 3g-3 (PHASE3_DESIGN s.20.1's import table, A12): the trade decoder reads the frames it is handed with
  // venues/events.ts and tags through the injected Tagger; of venues/pda.ts it takes isOnCurve only (NAMED_IMPORTS_ONLY)
  'fomo/trades.ts': {
    files: ['venues/events.ts', 'venues/pda.ts', 'venues/programs.ts', 'core/encode.ts'],
    why: 'the trade decoder reads the parsed frames it is handed and tags through the injected Tagger: no ingest/, no chain/, no other venue file, no node: module (s.20.1, A12)',
  },
  // step 3g-5 (PHASE3_DESIGN s.20.1's import table, A12): the audit's never-excused list is its own (a test holds it equal
  // to ingest/gaps.ts's HARD_GAPS); the flow book judges its windows with fomo/audit.ts and is handed everything else;
  // the anchors (step 3g-6) take pages and times
  'fomo/audit.ts': {
    files: ['core/encode.ts'],
    why: 'the stream audit decodes a signature text and nothing else: gaps, slots and segments are handed in, ingest/ is types only (s.20.1, A12)',
  },
  'fomo/flow.ts': {
    files: ['fomo/audit.ts'],
    why: 'the flow book judges its windows with fomo/audit.ts only: legs, gaps, ring and times are handed in (s.20.1, A12)',
  },
  'fomo/anchors.ts': {
    files: [],
    why: 'the anchors take pages and times and import nothing at run time (s.20.1, A12)',
  },
  // step 3h-4 (PHASE3_DESIGN s.21.12, A12): the read plans are handed every time and the rents' clock; of fomo/audit.ts
  // they take AUDIT_RULES only (NAMED_IMPORTS_ONLY), for the marker page's first limit; of chain/decode.ts rentFormula only
  // (s.21.20, P150: a rent far below it is not learned)
  'app/data-jobs.ts': {
    files: ['chain/decode.ts', 'fomo/audit.ts'],
    why: 'the read plans say what to ask next and read nothing: no client, no governor, no clock (s.21.12, A12)',
  },
  // step 3h-2 (PHASE3_DESIGN s.21.12, A12): a loop is handed its timers, its clock and its step. The count of the reads
  // takes classifyFailure only from chain/client.ts and health.ts two values by name (NAMED_IMPORTS_ONLY), so neither
  // can make a client, a clock or a second time guard (app/time-guard.ts stays the engine's: health.ts is handed the
  // guard and takes the verdict 'trusted' alone as good). Step 3h-3 added app/health-alerts.ts (its tables and the
  // limiter's rules) to health.ts's list
  'app/loops.ts': {
    files: [],
    why: 'a loop is handed its timers, its clock and its step and imports nothing at run time (s.21.12, A12)',
  },
  'app/chain-health.ts': {
    files: ['chain/client.ts'],
    why: 'the count of the reads classes a failure with classifyFailure and is handed everything else (s.21.12, A12)',
  },
  'app/health.ts': {
    files: ['core/time.ts', 'risk/blocks.ts', 'app/chain-health.ts', 'app/health-alerts.ts'],
    why: 'the breakers judge what they are handed: no client, no clock, no time guard, no latch of their own (s.21.12, A12)',
  },
  // review R4 part 2 (PHASE3_DESIGN s.21.21, P155): the read-only shadow runs the data plane, so what the plane imports the
  // shadow can reach. Exactly the files of 2026-12-22, and safety/held.ts since step 3k-6b (s.24.24); one more is a
  // reviewed change here (types are free)
  'app/data-plane.ts': {
    files: [
      'node:crypto',
      'chain/budget.ts',
      'chain/client.ts',
      'chain/ws-group.ts',
      'config/caps.ts',
      'core/encode.ts',
      'core/units.ts',
      'execution/paper-model.ts',
      'fomo/addresses.ts',
      'fomo/anchors.ts',
      'fomo/audit.ts',
      'fomo/first-seen.ts',
      'fomo/flow.ts',
      'ingest/notes.ts',
      'risk/reserve.ts',
      'safety/cache.ts',
      'safety/cost.ts',
      'safety/deploy.ts',
      'safety/held.ts',
      'safety/holders.ts',
      'safety/mint.ts',
      'safety/policy.ts',
      'safety/probe.ts',
      'safety/vet.ts',
      'venues/events.ts',
      'venues/fees.ts',
      'venues/metaplex.ts',
      'venues/program-data.ts',
      'app/data-jobs.ts',
      'app/feed-counts.ts',
      'app/health-alerts.ts',
      'app/health.ts',
      'app/loops.ts',
      'app/pool-reader.ts',
      'app/vet-tally.ts',
    ],
    why: 'no storage, authority or run file enters the read-only shadow through it: 3i hands its storage in as an option (s.21.21, P155)',
  },
  // step 3k-10 (PHASE3_DESIGN s.24.32): the group is pure and makes its connections, nothing else: what they are handed (the
  // socket, the timers, the clock, the budget) goes through it from the data plane (types are free)
  'chain/ws-group.ts': {
    files: ['chain/ws.ts'],
    why: 'the group looks at the connections it makes and reaches nothing else: no client, no governor, no gap ledger (s.24.32)',
  },
  // step 3k-15 (PHASE3_DESIGN s.24.39): the reader of a transaction's bytes is arithmetic over them
  'chain/tx-wire.ts': {
    files: ['core/encode.ts', 'core/solana.ts'],
    why: 'the reader of a transaction\'s bytes reaches nothing else: no decoder, no request, no client (s.24.39)',
  },
  // step 3h-3 (PHASE3_DESIGN s.21.12, A12): the limiter is handed its clock, its sink and its latch, the tally its clock
  // and the vet it wraps; both import nothing at run time (types are free)
  'app/health-alerts.ts': {
    files: [],
    why: 'the limiter is handed its clock, its sink and its latch and imports nothing at run time (s.21.12, A12)',
  },
  'app/feed-counts.ts': {
    files: [],
    why: 'the counts of the feed are handed every number and import nothing at run time (s.24.40, A12)',
  },
  'app/vet-tally.ts': {
    files: [],
    why: 'the tally is handed its clock and the vet it counts and imports nothing at run time (s.21.12, A12)',
  },
  // step 3i-3 (PHASE3_DESIGN s.22.8, A12): the recorder writes through the two repositories and sorts what went wrong; it is
  // handed its clocks, its guard and its sinks, and reaches no order, no approval and no vet (types are free)
  'app/records.ts': {
    files: ['storage/repo-safety.ts', 'storage/repo-flow.ts', 'app/faults.ts'],
    why: 'a stored verdict is a record: its writer reaches no order, no approval, no clock and no vet (s.22.8, A12)',
  },
};
/** The run lock (step 3k-8a): the one file that names sqlite.ts's takeExclusive and the lock's file. */
const RUN_LOCK_FILE = 'storage/run-lock.ts';
/**
 * Where A12 allows a file but only some of its values (step 3g-3, PHASE3_DESIGN s.20.1's import table: fomo/trades.ts
 * takes "isOnCurve only" from venues/pda.ts; step 3h-4, s.21.12: app/data-jobs.ts takes AUDIT_RULES only from
 * fomo/audit.ts, and since s.21.20 rentFormula only from chain/decode.ts; step 3h-2: app/chain-health.ts classifyFailure only from chain/client.ts, app/health.ts isMillis only
 * from core/time.ts and BREAKER_NAMES only from risk/blocks.ts; steps 3j and 3k-2, s.23.3 and s.24.19: app/owner.ts isOwnerUpdate
 * and takeOwnerUpdate only from telegram/auth.ts, storage/repo-owner-requests.ts readOwnerId only from storage/repo-telegram.ts;
 * step 3k-5a, s.24.23: app/owner.ts activeOrders and requestCovers only from storage/repo-requests.ts). By a static named import: no default, namespace, bare or
 * dynamic import, no other value and no re-export (an alias of a listed name and types are fine). Keys and targets are
 * lower case (a look-alike name in another case is held to the same list).
 */
const NAMED_IMPORTS_ONLY: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  'fomo/trades.ts': { 'venues/pda.ts': ['isOnCurve'] },
  'ingest/notes.ts': { 'venues/pda.ts': ['poolAuthorityPda'] },
  'app/data-jobs.ts': { 'chain/decode.ts': ['rentFormula'], 'fomo/audit.ts': ['AUDIT_RULES'] },
  'app/chain-health.ts': { 'chain/client.ts': ['classifyFailure'] },
  'app/health.ts': { 'core/time.ts': ['isMillis'], 'risk/blocks.ts': ['BREAKER_NAMES'], 'app/health-alerts.ts': ['ALERT_RULES', 'CHAIN_ALERTS'] },
  // step 3k-5a: /status reads the owner's running orders; what ends one (finishRequest, pruneRequests) stays the engine's
  'app/owner.ts': { 'telegram/auth.ts': ['isOwnerUpdate', 'takeOwnerUpdate'], 'storage/repo-requests.ts': ['activeOrders', 'requestCovers'] },
  // step 3k-2: the owner's requests ask who the paired owner is, and reach nothing else of Telegram's records
  'storage/repo-owner-requests.ts': { 'storage/repo-telegram.ts': ['readOwnerId'] },
  // step 3k-5b: the exit loop sends its alerts as T1 does, and approves nothing itself
  'app/exit-loop.ts': { 'app/approve-tx.ts': ['alertSafely'] },
  // step 3k-7a (s.24.26, 3.6): KILL and a halt are set, never lifted; the reconciler, not the boot's recovery; the two clean-ups
  'app/run-loop.ts': {
    'app/approve-tx.ts': ['alertSafely', 'persistKillTx', 'persistHaltTx'],
    'app/day-tx.ts': ['observeDayTx', 'createDayWatch'],
    'app/reconcile-tx.ts': ['reconcilePaperTx'],
    'app/faults.ts': ['classify'],
    'storage/repo-flags.ts': ['pruneBans'],
    'storage/repo-requests.ts': ['pruneRequests'],
  },
  // step 3k-7b (s.24.26, 4.5): the log is opened and its alert sent as T1 sends one
  'app/log-wiring.ts': { 'app/approve-tx.ts': ['alertSafely'] },
  // step 3k-8a (s.24.27): the check of the data folder, and what its refusal is called; never the boot itself
  'cli/terminal.ts': { 'app/storage-boot.ts': ['checkDataPath', 'BootError'] },
  // step 3k-8b (s.24.27): the server makes a code and its hash; the check and the claim stay the loop's
  'cli/pair.ts': { 'telegram/auth.ts': ['pairCodeFrom', 'pairCodeHash'] },
  // step 3k-8c (s.24.27): what our own paper trades did to a pool, read from their fills; never the step that trades
  'cli/start.ts': { 'app/paper-step.ts': ['createOverlaySource'] },
};

/**
 * P285 (review R7, PHASE3_DESIGN s.24.25, security M2): T1's two approvers, each with the one file that may take it from
 * app/approve-tx.ts, by a static named import, and only to call it there. The other values of that file are free; the whole
 * file as a value (a namespace, a default, a dynamic import, `export *`) is nobody's, for it holds both approvers.
 */
const T1_FILE = 'app/approve-tx.ts';
const T1_APPROVERS: ReadonlyMap<string, string> = new Map([
  ['approveExitTx', 'app/exit-step.ts'],
  ['approveBuyTx', 'app/entry-step.ts'],
]);
const T1_WHOLE = `${T1_FILE} is taken whole by no file: it holds both approvers (P285; types are fine)`;
const t1Rule = (name: string): string => `${name} is taken from ${T1_FILE} only by ${T1_APPROVERS.get(name) ?? 'no file'}, by a static named import, and only called there (P285; types are fine)`;
function approverProblems(rel: string, source: ts.SourceFile): string[] {
  if (rel === T1_FILE) {
    return [];
  }
  const out: string[] = [];
  const isT1 = (spec: ts.Expression | undefined): boolean =>
    spec !== undefined &&
    ts.isStringLiteralLike(spec) &&
    spec.text.startsWith('.') &&
    path.relative(SRC, path.resolve(SRC, path.dirname(rel), spec.text)).split(path.sep).join('/').toLowerCase() === T1_FILE; // any case: Windows and macOS
  /** What an approver is called in this file, where this file may have it. */
  const local = new Map<string, string>();
  for (const s of source.statements) {
    if (ts.isImportDeclaration(s) && isT1(s.moduleSpecifier) && s.importClause !== undefined && !s.importClause.isTypeOnly) {
      const { name, namedBindings } = s.importClause;
      if (name !== undefined || (namedBindings !== undefined && ts.isNamespaceImport(namedBindings))) {
        out.push(`${rel}: ${T1_WHOLE}`);
      }
      for (const e of namedBindings !== undefined && ts.isNamedImports(namedBindings) ? namedBindings.elements : []) {
        const taken = (e.propertyName ?? e.name).text;
        if (taken === 'default' && !e.isTypeOnly) {
          out.push(`${rel}: ${T1_WHOLE}`);
        } else if (!e.isTypeOnly && T1_APPROVERS.has(taken)) {
          if (T1_APPROVERS.get(taken) === rel) {
            local.set(e.name.text, taken);
          } else {
            out.push(`${rel}: ${t1Rule(taken)}`);
          }
        }
      }
    } else if (ts.isExportDeclaration(s) && isT1(s.moduleSpecifier) && !s.isTypeOnly) {
      if (s.exportClause === undefined || ts.isNamespaceExport(s.exportClause)) {
        out.push(`${rel}: ${T1_WHOLE}`);
      } else {
        for (const e of s.exportClause.elements) {
          const taken = (e.propertyName ?? e.name).text;
          if (!e.isTypeOnly && (taken === 'default' || T1_APPROVERS.has(taken))) {
            out.push(`${rel}: ${taken === 'default' ? T1_WHOLE : t1Rule(taken)}`);
          }
        }
      }
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) {
      return; // named above, or erased
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && isT1(node.arguments[0])) {
      out.push(`${rel}: ${T1_WHOLE}`);
    } else if (ts.isIdentifier(node) && local.has(node.text) && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) {
      out.push(`${rel}: ${t1Rule(local.get(node.text) ?? '')}`); // handed on: an export, a variable, an argument
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/**
 * Who each writer of the audit chain may write as (review Q re-check, security R1): its every call
 * of appendAuditRow passes an actor whose type is one of these literals, or a union of them, never a
 * string. The database ties an action's prefix to its actor, so this decides which rows a file can
 * write at all: a wrapper in repo-audit.ts that took the actor as a value would hand the engine the
 * owner's rows. A file not listed writes as nobody.
 */
const AUDIT_ACTORS: Readonly<Record<string, readonly string[]>> = {
  'storage/repo-audit.ts': ['engine'],
  'storage/repo-owner.ts': ['owner-telegram', 'owner-server'],
  'storage/repo-server.ts': ['owner-server'],
  'storage/repo-telegram.ts': ['owner-telegram'],
  'storage/repo-pairing.ts': ['owner-server'],
};
/**
 * The one action a writer of the chain may write, where its file writes only that (step 8g part 2): the pairing
 * claim writes `owner:pair` and nothing else, the server's code `server:pair-code` and nothing else. Its every call of
 * appendAuditRow passes an action whose type is one of these literals. Files not listed check theirs against their
 * own list at run time (repo-audit.ts, repo-owner.ts, repo-server.ts).
 */
const AUDIT_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  'storage/repo-telegram.ts': ['owner:pair'],
  'storage/repo-pairing.ts': ['server:pair-code'],
};
/**
 * The owner's transactions (app/owner-tx.ts) take their actor as the second argument; who calls them fixes it (s.1.2;
 * review W2, security 1; step 8h): app/owner.ts, after the Telegram owner check, passes the literal 'owner-telegram' in
 * every call, cli/ (the server's terminal) the literal 'owner-server', and nothing else calls them. A literal written in
 * the call, not a variable of the literal's type, so no value can be handed through.
 */
const OWNER_TX_FILE = 'app/owner-tx.ts';
const OWNER_TX_FUNCTIONS: ReadonlySet<string> = new Set(['setTx', 'rollbackTx', 'cancelPendingTx', 'resumeTx']);
/**
 * A conflict clause in SQL text (reviews P; VERIFIED_FACTS, conflict clauses): OR REPLACE deletes the
 * row in the way, OR IGNORE drops a row that fails a CHECK without a word, and a column's ON CONFLICT
 * clause would do either for every later insert. ON CONFLICT (...) DO NOTHING or DO UPDATE is the way.
 */
const CONFLICT_CLAUSE = /\b(?:INSERT|UPDATE)\s+OR\s+(?:REPLACE|IGNORE|ROLLBACK|ABORT|FAIL)\b|\bREPLACE\s+INTO\b|\bON\s+CONFLICT\s+(?:REPLACE|IGNORE|ROLLBACK|ABORT|FAIL)\b/i;
/** Lower case: the check compares import targets in lower case, because Windows and macOS ignore case in file names. */
const CLOCK_FILES = new Set(['core/clock.ts', 'core/rng.ts']);
/**
 * The one file the clock rules leave out. core/rng.ts is held to the pure rules like the rest of
 * core/, with node:crypto allowed and randomBytes its only import from it: randomness has one audited
 * door, and the global crypto, Math.random and Date are refused there too (6d-1, STORAGE_DESIGN s.16.7.4).
 */
const CLOCK_EXEMPT = new Set(['core/clock.ts']);
const RNG_FILE = 'core/rng.ts';
const RNG_BUILTINS: readonly string[] = ['node:crypto'];
const RNG_CRYPTO = new Set(['randomBytes']);

/**
 * Single files outside the pure folders that any folder may import at runtime: config/caps.ts holds
 * only the hard limits, and the risk code clamps every configured cap against them. Such a file is
 * held to the pure rules, and it imports and re-exports nothing at runtime (its list is the only
 * Node built-ins it may use), so it cannot hand its importers anything from its own folder's edges
 * (REVIEWS.md L, security finding 1). Keys are lower case; the exception is granted only to an
 * import that names the file in its exact case, and no two source files may differ only in case.
 */
const PURE_FILES: Readonly<Record<string, readonly string[]>> = {
  'config/caps.ts': [],
};

/** Pure folders and the only Node built-ins each may import (core/clock.ts and core/rng.ts excepted). */
const PURE: Readonly<Record<string, readonly string[]>> = {
  core: [],
  venues: ['node:crypto'], // Phase 3 (A1): PDAs and ProgramData addresses are sha256 (PURE_CRYPTO: createHash only)
  portfolio: [],
  strategies: [],
  exits: [],
  risk: ['node:crypto'], // HMAC approval tokens and plan hashes (CRYPTO_ALLOWED only)
  chain: [], // step 7: timers, clocks and the transports are handed in; only NETWORK_FILES name their globals
  execution: ['node:crypto'], // step 8c: the paper landing roll's HMAC (PURE_CRYPTO: createHmac only)
  // step 8g (ENGINE_DESIGN s.1.2): the decoder and the owner check are pure; the pairing code's sha256 and its
  // constant-time compare (PURE_CRYPTO); the transport is handed its timers, as chain/'s is
  telegram: ['node:crypto'],
  // Phase 3 (PHASE3_DESIGN s.10, A1): FOMO's rules, the notes' readers and the safety checks are pure; the clients,
  // clocks, tags and storage are handed in by app/. venues/ derives PDAs with sha256 (PURE_CRYPTO: createHash only)
  fomo: [],
  ingest: [],
  safety: [],
};
/**
 * Pure folders that may import even less of node:crypto than CRYPTO_ALLOWED (step 8c, ENGINE_DESIGN s.1.2): the
 * paper model keys its landing roll with createHmac and needs nothing else.
 */
const PURE_CRYPTO: Readonly<Record<string, ReadonlySet<string>>> = {
  execution: new Set(['createHmac']),
  telegram: new Set(['createHash', 'timingSafeEqual']),
  venues: new Set(['createHash']),
};
/**
 * Single files that may import even less of node:crypto than CRYPTO_ALLOWED (step 3g-2, PHASE3_DESIGN s.20.1 and
 * s.20.19): the per-boot tagger keys its tags with createHmac and needs nothing else. Keys are lower case (a look-alike
 * name in another case is held to the same list).
 */
const FILE_CRYPTO: Readonly<Record<string, ReadonlySet<string>>> = {
  'app/tags.ts': new Set(['createHmac']),
};
/**
 * The only files that reach the network (step 7, CHAIN_DESIGN s.10 rules 1 and 2), each with the only
 * globals beyond plain ECMAScript it may name: the fetch transport and the WebSocket factory. Every other
 * file is handed a transport. Telegram and the Anthropic client add their own named file in their step.
 * Keys are exact (a look-alike name is another file on Linux).
 */
const NETWORK_FILES: Readonly<Record<string, ReadonlySet<string>>> = {
  'chain/http.ts': new Set(['fetch', 'AbortSignal', 'URL', 'Headers']),
  'chain/ws-socket.ts': new Set(['WebSocket', 'URL']),
  // step 8g (ENGINE_DESIGN s.1.2): the Bot API's one door; it builds its URL as text, so not even URL or Headers
  'telegram/transport.ts': new Set(['fetch', 'AbortSignal']),
  // step 3k-14 (PHASE3_DESIGN s.24.37, P304): makes the connections those three go over; it opens nothing itself
  'core/connections.ts': new Set(['AbortController', 'Headers']),
};
/**
 * The three statements of core/connections.ts that no rule here would allow, by their exact text (step 3k-14, P304): the one read
 * of the global object, the one `constructor`, and what is built from it (every option by its name, so none can join them
 * unseen, one that loosens TLS among them; a signal is all that comes from outside). In that file only, as a whole statement only, and nothing near them.
 */
const CONNECTIONS_STATEMENTS: ReadonlySet<string> = new Set([
  "const made: unknown = Reflect.get(globalThis, Symbol.for('undici.globalDispatcher.2'));",
  'const kind: unknown = made.constructor;',
  "const one: unknown = typeof kind === 'function' ? Reflect.construct(kind, [signal === undefined ? { allowH2: false } : { allowH2: false, connect: { signal } }]) : null;",
]);
/** Globals that open a connection: named, in every folder, only by the network file allowed it. */
const NETWORK_GLOBALS = new Set(['fetch', 'WebSocket', 'WebSocketStream', 'EventSource', 'XMLHttpRequest']);
/** Modules that open connections, run code elsewhere or watch the network, with or without "node:". */
const NETWORK_MODULES = new Set(['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'diagnostics_channel', 'worker_threads', 'child_process', 'vm', 'inspector', 'undici']);
/** chain/ names no method that sends or asks for funds, in any case (step 7, CHAIN_DESIGN s.10 rule 4). */
const SENDING_METHODS = new Set(['sendtransaction', 'sendrawtransaction', 'requestairdrop']);
const DOOR = 'reaches the network: only chain/http.ts, chain/ws-socket.ts and telegram/transport.ts do (step 7, CHAIN_DESIGN s.10; step 8g)';
/**
 * Globals that make code from text (review AK, security 1): named in no folder, as a value or as a member of the
 * global object. Their other doors (`x.constructor`, the vm module, a non-literal dynamic import) have their own
 * rules; core/runtime-check.ts requires --disallow-code-generation-from-strings at the start, the lock behind
 * this tripwire (a computed or concatenated key could still reach Function without naming it).
 */
const CODEGEN_GLOBALS = new Set(['eval', 'Function']);
const CODEGEN = 'makes code from text: no eval, Function or new Function anywhere in src/ (review AK, security 1; the start refuses without --disallow-code-generation-from-strings)';
/**
 * The doors to code from text that --disallow-code-generation-from-strings does not close (AK re-check, security 2):
 * node:module (Module#_compile, register, registerHooks returning any source), node:repl (start runs what it reads),
 * node:vm, and the contextify binding (process.binding, process._linkedBinding); and the doors that run code elsewhere
 * (R1 security 2): node:cluster, node:worker_threads (a Worker runs any file or, with eval, any text), node:child_process,
 * node:inspector (Runtime.evaluate), process.execve (replaces the process with another program) and process.dlopen
 * (loads native code). Imported in no folder at runtime, the network files included, and the members never named. So that process.binding is seen by name, process is reached only
 * through a named member (never aliased, destructured, spread or handed on) and node:process is imported only as
 * `process`. Limits, written: a computed or concatenated key, and a value that already holds process from a caller.
 */
const CODEGEN_MODULES = new Set(['module', 'repl', 'vm', 'cluster', 'worker_threads', 'child_process', 'inspector']);
/** Members of process that compile text, run another program or load native code: never named (R1 security 2). */
const PROCESS_CODEGEN_MEMBERS: ReadonlySet<string> = new Set(['binding', '_linkedBinding', 'execve', 'dlopen']);
/**
 * Members of process that open a debugger (_debugProcess and _debugEnd, of this process or any other; kill and _kill
 * with SIGUSR1 do the same to a process started without --disable-sigusr1), write a report that holds the
 * environment, or load an env file after the start check (R1 re-check, security 1): never named.
 */
const PROCESS_DOOR_MEMBERS: ReadonlySet<string> = new Set(['_debugProcess', '_debugEnd', 'kill', '_kill', 'report', 'loadEnvFile']);
const PROCESS_DOOR =
  'opens a debugger, signals a process, writes a report with the environment or loads an env file: no process._debugProcess, _debugEnd, kill, _kill, report or loadEnvFile (R1 re-check, security 1)';
/**
 * The Node built-ins any file may import at runtime (R1 re-check, security 1): an allowlist, not a denylist, so a
 * module Node adds or one nobody thought of (node:ffi loads native code, node:test runs a file in this process,
 * node:v8 writes a heap snapshot) is refused until reviewed. Pure folders allow less (PURE); node:sqlite is
 * storage/sqlite.ts's alone. No exception: the network files use the fetch and WebSocket globals and import no Node
 * module, and core/clock.ts imports none either; a file that needs one more is a reviewed change to this list.
 * Types are erased: a type from any built-in is fine. Without `node:` a built-in is a package, and none is approved.
 */
const NODE_BUILTINS: ReadonlySet<string> = new Set(['crypto', 'fs', 'path', 'process', 'sqlite', 'util']);
const NODE_BUILTIN_RULE = 'Node built-ins come only from the allowlist: node:crypto, fs, path, process, sqlite and util (R1 re-check, security 1)';
const CODEGEN_DOOR = 'makes code from text or runs it elsewhere: node:module, node:repl, node:vm, node:cluster, node:worker_threads, node:child_process and node:inspector in no folder, and no process.binding, _linkedBinding, execve or dlopen (AK re-check, security 2; R1 security 2: the code-generation flag does not stop these)';
const PROCESS_IMPORT = 'node:process is imported only as `process` (a default or namespace import of that name), never binding, _linkedBinding, execve, dlopen, _debugProcess, _debugEnd, kill, _kill, report or loadEnvFile by name, never re-exported or imported dynamically (AK re-check, security 2; R1 security 2; R1 re-check, security 1)';
const BARE_PROCESS = 'a bare process (aliased, destructured, spread or handed on) reaches process.binding unseen: name its member (AK re-check, security 2)';
const GLOBAL_OBJECT = 'the global object is never named: through it any global can be replaced, the WeakSet behind the runtime brand among them (review of step 3j, security 2)';
const OWN_GLOBAL = 'the global object through its own member (globalThis.globalThis, global.global, globalThis.global) reaches every global past the named-member rules: name the member of globalThis or global directly (AK re-check, security 1)';
/**
 * C28 (PHASE3_DESIGN s.10, A2): a log line's text is read in one place. chain/decode.ts hands log lines out as
 * UntrustedText; only ingest/logs.ts imports untrustedText, by name and under that name, and it only calls it. No file
 * names it otherwise or re-exports chain/decode.ts whole, and nothing imports chain/decode.ts as a namespace, a default
 * or dynamically, chain/ included (each would hand the reader on unseen; R1 security 3). Types are fine everywhere.
 */
const DECODE_FILE = 'chain/decode.ts';
const LOG_READER = 'ingest/logs.ts';
const LOG_TEXT_RULE =
  'untrustedText is imported only by ingest/logs.ts, by name, and only called there; chain/decode.ts names it only in its declaration and reads its texts (TEXTS) only there, is never re-exported whole, nor imported anywhere (chain/ included) as a namespace, a default or dynamically (C28; PHASE3_DESIGN s.10, A2; R1 security 3; R1 re-check, security 2)';
/** Globals that reach the outside world, the clock or code generation: never named in pure code. */
const AMBIENT = new Set([
  'process', 'globalThis', 'global', 'fetch', 'crypto', 'performance', 'WebSocket', 'XMLHttpRequest',
  'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'eval', 'Function', 'Temporal',
  'navigator', 'console', 'Reflect',
]);
/** The only globals pure code may name (Math and Date still pass the clock rule). */
const ES_GLOBALS = new Set([
  'Object', 'Array', 'Number', 'BigInt', 'String', 'Boolean', 'Symbol', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'Promise', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'AggregateError', 'JSON', 'Math', 'Date',
  'RegExp', 'Intl', 'ArrayBuffer', 'DataView', 'Uint8Array', 'Int8Array', 'Uint8ClampedArray', 'Uint16Array',
  'Int16Array', 'Uint32Array', 'Int32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'TextEncoder', 'TextDecoder', 'isFinite', 'isNaN', 'parseInt', 'parseFloat', 'encodeURIComponent',
  'decodeURIComponent', 'undefined', 'NaN', 'Infinity',
]);
/** The node:crypto functions any file but core/rng.ts may import: hashing, MACs, comparison. */
const CRYPTO_ALLOWED = new Set(['createHash', 'createHmac', 'timingSafeEqual']);
/** Clock globals that must not be reached as properties of the global object either. */
const CLOCK_GLOBALS = new Set(['Date', 'Math', 'performance', 'Temporal', 'crypto']);

/** True when the identifier is only a property name (`a.process`, `{ fetch: 1 }`), not the global. */
function isPropertyName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    ((ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent)) &&
      parent.name === node)
  );
}

/** `Date` in `at: Date` or `typeof Date` is only a type. */
function isTypePosition(node: ts.Identifier): boolean {
  return ts.isTypeReferenceNode(node.parent) || ts.isTypeQueryNode(node.parent);
}

/** Inside a type (annotation, alias, interface, `implements`): erased, never run. */
function inTypeContext(node: ts.Node): boolean {
  for (let p = node.parent; p !== undefined; p = p.parent) {
    if (ts.isExpressionWithTypeArguments(p)) {
      continue; // `extends X` runs, `implements X` does not: the heritage clause above decides
    }
    if (ts.isTypeNode(p)) {
      return true;
    }
    if (ts.isHeritageClause(p)) {
      return p.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(p.parent);
    }
    if (ts.isStatement(p) || ts.isSourceFile(p)) {
      return ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p);
    }
  }
  return false;
}

/** The identifier names something this file declares (a variable, parameter, import, label...). */
function isDeclarationName(node: ts.Identifier): boolean {
  const p = node.parent;
  const named =
    ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) ||
    ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) ||
    ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isInterfaceDeclaration(p) ||
    ts.isTypeAliasDeclaration(p) || ts.isTypeParameterDeclaration(p) || ts.isEnumDeclaration(p) || ts.isEnumMember(p) ||
    ts.isModuleDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) || ts.isPropertyAssignment(p);
  return (
    (named && p.name === node) ||
    (ts.isBindingElement(p) && (p.name === node || p.propertyName === node)) ||
    ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p) ||
    ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)
  );
}

/** The member `a.b` or `a['b']` names, or null for a computed one. */
function memberName(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | null {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text;
  }
  return ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null;
}

/**
 * globalThis or global by its name (AK re-check, security 1). Through its own member (`globalThis.globalThis`) or in
 * parentheses it is flagged where it appears (the own-member and bare-global rules), so a chain needs no walk here.
 */
function isGlobalObject(e: ts.Expression): boolean {
  return ts.isIdentifier(e) && (e.text === 'globalThis' || e.text === 'global');
}

/** A value that is process: the name (the global, or the import named so), or the member `process` of the global object. */
function isProcessValue(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) {
    return node.text === 'process' && !isPropertyName(node) && !isDeclarationName(node) && !inTypeContext(node);
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return memberName(node) === 'process' && isGlobalObject(node.expression) && !inTypeContext(node);
  }
  return false;
}

/** The object or array literal is (part of) the left side of a destructuring assignment, not a value. */
function inAssignmentPattern(literal: ts.Node): boolean {
  let n = literal;
  for (let p = n.parent; p !== undefined; n = p, p = p.parent) {
    if (ts.isParenthesizedExpression(p) || ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || (ts.isPropertyAssignment(p) && p.initializer === n)) {
      continue;
    }
    if (ts.isBinaryExpression(p)) {
      return p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === n;
    }
    return (ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === n;
  }
  return false;
}

/** Inside a `declare ...` statement or block: a promise about the outside, not a binding. */
function isAmbient(node: ts.Node): boolean {
  for (let a: ts.Node | undefined = node; a !== undefined; a = a.parent) {
    if (ts.canHaveModifiers(a) && (ts.getModifiers(a) ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
      return true;
    }
  }
  return false;
}

/**
 * The identifier is a value this file really binds at runtime: a variable, parameter, function,
 * class, enum or value import. Object keys, members, labels, the source side of an import alias,
 * type-only imports and `declare` lines bind nothing, so they cannot excuse a global of that name.
 */
function isRuntimeBinding(node: ts.Identifier): boolean {
  const p = node.parent;
  if (isAmbient(p) || inTypeContext(node)) {
    return false;
  }
  if (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) {
    return p.name === node;
  }
  if (
    ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) ||
    ts.isClassExpression(p) || ts.isEnumDeclaration(p)
  ) {
    return p.name === node;
  }
  if (ts.isImportClause(p)) {
    return p.name === node && !p.isTypeOnly;
  }
  if (ts.isNamespaceImport(p)) {
    return !p.parent.isTypeOnly;
  }
  if (ts.isImportSpecifier(p)) {
    return p.name === node && !p.isTypeOnly && !p.parent.parent.isTypeOnly;
  }
  return false;
}

/** Every runtime binding of the file (scope-insensitive: a real local can only shadow, never add I/O). */
function declaredNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const walk = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && isRuntimeBinding(node)) {
      names.add(node.text);
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return names;
}

/** No arguments, only `undefined` or `void x`, or a spread: formats "now". */
function formatsNow(args: ts.NodeArray<ts.Expression>): boolean {
  const empty = (a: ts.Expression): boolean => (ts.isIdentifier(a) && a.text === 'undefined') || ts.isVoidExpression(a);
  return args.every(empty) || args.some((a) => ts.isSpreadElement(a));
}

const FORMATTERS = new Set(['format', 'formatToParts']);
/** Host objects whose members can reach the clock, randomness or code generation. */
const HOST_OBJECTS = new Set(['process', 'globalThis', 'global']);
/** Members of those objects that read a clock (process.hrtime and process.uptime) or are clock globals. */
const HOST_CLOCK_MEMBERS = new Set(['hrtime', 'uptime', ...CLOCK_GLOBALS]);

/** Why this use of Date, Math, Temporal or performance can read the clock or randomness, or null. */
function clockProblem(node: ts.Identifier): string | null {
  const parent = node.parent;
  const member = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.name.text : null;
  switch (node.text) {
    case 'Date': {
      const args = ts.isNewExpression(parent) && parent.expression === node ? parent.arguments : undefined;
      if (args !== undefined && args.length > 0 && !args.some((a) => ts.isSpreadElement(a))) {
        return null; // new Date(x): a fixed instant
      }
      return member === 'UTC' || member === 'parse' ? null : 'Date may only be new Date(x), Date.UTC or Date.parse';
    }
    case 'Math':
      return member !== null && member !== 'random' ? null : 'Math may only be Math.<member>, never random';
    case 'Temporal':
      return member !== null && member !== 'Now' ? null : 'Temporal may only be Temporal.<type>, never Now';
    case 'performance':
      return 'performance reads the clock';
    default:
      return null;
  }
}

/** A15 (step 3g-5): no tag is ever written, so no row type can be made from a file whose types hold one. */
const A15_RULE = 'storage/ never names core/tags.ts, fomo/ or ingest/, types included: a row type that holds a tag cannot be written down (PHASE3_DESIGN s.20.1, A15)';

/** A16 (step 3h-5): what reads the chain is made once, where the one budget is. */
const CHAIN_MAKERS: ReadonlySet<string> = new Set(['createReadClient', 'createStreamClient', 'createStreamGroup', 'createBudgetGovernor']);
const CHAIN_MAKER_FILE = 'app/data-plane.ts';
const A16_RULE = 'outside chain/ only app/data-plane.ts names it, in a plain import and in calls: one client and one budget per provider, one group of streams per process (PHASE3_DESIGN s.21.12, s.24.32 and s.24.39, A16)';

export function checkSource(rel: string, text: string): string[] {
  const problems: string[] = [];
  const folder = rel.split('/')[0] ?? '';
  const allowed = ALLOWED[folder];
  if (allowed === undefined) {
    return [`${rel}: unknown top-level folder "${folder}"`];
  }
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  // a directive that switches the type check off for a line or a file hides it from the typed rules too
  if (/@ts-(?:ignore|expect-error|nocheck)\b/.test(text)) {
    problems.push(`${rel}: no @ts-ignore, @ts-expect-error or @ts-nocheck`);
  }
  // A pure file is found whatever the case of its name (a look-alike `Caps.ts` is held to the same rules).
  const pureFile = Object.hasOwn(PURE_FILES, rel.toLowerCase()) ? PURE_FILES[rel.toLowerCase()] : undefined;
  const pure = CLOCK_EXEMPT.has(rel) ? undefined : rel === RNG_FILE ? RNG_BUILTINS : (pureFile ?? PURE[folder]);
  const declared = pure === undefined ? new Set<string>() : declaredNames(source);
  /** The globals this file alone may name, beyond plain ECMAScript (a network file), or none. */
  const networkGlobals = Object.hasOwn(NETWORK_FILES, rel) ? NETWORK_FILES[rel] : undefined;
  const mayName = (name: string): boolean => networkGlobals?.has(name) ?? false;

  const checkSpecifier = (spec: string, typeOnly: boolean, reexport = false, dynamic = false): void => {
    const onlyImports = Object.hasOwn(RUNTIME_IMPORTS_ONLY, rel.toLowerCase()) ? RUNTIME_IMPORTS_ONLY[rel.toLowerCase()] : undefined;
    if (onlyImports !== undefined && !typeOnly) {
      const named = spec.startsWith('.') ? path.relative(SRC, path.resolve(SRC, path.dirname(rel), spec)).split(path.sep).join('/').toLowerCase() : spec;
      if (!onlyImports.files.includes(named)) {
        const list = onlyImports.files.length === 0 ? 'types, nothing' : onlyImports.files.join(', ');
        problems.push(`${rel}: may import at runtime only ${list} ("${spec}"): ${onlyImports.why}`);
      }
    }
    // AK re-check, security 2: modules that compile text (the flag does not stop them), in every folder, the network
    // files included; types are erased
    const codegenModule = (spec.startsWith('node:') ? spec.slice('node:'.length) : spec).split('/')[0] ?? '';
    if (!typeOnly && CODEGEN_MODULES.has(codegenModule)) {
      problems.push(`${rel}: ${spec} ${CODEGEN_DOOR}`);
    } else if (!typeOnly && spec.startsWith('node:')) {
      // R1 re-check, security 1: every other built-in from the allowlist, in every folder, the network files included
      if (!NODE_BUILTINS.has(codegenModule)) {
        problems.push(`${rel}: ${spec}: ${NODE_BUILTIN_RULE}`);
      }
    }
    // node:process only as `process`, so process.binding is seen by name: never re-exported or imported dynamically
    if ((spec === 'node:process' || spec === 'process') && (reexport || dynamic) && !typeOnly) {
      problems.push(`${rel}: ${PROCESS_IMPORT}`);
    }
    if ((spec === 'node:sqlite' || spec === 'sqlite') && (rel !== SQLITE_FILE || reexport)) {
      problems.push(`${rel}: only storage/sqlite.ts may import node:sqlite, types included, and it hands none of it on (everything else uses its checked wrapper)`);
    }
    // step 7 rule 2: no module that opens a connection, in any folder, but a network file (types are erased)
    const moduleName = (spec.startsWith('node:') ? spec.slice('node:'.length) : spec).split('/')[0] ?? '';
    if (!typeOnly && NETWORK_MODULES.has(moduleName) && networkGlobals === undefined) {
      problems.push(`${rel}: ${spec} ${DOOR}`);
    }
    // step 7 rule 4: no signing in chain/, so not even a type of node:crypto
    if (folder === 'chain' && (spec === 'node:crypto' || spec === 'crypto')) {
      problems.push(`${rel}: chain/ never imports node:crypto, types included (nothing in chain/ signs)`);
    }
    if (pureFile !== undefined && !typeOnly && !spec.startsWith('node:')) {
      problems.push(`${rel}: a pure file outside the pure folders imports and re-exports nothing at runtime ("${spec}")`);
      return;
    }
    if (spec.startsWith('node:')) {
      if (pure !== undefined && !typeOnly && !pure.includes(spec)) {
        problems.push(`${rel}: ${spec} is not allowed in ${folder}/ (pure code)`);
      }
      if (spec === 'node:perf_hooks' && !typeOnly && !CLOCK_EXEMPT.has(rel)) {
        problems.push(`${rel}: node:perf_hooks reads the clock outside core/clock.ts`);
      }
      return;
    }
    if (spec.startsWith('.')) {
      // A plain path to a .ts file and nothing else: a query or a fragment ('./approval.ts?x=.ts') loads
      // the same file as a second module and would slip past every rule that compares the target
      // (REVIEWS.md N, security), and so would a space, an escape or a backslash.
      if (!RELATIVE_SPEC.test(spec)) {
        problems.push(`${rel}: relative import "${spec}" must name the .ts file as a plain path (no query, fragment or escape)`);
        return;
      }
      const target = path.relative(SRC, path.resolve(SRC, path.dirname(rel), spec)).split(path.sep).join('/');
      if (target.startsWith('..')) {
        problems.push(`${rel}: import "${spec}" leaves src/`);
        return;
      }
      // A2: the log reader's module as a whole value, in any folder (R1 security 3: chain/ could hand it on too)
      if (dynamic && target.toLowerCase() === DECODE_FILE) {
        problems.push(`${rel}: chain/decode.ts imported dynamically: ${LOG_TEXT_RULE}`);
      }
      if (pure !== undefined && !typeOnly && CLOCK_FILES.has(target.toLowerCase())) {
        problems.push(`${rel}: pure code may import ${target} only as types (time and randomness are passed in)`);
      }
      // The token module's only runtime value is the factory: it reaches the authority files and nothing
      // else, whatever the form (named, namespace, re-export, dynamic). Types are fine everywhere.
      if (!typeOnly && target.toLowerCase() === 'risk/approval.ts' && !AUTHORITY_FILES.has(rel)) {
        problems.push(`${rel}: only app/authority.ts may import risk/approval.ts at runtime (types are fine)`);
      }
      const targetFolder = target.split('/')[0] ?? '';
      // A13 (PHASE3_DESIGN s.18.10, P58; s.19.12, P73): safety/ reaches ingest/ at run time only by SAFETY_INGEST's
      // edges, and only by a static import (never re-exported or loaded whole: stricter than the text); the named-only
      // rule of the second edge is checked at the import declaration below
      if (!typeOnly && folder === 'safety' && targetFolder.toLowerCase() === 'ingest' && (!SAFETY_INGEST.some((e) => e.from === rel && e.to === target) || reexport || dynamic)) {
        problems.push(`${rel}: ${SAFETY_INGEST_RULE} ("${spec}")`);
      }
      const onlyFrom = RUNTIME_ONLY_FROM[targetFolder.toLowerCase()];
      if (onlyFrom !== undefined && !typeOnly && !onlyFrom.includes(folder.toLowerCase())) {
        problems.push(`${rel}: ${target} may be imported at runtime only from ${onlyFrom.join(' and ')} (types are fine)`);
      }
      // A re-export hands the values on to whoever imports this file: only the folder itself may do that.
      if (onlyFrom !== undefined && !typeOnly && reexport && folder.toLowerCase() !== targetFolder.toLowerCase()) {
        problems.push(`${rel}: ${target} may not be re-exported outside ${targetFolder}/ (types are fine)`);
      }
      // P287 (PHASE3_DESIGN s.24.28): a program of the owner's is run, never imported. Only the exact name of the shared
      // file is free: a look-alike in another case is another file on Linux
      if (!typeOnly && targetFolder.toLowerCase() === 'cli' && target !== 'cli/terminal.ts') {
        problems.push(`${rel}: ${target} ${PROGRAM_RULE}`);
      }
      // a dynamic import hands the whole module on as a value, past the rule that its functions are only called
      const restricted = RESTRICTED_FILES[target.toLowerCase()];
      if (restricted !== undefined && !typeOnly && (reexport || dynamic || !restricted.allows(rel))) {
        problems.push(`${rel}: ${target} may be imported at runtime only by ${restricted.who}, with a static import, and re-exported by none (types are fine)`);
      }
      // A pure file only under its exact name: a look-alike in another case is another file on Linux.
      if (typeOnly || targetFolder === folder || allowed.includes('*') || allowed.includes(targetFolder) || Object.hasOwn(PURE_FILES, target)) {
        return;
      }
      problems.push(`${rel}: ${folder}/ may not import ${targetFolder}/ ("${spec}")`);
      return;
    }
    const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : (spec.split('/')[0] ?? spec);
    if (typeOnly || (PACKAGES[folder] ?? []).includes(pkg)) {
      return;
    }
    problems.push(`${rel}: package "${pkg}" is not approved for ${folder}/ (or a Node built-in without "node:")`);
  };

  const isCrypto = (spec: ts.Expression | undefined): boolean =>
    spec !== undefined && ts.isStringLiteral(spec) && (spec.text === 'node:crypto' || spec.text === 'crypto');
  // C2 (review L): the reserve's per-position exit budget is what the reserve HOLDS, never an allowance
  // to spend, so only risk/ may import it; app/caps.ts has its own failed-fee budget (6d-2)
  const isReserve = (spec: string): boolean =>
    folder !== 'risk' && spec.startsWith('.') && path.relative(SRC, path.resolve(SRC, path.dirname(rel), spec)).split(path.sep).join('/').toLowerCase() === 'risk/reserve.ts';
  const BUDGET_RULE = 'positionExitBudget stays inside risk/ (C2): the reserve holds it, nothing spends it';
  /** A relative specifier's file under src/, in lower case (Windows and macOS ignore case), or null for anything else. */
  const fileOf = (spec: string): string | null =>
    spec.startsWith('.') ? path.relative(SRC, path.resolve(SRC, path.dirname(rel), spec)).split(path.sep).join('/').toLowerCase() : null;
  /** The only values this file may take from the file a specifier names (NAMED_IMPORTS_ONLY), or null for any. */
  const namedOnly = (spec: string): readonly string[] | null => {
    const targets = Object.hasOwn(NAMED_IMPORTS_ONLY, rel.toLowerCase()) ? NAMED_IMPORTS_ONLY[rel.toLowerCase()] : undefined;
    const file = fileOf(spec);
    return targets !== undefined && file !== null && Object.hasOwn(targets, file) ? (targets[file] ?? null) : null;
  };
  /** A15 (PHASE3_DESIGN s.20.1): does storage/ name a file whose types hold tags? In any form, types included. */
  const namesTags = (named: ts.Node | undefined): boolean => {
    const file = folder === 'storage' && named !== undefined && ts.isStringLiteralLike(named) ? fileOf(named.text) : null;
    return file !== null && (file === 'core/tags.ts' || file.startsWith('fomo/') || file.startsWith('ingest/'));
  };
  const namedOnlyProblem = (spec: string, names: readonly string[]): string =>
    `${rel}: takes only ${names.join(', ')} from ${fileOf(spec) ?? spec}, by a static named import, and hands none of it on (s.20.1, A12; types are fine)`;

  const visit = (node: ts.Node): void => {
    // step 3k-14: the exact statements of the file that makes the connections; every other line of it is held to every rule
    if (rel === 'core/connections.ts' && ts.isVariableStatement(node) && CONNECTIONS_STATEMENTS.has(node.getText(source))) {
      return;
    }
    // every form that names a module: import, export ... from, import() as a call and import('...') as a type
    const moduleNamed = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
    if (namesTags(moduleNamed)) {
      problems.push(`${rel}: ${A15_RULE}`);
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      checkSpecifier(node.moduleSpecifier.text, clause?.isTypeOnly === true);
      // A13's named edge (s.19.12, P73): safety/probe.ts takes parseLogs by name from ingest/logs.ts and nothing else
      // at run time: no default, no namespace, no bare import, no other value (types are fine)
      const edgeFile = fileOf(node.moduleSpecifier.text);
      const namedEdge = SAFETY_INGEST.find((e) => e.names !== null && e.from === rel && edgeFile === e.to);
      const edgeNames = namedEdge?.names ?? null;
      if (edgeNames !== null && clause?.isTypeOnly !== true) {
        const bindings = clause?.namedBindings;
        const values = bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text) : [];
        if (clause === undefined || clause.name !== undefined || bindings === undefined || ts.isNamespaceImport(bindings) || values.length === 0 || values.some((v) => !edgeNames.includes(v))) {
          problems.push(`${rel}: ${SAFETY_INGEST_RULE} (by a named import of ${edgeNames.join(', ')} only)`);
        }
      }
      // A12's named entries (s.20.1): the same test for a file that may take only some values of an allowed file
      const only = namedOnly(node.moduleSpecifier.text);
      if (only !== null && clause?.isTypeOnly !== true) {
        const bindings = clause?.namedBindings;
        const values = bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text) : [];
        if (clause?.name !== undefined || values.length === 0 || values.some((v) => !only.includes(v))) {
          problems.push(namedOnlyProblem(node.moduleSpecifier.text, only)); // no value at all: a namespace, a bare import, or inline types only
        }
      }
      // A2 (C28): untrustedText by name into ingest/logs.ts only; the module never as a whole value (R1 security 3)
      if (clause !== undefined && !clause.isTypeOnly && fileOf(node.moduleSpecifier.text) === DECODE_FILE) {
        const named = clause.namedBindings;
        if (clause.name !== undefined || (named !== undefined && ts.isNamespaceImport(named))) {
          problems.push(`${rel}: chain/decode.ts imported as a namespace or a default: ${LOG_TEXT_RULE}`);
        }
        if (named !== undefined && ts.isNamedImports(named)) {
          for (const e of named.elements) {
            if (!e.isTypeOnly && (e.propertyName ?? e.name).text === 'untrustedText' && (rel !== LOG_READER || e.propertyName !== undefined)) {
              problems.push(`${rel}: untrustedText imported here: ${LOG_TEXT_RULE}`);
            }
          }
        }
      }
      // AK re-check, security 2: node:process only as `process`, never binding, _linkedBinding, execve or dlopen by name
      const spec = node.moduleSpecifier.text;
      if ((spec === 'node:process' || spec === 'process') && clause !== undefined && !clause.isTypeOnly) {
        const named = clause.namedBindings;
        const renamed =
          (clause.name !== undefined && clause.name.text !== 'process') ||
          (named !== undefined && ts.isNamespaceImport(named) && named.name.text !== 'process') ||
          (named !== undefined && ts.isNamedImports(named) && named.elements.some((e) => !e.isTypeOnly && (PROCESS_CODEGEN_MEMBERS.has((e.propertyName ?? e.name).text) || PROCESS_DOOR_MEMBERS.has((e.propertyName ?? e.name).text))));
        if (renamed) {
          problems.push(`${rel}: ${PROCESS_IMPORT}`);
        }
      }
      if (clause !== undefined && !clause.isTypeOnly && isReserve(node.moduleSpecifier.text)) {
        const named = clause.namedBindings;
        if (clause.name !== undefined || (named !== undefined && ts.isNamespaceImport(named))) {
          problems.push(`${rel}: import risk/reserve.ts by name outside risk/: ${BUDGET_RULE}`);
        } else if (named !== undefined && ts.isNamedImports(named) && named.elements.some((e) => !e.isTypeOnly && (e.propertyName ?? e.name).text === 'positionExitBudget')) {
          problems.push(`${rel}: ${BUDGET_RULE}`);
        }
      }
      if (isCrypto(node.moduleSpecifier) && clause !== undefined && !clause.isTypeOnly) {
        const bindings = clause.namedBindings;
        if (clause.name !== undefined || (bindings !== undefined && ts.isNamespaceImport(bindings))) {
          problems.push(`${rel}: import named functions from node:crypto (no default or namespace import)`);
        } else if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            const imported = (element.propertyName ?? element.name).text;
            if (rel === RNG_FILE ? !RNG_CRYPTO.has(imported) : !element.isTypeOnly && !CRYPTO_ALLOWED.has(imported)) {
              problems.push(rel === RNG_FILE ? `${rel}: core/rng.ts imports randomBytes only from node:crypto (not ${imported})` : `${rel}: ${imported} from node:crypto is not allowed outside core/rng.ts`);
            } else if (!element.isTypeOnly && Object.hasOwn(PURE_CRYPTO, folder) && PURE_CRYPTO[folder]?.has(imported) !== true) {
              problems.push(`${rel}: ${folder}/ imports only ${[...(PURE_CRYPTO[folder] ?? [])].join(', ')} from node:crypto (not ${imported})`);
            } else if (!element.isTypeOnly && Object.hasOwn(FILE_CRYPTO, rel.toLowerCase()) && FILE_CRYPTO[rel.toLowerCase()]?.has(imported) !== true) {
              problems.push(`${rel}: ${rel.toLowerCase()} imports only ${[...(FILE_CRYPTO[rel.toLowerCase()] ?? [])].join(', ')} from node:crypto (not ${imported})`);
            }
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node.moduleSpecifier.text, node.isTypeOnly, true);
      if (isCrypto(node.moduleSpecifier) && !node.isTypeOnly) {
        problems.push(`${rel}: node:crypto may not be re-exported`);
      }
      const only = namedOnly(node.moduleSpecifier.text);
      if (only !== null && !node.isTypeOnly) {
        problems.push(namedOnlyProblem(node.moduleSpecifier.text, only));
      }
      // A2: `export *` and `export * as ns` hand untrustedText on with the rest
      if (!node.isTypeOnly && fileOf(node.moduleSpecifier.text) === DECODE_FILE && (node.exportClause === undefined || ts.isNamespaceExport(node.exportClause))) {
        problems.push(`${rel}: chain/decode.ts re-exported whole: ${LOG_TEXT_RULE}`);
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      problems.push(`${rel}: "import x = require()" is not allowed`);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (pure !== undefined) {
          problems.push(`${rel}: no dynamic import in ${folder}/ (pure code)`);
        }
        if (arg !== undefined && ts.isStringLiteral(arg)) {
          checkSpecifier(arg.text, false, false, true);
          if (isCrypto(arg)) {
            problems.push(`${rel}: node:crypto may not be imported dynamically`);
          }
          const only = namedOnly(arg.text);
          if (only !== null) {
            problems.push(namedOnlyProblem(arg.text, only));
          }
          if (isReserve(arg.text)) {
            problems.push(`${rel}: risk/reserve.ts is not imported dynamically outside risk/: ${BUDGET_RULE}`);
          }
        } else {
          problems.push(`${rel}: dynamic import with a non-literal specifier`);
        }
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        problems.push(`${rel}: require() is not allowed`);
      }
    } else if (ts.isIdentifier(node) && node.text === 'createRequire') {
      problems.push(`${rel}: createRequire is not allowed`);
    }
    if (!CLOCK_EXEMPT.has(rel)) {
      // Every reference to a date formatter's format must be a direct call with a real value:
      // a bare reference, an alias, destructuring, .call/.apply/.bind or format() formats "now".
      const formatter =
        (ts.isPropertyAccessExpression(node) && FORMATTERS.has(node.name.text)) ||
        (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && FORMATTERS.has(node.argumentExpression.text));
      if (formatter) {
        const call = node.parent;
        if (!(ts.isCallExpression(call) && call.expression === node && !formatsNow(call.arguments))) {
          problems.push(`${rel}: format must be called directly with a value (anything else can format the current time)`);
        }
      }
      if (ts.isBindingElement(node)) {
        const key = node.propertyName ?? node.name;
        if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && FORMATTERS.has(key.text)) {
          problems.push(`${rel}: do not destructure format (it could format the current time)`);
        }
      }
      // Destructuring the host objects: named members only, none that reads the clock or randomness.
      if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer !== undefined &&
        ts.isIdentifier(node.initializer) &&
        HOST_OBJECTS.has(node.initializer.text)
      ) {
        for (const element of node.name.elements) {
          const key = element.propertyName ?? element.name;
          const plainName = ts.isIdentifier(key) || ts.isStringLiteralLike(key);
          if (element.dotDotDotToken !== undefined || !plainName || HOST_CLOCK_MEMBERS.has(key.text)) {
            problems.push(`${rel}: do not destructure ${node.initializer.text} with a rest, a computed key or a clock member`);
          }
        }
      }
    }
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      (node.moduleSpecifier.text === 'node:process' || node.moduleSpecifier.text === 'process') &&
      !CLOCK_EXEMPT.has(rel)
    ) {
      const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
      const names = bindings !== undefined && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) ? bindings.elements : [];
      for (const element of names) {
        if (HOST_CLOCK_MEMBERS.has((element.propertyName ?? element.name).text)) {
          problems.push(`${rel}: ${(element.propertyName ?? element.name).text} from node:process reads the clock outside core/clock.ts`);
        }
      }
    }
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'getBuiltinModule') {
      problems.push(`${rel}: process.getBuiltinModule is a hidden require and is not allowed`);
    }
    if (ts.isIdentifier(node) && !isPropertyName(node)) {
      if (!CLOCK_EXEMPT.has(rel) && !isTypePosition(node)) {
        const problem = clockProblem(node);
        if (problem !== null) {
          problems.push(`${rel}: ${problem} outside core/clock.ts`);
        }
      }
      if (node.text === 'crypto' && !inTypeContext(node)) {
        problems.push(`${rel}: the global crypto (randomness) is never used: core/rng.ts imports randomBytes`);
      }
      if (pure !== undefined && AMBIENT.has(node.text) && !mayName(node.text)) {
        problems.push(`${rel}: ${node.text} is not allowed in ${folder}/ (pure code)`);
      }
      const free = !isDeclarationName(node) && !declared.has(node.text) && !inTypeContext(node);
      if (pure !== undefined && free && !ES_GLOBALS.has(node.text) && !mayName(node.text)) {
        problems.push(`${rel}: the global ${node.text} is not allowed in ${folder}/ (pure code: plain ECMAScript only)`);
      }
      // step 7 rule 2, in every folder: the network's globals only in their network file
      if (NETWORK_GLOBALS.has(node.text) && !inTypeContext(node) && !isTypePosition(node) && !mayName(node.text)) {
        problems.push(`${rel}: ${node.text} ${DOOR}`);
      }
      // and the global object only through a named member: an alias, a spread or a hand-off of it reaches every global
      if ((node.text === 'globalThis' || node.text === 'global') && !inTypeContext(node) && !isTypePosition(node)) {
        const p = node.parent;
        const named =
          (ts.isPropertyAccessExpression(p) && p.expression === node) ||
          (ts.isElementAccessExpression(p) && p.expression === node && ts.isStringLiteralLike(p.argumentExpression));
        if (!named) {
          problems.push(`${rel}: a bare ${node.text} (aliased, spread or handed on) reaches every global, the network's included: name its member`);
        } else {
          problems.push(`${rel}: ${node.text}: ${GLOBAL_OBJECT}`);
        }
      }
    }
    // step 7 rule 4: chain/ never names a sending method, as a name, a member or a string, in any case
    if (folder === 'chain' && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && SENDING_METHODS.has(node.text.toLowerCase())) {
      problems.push(`${rel}: chain/ never names a sending method (${node.text}): the paper client reads only`);
    }
    // step 7 rule 2: globalThis.fetch and global['WebSocket'] are the same doors, in every file
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && ts.isIdentifier(node.expression)) {
      const owner = node.expression.text;
      const member = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null;
      if ((owner === 'globalThis' || owner === 'global') && member !== null && NETWORK_GLOBALS.has(member) && !mayName(member)) {
        problems.push(`${rel}: ${owner}.${member} ${DOOR}`);
      }
      if ((owner === 'globalThis' || owner === 'global') && member !== null && CODEGEN_GLOBALS.has(member)) {
        problems.push(`${rel}: ${owner}.${member} ${CODEGEN}`);
      }
    }
    // review AK, security 1: in every folder, no eval and no Function, called, constructed, aliased or extended; a type
    // (`: Function`, `typeof eval`, an interface's `extends Function`) is erased: inTypeContext covers every such place
    if (ts.isIdentifier(node) && CODEGEN_GLOBALS.has(node.text) && !isPropertyName(node) && !inTypeContext(node)) {
      problems.push(`${rel}: ${node.text} ${CODEGEN}`);
    }
    // AK re-check, security 1: a key of a destructuring assignment names the member it takes (`({ Function: F } = o)`),
    // unlike an object literal's key
    if (ts.isIdentifier(node) && CODEGEN_GLOBALS.has(node.text) && ts.isPropertyAssignment(node.parent) && node.parent.name === node && inAssignmentPattern(node.parent.parent)) {
      problems.push(`${rel}: ${node.text} ${CODEGEN}`);
    }
    // AK re-check, security 1: the global object through its own member is the global object, unnamed
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isGlobalObject(node.expression)) {
      const member = memberName(node);
      if (member === 'globalThis' || member === 'global') {
        problems.push(`${rel}: ${OWN_GLOBAL}`);
      }
    }
    // AK re-check, security 2: the contextify binding compiles text: _linkedBinding never named, process only through a
    // named member and never its binding
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === '_linkedBinding') {
      problems.push(`${rel}: _linkedBinding ${CODEGEN_DOOR}`);
    }
    if (isProcessValue(node)) {
      const p = node.parent;
      const member = (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === node ? memberName(p) : null;
      if (member === null) {
        problems.push(`${rel}: ${BARE_PROCESS}`);
      } else if (PROCESS_CODEGEN_MEMBERS.has(member)) {
        problems.push(`${rel}: process.${member} ${CODEGEN_DOOR}`);
      } else if (PROCESS_DOOR_MEMBERS.has(member)) {
        problems.push(`${rel}: process.${member} ${PROCESS_DOOR}`);
      }
    }
    const dotted = ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression);
    const indexed = ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression);
    if (!CLOCK_EXEMPT.has(rel) && (dotted || indexed)) {
      const owner = (node.expression as ts.Identifier).text;
      const hostObject = owner === 'globalThis' || owner === 'global' || owner === 'process';
      // a.b and a['b'] name the member; a[expr] could name any member.
      let member: string | null = null;
      if (ts.isPropertyAccessExpression(node)) {
        member = node.name.text;
      } else if (ts.isStringLiteralLike(node.argumentExpression)) {
        member = node.argumentExpression.text;
      }
      if (hostObject && member === null) {
        problems.push(`${rel}: computed access on ${owner} can reach the clock or randomness`);
      }
      if (owner === 'process' && member !== null && HOST_CLOCK_MEMBERS.has(member)) {
        problems.push(`${rel}: process.${member} reads the clock outside core/clock.ts`);
      }
      if ((owner === 'globalThis' || owner === 'global') && member !== null && CLOCK_GLOBALS.has(member)) {
        problems.push(`${rel}: ${owner}.${member} outside core/clock.ts`);
      }
    }
    // In every folder, not only the pure ones: `x.constructor` reaches Function and the members of
    // Date (`new Date(0).constructor.now()` reads the clock). A class's own `constructor(...)` is a
    // keyword in the syntax tree, not a name, so classes are untouched.
    const named =
      (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text === 'constructor';
    if (named) {
      problems.push(`${rel}: "constructor" is not allowed (it reaches Function and the clock)`);
    }
    // `arguments` hands every argument on as any: a database handle among them would pass the typed rules unseen (review Q re-check, security R2)
    if (ts.isIdentifier(node) && node.text === 'arguments' && !isPropertyName(node)) {
      problems.push(`${rel}: no "arguments" (it hands every argument on as any, past the typed rules)`);
    }
    // A2 (C28): the log reader is named only where it is defined and where it is called, and only called there; in
    // its definer only as its own declaration's name, and the texts read only there (R1 re-check, security 2)
    if (rel === DECODE_FILE && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'untrustedText') {
      if (!(ts.isFunctionDeclaration(node.parent) && node.parent.name === node)) {
        problems.push(`${rel}: untrustedText named outside its declaration: ${LOG_TEXT_RULE}`);
      }
    }
    if (rel === DECODE_FILE && ts.isIdentifier(node) && node.text === 'TEXTS' && !isPropertyName(node) && !decodeTextsUse(node)) {
      problems.push(`${rel}: TEXTS read outside untrustedText: ${LOG_TEXT_RULE}`);
    }
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'untrustedText' && rel !== DECODE_FILE && !ts.isImportSpecifier(node.parent)) {
      if (rel !== LOG_READER) {
        problems.push(`${rel}: untrustedText named here: ${LOG_TEXT_RULE}`);
      } else if (!ts.isIdentifier(node) || !isDirectCallee(node)) {
        problems.push(`${rel}: untrustedText handed on, not called: ${LOG_TEXT_RULE}`);
      }
    }
    // the wrapper over a connection that is already open is for the fault-injection tests: no source file uses it
    if (rel !== SQLITE_FILE && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'wrapConnection') {
      problems.push(`${rel}: wrapConnection is for the storage tests only (the bot opens databases with openDb)`);
    }
    // step 3k-8a (PHASE3_DESIGN s.24.27, P260): a handle that is no checked database, for the run lock's file alone
    if (rel !== SQLITE_FILE && rel !== RUN_LOCK_FILE && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'takeExclusive') {
      problems.push(`${rel}: takeExclusive is named by ${RUN_LOCK_FILE} alone (s.24.27, P260)`);
    }
    // the lock's file is opened by nobody else: closing any other handle of it would drop the lock on POSIX (s.24.18)
    if (rel !== RUN_LOCK_FILE && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && node.text.toLowerCase().includes('lock.sqlite')) {
      problems.push(`${rel}: the name of the lock's file stands in ${RUN_LOCK_FILE} alone (s.24.27)`);
    }
    // no "any": a value cast to it hides its type from the typed rules (the SQL rule below), and from the type check
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      problems.push(`${rel}: no "any" (every value keeps a type the checks can see)`);
    }
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) &&
      CONFLICT_CLAUSE.test(node.text)
    ) {
      problems.push(`${rel}: no OR REPLACE, OR IGNORE or other conflict clause in SQL (ON CONFLICT (...) DO NOTHING or DO UPDATE instead)`);
    }
    // A18: no other file writes the table's name in a text at all, whether or not it runs it (the typed rule reads what runs)
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && !VERDICT_FILES.has(rel) && node.text.toLowerCase().includes(VERDICTS)) {
      problems.push(`${rel}: ${A18_RULE}`);
    }
    // multi-statement SQL skips the one-statement checks: only the schema runner may run it
    if (!SCRIPT_FILES.has(rel)) {
      const isScript = (n: ts.Node | undefined): boolean =>
        n !== undefined && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === 'script';
      if (
        (ts.isPropertyAccessExpression(node) && node.name.text === 'script') ||
        (ts.isElementAccessExpression(node) && isScript(node.argumentExpression)) ||
        (ts.isBindingElement(node) && isScript(node.propertyName ?? node.name))
      ) {
        problems.push(`${rel}: only storage/migrations.ts runs multi-statement SQL (tx.script)`);
      }
    }
    // A16: the makers of the read client, the stream and the budget; a name inside chain/'s own namespace import counts too
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && CHAIN_MAKERS.has(node.text) && folder !== 'chain') {
      const plainImport = ts.isImportSpecifier(node.parent) && node.parent.propertyName === undefined;
      if (rel !== CHAIN_MAKER_FILE || !(plainImport || (ts.isIdentifier(node) && isDirectCallee(node)))) {
        problems.push(`${rel}: ${node.text}: ${A16_RULE}`);
      }
    }
    // the authority is made in one place only (names compared exactly: this is our own code), and that
    // place calls the factory under its own name and hands out built authorities, never the factory
    if (ts.isIdentifier(node) && node.text === 'createApprovalAuthority') {
      const parent = node.parent;
      const plainImport = ts.isImportSpecifier(parent) && parent.propertyName === undefined;
      const call = ts.isCallExpression(parent) && parent.expression === node;
      if (!AUTHORITY_FILES.has(rel)) {
        problems.push(`${rel}: only app/authority.ts creates the approval authority (it binds the token store and the slot source)`);
      } else if (rel === 'app/authority.ts' && !plainImport && !call) {
        problems.push(`${rel}: app/authority.ts calls the factory and hands out built authorities, never the factory itself`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...problems, ...approverProblems(rel, source)];
}

function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => f.split(path.sep).join('/'))
    .sort();
}

/** Paths that differ only in case: one file on Windows and macOS, two on Linux, so a rule keyed by name could miss one. */
function caseCollisions(files: readonly string[]): string[] {
  const seen = new Map<string, string>();
  const clashes: string[] = [];
  for (const file of files) {
    const key = file.toLowerCase();
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, file);
    } else {
      clashes.push(`${first} and ${file}`);
    }
  }
  return clashes;
}

// ---------------------------------------------------------------- the SQL rule (typed)

/** The compiler options of tsconfig.json: the typed rule sees the code exactly as the type check does. */
function compilerOptions(): ts.CompilerOptions {
  const parsed = ts.getParsedCommandLineOfConfigFile(path.resolve(SRC, '../tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
  assert.ok(parsed !== undefined, 'tsconfig.json parses');
  return parsed.options;
}

const SQL_METHODS = new Set(['get', 'all', 'run', 'script']);
/** The wrapper's handle types: their get, all, run and script take SQL text. */
const HANDLE_TYPES = new Set(['Reader', 'Tx', 'Db']);
/** The files that may run SQL: the repositories, the audit chain and the schema runner (and the wrapper itself). */
const SQL_FILE = /^storage\/(?:repo-[a-z0-9-]+|audit-[a-z0-9-]+|migrations)\.ts$/;

// ---------------------------------------------------------------- which file writes what (review Q, security finding 2)

interface SqlToken {
  readonly kind: 'word' | 'name' | 'string' | 'number' | 'param' | 'punct';
  readonly text: string;
}

const SQL_TOKEN_PATTERNS: readonly (readonly [SqlToken['kind'], RegExp])[] = [
  ['word', /^[A-Za-z_][A-Za-z0-9_$]*/],
  ['number', /^(?:0[xX][0-9A-Fa-f]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/],
  ['param', /^[?:@$#][A-Za-z0-9_]*/],
  ['punct', /^(?:<>|!=|==|<=|>=|\|\||<<|>>|->>|->|\S)/],
];

/**
 * SQL as tokens: keywords and plain names as lower-case words, quoted names (lower case), 'strings',
 * numbers, parameters and punctuation. Comments are skipped (the wrapper refuses them anyway).
 */
function sqlTokens(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const rest = sql.slice(i);
    const skip = /^(?:\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))/.exec(rest)?.[0];
    const open = sql.charAt(i);
    if (skip !== undefined) {
      i += skip.length;
    } else if (open === "'" || open === '"' || open === '`' || open === '[') {
      const close = open === '[' ? ']' : open;
      let text = '';
      let j = i + 1;
      while (j < sql.length) {
        const c = sql.charAt(j);
        j += 1;
        if (c !== close) {
          text += c;
        } else if (close !== ']' && sql.charAt(j) === close) {
          text += c; // a doubled quote stands for one
          j += 1;
        } else {
          break;
        }
      }
      tokens.push(open === "'" ? { kind: 'string', text } : { kind: 'name', text: text.toLowerCase() });
      i = j;
    } else {
      let kind: SqlToken['kind'] = 'punct';
      let text = open;
      for (const [k, pattern] of SQL_TOKEN_PATTERNS) {
        const found = pattern.exec(rest)?.[0];
        if (found !== undefined) {
          kind = k;
          text = found;
          break;
        }
      }
      tokens.push({ kind, text: kind === 'word' ? text.toLowerCase() : text });
      i += Math.max(1, text.length);
    }
  }
  return tokens;
}

const isWordToken = (t: SqlToken | undefined, ...words: readonly string[]): boolean => t?.kind === 'word' && words.includes(t.text);
const isPunctToken = (t: SqlToken | undefined, text: string): boolean => t?.kind === 'punct' && t.text === text;
const isNameToken = (t: SqlToken | undefined): t is SqlToken => t?.kind === 'word' || t?.kind === 'name';
/** The same tokens; a quoted name and a plain one are the same name. */
const sameTokens = (a: readonly SqlToken[], b: readonly SqlToken[]): boolean =>
  a.length === b.length &&
  a.every((t, k) => {
    const u = b[k];
    return u !== undefined && t.text === u.text && (t.kind === u.kind || (isNameToken(t) && isNameToken(u)));
  });

interface SetItem {
  /** The column, or null when the item is not `column = value` (the (a, b) = (...) form). */
  readonly column: string | null;
  readonly value: readonly SqlToken[];
}

interface SqlWrite {
  /** The table written ([schema.]table: the table's own name), or null when the rule cannot read it. */
  readonly table: string | null;
  readonly kind: 'insert' | 'update' | 'delete';
  readonly sets: readonly SetItem[];
  readonly where: readonly SqlToken[];
}

/** An UPDATE's SET clause, item by item (split at the commas outside brackets). */
function setItems(clause: readonly SqlToken[]): SetItem[] {
  const items: SetItem[] = [];
  let depth = 0;
  let start = 0;
  for (let k = 0; k <= clause.length; k += 1) {
    const t = clause[k];
    if (k === clause.length || (depth === 0 && isPunctToken(t, ','))) {
      const item = clause.slice(start, k);
      const first = item[0];
      const named = isNameToken(first) && isPunctToken(item[1], '=');
      items.push(named ? { column: first.text, value: item.slice(2) } : { column: null, value: item });
      start = k + 1;
    } else if (isPunctToken(t, '(')) {
      depth += 1;
    } else if (isPunctToken(t, ')')) {
      depth -= 1;
    }
  }
  return items;
}

/** Every INSERT, UPDATE and DELETE in the SQL text; an upsert's DO UPDATE updates the table of its INSERT. */
function sqlWrites(tokens: readonly SqlToken[]): SqlWrite[] {
  const writes: SqlWrite[] = [];
  // the first top-level word of `stops` from `from` on (or the bracket that closes an outer level)
  const stopAt = (from: number, stops: readonly string[]): number => {
    let depth = 0;
    for (let k = from; k < tokens.length; k += 1) {
      const t = tokens[k];
      if (isPunctToken(t, '(')) {
        depth += 1;
      } else if (isPunctToken(t, ')')) {
        if (depth === 0) {
          return k;
        }
        depth -= 1;
      } else if (depth === 0 && isWordToken(t, ...stops)) {
        return k;
      }
    }
    return tokens.length;
  };
  const tableAt = (k: number): string | null => {
    const first = tokens[k];
    const second = isPunctToken(tokens[k + 1], '.') ? tokens[k + 2] : undefined;
    if (!isNameToken(first)) {
      return null;
    }
    if (second === undefined) {
      return first.text;
    }
    return isNameToken(second) ? second.text : null;
  };
  const afterOr = (k: number): number => (isWordToken(tokens[k], 'or') ? k + 2 : k);
  let insertTable: string | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (isWordToken(t, 'insert', 'replace') && isWordToken(tokens[afterOr(i + 1)], 'into')) {
      i = afterOr(i + 1); // INSERT OR REPLACE INTO is one insert, not two
      insertTable = tableAt(i + 1);
      writes.push({ table: insertTable, kind: 'insert', sets: [], where: [] });
    } else if (isWordToken(t, 'update') && !isWordToken(tokens[i - 1], 'before', 'after', 'of')) {
      // (BEFORE, AFTER and INSTEAD OF UPDATE name a trigger's event, not a write)
      const table = isWordToken(tokens[i - 1], 'do') ? insertTable : tableAt(afterOr(i + 1));
      const set = stopAt(i + 1, ['set']); // past an alias or INDEXED BY
      const end = stopAt(set + 1, ['where', 'from', 'returning', 'order', 'limit', 'on']);
      const where = isWordToken(tokens[end], 'where') ? tokens.slice(end + 1, stopAt(end + 1, ['returning', 'order', 'limit', 'on'])) : [];
      writes.push({ table, kind: 'update', sets: setItems(tokens.slice(set + 1, end)), where });
    } else if (isWordToken(t, 'delete') && isWordToken(tokens[i + 1], 'from')) {
      const end = stopAt(i + 2, ['where', 'returning', 'order', 'limit']); // past an alias or INDEXED BY
      const where = isWordToken(tokens[end], 'where') ? tokens.slice(end + 1, stopAt(end + 1, ['returning', 'order', 'limit'])) : [];
      writes.push({ table: tableAt(i + 2), kind: 'delete', sets: [], where });
    }
  }
  return writes;
}

/** The files that lift what only the owner lifts (STORAGE_DESIGN s.12.1): the owner's commands and the owner at the server. */
const OWNER_WRITERS: readonly string[] = ['storage/repo-owner.ts', 'storage/repo-server.ts'];
/** Config versions: the owner's commands, the setup at the server, and the engine's checked due step (STORAGE_DESIGN s.14). */
const CONFIG_VERSION_WRITERS: readonly string[] = [...OWNER_WRITERS, 'storage/repo-config.ts'];
/** The day state: the engine's observation writer, the jump confirmation's writer (review W1), and the owner's resume and the server's reset with their restarts. */
const DAY_STATE_WRITERS: readonly string[] = ['storage/repo-observe.ts', 'storage/repo-jump.ts', ...OWNER_WRITERS];
/** The day state's jump columns: the hold and its acknowledgement (security N1, the W-fix re-check). */
const JUMP_COLUMNS: readonly string[] = ['jump_pending', 'jump_held_equity', 'jump_held_at', 'jump_ack_equity', 'jump_ack_at'];
/** The one statement storage/repo-jump.ts may run on day_state: clear a held jump and set its acknowledgement (review W1). */
const CLEAR_HOLD_SETS: readonly (readonly [string, string])[] = [
  ['jump_pending', '0'],
  ['jump_held_equity', 'NULL'],
  ['jump_held_at', 'NULL'],
  ['jump_ack_equity', '?'],
  ['jump_ack_at', '?'],
  ['updated_at', '?'],
];
/** The start of the one WHERE that may close a position in this step (the abandon's). */
const OPENING_WHERE = sqlTokens("id = ? AND status = 'opening'");
/** T3's writer (step 8a; ENGINE_DESIGN s.3 step 5) and the 2x-cost shadow's (step 8i). */
const SETTLE_FILE = 'storage/repo-settle.ts';
const SHADOW_FILE = 'storage/repo-shadow.ts';
/** A9 (PHASE3_DESIGN s.22.8): the tables of migration 4 each Phase 3 record file writes; nothing else writes them. */
const OWN_TABLES: Readonly<Record<string, readonly string[]>> = {
  'storage/repo-safety.ts': ['safety_verdicts'],
  'storage/repo-flow.ts': ['flow_minutes', 'flow_baselines'],
};
/**
 * A9: the only DELETE statements of those files (s.22.3), whole and token by token. The database cannot know the time, so
 * no trigger holds a delete: this rule does. A statement that is not exactly one of these is refused, read or not.
 */
const OWN_DELETES: Readonly<Record<string, readonly string[]>> = {
  'storage/repo-safety.ts': ['DELETE FROM safety_verdicts WHERE at < ? AND id < (SELECT min(id) FROM safety_verdicts) + 1000'],
  'storage/repo-flow.ts': [
    'DELETE FROM flow_minutes WHERE at < ? AND at < (SELECT min(at) FROM flow_minutes) + 3600000',
    'DELETE FROM flow_baselines WHERE hour < ?',
  ],
};
/** A9: the one conflict clause of those files: the end of addHour's INSERT, into this table and from this function. */
const OWN_CONFLICT = { table: 'flow_baselines', text: 'ON CONFLICT (hour) DO NOTHING', from: 'addHour' } as const;
/** Words that no INSERT of those files holds beside that clause: each reads, returns or changes something. */
const NOT_IN_OWN_INSERT: readonly string[] = ['select', 'with', 'returning', 'conflict', 'insert', 'replace', 'update', 'delete'];
/** A18 (s.22.8, C99): the table no code reads, and the two files whose SQL names it. */
const VERDICTS = 'safety_verdicts';
const VERDICT_FILES: ReadonlySet<string> = new Set(['storage/schema-v4.ts', 'storage/repo-safety.ts']);
const A18_RULE = `A18: a stored verdict is never read: ${VERDICTS} stands in no SQL but schema-v4.ts's and repo-safety.ts's INSERT and DELETE (C99)`;
const POSITION_STATUSES: readonly string[] = ['opening', 'open', 'exiting', 'closed', 'stuck'];
/** The position moves T3 makes, from>to: a buy settles or is abandoned, a sell or a close lands or adds its fee. */
const SETTLE_MOVES: readonly string[] = ['opening>open', 'opening>closed', 'open>open', 'open>exiting', 'open>closed', 'exiting>exiting', 'exiting>closed'];
/** The order status moves: the run starts, then it ends (the schema also allows approved to failed or expired: 8f decides). */
const ORDER_MOVES: readonly string[] = ['approved>submitted', 'submitted>landed', 'submitted>failed', 'submitted>expired'];
const ORDER_STATUS_LIST: readonly string[] = ['approved', 'submitted', 'landed', 'failed', 'expired'];

/**
 * The WHERE starts with `start` as a whole clause: it ends there or goes on with AND (which binds more
 * loosely than any comparison, so later clauses only narrow it), and has no OR (review S, security S8).
 */
function pinnedStart(where: readonly SqlToken[], start: readonly SqlToken[]): boolean {
  return (
    sameTokens(where.slice(0, start.length), start) &&
    (where.length === start.length || isWordToken(where[start.length], 'and')) &&
    !where.some((t) => isWordToken(t, 'or'))
  );
}

/** The one string literal of `list` a value is, or null. */
const literalOf = (value: readonly SqlToken[], list: readonly string[]): string | null => list.find((s) => sameTokens(value, sqlTokens(`'${s}'`))) ?? null;

/** The `<from>` of a WHERE that starts `id = ? AND status = '<from>'` (pinned), or null. */
const statusFrom = (where: readonly SqlToken[], list: readonly string[]): string | null =>
  list.find((s) => pinnedStart(where, sqlTokens(`id = ? AND status = '${s}'`))) ?? null;

/**
 * T3's moves of a position (step 8a): one of SETTLE_MOVES, status set as a literal from a pinned WHERE; the
 * held-back spend only cleared, and only from opening; closed_at set exactly when it closes; the identity,
 * the p95 exit cost and the exit number never touched.
 */
function settleMoveProblems(rel: string, w: SqlWrite): string[] {
  const out: string[] = [];
  const items = (column: string): readonly SetItem[] => w.sets.filter((s) => s.column === column);
  const has = (...columns: readonly string[]): boolean => columns.some((c) => items(c).length > 0);
  const named = w.sets.flatMap((s) => (s.column === null ? [] : [s.column]));
  if (w.kind !== 'update') {
    return [`${rel}: repo-settle.ts only moves positions (no INSERT or DELETE)`];
  }
  if (w.sets.some((s) => s.column === null) || new Set(named).size !== named.length) {
    out.push(`${rel}: set each column of positions on its own, once`);
  }
  const status = items('status');
  const to = status.length === 1 && status[0] !== undefined ? literalOf(status[0].value, POSITION_STATUSES) : null;
  const from = statusFrom(w.where, POSITION_STATUSES);
  if (to === null || from === null || !SETTLE_MOVES.includes(`${from}>${to}`)) {
    out.push(`${rel}: a position moves here only by T3's pinned pairs (status = '<to>' WHERE id = ? AND status = '<from>' ..., no OR): ${SETTLE_MOVES.join(', ')}`);
  }
  if (items('max_spend').some((s) => !isWordToken(s.value[0], 'null') || s.value.length !== 1) || (has('max_spend') && from !== 'opening')) {
    out.push(`${rel}: the held-back spend is only cleared (max_spend = NULL), when the buy settles (from opening)`);
  }
  const closes = items('closed_at');
  if (closes.some((s) => !sameTokens(s.value, sqlTokens('?'))) || (closes.length > 0) !== (to === 'closed')) {
    out.push(`${rel}: closed_at is set (= ?) exactly when the position closes`);
  }
  if (has('id', 'mint', 'strategy', 'mode', 'opened_at', 'p95_exit_cost', 'exit_seq')) {
    out.push(`${rel}: a position keeps its id, mint, strategy, mode, opening time, p95 exit cost and exit number`);
  }
  return out;
}
/**
 * Telegram's records (migration 3; ENGINE_DESIGN s.7, step 8g part 2): a pairing code only from the server's terminal
 * file (repo-pairing.ts), everything else only from repo-telegram.ts, which never sets a code; the migration's two rows
 * never added to or deleted; a confirmation only closed; a waiting message only counted, sent or dropped; deletes only
 * by age. Migration 3's triggers hold the same rules underneath.
 */
const TELEGRAM_FILE = 'storage/repo-telegram.ts';
const PAIRING_FILE = 'storage/repo-pairing.ts';
const TELEGRAM_TABLES: ReadonlySet<string | null> = new Set(['telegram_auth', 'telegram_offset', 'confirmations', 'outbox']);
const SET_CODE_SETS: readonly (readonly [string, string])[] = [
  ['code_hash', '?'],
  ['code_issued_at', '?'],
  ['code_expires_at', '?'],
  ['code_tries', '0'],
  ['code_audit_id', '?'],
  ['updated_at', '?'],
];
/**
 * The owner's requests (migration 5; PHASE3_DESIGN s.24.19, step 3k-2): a question is opened and confirmed only by the file
 * that writes the owner's rows; the engine's file ends orders, closes old questions and prunes, and confirms nothing.
 */
const OWNER_REQUESTS_FILE = 'storage/repo-owner-requests.ts';
const REQUESTS_FILE = 'storage/repo-requests.ts';
const CONFIRM_COLUMNS: readonly string[] = ['confirmed_at', 'covers_to', 'audit_id'];
function requestWriteProblems(rel: string, w: SqlWrite): string[] {
  if (rel !== OWNER_REQUESTS_FILE && rel !== REQUESTS_FILE) {
    return [`${rel}: only repo-owner-requests.ts and repo-requests.ts write owner_requests (s.24.19)`];
  }
  if (w.kind === 'insert') {
    return rel === OWNER_REQUESTS_FILE ? [] : [`${rel}: only repo-owner-requests.ts opens a request of the owner (INSERT; s.24.19)`];
  }
  if (w.kind === 'delete') {
    return rel === REQUESTS_FILE ? [] : [`${rel}: only repo-requests.ts deletes requests of the owner (its prune; s.24.19)`];
  }
  const out: string[] = [];
  const named = w.sets.flatMap((s) => (s.column === null ? [] : [s.column]));
  if (named.length !== w.sets.length || new Set(named).size !== named.length) {
    out.push(`${rel}: set each column of owner_requests on its own, once`);
  }
  if (rel !== OWNER_REQUESTS_FILE && named.some((c) => CONFIRM_COLUMNS.includes(c))) {
    out.push(`${rel}: only repo-owner-requests.ts confirms a request of the owner (${CONFIRM_COLUMNS.join(', ')}; s.24.19)`);
  }
  return out;
}
const OUTBOX_UPDATES: readonly string[] = ['count', 'updated_at', 'sent_at', 'dropped_at', 'drop_reason'];

/** The statement sets exactly these columns, each once, to exactly these values. */
function setsExactly(w: SqlWrite, pairs: readonly (readonly [string, string])[]): boolean {
  return (
    w.sets.length === pairs.length &&
    pairs.every(([column, value]) => {
      const set = w.sets.filter((s) => s.column === column);
      return set.length === 1 && set[0] !== undefined && sameTokens(set[0].value, sqlTokens(value));
    })
  );
}

/** The WHERE ends with `tail` as a whole clause (the whole WHERE, or after AND) and has no OR. */
const endsWithClause = (where: readonly SqlToken[], tail: readonly SqlToken[]): boolean =>
  where.length >= tail.length &&
  sameTokens(where.slice(where.length - tail.length), tail) &&
  (where.length === tail.length || isWordToken(where[where.length - tail.length - 1], 'and')) &&
  !where.some((t) => isWordToken(t, 'or'));

function telegramWriteProblems(rel: string, w: SqlWrite): string[] {
  const items = (column: string): readonly SetItem[] => w.sets.filter((s) => s.column === column);
  const named = w.sets.flatMap((s) => (s.column === null ? [] : [s.column]));
  const columnsOnce = !w.sets.some((s) => s.column === null) && new Set(named).size === named.length;
  const onlyNull = (...columns: readonly string[]): boolean => columns.every((c) => items(c).every((s) => sameTokens(s.value, sqlTokens('NULL'))));
  if (w.table === 'telegram_auth') {
    const byId = sameTokens(w.where, sqlTokens('id = 1'));
    if (rel === PAIRING_FILE) {
      return w.kind === 'update' && byId && setsExactly(w, SET_CODE_SETS)
        ? []
        : [`${rel}: repo-pairing.ts only sets a new code (code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = 0, code_audit_id = ?, updated_at = ? WHERE id = 1)`];
    }
    if (rel !== TELEGRAM_FILE || w.kind !== 'update' || !byId || !columnsOnce) {
      return [`${rel}: only repo-pairing.ts (a new code) and repo-telegram.ts (tries, burns, the pairing) write telegram_auth, each column once, WHERE id = 1; never an INSERT or a DELETE`];
    }
    const out: string[] = [];
    if (items('code_audit_id').length > 0 || !onlyNull('code_hash', 'code_issued_at', 'code_expires_at')) {
      out.push(`${rel}: repo-telegram.ts never sets a code (code_hash, code_issued_at and code_expires_at only to NULL; never code_audit_id)`);
    }
    const pairs = items('owner_id').length > 0 || items('paired_at').length > 0;
    if (pairs && (items('owner_id').length !== 1 || items('paired_at').length !== 1 || items('code_hash').length !== 1)) {
      out.push(`${rel}: the owner is set only with the pairing time and the code burned, in one statement`);
    }
    return out;
  }
  if (w.table === 'telegram_offset') {
    return rel === TELEGRAM_FILE && w.kind === 'update' && sameTokens(w.where, sqlTokens('id = 1')) && setsExactly(w, [['next_offset', '?'], ['updated_at', '?']])
      ? []
      : [`${rel}: only repo-telegram.ts stores the offset (next_offset = ?, updated_at = ? WHERE id = 1); never an INSERT or a DELETE`];
  }
  if (rel !== TELEGRAM_FILE) {
    return [`${rel}: only repo-telegram.ts writes ${String(w.table)}`];
  }
  if (w.kind === 'insert') {
    return [];
  }
  if (w.table === 'confirmations') {
    if (w.kind === 'delete') {
      return sameTokens(w.where, sqlTokens('created_at < ?')) ? [] : [`${rel}: confirmations are deleted only by age (WHERE created_at < ?)`];
    }
    const closes = columnsOnce && named.length === 2 && items('closed_at').length === 1 && items('outcome').length === 1 && endsWithClause(w.where, sqlTokens('closed_at IS NULL'));
    return closes ? [] : [`${rel}: a confirmation is only closed (closed_at and outcome, WHERE ... closed_at IS NULL)`];
  }
  if (w.kind === 'delete') {
    const byAge = sameTokens(w.where, sqlTokens('sent_at < ?')) || sameTokens(w.where, sqlTokens('dropped_at < ?'));
    return byAge ? [] : [`${rel}: a message is deleted only when finished, by age (WHERE sent_at < ? or WHERE dropped_at < ?)`];
  }
  const waits = columnsOnce && named.every((c) => OUTBOX_UPDATES.includes(c)) && endsWithClause(w.where, sqlTokens('sent_at IS NULL AND dropped_at IS NULL'));
  return waits ? [] : [`${rel}: a waiting message only grows its count or is sent or dropped (${OUTBOX_UPDATES.join(', ')}; WHERE ... sent_at IS NULL AND dropped_at IS NULL)`];
}

/** A position's amounts: in this step only the abandon moves them (review S, risk 5). */
const POSITION_MONEY: readonly string[] = [
  'token_units',
  'cost_basis',
  'rent_locked',
  'realized',
  'bought',
  'sold',
  'venue_fees',
  'network_fees',
  'failed_fees',
  'tips',
  'rent_paid',
  'rent_refunded',
  'tokens_bought',
  'tokens_sold',
  'exit_fees',
  'basis_released',
];

/** A9: one of the file's own DELETE statements, whole. */
const isOwnDelete = (rel: string, tokens: readonly SqlToken[]): boolean => (OWN_DELETES[rel] ?? []).some((d) => sameTokens(tokens, sqlTokens(d)));

/**
 * A9 (PHASE3_DESIGN s.22.8): the statement is one a Phase 3 record file may run: a SELECT that writes nothing, one of its
 * DELETE statements to the token, or a plain INSERT INTO one of its own tables. Whatever else the text is, a statement
 * this reader does not know among them, it is refused: nothing passes because it could not be read.
 */
function ownStatement(rel: string, tokens: readonly SqlToken[]): boolean {
  if (tokens.some((t) => isPunctToken(t, ';'))) {
    return false; // one statement a text (the wrapper refuses two as well)
  }
  if (isWordToken(tokens[0], 'select')) {
    return sqlWrites(tokens).length === 0;
  }
  if (isWordToken(tokens[0], 'delete')) {
    return isOwnDelete(rel, tokens);
  }
  const table = tokens[2];
  if (!isWordToken(tokens[0], 'insert') || !isWordToken(tokens[1], 'into') || !isNameToken(table) || OWN_TABLES[rel]?.includes(table.text) !== true || !isPunctToken(tokens[3], '(')) {
    return false;
  }
  const clause = sqlTokens(OWN_CONFLICT.text);
  const upsert = table.text === OWN_CONFLICT.table && sameTokens(tokens.slice(-clause.length), clause);
  return !tokens.slice(3, upsert ? -clause.length : undefined).some((t) => isWordToken(t, ...NOT_IN_OWN_INSERT));
}

/**
 * A18 (C99): the statement names safety_verdicts elsewhere than as the table of repo-safety.ts's INSERT (once, handing
 * nothing back) or inside its one DELETE. A name in quotes of any kind counts: SQLite takes 'text' for a table too.
 */
function readsVerdicts(rel: string, tokens: readonly SqlToken[]): boolean {
  const named = tokens.flatMap((t, k) => (t.kind !== 'number' && t.kind !== 'param' && t.text.toLowerCase() === VERDICTS ? [k] : []));
  const adds = isWordToken(tokens[0], 'insert') && isWordToken(tokens[1], 'into') && named.length === 1 && named[0] === 2 && !tokens.some((t) => isWordToken(t, 'returning'));
  return named.length > 0 && !(rel === 'storage/repo-safety.ts' && (adds || isOwnDelete(rel, tokens)));
}

/**
 * What a statement writes that its file may not (review Q, security finding 2). The database checks
 * an audit row's id, link and actor but not its hash, so a raw INSERT INTO audit_log anywhere could
 * forge the owner's row that a clear needs; the import rules alone do not stop that. So: audit rows
 * only from audit-chain.ts; lifting a halt, clearing KILL or the pause, the time halts were lifted and
 * a strategy's mode only from the owner's and the server's files (the engine's file may only demote,
 * live to paper); a gate start only moves later; the flags row and the mode rows are the migration's.
 */
function writeProblems(rel: string, sql: string): string[] {
  const out: string[] = [];
  const one = sqlTokens('1');
  const tokens = sqlTokens(sql);
  // A9 (PHASE3_DESIGN s.10 and s.22.8): Phase 3's two record files, per file like the shadow's: each inserts into its own
  // tables and deletes past retention, nothing else; the whole statement is read, so an unknown one is refused too
  if (Object.hasOwn(OWN_TABLES, rel) && !ownStatement(rel, tokens)) {
    out.push(
      `${rel}: ${rel.slice('storage/'.length)} only inserts into its own tables and deletes past retention (A9): ${String(OWN_TABLES[rel]?.join(', '))}; ${String(OWN_DELETES[rel]?.join('; '))}; ${OWN_CONFLICT.text} in ${OWN_CONFLICT.from} only`,
    );
  }
  if (readsVerdicts(rel, tokens)) {
    out.push(`${rel}: ${A18_RULE}`);
  }
  for (const w of sqlWrites(tokens)) {
    // every assignment to the column: SQLite accepts one column twice in a SET and takes the last (VERIFIED_FACTS)
    const items = (column: string): readonly SetItem[] => w.sets.filter((s) => s.column === column);
    const has = (...columns: readonly string[]): boolean => columns.some((c) => items(c).length > 0);
    const named = w.sets.flatMap((s) => (s.column === null ? [] : [s.column]));
    // review AK, security 4: per file, not only per table: the 2x shadow's file inserts its own rows and writes nothing
    // else, even a table whose rule accepts any repo file (halt reasons, entry bans) or a table added later
    if (rel === SHADOW_FILE && (w.table !== 'shadow_fills' || w.kind !== 'insert')) {
      out.push(`${rel}: repo-shadow.ts only inserts into shadow_fills (review AK, security 4): the 2x shadow writes no other table and changes no row`);
    }
    const owner = Object.keys(OWN_TABLES).find((file) => w.table !== null && OWN_TABLES[file]?.includes(w.table) === true);
    if (owner !== undefined && owner !== rel) {
      out.push(`${rel}: only ${owner.slice('storage/'.length)} writes ${String(w.table)} (A9)`);
    }
    if (w.table === null) {
      out.push(`${rel}: write to a table named plainly (the write rules could not read this one)`);
    } else if (w.table === 'audit_log') {
      if (rel !== 'storage/audit-chain.ts') {
        out.push(`${rel}: only storage/audit-chain.ts writes audit_log (everything else calls its writers)`);
      }
    } else if (w.table === 'halt_reasons') {
      if (w.kind !== 'insert' && !OWNER_WRITERS.includes(rel)) {
        out.push(`${rel}: only repo-owner.ts and repo-server.ts lift a halt (DELETE or UPDATE on halt_reasons)`);
      }
    } else if (w.table === 'entry_bans') {
      if (w.kind === 'delete' && rel !== 'storage/repo-flags.ts') {
        out.push(`${rel}: only repo-flags.ts deletes entry bans (its prune keeps them a day after they end)`);
      }
    } else if (w.table === 'config_versions') {
      if (w.kind !== 'insert' || !CONFIG_VERSION_WRITERS.includes(rel)) {
        out.push(`${rel}: config versions are only added, by repo-owner.ts (the owner's commands), repo-server.ts (the setup) and repo-config.ts (the engine's checked due step)`);
      }
    } else if (w.table === 'pending_changes') {
      const queues = w.kind === 'insert' && rel === 'storage/repo-owner.ts';
      const removes = w.kind === 'delete' && (rel === 'storage/repo-owner.ts' || rel === 'storage/repo-config.ts');
      if (!queues && !removes) {
        out.push(`${rel}: only repo-owner.ts queues a loosening, and only it and repo-config.ts (a due row) delete one; none is changed`);
      }
      // each deleted row is one the code checked first (review R, security 5)
      if (removes && !sameTokens(w.where, sqlTokens('path = ?'))) {
        out.push(`${rel}: a waiting change is deleted one at a time, by its path (WHERE path = ?)`);
      }
    } else if (w.table === 'equity_snapshots') {
      if (w.kind === 'update' || rel !== 'storage/repo-observe.ts') {
        out.push(`${rel}: only repo-observe.ts adds and prunes equity snapshots; none is changed`);
      }
    } else if (w.table === 'ledger_accounts') {
      // the setup writes both accounts once (6c-2b-2); T3 moves the paper SOL from the value it read (step 8a);
      // Phase 8's transfers get their own reviewed rule
      const setsSol =
        rel === SETTLE_FILE &&
        w.kind === 'update' &&
        w.sets.length === 2 &&
        items('sol').length === 1 &&
        items('updated_at').length === 1 &&
        w.sets.every((s) => sameTokens(s.value, sqlTokens('?'))) &&
        sameTokens(w.where, sqlTokens("mode = 'paper' AND sol = ?"));
      if (!setsSol && (w.kind !== 'insert' || rel !== 'storage/repo-server.ts')) {
        out.push(
          `${rel}: only repo-server.ts writes the ledger accounts, once, at the setup, and only repo-settle.ts moves the paper SOL (sol = ?, updated_at = ? WHERE mode = 'paper' AND sol = ?); transfers come with Phase 8`,
        );
      }
    } else if (w.table === 'fills' || w.table === 'attempts' || w.table === 'cost_lines') {
      if (w.kind !== 'insert' || rel !== SETTLE_FILE) {
        out.push(`${rel}: only repo-settle.ts adds fills, attempts and cost lines (T3); none is changed or deleted`);
      }
    } else if (w.table === 'shadow_fills') {
      if (w.kind !== 'insert' || rel !== SHADOW_FILE) {
        out.push(`${rel}: only repo-shadow.ts adds shadow fills (step 8i); none is changed or deleted`);
      }
    } else if (TELEGRAM_TABLES.has(w.table)) {
      out.push(...telegramWriteProblems(rel, w));
    } else if (w.table === 'owner_requests') {
      out.push(...requestWriteProblems(rel, w));
    } else if (w.table === 'positions') {
      if (rel === SETTLE_FILE) {
        out.push(...settleMoveProblems(rel, w));
        continue;
      }
      if (rel !== 'storage/repo-book.ts' || w.kind === 'delete') {
        out.push(`${rel}: only repo-book.ts writes positions (and repo-settle.ts, T3's moves), and none is deleted`);
        continue;
      }
      if (w.kind === 'update') {
        if (w.sets.some((s) => s.column === null)) {
          out.push(`${rel}: set each column of positions on its own (no (a, b) = (...))`);
        }
        if (new Set(named).size !== named.length) {
          out.push(`${rel}: set each column of positions once (SQLite takes the last of two)`);
        }
        if (items('status').some((s) => !sameTokens(s.value, sqlTokens("'closed'")))) {
          out.push(`${rel}: a position's status is written only as 'closed' in this step (never 'stuck', 'opening' or a parameter; T3 adds its own)`);
        }
        // until T3: only an opening position is closed (the abandon), and only the abandon moves its money (review S, risk 5).
        // The pinned start is a whole clause: the WHERE ends there or goes on with AND, so nothing continues its last
        // comparison (`status = 'opening' = 0` reads as `(status = 'opening') = 0`; review S confirmation, security S8)
        const fromOpening =
          sameTokens(w.where.slice(0, OPENING_WHERE.length), OPENING_WHERE) &&
          (w.where.length === OPENING_WHERE.length || isWordToken(w.where[OPENING_WHERE.length], 'and')) &&
          !w.where.some((t) => isWordToken(t, 'or'));
        if (has('status') && !fromOpening) {
          out.push(`${rel}: a position is closed here only from opening (WHERE id = ? AND status = 'opening' ..., no OR), the abandon`);
        }
        if (has(...POSITION_MONEY) && !has('status')) {
          out.push(`${rel}: a position's amounts move here only with its abandon (T3 adds its own reviewed writes)`);
        }
        if (items('exit_seq').some((s) => !sameTokens(s.value, sqlTokens('exit_seq + 1')))) {
          out.push(`${rel}: a position's exit number only moves up by one (exit_seq + 1)`);
        }
        if (has('id', 'mint', 'strategy', 'mode', 'opened_at', 'max_spend', 'p95_exit_cost')) {
          out.push(`${rel}: a position keeps its id, mint, strategy, mode, opening time, held-back spend and p95 exit cost`);
        }
      }
    } else if (w.table === 'intents' || w.table === 'risk_decisions') {
      if (w.kind !== 'insert' || rel !== 'storage/repo-orders.ts') {
        out.push(`${rel}: only repo-orders.ts adds intents and decisions; none is changed or deleted`);
      }
    } else if (w.table === 'approvals') {
      const issues = w.kind === 'insert' && rel === 'storage/repo-orders.ts';
      const consumes =
        w.kind === 'update' &&
        rel === 'storage/repo-redeem.ts' &&
        w.sets.length === 2 &&
        items('consumed_at').length === 1 &&
        items('consumed_slot').length === 1 &&
        w.sets.every((s) => sameTokens(s.value, sqlTokens('?'))) &&
        sameTokens(w.where, sqlTokens('token_id = ? AND consumed_at IS NULL'));
      if (!issues && !consumes) {
        out.push(`${rel}: only repo-orders.ts adds approvals, and only repo-redeem.ts uses one (consumed_at = ?, consumed_slot = ? WHERE token_id = ? AND consumed_at IS NULL)`);
      }
    } else if (w.table === 'orders') {
      // T3's status moves (step 8a): status = '<to>', updated_at = ? WHERE id = ? AND status = '<from>', a pinned pair
      const status = items('status');
      const to = status.length === 1 && status[0] !== undefined ? literalOf(status[0].value, ORDER_STATUS_LIST) : null;
      const from = ORDER_STATUS_LIST.find((s) => sameTokens(w.where, sqlTokens(`id = ? AND status = '${s}'`))) ?? null;
      const moves =
        rel === SETTLE_FILE &&
        w.kind === 'update' &&
        w.sets.length === 2 &&
        items('updated_at').length === 1 &&
        sameTokens(items('updated_at')[0]?.value ?? [], sqlTokens('?')) &&
        to !== null &&
        from !== null &&
        ORDER_MOVES.includes(`${from}>${to}`);
      if (!moves && (w.kind !== 'insert' || rel !== 'storage/repo-redeem.ts')) {
        out.push(
          `${rel}: only repo-redeem.ts adds orders, only repo-settle.ts moves their status (status = '<to>', updated_at = ? WHERE id = ? AND status = '<from>': ${ORDER_MOVES.join(', ')}), and none is deleted`,
        );
      }
    } else if (w.table === 'flags' || w.table === 'strategy_modes' || w.table === 'day_state') {
      if (w.kind !== 'update') {
        out.push(
          w.table === 'day_state'
            ? `${rel}: the day state rows are the migration's (no INSERT or DELETE)`
            : `${rel}: the flags row and the strategy modes are the migration's (no INSERT or DELETE)`,
        );
        continue;
      }
      if (w.sets.some((s) => s.column === null)) {
        out.push(`${rel}: set each column of ${w.table} on its own (no (a, b) = (...))`);
      }
      if (new Set(named).size !== named.length) {
        out.push(`${rel}: set each column of ${w.table} once (SQLite takes the last of two)`);
      }
      if (w.table === 'flags') {
        const kill = items('kill');
        const paused = items('paused');
        if (kill.some((s) => !sameTokens(s.value, one)) && rel !== 'storage/repo-server.ts') {
          out.push(`${rel}: only repo-server.ts clears KILL (anywhere else kill = 1 only)`);
        }
        if (kill.length === 0 && has('kill_at', 'kill_source', 'kill_audit_id')) {
          out.push(`${rel}: kill_at, kill_source and kill_audit_id change only together with kill`);
        }
        if (paused.some((s) => !sameTokens(s.value, one)) && rel !== 'storage/repo-owner.ts') {
          out.push(`${rel}: only repo-owner.ts clears the pause (anywhere else paused = 1 only)`);
        }
        if (paused.length === 0 && has('paused_at')) {
          out.push(`${rel}: paused_at changes only together with paused`);
        }
        if (has('halt_cleared_at') && !OWNER_WRITERS.includes(rel)) {
          out.push(`${rel}: only repo-owner.ts and repo-server.ts record when halts were lifted (it starts the recovery wait)`);
        }
      } else if (w.table === 'day_state') {
        if (!DAY_STATE_WRITERS.includes(rel)) {
          out.push(`${rel}: only repo-observe.ts, repo-jump.ts, repo-owner.ts and repo-server.ts write the day state`);
        }
        // the confirmation's writer only clears a held jump: exactly these columns, from a held row
        const clearsHold =
          w.sets.length === CLEAR_HOLD_SETS.length &&
          CLEAR_HOLD_SETS.every(([column, value]) => {
            const set = items(column);
            return set.length === 1 && set[0] !== undefined && sameTokens(set[0].value, sqlTokens(value));
          }) &&
          sameTokens(w.where, sqlTokens('mode = ? AND jump_pending = 1'));
        if (rel === 'storage/repo-jump.ts' && !clearsHold) {
          out.push(`${rel}: repo-jump.ts only clears a held jump (jump_pending = 0, the held pair NULL, the acknowledgement and updated_at from parameters, WHERE mode = ? AND jump_pending = 1)`);
        }
        // the jump columns only from the observation (which refuses a clear in its code) and the confirmation
        // (its pinned UPDATE): the owner's writers are reachable from Telegram (security N1, the W-fix re-check)
        if (has(...JUMP_COLUMNS) && rel !== 'storage/repo-observe.ts' && rel !== 'storage/repo-jump.ts') {
          out.push(`${rel}: only repo-observe.ts and repo-jump.ts set the jump columns of day_state (the owner's and the server's writers never touch a held jump)`);
        }
        // the engine's writer sets it from a parameter and refuses a lift in its code (repo-observe.ts); a written 0 is a lift
        const lifts = items('streak_halt').some((s) => !sameTokens(s.value, one) && !sameTokens(s.value, sqlTokens('?')));
        if (lifts && !OWNER_WRITERS.includes(rel)) {
          out.push(`${rel}: only repo-owner.ts and repo-server.ts lift the two-day halt (streak_halt set to anything but 1)`);
        }
      } else {
        const mode = items('mode');
        const demotes =
          rel === 'storage/repo-flags.ts' &&
          mode.length > 0 &&
          mode.every((s) => sameTokens(s.value, sqlTokens("'paper'"))) &&
          sameTokens(w.where, sqlTokens("strategy = ? AND mode = 'live'"));
        if (mode.length > 0 && rel !== 'storage/repo-owner.ts' && !demotes) {
          out.push(`${rel}: only repo-owner.ts sets a strategy's mode (repo-flags.ts only demotes: mode = 'paper' WHERE strategy = ? AND mode = 'live')`);
        }
        if (mode.length === 0 && has('changed_by', 'changed_at')) {
          out.push(`${rel}: changed_by and changed_at change only together with the mode`);
        }
        if (items('gate_since').some((s) => !sameTokens(s.value, sqlTokens('max(gate_since, ?)')))) {
          out.push(`${rel}: a gate start only moves later (gate_since = max(gate_since, ?))`);
        }
        if (has('strategy')) {
          out.push(`${rel}: a strategy's row keeps its strategy`);
        }
      }
    }
  }
  return out;
}

interface TypedRuleResult {
  readonly problems: string[];
  /** Handle calls the constant-SQL rule checked. */
  readonly calls: number;
  /** Writes (INSERT, UPDATE, DELETE) the write rules read. */
  readonly writes: number;
  /** Values of a handle's type whose use was checked. */
  readonly uses: number;
  /** Direct calls to a restricted file's functions. */
  readonly restrictedCalls: number;
  /** Calls of the chain's row writer whose actor was checked. */
  readonly auditCalls: number;
  /** Calls of the owner's transactions whose actor was checked (step 8h). */
  readonly ownerCalls: number;
  /** What the Phase 3 record files write, each `file kind table` once (A9). */
  readonly ownWrites: ReadonlySet<string>;
}

/** The expression is the callee of a call: `f(...)` or `ns.f(...)`. */
const isDirectCallee = (e: ts.Node): boolean => ts.isCallExpression(e.parent) && e.parent.expression === e;

/** The name of the function a node is in: a function declaration's, or the variable's an arrow or function is assigned to. */
const enclosingFunctionName = (n: ts.Node): string | null => {
  for (let p: ts.Node | undefined = n.parent; p !== undefined; p = p.parent) {
    if (ts.isFunctionDeclaration(p)) {
      return p.name?.text ?? null;
    }
    if (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) {
      return ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name) ? p.parent.name.text : null;
    }
  }
  return null;
};

/**
 * A2 in chain/decode.ts (R1 re-check, security 2): the module-private TEXTS map is named in its declaration, in
 * `untrusted` as `TEXTS.set(...)` and in `untrustedText` as `TEXTS.get(...)`, nowhere else: a second reader of the
 * texts, or the map handed out, would read log lines past the one named reader.
 */
const decodeTextsUse = (id: ts.Identifier): boolean => {
  const p = id.parent;
  if (ts.isVariableDeclaration(p) && p.name === id) {
    return true; // a declaration reads nothing: a shadowing one elsewhere is another map, its reads still held here
  }
  // its one caller skips TEXTS as a member name (isPropertyName), so in a member access here TEXTS is the object
  if (!ts.isPropertyAccessExpression(p) || !isDirectCallee(p)) {
    return false;
  }
  const owner = enclosingFunctionName(id);
  return (p.name.text === 'get' && owner === 'untrustedText') || (p.name.text === 'set' && owner === 'untrusted');
};

/**
 * The typed rules, with the type checker, so the wrapper's methods are told apart from a map's get:
 * - constant SQL (review O, security condition 4; reviews P, condition 8a): every use of a handle's
 *   get, all, run or script is a direct call (no alias, no reference, no [] access, no
 *   destructuring), and only in the files of SQL_FILE: everything else calls a repository. Its SQL is
 *   a literal, or a top-level const of a source file built from literals, other such consts,
 *   templates and + (never a value: values go in parameters), and the text it adds up to has no
 *   conflict clause; the schema runner may also run a migration's own `sql` (each is pinned by its
 *   sha256). A get, all, run or script on a value of type any is refused (with "any" banned, only
 *   JSON.parse and the like make one);
 * - which file writes what (writeProblems; review Q, security finding 2), read from that same text;
 * - a database handle keeps its type (review Q, security finding 4): a value with a handle's methods
 *   has them called directly, goes only to a parameter typed Reader, Tx or Db of storage/sqlite.ts
 *   (or a type parameter constrained to one), and is kept only where the type is one of those (a
 *   variable, field, property, element or return value; one without a written type keeps the
 *   handle's own). So Reflect, Object.*, an assertion or a hand-written structural type cannot carry
 *   it past the rules above, and only sqlite.ts extends or implements the handle types;
 * - a restricted file's functions (RESTRICTED_FILES) are only called where they are imported, never
 *   exported again, aliased, stored, bound or passed on, and a namespace import of one is used only
 *   as ns.name(...) (review Q, security finding 1c);
 * - each writer of the audit chain writes only as its own actors (AUDIT_ACTORS; re-check, R1);
 * - nothing calls a value of type any: its arguments, a handle among them, would go unchecked
 *   (re-check, R2; with "any" and `arguments` banned, only JSON.parse, Reflect and the like make one).
 * Returns the problems, and how much each rule saw (so a rule that sees nothing fails).
 */
export function sqlProblems(program: ts.Program, srcRoot: string): TypedRuleResult {
  const checker = program.getTypeChecker();
  const relOf = (sf: ts.SourceFile): string => path.relative(srcRoot, sf.fileName).split(path.sep).join('/');
  const isHandleMethod = (symbol: ts.Symbol | undefined): boolean =>
    symbol !== undefined &&
    SQL_METHODS.has(symbol.name) &&
    (symbol.declarations ?? []).some(
      (d) => ts.isMethodSignature(d) && ts.isInterfaceDeclaration(d.parent) && HANDLE_TYPES.has(d.parent.name.text) && relOf(d.getSourceFile()) === SQLITE_FILE,
    );
  const isTopLevelConst = (d: ts.VariableDeclaration): boolean =>
    ts.isVariableDeclarationList(d.parent) &&
    (d.parent.flags & ts.NodeFlags.Const) !== 0 &&
    ts.isVariableStatement(d.parent.parent) &&
    ts.isSourceFile(d.parent.parent.parent);
  /** The text a constant SQL expression adds up to, or null when it is not one. */
  const constantText = (expr: ts.Expression, seen: Set<ts.Node>): string | null => {
    const e = ts.isParenthesizedExpression(expr) ? expr.expression : expr;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) {
      return e.text;
    }
    if (ts.isTemplateExpression(e)) {
      let out = e.head.text;
      for (const span of e.templateSpans) {
        const part = constantText(span.expression, seen);
        if (part === null) {
          return null;
        }
        out += part + span.literal.text;
      }
      return out;
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = constantText(e.left, seen);
      const right = constantText(e.right, seen);
      return left === null || right === null ? null : left + right;
    }
    if (ts.isIdentifier(e)) {
      let symbol = checker.getSymbolAtLocation(e);
      if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
        symbol = checker.getAliasedSymbol(symbol);
      }
      const d = symbol?.valueDeclaration;
      if (d === undefined || !ts.isVariableDeclaration(d) || d.initializer === undefined || !isTopLevelConst(d) || relOf(d.getSourceFile()).startsWith('..') || seen.has(d)) {
        return null;
      }
      seen.add(d);
      return constantText(d.initializer, seen);
    }
    return null;
  };
  /**
   * The runner's own scripts: `m.sql` where m is a Migration of storage/migrations.ts, or a top-level
   * const of that file (the version table, built from schema fragments). Each one's exact text is
   * pinned by its sha256 in a test, which is what makes it constant.
   */
  const isPinnedScript = (e: ts.Expression): boolean => {
    if (ts.isPropertyAccessExpression(e)) {
      return (
        e.name.text === 'sql' &&
        (checker.getSymbolAtLocation(e.name)?.declarations ?? []).some(
          (d) => ts.isPropertySignature(d) && ts.isInterfaceDeclaration(d.parent) && d.parent.name.text === 'Migration' && relOf(d.getSourceFile()) === 'storage/migrations.ts',
        )
      );
    }
    const d = ts.isIdentifier(e) ? checker.getSymbolAtLocation(e)?.valueDeclaration : undefined;
    return d !== undefined && ts.isVariableDeclaration(d) && isTopLevelConst(d) && relOf(d.getSourceFile()) === 'storage/migrations.ts';
  };
  /** An object literal on the left of `=` (perhaps inside another one there): a destructuring assignment. */
  const isAssignmentTarget = (literal: ts.Node): boolean => {
    let child = literal;
    let parent = literal.parent;
    while (ts.isParenthesizedExpression(parent)) {
      child = parent;
      parent = parent.parent;
    }
    if (ts.isBinaryExpression(parent)) {
      return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.left === child;
    }
    return ts.isObjectLiteralExpression(literal) && ts.isPropertyAssignment(parent) && parent.initializer === child && isAssignmentTarget(parent.parent);
  };
  /** The type a destructuring pattern takes apart: the value it is given, or the parameter's own type. */
  const destructured = (pattern: ts.ObjectBindingPattern): ts.Type | undefined => {
    const owner = pattern.parent;
    if (ts.isVariableDeclaration(owner)) {
      return owner.initializer === undefined ? undefined : checker.getTypeAtLocation(owner.initializer);
    }
    return ts.isParameter(owner) || ts.isBindingElement(owner) ? checker.getTypeAtLocation(owner) : undefined;
  };

  // ---- a handle keeps its type
  const isHandleInterface = (d: ts.Declaration): boolean => ts.isInterfaceDeclaration(d) && HANDLE_TYPES.has(d.name.text) && relOf(d.getSourceFile()) === SQLITE_FILE;
  /** The value has a handle's methods: it is, or may be, a database handle. */
  const carriesHandle = (type: ts.Type): boolean => (type.isUnion() ? type.types.some(carriesHandle) : [...SQL_METHODS].some((m) => isHandleMethod(type.getProperty(m))));
  /** Reader, Tx or Db of storage/sqlite.ts (undefined or null besides is fine), or a type parameter constrained to one. */
  const isHandleSlot = (type: ts.Type): boolean => {
    if ((type.flags & ts.TypeFlags.TypeParameter) !== 0) {
      const constraint = checker.getBaseConstraintOfType(type);
      return constraint !== undefined && constraint !== type && isHandleSlot(constraint);
    }
    if (type.isUnion()) {
      const rest = type.types.filter((t) => (t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) === 0);
      return rest.length > 0 && rest.every(isHandleSlot);
    }
    return (type.getSymbol()?.declarations ?? []).some(isHandleInterface);
  };
  /** The written type of the parameter an argument goes to (in the declaration, before inference); none for a rest parameter or one with no type written. */
  const parameterType = (call: ts.CallExpression | ts.NewExpression, arg: ts.Expression): ts.Type | undefined => {
    const args: readonly ts.Expression[] = call.arguments ?? [];
    const parameter = checker.getResolvedSignature(call)?.getDeclaration()?.parameters[args.indexOf(arg)];
    return parameter?.type === undefined || parameter.dotDotDotToken !== undefined ? undefined : checker.getTypeFromTypeNode(parameter.type);
  };
  const PASSES_ON = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.CommaToken]);
  const COMPARES = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
  /** Why this use of a value with a handle's type could hand the handle on under another type, or null. */
  const handleUseProblem = (use: ts.Expression): string | null => {
    const p = use.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === use) {
      // a method is called, never taken; a data property (db.file) is only read
      const data = (checker.getSymbolAtLocation(p.name)?.declarations ?? []).every((d) => ts.isPropertySignature(d));
      return isDirectCallee(p) || data ? null : "call a database handle's methods directly (no reference, .call or .bind)";
    }
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(use) === true) {
      const slot = parameterType(p, use);
      return slot !== undefined && isHandleSlot(slot) ? null : 'a database handle goes only to a parameter typed Reader, Tx or Db (or a type parameter constrained to one)';
    }
    if (ts.isAsExpression(p) || ts.isTypeAssertionExpression(p) || ts.isSatisfiesExpression(p)) {
      return 'no type assertion on a database handle';
    }
    if (ts.isVariableDeclaration(p) && p.initializer === use && !ts.isIdentifier(p.name)) {
      return 'do not destructure a database handle';
    }
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === use) {
      return null; // written to: what is written is checked
    }
    const kept =
      ((ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isParameter(p)) && p.initializer === use) ||
      ts.isReturnStatement(p) ||
      (ts.isArrowFunction(p) && p.body === use) ||
      (ts.isPropertyAssignment(p) && p.initializer === use) ||
      ts.isShorthandPropertyAssignment(p) ||
      ts.isArrayLiteralExpression(p) ||
      (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === use);
    if (kept) {
      const slot = checker.getContextualType(use);
      return slot === undefined || isHandleSlot(slot) ? null : 'a database handle is kept only where the type is Reader, Tx or Db';
    }
    // it flows on inside a larger expression of the handle's type (checked in turn), or is only tested
    const passes =
      (ts.isBinaryExpression(p) && (PASSES_ON.has(p.operatorToken.kind) || COMPARES.has(p.operatorToken.kind))) ||
      ts.isConditionalExpression(p) ||
      ts.isAwaitExpression(p) ||
      ts.isExpressionStatement(p) ||
      ts.isExportAssignment(p) ||
      ts.isTypeOfExpression(p) ||
      ts.isVoidExpression(p) ||
      (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) ||
      ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) && p.expression === use);
    return passes ? null : 'a database handle goes only to a parameter, variable or return value typed Reader, Tx or Db, or has its methods called';
  };
  /** A value expression whose own type is read (a name that is only a key, a declaration or a type is not one). */
  const isValueExpression = (node: ts.Node): node is ts.Expression =>
    ts.isIdentifier(node) ? !isPropertyName(node) && !isDeclarationName(node) && !inTypeContext(node) : ts.isExpression(node) && !inTypeContext(node);

  // ---- a restricted file's functions are only called
  const resolvedSymbol = (symbol: ts.Symbol | undefined): ts.Symbol | undefined =>
    symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
  /** The restricted file a function comes from, or null (for its data and for everything else). */
  const restrictedFunctionFile = (symbol: ts.Symbol | undefined): string | null => {
    const target = resolvedSymbol(symbol);
    const d = target?.valueDeclaration;
    if (target === undefined || d === undefined || !Object.hasOwn(RESTRICTED_FILES, relOf(d.getSourceFile()))) {
      return null;
    }
    return checker.getTypeOfSymbolAtLocation(target, d).getCallSignatures().length > 0 ? relOf(d.getSourceFile()) : null;
  };
  const isRestrictedNamespace = (symbol: ts.Symbol | undefined): boolean =>
    (resolvedSymbol(symbol)?.declarations ?? []).some((d) => ts.isSourceFile(d) && Object.hasOwn(RESTRICTED_FILES, relOf(d)));

  const problems: string[] = [];
  let calls = 0;
  let writes = 0;
  let uses = 0;
  let restrictedCalls = 0;
  let auditCalls = 0;
  let ownerCalls = 0;
  const ownWrites = new Set<string>();
  for (const sf of program.getSourceFiles()) {
    const rel = relOf(sf);
    if (sf.isDeclarationFile || rel.startsWith('..') || rel === SQLITE_FILE) {
      continue;
    }
    const checkCall = (access: ts.PropertyAccessExpression, method: string): void => {
      const call = access.parent;
      if (!ts.isCallExpression(call) || call.expression !== access) {
        problems.push(`${rel}: call ${method} directly on the database handle (no alias and no reference)`);
        return;
      }
      calls += 1;
      if (!SQL_FILE.test(rel)) {
        problems.push(`${rel}: only the storage repositories run SQL (storage/repo-*.ts); everything else calls them`);
      }
      const arg = call.arguments[0];
      if (method === 'script' && rel === 'storage/migrations.ts' && arg !== undefined && isPinnedScript(arg)) {
        return;
      }
      const text = arg === undefined ? null : constantText(arg, new Set());
      if (text === null) {
        problems.push(`${rel}: the SQL of ${method} must be a literal or a top-level const built from literals (values go in parameters)`);
      } else if (CONFLICT_CLAUSE.test(text)) {
        problems.push(`${rel}: no OR REPLACE, OR IGNORE or other conflict clause in SQL (ON CONFLICT (...) DO NOTHING or DO UPDATE instead)`);
      } else {
        const read = sqlWrites(sqlTokens(text));
        writes += read.length;
        problems.push(...writeProblems(rel, text));
        if (Object.hasOwn(OWN_TABLES, rel)) {
          read.forEach((w) => ownWrites.add(`${rel} ${w.kind} ${String(w.table)}`));
          // A9: the conflict clause runs in addHour alone (it says "stored already" there; elsewhere it would hide a lost row)
          if (sqlTokens(text).some((t) => isWordToken(t, 'conflict')) && enclosingFunctionName(call) !== OWN_CONFLICT.from) {
            problems.push(`${rel}: ${OWN_CONFLICT.text} runs only in ${OWN_CONFLICT.from} (A9)`);
          }
        }
      }
    };
    const visit = (node: ts.Node): void => {
      if (isValueExpression(node) && !ts.isParenthesizedExpression(node.parent) && !ts.isNonNullExpression(node.parent) && carriesHandle(checker.getTypeAtLocation(node))) {
        uses += 1;
        const problem = handleUseProblem(node);
        if (problem !== null) {
          problems.push(`${rel}: ${problem}`);
        }
      }
      if (ts.isHeritageClause(node) && node.types.some((t) => carriesHandle(checker.getTypeAtLocation(t)))) {
        problems.push(`${rel}: only storage/sqlite.ts extends or implements Reader, Tx or Db (a look-alike type carries a handle past the rules)`);
      }
      if (ts.isCallExpression(node)) {
        if ((checker.getTypeAtLocation(node.expression).flags & ts.TypeFlags.Any) !== 0) {
          problems.push(`${rel}: a call of a value of type any (its arguments, a database handle among them, would go unchecked)`);
        }
        const callee = resolvedSymbol(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression));
        const d = callee?.valueDeclaration;
        if (d !== undefined && ts.isFunctionDeclaration(d) && d.name?.text === 'appendAuditRow' && relOf(d.getSourceFile()) === 'storage/audit-chain.ts' && rel !== 'storage/audit-chain.ts') {
          // the actor is the third argument: its type must be one of the file's own literals, or a union of them
          auditCalls += 1;
          const allowed = AUDIT_ACTORS[rel];
          const actor = node.arguments[2];
          const type = actor === undefined ? undefined : checker.getTypeAtLocation(actor);
          const parts = type === undefined ? [] : type.isUnion() ? type.types : [type];
          if (allowed === undefined || parts.length === 0 || !parts.every((t) => t.isStringLiteral() && allowed.includes(t.value))) {
            const who = allowed === undefined ? "nobody (this file is not one of the chain's writers)" : allowed.join(' or ');
            problems.push(`${rel}: appendAuditRow's actor here must be ${who}, as a literal type (never a string or a wider union)`);
          }
          // the action is the fourth argument: where the file has one action, its type must be that literal
          const actions = Object.hasOwn(AUDIT_ACTIONS, rel) ? AUDIT_ACTIONS[rel] : undefined;
          const action = node.arguments[3];
          const actionType = action === undefined ? undefined : checker.getTypeAtLocation(action);
          const actionParts = actionType === undefined ? [] : actionType.isUnion() ? actionType.types : [actionType];
          if (actions !== undefined && (actionParts.length === 0 || !actionParts.every((t) => t.isStringLiteral() && actions.includes(t.value)))) {
            problems.push(`${rel}: appendAuditRow's action here must be ${actions.join(' or ')}, as a literal type (never a string or a wider union)`);
          }
        }
        const ownerTx = d !== undefined && ts.isFunctionDeclaration(d) && OWNER_TX_FUNCTIONS.has(d.name?.text ?? '') && relOf(d.getSourceFile()) === OWNER_TX_FILE;
        if (ownerTx && rel !== OWNER_TX_FILE) {
          // the owner's actor is fixed by the importer (s.1.2; review W2, security 1): the second argument, written in place
          ownerCalls += 1;
          const want = rel === 'app/owner.ts' ? 'owner-telegram' : rel.startsWith('cli/') ? 'owner-server' : null;
          const actor = node.arguments[1];
          if (want === null || actor === undefined || !ts.isStringLiteral(actor) || actor.text !== want) {
            problems.push(`${rel}: the owner's transactions take the actor ${want === null ? 'of nobody here (only app/owner.ts and cli/ call them)' : `'${want}'`}, written as that literal in the call`);
          }
        }
      }
      const parent = node.parent; // undefined only at the file itself
      const imported = ts.isIdentifier(node) && (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent));
      if (ts.isIdentifier(node) && !imported && !inTypeContext(node)) {
        const symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === node ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
        const from = restrictedFunctionFile(symbol);
        if (from !== null && from !== rel) {
          // ns.f(...) is the call of f; anything but a direct call hands the function on
          const use = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
          if (isDirectCallee(use)) {
            restrictedCalls += 1;
          } else {
            problems.push(`${rel}: ${node.text} of ${from} is only called where it is imported, never handed on (no export, alias, value, binding or callback)`);
          }
        } else if (from === null && isRestrictedNamespace(symbol) && !(ts.isPropertyAccessExpression(parent) && parent.expression === node)) {
          problems.push(`${rel}: a restricted file's namespace is used only as ${node.text}.name(...)`);
        }
      }
      if (ts.isPropertyAccessExpression(node) && SQL_METHODS.has(node.name.text)) {
        if ((checker.getTypeAtLocation(node.expression).flags & ts.TypeFlags.Any) !== 0) {
          problems.push(`${rel}: .${node.name.text} on a value of type any (a database handle keeps its type)`);
        } else if (isHandleMethod(checker.getSymbolAtLocation(node.name))) {
          checkCall(node, node.name.text);
        }
      } else if (ts.isElementAccessExpression(node)) {
        const type = checker.getTypeAtLocation(node.expression);
        if ([...SQL_METHODS].some((m) => isHandleMethod(type.getProperty(m)))) {
          problems.push(`${rel}: a database handle is used through its named methods only (no [] access)`);
        }
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const key = node.propertyName ?? node.name;
        if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && SQL_METHODS.has(key.text) && isHandleMethod(destructured(node.parent)?.getProperty(key.text))) {
          problems.push(`${rel}: do not take ${key.text} off a database handle`);
        }
      } else if ((ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node)) && isAssignmentTarget(node.parent)) {
        // ({ run } = tx) or ({ run: r } = tx): a destructuring assignment
        const name = node.name;
        if (ts.isIdentifier(name) && SQL_METHODS.has(name.text) && isHandleMethod(checker.getPropertySymbolOfDestructuringAssignment(name))) {
          problems.push(`${rel}: do not take ${name.text} off a database handle`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { problems, calls, writes, uses, restrictedCalls, auditCalls, ownerCalls, ownWrites };
}

export interface NoCatchResult {
  readonly problems: string[];
  /** Transaction callbacks found in app/ and cli/. */
  readonly callbacks: number;
  /** Function bodies followed from them. */
  readonly followed: number;
}

/**
 * No catch inside a transaction (C32; STORAGE_DESIGN s.16.7.4), with the type checker, over app/ and
 * cli/. A repository's precondition refusal is thrown before its statement runs, so the runtime
 * backstop (a statement that threw sinks its transaction even if caught) cannot see it being
 * swallowed; this rule can:
 * 1. the argument of every call of Db.transaction (resolved to storage/sqlite.ts) is an arrow function
 *    or a function expression written in place;
 * 2. its body, nested functions included, has no try statement and calls no member named catch, then
 *    or finally;
 * 3. every call (or `new`) in it of a function, method or class declared in app/ or cli/ is followed,
 *    with a visited set, and that body is held to rules 2 to 4; a function value of app/ or cli/ that
 *    cannot be followed (a parameter, or a variable that holds no function written in place) is never
 *    called there (6e-4: a planner handed in as a closure would run unseen). Review W (security W2 note
 *    2): a call through the lib's call, apply or bind, or through Reflect.apply or Reflect.construct, is a
 *    call of the function it hands on, and a cast or parentheses change nothing; a function of app/ or
 *    cli/ handed on by name (to map, say) is followed too, and a function value the rule cannot follow is
 *    handed only to code it follows; a function it cannot name (an element, the result of a call) is
 *    never called;
 * 4. an argument that could hand the transaction on is passed only to a function declared in
 *    storage/, app/ or cli/ (followed by rule 3) or in TypeScript's own lib files (Promise's members
 *    excepted): a function written in place, any value that can be called (a closure over the
 *    transaction kept in a variable, a bound function), and any value that holds a Reader, Tx or Db
 *    of storage/sqlite.ts (the handle itself, or an object or array holding one, three levels deep).
 *    So an interface method, a parameter or a variable of function type never receives the
 *    transaction or a closure over it (review U, security 1: a closure in a variable, an object
 *    holding the handle and a bound function used to get past). A lib method called on a value that
 *    holds the handle (`[tx].forEach(f)`) gets only a function written in place or one of storage/,
 *    app/ or cli/ with a body (review W);
 * 5. in storage/ (sqlite.ts and migrations.ts excepted) every catch block ends with a throw.
 * LIMIT, written down: code behind an interface or reached through `this` is not followed; rule 4
 * keeps the transaction and every function value from it, but not a handle hidden deeper than three
 * levels or behind a type rewritten by hand (app/ has no classes with such methods), nor one inside a
 * lib container (a Map or a Set) or stored outside the callback (in an outer variable or property, or
 * pushed into an outer array) and read later by code behind an interface; review is the guard there.
 */
export function noCatchProblems(program: ts.Program, srcRoot: string): NoCatchResult {
  const checker = program.getTypeChecker();
  const relOf = (sf: ts.SourceFile): string => path.relative(srcRoot, sf.fileName).split(path.sep).join('/');
  const inSrc = (rel: string): boolean => !rel.startsWith('..') && !path.isAbsolute(rel);
  const problems: string[] = [];
  let callbacks = 0;
  let followed = 0;
  const visited = new Set<ts.Node>();

  const declarationOf = (callee: ts.Expression): ts.Declaration | undefined => {
    const at = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    let symbol = checker.getSymbolAtLocation(at);
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  };
  /** The body a call of this declaration runs, when it is one the rule can follow. */
  const bodyOf = (d: ts.Declaration): ts.Node | undefined => {
    if ((ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && d.body !== undefined) {
      return d.body;
    }
    if (ts.isVariableDeclaration(d) && d.initializer !== undefined && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) {
      return d.initializer.body;
    }
    if (ts.isClassDeclaration(d)) {
      return d.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m))?.body;
    }
    return undefined;
  };
  const folderOf = (rel: string): string => rel.split('/')[0] ?? '';
  const isPromiseMember = (d: ts.Declaration): boolean => {
    for (let n: ts.Node | undefined = d.parent; n !== undefined; n = n.parent) {
      if ((ts.isInterfaceDeclaration(n) || ts.isClassDeclaration(n)) && n.name !== undefined && n.name.text.includes('Promise')) {
        return true;
      }
    }
    return false;
  };
  const isHandleType = (type: ts.Type): boolean =>
    (type.isUnion() ? type.types : [type]).some((t) => {
      const symbol = t.getSymbol() ?? t.aliasSymbol;
      return symbol !== undefined && HANDLE_TYPES.has(symbol.name) && (symbol.declarations ?? []).some((d) => relOf(d.getSourceFile()) === SQLITE_FILE);
    });
  /** The handle itself, or an object or array whose properties or elements hold one, up to `depth` levels down. */
  const holdsHandle = (type: ts.Type, depth: number): boolean =>
    isHandleType(type) ||
    (depth > 0 &&
      (type.isUnion() ? type.types : [type]).some(
        (t) =>
          [t.getNumberIndexType(), t.getStringIndexType()].some((e) => e !== undefined && holdsHandle(e, depth - 1)) ||
          t.getProperties().some((p) => {
            const d = p.valueDeclaration ?? p.declarations?.[0];
            return d !== undefined && holdsHandle(checker.getTypeOfSymbolAtLocation(p, d), depth - 1);
          }),
      ));
  const isCallable = (type: ts.Type): boolean => (type.isUnion() ? type.types : [type]).some((t) => t.getCallSignatures().length > 0);
  /** Rule 4: an argument that could hand the transaction on. */
  const handsOn = (a: ts.Expression): boolean => {
    if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) {
      return true;
    }
    const type = checker.getTypeAtLocation(a);
    return isCallable(type) || holdsHandle(type, 3);
  };
  const isTransactionCall = (call: ts.CallExpression): boolean => {
    if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'transaction') {
      return false;
    }
    const d = declarationOf(call.expression);
    return d !== undefined && relOf(d.getSourceFile()) === SQLITE_FILE;
  };

  /** Parentheses, casts and `!` change no call: the expression under them is what runs. */
  const strip = (e: ts.Expression): ts.Expression => {
    let x = e;
    while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isTypeAssertionExpression(x) || ts.isNonNullExpression(x) || ts.isSatisfiesExpression(x)) {
      x = x.expression;
    }
    return x;
  };
  const inLib = (d: ts.Declaration | undefined): d is ts.Declaration => d !== undefined && program.isSourceFileDefaultLibrary(d.getSourceFile());
  const isFunctionValue = (d: ts.Declaration): boolean => ts.isParameter(d) || ts.isVariableDeclaration(d) || ts.isBindingElement(d);
  const ofAppOrCli = (rel: string): boolean => inSrc(rel) && ['app', 'cli'].includes(folderOf(rel));
  /**
   * The function a call runs (review W, security W2 note 2): its callee, or, for the lib's call, apply and
   * bind and for Reflect.apply and Reflect.construct, the function they hand the call to.
   */
  const targetOf = (node: ts.CallExpression | ts.NewExpression): { readonly target: ts.Expression | undefined; readonly forwarded: boolean } => {
    const callee = strip(node.expression);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(callee) && inLib(declarationOf(callee))) {
      const name = callee.name.text;
      if (ts.isIdentifier(callee.expression) && callee.expression.text === 'Reflect' && (name === 'apply' || name === 'construct')) {
        const first = node.arguments[0];
        return { target: first === undefined ? undefined : strip(first), forwarded: true };
      }
      if (name === 'call' || name === 'apply' || name === 'bind') {
        return { target: strip(callee.expression), forwarded: true };
      }
    }
    return { target: callee, forwarded: false };
  };

  const checkBody = (rel: string, where: string, root: ts.Node): void => {
    const follow = (dRel: string, body: ts.Node): void => {
      if (!visited.has(body)) {
        visited.add(body);
        followed += 1;
        checkBody(dRel, `followed from ${rel}`, body);
      }
    };
    const visit = (node: ts.Node): void => {
      if (ts.isTryStatement(node)) {
        problems.push(`${rel}: no try inside a transaction callback (${where})`);
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = strip(node.expression);
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(callee) && ['catch', 'then', 'finally'].includes(callee.name.text)) {
          problems.push(`${rel}: no .${callee.name.text}( inside a transaction callback (${where})`);
        }
        const { target, forwarded } = targetOf(node);
        const d = target === undefined ? undefined : declarationOf(target);
        const dRel = d === undefined ? '' : relOf(d.getSourceFile());
        const body = d === undefined ? undefined : bodyOf(d);
        const unfollowable = d !== undefined && body === undefined && isFunctionValue(d);
        // a name, a namespace member (`lib.run`) or a forwarded target; an interface's methods resolve to signatures, not values
        if (unfollowable && ofAppOrCli(dRel)) {
          problems.push(`${rel}: a function value of app/ or cli/ (a parameter or a variable) is called inside a transaction callback, where the rule cannot follow it (${where})`);
        }
        // review W: a function the rule cannot name (an element, a call's result, a conditional) is never called
        const named =
          target === undefined ||
          ts.isIdentifier(target) ||
          ts.isPropertyAccessExpression(target) ||
          ts.isArrowFunction(target) ||
          ts.isFunctionExpression(target) ||
          target.kind === ts.SyntaxKind.SuperKeyword ||
          target.kind === ts.SyntaxKind.ImportKeyword;
        if (!named) {
          problems.push(`${rel}: a function the rule cannot name (an element, the result of a call, or another expression) is called inside a transaction callback (${where})`);
        }
        const args = node.arguments ?? [];
        const followedHere = body !== undefined && ofAppOrCli(dRel);
        if (args.some(handsOn)) {
          const ours = d !== undefined && body !== undefined && inSrc(dRel) && ['storage', 'app', 'cli'].includes(folderOf(dRel));
          const lib = inLib(d) && !isPromiseMember(d);
          if (!ours && !lib) {
            problems.push(`${rel}: the transaction, a function or a value holding the transaction goes only to a function of storage/, app/ or cli/, or of TypeScript's own lib (${where})`);
          }
        }
        // review W: a lib method on a value holding the transaction hands it to the function it is given
        if (!forwarded && ts.isPropertyAccessExpression(callee) && inLib(d) && holdsHandle(checker.getTypeAtLocation(callee.expression), 3)) {
          for (const a of args) {
            const s = strip(a);
            if (ts.isArrowFunction(s) || ts.isFunctionExpression(s) || !isCallable(checker.getTypeAtLocation(s))) {
              continue; // written in place (read where it stands), or no function at all
            }
            const da = ts.isIdentifier(s) || ts.isPropertyAccessExpression(s) ? declarationOf(s) : undefined;
            const aRel = da === undefined ? '' : relOf(da.getSourceFile());
            if (da === undefined || bodyOf(da) === undefined || !inSrc(aRel) || !['storage', 'app', 'cli'].includes(folderOf(aRel))) {
              problems.push(`${rel}: the transaction, a function or a value holding the transaction goes only to a function of storage/, app/ or cli/, or of TypeScript's own lib (a lib method on a value holding it calls the function it is given) (${where})`);
            }
          }
        }
        // review W: a function of app/ or cli/ handed on by name runs too, so it is followed; a function
        // value the rule cannot follow is handed only to code the rule follows (which never calls it unseen)
        for (const a of args) {
          const s = strip(a);
          const da = s !== target && (ts.isIdentifier(s) || ts.isPropertyAccessExpression(s)) ? declarationOf(s) : undefined;
          const aRel = da === undefined ? '' : relOf(da.getSourceFile());
          if (da === undefined || !ofAppOrCli(aRel)) {
            continue;
          }
          const aBody = bodyOf(da);
          if (aBody !== undefined) {
            follow(aRel, aBody);
          } else if (isFunctionValue(da) && isCallable(checker.getTypeAtLocation(s)) && !followedHere) {
            problems.push(`${rel}: a function value of app/ or cli/ (a parameter or a variable) is handed on inside a transaction callback to a function that calls it where the rule cannot follow it (${where})`);
          }
        }
        if (followedHere) {
          follow(dRel, body);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
  };

  for (const sf of program.getSourceFiles()) {
    const rel = relOf(sf);
    if (!inSrc(rel) || sf.isDeclarationFile) {
      continue;
    }
    const folder = folderOf(rel);
    if (folder === 'storage' && rel !== SQLITE_FILE && rel !== 'storage/migrations.ts') {
      const visitCatch = (node: ts.Node): void => {
        if (ts.isCatchClause(node)) {
          const last = node.block.statements.at(-1);
          if (last === undefined || !ts.isThrowStatement(last)) {
            problems.push(`${rel}: a catch block in storage/ ends with a throw (a repository never swallows a refusal)`);
          }
        }
        ts.forEachChild(node, visitCatch);
      };
      visitCatch(sf);
    }
    if (folder !== 'app' && folder !== 'cli') {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isTransactionCall(node)) {
        callbacks += 1;
        const fn = node.arguments[0];
        if (fn === undefined || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
          problems.push(`${rel}: a transaction callback is written in place (an arrow function or a function expression)`);
        } else {
          checkBody(rel, 'a transaction callback', fn.body);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { problems, callbacks, followed };
}

/** What the time guard rule saw (step 7g; CHAIN_DESIGN s.10, rule 6). */
export interface TimeGuardResult {
  readonly problems: string[];
  /** Type assertions checked. */
  readonly assertions: number;
  /** Object literals and classes checked. */
  readonly shapes: number;
  /** Calls whose result type was checked (A7). */
  readonly calls: number;
}

const TIME_GUARD_FILE = 'app/time-guard.ts';
const TIME_GUARD_RULE = 'only app/time-guard.ts mints a guarded clock or makes a time guard (rule 6, R11)';

/**
 * Rule 6 (step 7g; CHAIN_DESIGN s.10, R11): contract 8's clock is the guarded one by construction, so
 * outside app/time-guard.ts nothing in src/ mints its brand or stands in for the guard:
 * - no type assertion to a type that carries GuardedClock's brand or is a TimeGuard (an assertion
 *   through an alias, an intersection or a union member counts);
 * - no object literal whose own type is a TimeGuard (any object with trusted(now): boolean), or whose
 *   contextual type carries the brand or is one (a fake guard, or a raw clock under an assertion);
 * - no class whose instances are one, or carry the brand;
 * - (C14; PHASE3_DESIGN s.10, A7) no type predicate or assertion signature whose target is one, unless its parameter is
 *   already one (a narrowing: every member of its type but null and undefined is one); no call whose result is one while
 *   its declared return type is not and no input of it (an argument, a callback's result, the receiver) holds one (a
 *   generic filled in as one, from the context or an explicit type argument); no module whose exports make one, and no
 *   namespace import or export that is one; no value of type any, or holding any, where one is expected at any depth.
 * Depth is limited (6) and each type is looked at once. A tripwire for mistakes like the other rules (a Proxy or Reflect
 * could still build one): review is the guard there. With RESTRICTED_FILES, only app/engine.ts makes the one guard.
 */
export function timeGuardProblems(program: ts.Program, srcRoot: string): TimeGuardResult {
  const checker = program.getTypeChecker();
  const relOf = (sf: ts.SourceFile): string => path.relative(srcRoot, sf.fileName).split(path.sep).join('/');
  const inSrc = (rel: string): boolean => !rel.startsWith('..') && !path.isAbsolute(rel);
  const problems: string[] = [];
  let assertions = 0;
  let shapes = 0;
  let calls = 0;
  const guardFile = program.getSourceFiles().find((sf) => relOf(sf) === TIME_GUARD_FILE);
  const declared = (name: string): ts.InterfaceDeclaration | undefined =>
    guardFile?.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === name);
  const clockDecl = declared('GuardedClock');
  const guardDecl = declared('TimeGuard');
  if (clockDecl === undefined || guardDecl === undefined) {
    return { problems: [`${TIME_GUARD_FILE}: declares GuardedClock and TimeGuard (the rule has nothing to check against)`], assertions, shapes, calls };
  }
  const guardType = checker.getTypeAtLocation(guardDecl.name);
  /** The type carries GuardedClock's brand, or is a TimeGuard; unions and intersections member by member. */
  const isGuardish = (t: ts.Type): boolean => {
    if ((t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
      return false;
    }
    if (t.isUnionOrIntersection() && t.types.some(isGuardish)) {
      return true;
    }
    const branded = checker.getPropertiesOfType(t).some((p) => (p.declarations ?? []).some((d) => d.parent === clockDecl));
    return branded || checker.isTypeAssignableTo(t, guardType);
  };
  /** The types one level inside: union and intersection members, type arguments, property and index signature types. */
  const inside = (t: ts.Type): readonly ts.Type[] => {
    if (t.isUnionOrIntersection()) {
      return t.types;
    }
    if ((t.flags & ts.TypeFlags.Object) === 0) {
      return [];
    }
    const args = ((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0 ? checker.getTypeArguments(t as ts.TypeReference) : [];
    return [...args, ...checker.getPropertiesOfType(t).map((p) => checker.getTypeOfSymbol(p)), ...checker.getIndexInfosOfType(t).map((i) => i.type)];
  };
  /** `test` holds for the type or for one inside it, down to a depth of 6, each type looked at once. */
  const deep = (test: (t: ts.Type) => boolean) => {
    const walk = (t: ts.Type, depth: number, seen: Set<ts.Type>): boolean => {
      if (seen.has(t)) {
        return false;
      }
      seen.add(t);
      return test(t) || (depth < 6 && inside(t).some((x) => walk(x, depth + 1, seen)));
    };
    return (t: ts.Type): boolean => walk(t, 0, new Set());
  };
  // never is assignable to everything: inside another type it holds no guard (an assertion to never is still refused, below)
  const holdsGuard = deep((t) => (t.flags & ts.TypeFlags.Never) === 0 && isGuardish(t));
  const holdsAny = deep((t) => (t.flags & ts.TypeFlags.Any) !== 0);
  /** Holds one, or is a function or constructor that returns a value holding one (a callback, a factory). */
  const yields = (t: ts.Type): boolean => holdsGuard(t) || [...t.getCallSignatures(), ...t.getConstructSignatures()].some((s) => holdsGuard(s.getReturnType()));
  /** Every member of the type but null and undefined is one (and there is one): a narrowing makes nothing new. */
  const alreadyGuard = (t: ts.Type): boolean => {
    const members = (t.isUnion() ? t.types : [t]).filter((m) => (m.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0);
    return members.length > 0 && members.every(isGuardish);
  };
  for (const sf of program.getSourceFiles()) {
    const rel = relOf(sf);
    if (!inSrc(rel) || sf.isDeclarationFile || rel === TIME_GUARD_FILE) {
      continue;
    }
    // A7: a module whose exports make a guard (`export function trusted(...)`) stands in for it, however it is imported
    const moduleSymbol = checker.getSymbolAtLocation(sf);
    if (moduleSymbol !== undefined && isGuardish(checker.getTypeOfSymbol(moduleSymbol))) {
      problems.push(`${rel}: a module whose exports make a time guard or a guarded clock: ${TIME_GUARD_RULE}`);
    }
    const visit = (node: ts.Node): void => {
      if ((ts.isNamespaceImport(node) || ts.isNamespaceExport(node)) && isGuardish(checker.getTypeAtLocation(node.name))) {
        problems.push(`${rel}: a module namespace that is a time guard or a guarded clock: ${TIME_GUARD_RULE}`);
      }
      if (ts.isTypePredicateNode(node) && node.type !== undefined && holdsGuard(checker.getTypeFromTypeNode(node.type))) {
        // `x is TimeGuard` or `asserts x is GuardedClock` (also as a .filter callback): only a narrowing of a value that is
        // already one makes nothing new
        const sig = node.parent;
        const name = node.parameterName;
        const param = ts.isIdentifier(name) && ts.isFunctionLike(sig) ? sig.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === name.text) : undefined;
        if (param === undefined || !alreadyGuard(checker.getTypeAtLocation(param))) {
          problems.push(`${rel}: a type predicate or assertion signature that makes a time guard or a guarded clock: ${TIME_GUARD_RULE}`);
        }
      }
      if (ts.isCallExpression(node)) {
        calls += 1;
        // a generic filled in as a guard (`id<TimeGuard>(x)`, or `id(x)` where one is expected): the guard came from the
        // context alone, not from what the call was given
        const sig = checker.getResolvedSignature(node);
        const decl = sig?.getDeclaration();
        if (sig !== undefined && decl !== undefined && holdsGuard(sig.getReturnType())) {
          const declaredSig = checker.getSignatureFromDeclaration(decl);
          const callee = node.expression;
          const receiver = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? [callee.expression] : [];
          const fromInput = [...node.arguments, ...receiver].some((a) => yields(checker.getTypeAtLocation(a)));
          if (declaredSig !== undefined && !holdsGuard(declaredSig.getReturnType()) && !fromInput) {
            problems.push(`${rel}: a generic call that makes a time guard or a guarded clock from nothing: ${TIME_GUARD_RULE}`);
          }
        }
      }
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        assertions += 1;
        if (isGuardish(checker.getTypeFromTypeNode(node.type))) {
          problems.push(`${rel}: an assertion to a guarded clock or a time guard: ${TIME_GUARD_RULE}`);
        }
      } else if (ts.isObjectLiteralExpression(node)) {
        shapes += 1;
        const contextual = checker.getContextualType(node);
        if (isGuardish(checker.getTypeAtLocation(node)) || (contextual !== undefined && isGuardish(contextual))) {
          problems.push(`${rel}: an object literal that is a time guard or a guarded clock: ${TIME_GUARD_RULE}`);
        }
      } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        shapes += 1;
        // the instances' type: a declaration's own type, an expression's what its constructor makes
        const own = checker.getTypeAtLocation(node);
        const instances = [own, ...own.getConstructSignatures().map((s) => s.getReturnType())];
        if (instances.some(isGuardish)) {
          problems.push(`${rel}: a class whose instances are a time guard or a guarded clock: ${TIME_GUARD_RULE}`);
        }
      } else if (ts.isExpression(node) && !inTypeContext(node) && holdsAny(checker.getTypeAtLocation(node))) {
        // A7: JSON.parse, Reflect.get and the like returned, assigned, passed or put where a guard is expected, at any depth
        const contextual = checker.getContextualType(node);
        if (contextual !== undefined && holdsGuard(contextual)) {
          problems.push(`${rel}: a value of type any where a time guard or a guarded clock is expected: ${TIME_GUARD_RULE}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { problems, assertions, shapes, calls };
}

/** The files that may call the read client's simulate (A3): the sell probe; execution/ adds its file in Phase 8. */
const SIMULATE_CALLERS: ReadonlySet<string> = new Set(['safety/probe.ts']);
const SIMULATE_RULE = "the read client's simulate is called only in safety/probe.ts, as client.simulate(...) (PHASE3_DESIGN s.10, A3)";
/**
 * C60 (R1 security 4; PHASE3_DESIGN s.19.12): a read client is not erased to a wider type outside chain/, where A3 could
 * no longer see its simulate.
 */
const C60_RULE =
  "outside chain/, a value holding ReadClient's simulate goes only where its type keeps it (ReadClient, or a Pick or intersection with simulate): no spread, no Object.values/entries/assign/keys, no Reflect, no cast or wider slot, no container that no type keeps and no generic that hides it (PHASE3_DESIGN s.19.12, C60)";
/** The Object functions that take a value apart or copy it whole (C60); Reflect's are all of them. */
const C60_OBJECT_FUNCTIONS: ReadonlySet<string> = new Set(['values', 'entries', 'assign', 'keys']);
/** The comparisons whose operands hand nothing on (C60, review R3 security 1): a boolean comes out. */
const C60_TESTS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

/** What the simulate rule saw (A3). */
export interface SimulateResult {
  readonly problems: string[];
  /** Direct calls of ReadClient.simulate in the allowed files. */
  readonly calls: number;
  /** Values that hold ReadClient.simulate whose destination was checked. */
  readonly clients: number;
}

/**
 * A3 (PHASE3_DESIGN s.10): the read client's simulate runs a transaction against the chain (CHAIN_DESIGN s.30.3), so
 * only the sell probe calls it, as `client.simulate(...)`:
 * - every reference to ReadClient's own simulate member (chain/client.ts), wherever it comes from (a Pick, a spread, a
 *   sub-interface), is the callee of a direct call in an allowed file;
 * - outside chain/, a member named simulate of any type is the same (no look-alike interface stands in), and the name
 *   is not written as text or taken by [] or destructuring;
 * - a value holding ReadClient's simulate goes to no slot whose simulate is another (a look-alike type would hand it on).
 * A tripwire like the other typed rules: Reflect with a computed key, or a Proxy, could still reach it; review is the
 * guard there, and the paper client simulates only an unsigned transaction (chain/rpc.ts checks it again).
 */
export function simulateProblems(program: ts.Program, srcRoot: string): SimulateResult {
  const checker = program.getTypeChecker();
  const relOf = (sf: ts.SourceFile): string => path.relative(srcRoot, sf.fileName).split(path.sep).join('/');
  const inSrc = (rel: string): boolean => !rel.startsWith('..') && !path.isAbsolute(rel);
  const problems: string[] = [];
  let calls = 0;
  let clients = 0;
  const clientFile = program.getSourceFiles().find((sf) => relOf(sf) === 'chain/client.ts');
  const readClient = clientFile?.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === 'ReadClient');
  const member = readClient?.members.find((m) => m.name !== undefined && ts.isIdentifier(m.name) && m.name.text === 'simulate');
  if (member === undefined) {
    return { problems: ['chain/client.ts: declares ReadClient with its simulate member (the rule has nothing to check against)'], calls, clients };
  }
  const isSimulate = (s: ts.Symbol | undefined): boolean => (s?.declarations ?? []).includes(member);
  /** The type has ReadClient's simulate, member by member for unions and intersections. */
  const holds = (t: ts.Type): boolean => (t.isUnionOrIntersection() ? t.types.some(holds) : isSimulate(t.getProperty('simulate')));
  /** The type has a simulate that is not ReadClient's (a look-alike slot). */
  const lookAlike = (t: ts.Type): boolean => {
    if (t.isUnionOrIntersection()) {
      return t.types.some(lookAlike);
    }
    const p = t.getProperty('simulate');
    return p !== undefined && !isSimulate(p);
  };
  /** The type a destructuring pattern takes apart: the value it is given, or the parameter's own type. */
  const destructured = (pattern: ts.ObjectBindingPattern): ts.Type | undefined => {
    const owner = pattern.parent;
    if (ts.isVariableDeclaration(owner)) {
      return owner.initializer === undefined ? undefined : checker.getTypeAtLocation(owner.initializer);
    }
    return ts.isParameter(owner) || ts.isBindingElement(owner) ? checker.getTypeAtLocation(owner) : undefined;
  };
  /**
   * Review R3, security 1 (C60): a position with no contextual type that hands nothing on. An unannotated variable's
   * initializer (the variable takes the client's own type, so it is judged in turn wherever it goes), and a test of
   * the value (an operand of ===, !==, ==, !=, the left of instanceof, the operand of typeof or !: only a boolean or a
   * type name comes out). A member's receiver (`client.accounts(...)`) is no destination at all (erasure, below).
   */
  const handsNothingOn = (node: ts.Expression): boolean => {
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent)) {
      return parent.initializer === node && parent.type === undefined && ts.isIdentifier(parent.name);
    }
    if (ts.isBinaryExpression(parent)) {
      const op = parent.operatorToken.kind;
      return C60_TESTS.has(op) || (op === ts.SyntaxKind.InstanceOfKeyword && parent.left === node);
    }
    return ts.isTypeOfExpression(parent) || (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken);
  };
  /** The written type mentions a type parameter (a generic slot: `T`, `Iterable<T>`, `readonly (readonly [K, V])[]`). */
  const mentionsTypeParameter = (typeNode: ts.TypeNode): boolean => {
    let found = false;
    const walk = (n: ts.Node): void => {
      if (found) {
        return;
      }
      if (ts.isTypeReferenceNode(n) && (checker.getTypeAtLocation(n).flags & ts.TypeFlags.TypeParameter) !== 0) {
        found = true;
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(typeNode);
    return found;
  };
  /** The call or `new` a value is an argument of, through array and object literals, spreads and parentheses; null for none. */
  const argumentSlot = (node: ts.Expression): { readonly call: ts.CallExpression | ts.NewExpression; readonly index: number } | null => {
    let n: ts.Node = node;
    for (let p: ts.Node = node.parent; ; n = p, p = p.parent) {
      if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isParenthesizedExpression(p) || ts.isSpreadElement(p) || ts.isShorthandPropertyAssignment(p) || (ts.isPropertyAssignment(p) && p.initializer === n)) {
        continue;
      }
      if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments !== undefined) {
        const index = p.arguments.findIndex((a) => a === n);
        return index < 0 ? null : { call: p, index };
      }
      return null;
    }
  };
  /**
   * Review R3, security 1 (C60): a client handed to a generic slot (its contextual type holds simulate only as the
   * call's type argument: a Map, a Set, a Promise, a generic class or function, an array's push) whose result no longer
   * shows simulate; null when the slot is not generic or the result still holds it (a generic that hands it back).
   */
  const intoGeneric = (node: ts.Expression): string | null => {
    const slot = argumentSlot(node);
    if (slot === null) {
      return null;
    }
    const decl = checker.getResolvedSignature(slot.call)?.getDeclaration() as ts.SignatureDeclaration | ts.JSDocSignature | undefined;
    if (decl === undefined || ts.isJSDocSignature(decl)) {
      return null;
    }
    const params = decl.parameters;
    const last = params[params.length - 1];
    const param = slot.index < params.length ? params[slot.index] : last?.dotDotDotToken !== undefined ? last : undefined;
    if (param?.type === undefined || !mentionsTypeParameter(param.type)) {
      return null;
    }
    const result = checker.getTypeAtLocation(slot.call);
    return holds(result) ? null : `a read client put into a generic whose result no longer shows its simulate (${checker.typeToString(result)})`;
  };
  /**
   * C60 (PHASE3_DESIGN s.19.12): where a value holding ReadClient's simulate goes, outside chain/, if its destination
   * erases it; null when the destination keeps it or is no destination at all. Not a destination: a member taken off it
   * (`c.read`, `c[k]`: the rules above), a declaration's own name, the target of an assignment, and the value a
   * destructuring takes apart (`const { read } = c`: the destructuring rule above judges what it takes). The rest:
   * a spread, an argument of Object.values/entries/assign/keys or of any Reflect function, and every position whose
   * contextual type (a cast, `satisfies`, a typed variable, parameter, property, return or argument) does not hold it.
   * Review R3, security 1: also every position with no contextual type (an untyped object or array literal, a tuple, a
   * closure's body, an unannotated function's return, a class field) but those that hand nothing on, and a generic
   * slot whose result hides it: the container is no value holding simulate, so its later widening is not seen.
   */
  const erasure = (node: ts.Expression, contextual: ts.Type | undefined): string | null => {
    const parent = node.parent;
    if (ts.isParenthesizedExpression(parent)) {
      return null; // the parentheses are judged as the value
    }
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) {
      return null;
    }
    if (!ts.isShorthandPropertyAssignment(parent) && (parent as { readonly name?: ts.Node }).name === node) {
      return null;
    }
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (parent.left === node || ts.isObjectLiteralExpression(parent.left) || ts.isArrayLiteralExpression(parent.left)) {
        return null;
      }
    }
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.initializer === node && ts.isObjectBindingPattern(parent.name)) {
      return null;
    }
    if (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)) {
      return 'a read client spread (into an object, an array or the arguments of a call)';
    }
    if (ts.isCallExpression(parent) && parent.arguments.some((a) => a === node)) {
      const callee = parent.expression;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
        const owner = callee.expression.text;
        const name = callee.name.text;
        if ((owner === 'Object' && C60_OBJECT_FUNCTIONS.has(name)) || owner === 'Reflect') {
          return `a read client handed to ${owner}.${name}`;
        }
      }
    }
    if (contextual === undefined) {
      return handsNothingOn(node) ? null : 'a read client put where no type keeps it (an untyped object, array, tuple, closure, function return or class field)';
    }
    if (!holds(contextual)) {
      return `a read client erased to a type without its simulate (${checker.typeToString(contextual)})`;
    }
    return intoGeneric(node);
  };
  for (const sf of program.getSourceFiles()) {
    const rel = relOf(sf);
    if (!inSrc(rel) || sf.isDeclarationFile) {
      continue;
    }
    const may = SIMULATE_CALLERS.has(rel);
    const inChain = rel.startsWith('chain/');
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'simulate') {
        const ours = isSimulate(checker.getSymbolAtLocation(node.name));
        if (ours && may && isDirectCallee(node)) {
          calls += 1;
        } else if (ours) {
          problems.push(`${rel}: ReadClient's simulate taken as a value or called here: ${SIMULATE_RULE}`);
        } else if (!inChain) {
          problems.push(`${rel}: a member named simulate that is not ReadClient's, outside chain/ (a look-alike): ${SIMULATE_RULE}`);
        }
      } else if (ts.isElementAccessExpression(node)) {
        const key = node.argumentExpression;
        const named = ts.isStringLiteralLike(key) && key.text === 'simulate';
        if (named || (!ts.isStringLiteralLike(key) && !ts.isNumericLiteral(key) && holds(checker.getTypeAtLocation(node.expression)))) {
          problems.push(`${rel}: simulate reached by []: ${SIMULATE_RULE}`);
        }
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const key = node.propertyName ?? node.name;
        const plain = ts.isIdentifier(key) || ts.isStringLiteralLike(key);
        const type = destructured(node.parent);
        const ofClient = type !== undefined && holds(type);
        if ((plain && key.text === 'simulate' && (ofClient || !inChain)) || (ofClient && (!plain || node.dotDotDotToken !== undefined))) {
          problems.push(`${rel}: simulate taken off a read client (destructuring, a computed key or a rest): ${SIMULATE_RULE}`);
        }
      } else if (ts.isStringLiteralLike(node) && node.text === 'simulate' && !inChain && !ts.isElementAccessExpression(node.parent) && !inTypeContext(node)) {
        problems.push(`${rel}: the name simulate written as text outside chain/ (Reflect.get and the like): ${SIMULATE_RULE}`);
      } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'simulate' && !inChain) {
        problems.push(`${rel}: a member named simulate taken or made by shorthand outside chain/: ${SIMULATE_RULE}`);
      } else if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === 'simulate' && inAssignmentPattern(node.parent)) {
        problems.push(`${rel}: simulate taken off a value by a destructuring assignment: ${SIMULATE_RULE}`);
      }
      if (ts.isExpression(node) && !inTypeContext(node) && holds(checker.getTypeAtLocation(node))) {
        clients += 1;
        const contextual = checker.getContextualType(node);
        if (contextual !== undefined && lookAlike(contextual)) {
          problems.push(`${rel}: a read client handed to a type whose simulate is another: ${SIMULATE_RULE}`);
        }
        const erased = inChain ? null : erasure(node, contextual);
        if (erased !== null) {
          problems.push(`${rel}: ${erased}: ${C60_RULE}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { problems, calls, clients };
}

/**
 * A program over virtual source files (for the canaries), checked with the project's options, as ES modules. Every file
 * but the ones in `mayHaveErrors` (the canaries' bad cases, which may be wrong TypeScript on purpose) is held to no
 * diagnostics at all (review AK, security 5), so a passing file passes for the reason it is there, not because its
 * types fell to errors.
 */
function virtualProgram(files: Readonly<Record<string, string>>, mayHaveErrors: readonly string[] = []): { readonly program: ts.Program; readonly srcRoot: string } {
  const srcRoot = path.join(tmpdir(), 'fomo-sql-canary', 'src');
  const options = { ...compilerOptions(), types: [] };
  const host = ts.createCompilerHost(options);
  const contents = new Map(Object.entries(files).map(([rel, text]) => [path.join(srcRoot, rel), text]));
  // the virtual files are ES modules like the real ones (review AK, security 5): without a package.json of type module
  // above them, TypeScript reads them as CommonJS and every file has errors that hide the ones a canary means
  const packageJson = path.join(srcRoot, '..', 'package.json');
  const served = new Map([...contents, [packageJson, '{ "type": "module" }']]);
  const realGet = host.getSourceFile.bind(host);
  const realExists = host.fileExists.bind(host);
  const realRead = host.readFile.bind(host);
  host.getSourceFile = (fileName, version, onError, create) => {
    const text = contents.get(path.resolve(fileName));
    return text === undefined ? realGet(fileName, version, onError, create) : ts.createSourceFile(fileName, text, version, true, ts.ScriptKind.TS);
  };
  const realDirectory = host.directoryExists?.bind(host);
  host.fileExists = (fileName) => served.has(path.resolve(fileName)) || realExists(fileName);
  host.readFile = (fileName) => served.get(path.resolve(fileName)) ?? realRead(fileName);
  // the resolver looks for the folder first: without this every import between virtual files fails,
  // the types become errors (which count as any), and a canary would be caught for the wrong reason
  host.directoryExists = (dir) => [...contents.keys()].some((file) => file.startsWith(path.resolve(dir) + path.sep)) || (realDirectory?.(dir) ?? false);
  const program = ts.createProgram([...contents.keys()], options, host);
  const unresolved = ts.getPreEmitDiagnostics(program).filter((d) => d.code === 2307).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
  assert.deepEqual(unresolved, [], 'every import between the virtual files resolves');
  for (const rel of Object.keys(files)) {
    if (mayHaveErrors.includes(rel)) {
      continue;
    }
    const sf = program.getSourceFile(path.join(srcRoot, rel));
    assert.ok(sf !== undefined, `${rel} is in the program`);
    const found = ts.getPreEmitDiagnostics(program, sf).map((d) => `${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
    assert.deepEqual(found, [], `${rel} has no diagnostics (review AK, security 5)`);
  }
  return { program, srcRoot };
}

const flagged = (cases: readonly (readonly [string, string])[]): void => {
  for (const [rel, text] of cases) {
    assert.ok(checkSource(rel, text).length > 0, `should flag ${rel}: ${text}`);
  }
};

/** Each case is caught for its own reason: one of its problems names the rule (review Q, security finding 5). */
const flaggedFor = (cases: readonly (readonly [string, string, string])[]): void => {
  for (const [rel, text, why] of cases) {
    const problems = checkSource(rel, text);
    assert.ok(
      problems.some((p) => p.startsWith(`${rel}: `) && p.includes(why)),
      `should flag ${rel} because "${why}": ${text}\n  got: ${problems.join('\n  got: ')}`,
    );
  }
};

/** The same for the typed rules: each file has a problem that names its rule. */
const typedFlaggedFor = (problems: readonly string[], cases: Readonly<Record<string, readonly [string, ...string[]]>>): void => {
  for (const [rel, [text, ...whys]] of Object.entries(cases)) {
    for (const why of whys) {
      assert.ok(
        problems.some((p) => p.startsWith(`${rel}: `) && p.includes(why)),
        `should flag ${rel} because "${why}": ${text}\n  got: ${problems.filter((p) => p.startsWith(`${rel}: `)).join('\n  got: ')}`,
      );
    }
  }
};

describe('architecture: the canaries\' virtual programs (review AK, security 5)', () => {
  it('they are ES modules, and a passing file is held to no diagnostics (a bad case may have them)', () => {
    // as CommonJS, verbatimModuleSyntax refuses this export (TS1287): an ES module takes it
    assert.doesNotThrow(() => virtualProgram({ 'app/ok.ts': "import type { T } from './t.ts';\nexport const x = (t: T): T => t;", 'app/t.ts': 'export type T = number;' }));
    // a type error, an unknown name and a wrong argument count in a passing file fail the program
    for (const text of ["export const x: number = 'a';", 'export const y = missingName;', 'const f = (a: number, b: number): number => a + b;\nexport const z = f(1);']) {
      assert.throws(() => virtualProgram({ 'app/ok.ts': text }), /has no diagnostics/, text);
      assert.doesNotThrow(() => virtualProgram({ 'app/bad.ts': text }, ['app/bad.ts']), `a bad case may: ${text}`);
    }
    // a bad case does not excuse the passing file beside it
    assert.throws(() => virtualProgram({ 'app/bad.ts': "export const x: number = 'a';", 'app/ok.ts': "export const y: number = 'b';" }, ['app/bad.ts']), /app\/ok\.ts has no diagnostics/);
  });
});

describe('architecture: imports and determinism', () => {
  it('every source file follows the import and clock rules', () => {
    const files = sourceFiles();
    assert.ok(files.length > 0, 'found the source files');
    const problems = files.flatMap((rel) => checkSource(rel, readFileSync(path.join(SRC, rel), 'utf8')));
    assert.deepEqual(problems, []);
  });

  it('CANARY: core/connections.ts reads the global object and one constructor by exact statements, and nothing else anywhere may (step 3k-14, P304)', () => {
    const read = "const made: unknown = Reflect.get(globalThis, Symbol.for('undici.globalDispatcher.2'));";
    const kind = 'const kind: unknown = made.constructor;';
    const one = "const one: unknown = typeof kind === 'function' ? Reflect.construct(kind, [signal === undefined ? { allowH2: false } : { allowH2: false, connect: { signal } }]) : null;";
    const at = 'core/connections.ts';
    assert.deepEqual(checkSource(at, `export const f = (kind: unknown, signal?: object): unknown => {\n  ${one}\n  return one;\n};\n`), []);
    assert.deepEqual(checkSource(at, `export const f = (): unknown => {\n  ${read}\n  return made;\n};\n`), []);
    assert.deepEqual(checkSource(at, `export const f = (made: object): unknown => {\n  ${kind}\n  return kind;\n};\n`), []);
    const bare = 'a bare globalThis';
    const built = '"constructor" is not allowed';
    const pure = 'is not allowed in core/ (pure code';
    flaggedFor([
      // the same text in any other file, its look-alikes included
      ['core/x.ts', read, bare],
      ['core/Connections.ts', read, bare],
      ['app/x.ts', read, bare],
      ['cli/start.ts', read, bare],
      ['chain/http.ts', read, bare],
      ['app/x.ts', `export const f = (made: object): unknown => {\n  ${kind}\n  return kind;\n};`, built],
      // near them in the file itself: another key, a write, the object handed on, exported, two in one statement
      [at, "const made: unknown = Reflect.get(globalThis, Symbol.for('undici.globalDispatcher.1'));", bare],
      [at, "const made: unknown = Reflect.get(globalThis, 'Date');", bare],
      [at, `${read}\nReflect.set(globalThis, Symbol.for('undici.globalDispatcher.2'), made);`, bare],
      [at, `${read}\nexport const g = globalThis;`, bare],
      [at, `export ${read}`, bare],
      [at, "let made: unknown = Reflect.get(globalThis, Symbol.for('undici.globalDispatcher.2'));", bare],
      [at, `${read.slice(0, -1)}, g = globalThis;`, bare],
      [at, `${kind}\nexport const x = kind.constructor;`, built],
      [at, "export const x = (made: object): unknown => made['constructor'];", built],
      // what is built is only this: no other option, no other class
      [at, one.replaceAll('allowH2: false', 'allowH2: true'), `Reflect ${pure}`],
      [at, one.replace('connect: { signal }', 'connect: { signal, rejectUnauthorized: false }'), `Reflect ${pure}`],
      [at, one.replace('connect: { signal }', 'connect'), `Reflect ${pure}`], // the options handed in from outside (review of 3k-14, security 1)
      [at, one.replace('connect: { signal }', 'connect: { ...signal }'), `Reflect ${pure}`],
      [at, one.replace('Reflect.construct(kind,', 'Reflect.construct(Date,'), `Reflect ${pure}`],
      ['core/x.ts', one, `Reflect ${pure}`],
      // it makes connections and opens none; it holds no clock and no timer
      [at, "export const f = (): Promise<unknown> => fetch('https://x');", `fetch ${pure}`],
      [at, "export const w = (): unknown => new WebSocket('wss://x');", `WebSocket ${pure}`],
      [at, 'export const s = (): unknown => AbortSignal.timeout(5);', pure],
      [at, 'export const t = (): void => { setTimeout(() => undefined, 1); };', `setTimeout ${pure}`],
      // made once, by the process entry; every other file takes the types
      ['chain/http.ts', "import { createConnections } from '../core/connections.ts';\nexport const c = createConnections;", 'core/connections.ts may be imported at runtime only by cli/start.ts'],
      ['app/engine.ts', "import { createConnections } from '../core/connections.ts';\nexport const c = createConnections;", 'core/connections.ts may be imported at runtime only by cli/start.ts'],
      ['cli/pair.ts', "import { connectionsFrom } from '../core/connections.ts';\nexport const c = connectionsFrom;", 'core/connections.ts may be imported at runtime only by cli/start.ts'],
    ]);
    for (const rel of ['chain/http.ts', 'chain/ws-socket.ts', 'telegram/transport.ts']) {
      assert.deepEqual(checkSource(rel, "import type { Connections } from '../core/connections.ts';\nexport type C = Connections;"), []);
    }
  });

  it('CANARY: only risk/ and app/ may import anything in risk/ at runtime (so the token issuer cannot be laundered); everyone else gets types', () => {
    flagged([
      ['execution/x.ts', "import { createApprovalAuthority } from '../risk/approval.ts';"],
      ['execution/x.ts', "export { createApprovalAuthority } from '../risk/approval.ts';"],
      ['execution/x.ts', "const m = await import('../risk/approval.ts');"],
      ['execution/x.ts', "import { exitProblems } from '../risk/exits.ts';"], // any risk/ file, not only the issuer
      ['execution/x.ts', "import { x } from '../Risk/approval.ts';"], // Windows and macOS ignore case
      ['cli/x.ts', "import { createApprovalAuthority } from '../risk/approval.ts';"],
      ['signer/x.ts', "import { createApprovalAuthority } from '../risk/approval.ts';"],
    ]);
    for (const [rel, text] of [
      ['execution/x.ts', "import type { ApprovalToken, ApprovalVerifier } from '../risk/approval.ts';"],
      ['execution/x.ts', "import { type TokenStore } from '../risk/approval.ts';"],
      ['execution/x.ts', "import type { ExitPlan } from '../risk/exits.ts';"],
      ['app/x.ts', "import { createApprovalAuthority } from '../risk/approval.ts';"],
      ['app/x.ts', "import { exitProblems } from '../risk/exits.ts';"],
      ['risk/x.ts', "import { createApprovalAuthority } from './approval.ts';"],
      ['risk/x.ts', "import { exitProblems } from './exits.ts';"],
    ] as const) {
      const problems = checkSource(rel, text).filter((p) => p.includes('imported at runtime only'));
      // `import { type X }` is not type-only (the import statement survives), so it is flagged on
      // purpose; plain `import type` and the allowed folders pass.
      assert.equal(problems.length, rel === 'execution/x.ts' && text.includes('{ type') ? 1 : 0, `${rel}: ${text}`);
    }
  });

  it('CANARY: no way to format "now", and no clock member smuggled out of process or globalThis', () => {
    const formatter = "const d = new Intl.DateTimeFormat('en'); ";
    flagged([
      ['execution/x.ts', `${formatter}const f = d.format; f();`],
      ['execution/x.ts', `${formatter}d['format']();`],
      ['execution/x.ts', `${formatter}const { format } = d;`],
      ['execution/x.ts', `${formatter}[undefined].map(d.format);`],
      ['execution/x.ts', `${formatter}d.format.call(d);`],
      ['execution/x.ts', `${formatter}d.formatToParts();`],
      ['execution/x.ts', 'const { hrtime } = process;'],
      ['execution/x.ts', 'const { uptime: up } = process;'],
      ['execution/x.ts', 'const { ...rest } = process;'],
      ['execution/x.ts', "const k = 'hr'; const { [`${k}time`]: h } = process;"],
      ['execution/x.ts', 'const { Date: D } = globalThis;'],
      ['execution/x.ts', 'const t = process.uptime();'],
      ['execution/x.ts', "import { hrtime } from 'node:process';"],
      ['execution/x.ts', "import { uptime as up } from 'node:process';"],
    ]);
    for (const [rel, text] of [
      ['execution/x.ts', "const s = new Intl.NumberFormat('en').format(5);"],
      ['execution/x.ts', "const d = new Intl.DateTimeFormat('en'); const s = d.format(new Date(0));"],
      // a folder that is not pure (execution/ is pure since step 8c, ingest/ since 3b: their canaries are below)
      // by name: since the AK re-check (security 2) process is never destructured, in any folder (process.binding)
      ['ops/x.ts', 'const env = process.env; const argv = process.argv; const home = [env, argv];'],
      ['ops/x.ts', "import { env } from 'node:process';"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  });

  it('CANARY: catches forbidden edges, packages, require and dynamic imports', () => {
    flagged([
      ['strategies/x.ts', "import { plan } from '../execution/planner.ts';"],
      ['core/x.ts', "import { z } from 'zod';"],
      ['core/x.ts', "import fs from 'fs';"],
      ['risk/x.ts', "import { a } from './a';"],
      ['risk/x.ts', 'const m = await import(name);'],
      ['risk/x.ts', "const f = require('node:fs');"],
      ['risk/x.ts', "import { createRequire } from 'node:module'; createRequire(import.meta.url);"],
      ['strategies/x.ts', "import { type Plan } from '../execution/planner.ts';"],
      ['nowhere/x.ts', 'export {};'],
    ]);
  });

  it('CANARY: chain/ is pure, only its two network files reach the network, and the real clocks reach only cli/ (step 7a; CHAIN_DESIGN s.10, rules 1 to 5)', () => {
    const door = 'reaches the network';
    const modules = [
      'node:http', 'node:https', 'node:http2', 'node:net', 'node:tls', 'node:dgram', 'node:dns', 'node:diagnostics_channel',
      'node:worker_threads', 'node:child_process', 'node:vm', 'node:inspector', 'http', 'net', 'undici',
    ];
    flaggedFor([
      // rule 1: chain/ is pure; each network file names only its own globals
      ['chain/budget.ts', 'export const t = (): void => { setTimeout(() => undefined, 1); };', 'setTimeout is not allowed in chain/ (pure code)'],
      ['chain/client.ts', 'export const k = (): string | undefined => process.env.KEY;', 'process is not allowed in chain/ (pure code)'],
      ['chain/client.ts', "export const f = (): Promise<unknown> => fetch('https://x');", 'fetch is not allowed in chain/ (pure code)'],
      ['chain/ws.ts', "export const w = (): unknown => new WebSocket('wss://x');", 'WebSocket is not allowed in chain/ (pure code)'],
      ['chain/http.ts', "export const w = (): unknown => new WebSocket('wss://x');", 'WebSocket is not allowed in chain/ (pure code)'],
      ['chain/ws-socket.ts', "export const f = (): Promise<unknown> => fetch('https://x');", 'fetch is not allowed in chain/ (pure code)'],
      ['chain/ws-socket.ts', "export const h = (): unknown => new Headers();", 'the global Headers is not allowed in chain/ (pure code'],
      ['chain/http.ts', 'export const t = (): void => { setTimeout(() => undefined, 1); };', 'setTimeout is not allowed in chain/ (pure code)'],
      ['chain/x.ts', "export const u = (s: string): unknown => new URL(s);", 'the global URL is not allowed in chain/ (pure code'],
      // rule 2: the network door, in every folder
      ['app/x.ts', "export const f = (): Promise<unknown> => fetch('https://x');", door],
      ['cli/x.ts', "export const w = (): unknown => new WebSocket('wss://x');", door],
      ['ops/x.ts', "export const e = (): unknown => new EventSource('https://x');", door],
      ['app/x.ts', 'export const x = (): unknown => new XMLHttpRequest();', door],
      ['app/x.ts', "export const s = (): unknown => new WebSocketStream('wss://x');", door],
      ['app/x.ts', "export const f = (): Promise<unknown> => globalThis.fetch('https://x');", door],
      ['storage/x.ts', "export const f = (): Promise<unknown> => globalThis['fetch']('https://x');", door],
      ['cli/x.ts', "export const w = (): unknown => new global.WebSocket('wss://x');", door],
      ['app/x.ts', "const g = globalThis;\nexport const f = (): Promise<unknown> => g.fetch('https://x');", 'a bare globalThis'],
      ['app/x.ts', 'export const f = (o: object | undefined): object => o ?? global;', 'a bare global'],
      ['app/x.ts', 'export const f = (): object => ({ ...globalThis });', 'a bare globalThis'],
      ...modules.map((spec): readonly [string, string, string] => ['app/x.ts', `import * as m from '${spec}';\nexport const x = m;`, door]),
      ['app/x.ts', "export const m = (): Promise<unknown> => import('node:https');", door],
      ['ops/x.ts', "export * from 'node:net';", door],
      // rule 3: chain/ imports core/ only
      ['chain/x.ts', "import { TUNABLES } from '../config/tunables.ts';\nexport const t = TUNABLES;", 'chain/ may not import config/'],
      // and execution/ reaches chain/ through no runtime import, a pure file included (review AH, security F2)
      ['execution/x.ts', "import { METHOD_TABLE } from '../chain/limits.ts';\nexport const t = METHOD_TABLE;", 'execution/ may not import chain/'],
      // rule 4: no crypto and no sending in chain/
      ['chain/x.ts', "import { createHash } from 'node:crypto';\nexport const h = createHash;", 'chain/ never imports node:crypto'],
      ['chain/x.ts', "import type { Hash } from 'node:crypto';\nexport type H = Hash;", 'chain/ never imports node:crypto'],
      ['chain/x.ts', "export const m = 'sendTransaction';", 'chain/ never names a sending method'],
      ['chain/x.ts', "export const m = 'SENDRAWTRANSACTION';", 'chain/ never names a sending method'],
      ['chain/x.ts', 'export const m = `requestAirdrop`;', 'chain/ never names a sending method'],
      ['chain/x.ts', 'export interface C { sendTransaction(t: string): void }', 'chain/ never names a sending method'],
      // rule 5: the real clocks only from cli/
      ['app/engine.ts', "import { systemWall } from '../core/clock.ts';\nexport const c = systemWall;", 'core/clock.ts may be imported at runtime only by cli/'],
      ['chain/x.ts', "import { systemMono } from '../core/clock.ts';\nexport const c = systemMono;", 'core/clock.ts may be imported at runtime only by cli/'],
      ['storage/x.ts', "export { systemWall } from '../core/clock.ts';", 'core/clock.ts may be imported at runtime only by cli/'],
      ['cli/x.ts', "export { systemWall } from '../core/clock.ts';", 'core/clock.ts may be imported at runtime only by cli/'], // and re-exported by none
    ]);
    for (const [rel, text] of [
      ['chain/http.ts', "export const f = (u: string, s: AbortSignal): Promise<unknown> => fetch(new URL(u), { signal: AbortSignal.any([s]), headers: new Headers(), redirect: 'error' });"],
      ['chain/ws-socket.ts', 'export const w = (u: string): unknown => new WebSocket(new URL(u));'],
      ['chain/x.ts', "import type { MonoClock, Timers } from '../core/clock.ts';\nexport const n = (c: MonoClock, t: Timers): number => { void t; return c.nowMs(); };"],
      ['chain/x.ts', "import { parseLossless } from '../core/json.ts';\nexport const p = parseLossless;"],
      ['chain/x.ts', "export const m = 'getMultipleAccounts';"],
      ['cli/start.ts', "import { systemMono, systemTimers, systemWall } from '../core/clock.ts';\nexport const c = [systemWall, systemMono, systemTimers];"],
      ['app/x.ts', "import type { WallClock } from '../core/clock.ts';\nexport const c = (w: WallClock): number => w.now();"],
      ['app/x.ts', "import type { IncomingMessage } from 'node:http';\nexport type M = IncomingMessage;"], // a type is erased
      ['app/x.ts', 'export const f = (deps: { fetch(): number }): number => deps.fetch();'], // a member named fetch is not the global
      ['app/x.ts', 'export const s = (v: string): string => encodeURIComponent(v);'], // a global by its own name (R494)
      ['core/clock.ts', 'export const now = (): number => Date.now();'],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `${rel}: ${text}`);
    }
  });

  it('CANARY: catches every way to read the clock or randomness outside core/clock.ts and core/rng.ts', () => {
    flagged([
      ['risk/x.ts', 'const t = Date.now();'],
      ['risk/x.ts', 'const d = new Date();'],
      ['risk/x.ts', 'const r = Math.random();'],
      ['telegram/x.ts', 'const s = Date();'],
      ['execution/x.ts', 'const d = new Date(...[]);'],
      ['execution/x.ts', 'const d = new (Date)();'],
      ['execution/x.ts', 'const D = Date; const t = D.now();'],
      ['execution/x.ts', "const t = Date['now']();"],
      ['execution/x.ts', 'const { random } = Math;'],
      ['execution/x.ts', 'const t = Temporal.Now.instant();'],
      ['execution/x.ts', 'const t = performance.timeOrigin;'],
      ['execution/x.ts', "const s = new Intl.DateTimeFormat('en').format();"],
      ['execution/x.ts', "const p = new Intl.DateTimeFormat('en').formatToParts();"],
      ['execution/x.ts', "const s = new Intl.DateTimeFormat('en').format(undefined);"],
      ['execution/x.ts', "const a: [] = []; const s = new Intl.DateTimeFormat('en').format(...a);"],
      ['execution/x.ts', 'const id = crypto.randomUUID();'],
      ['execution/x.ts', 'const t = process.hrtime.bigint();'],
      ['execution/x.ts', 'const t = globalThis.Date.now();'],
      ['execution/x.ts', "import { performance as p } from 'node:perf_hooks';"],
      ['execution/x.ts', "import * as ns from 'node:perf_hooks';"],
    ]);
  });

  it('CANARY: node:crypto only from the allowlist, named, and never re-exported', () => {
    flagged([
      ['risk/x.ts', "import { randomBytes } from 'node:crypto';"],
      ['execution/x.ts', "import { randomUUID as id } from 'node:crypto';"],
      ['execution/x.ts', "import { generatePrime } from 'node:crypto';"],
      ['execution/x.ts', "import { createECDH } from 'node:crypto';"],
      ['execution/x.ts', "import * as c from 'node:crypto';"],
      ['execution/x.ts', "import nodeCrypto from 'node:crypto';"],
      ['risk/x.ts', "export { randomBytes } from 'node:crypto';"],
      ['execution/x.ts', "export * from 'node:crypto';"],
      ['execution/x.ts', "const c = await import('node:crypto');"],
    ]);
  });

  it('CANARY: core/rng.ts is held to the pure rules, with randomBytes from node:crypto its only door (6d-1, STORAGE_DESIGN s.16.7.4)', () => {
    flaggedFor([
      ['core/rng.ts', "import { randomUUID } from 'node:crypto';", 'core/rng.ts imports randomBytes only from node:crypto (not randomUUID)'],
      ['core/rng.ts', "import { createHash } from 'node:crypto';", 'core/rng.ts imports randomBytes only'],
      ['core/rng.ts', "import { randomBytes as r, randomInt } from 'node:crypto';", 'not randomInt'],
      ['core/rng.ts', "import * as c from 'node:crypto';", 'import named functions from node:crypto'],
      ['core/rng.ts', "import c from 'node:crypto';", 'import named functions from node:crypto'],
      ['core/rng.ts', "export { randomBytes } from 'node:crypto';", 'node:crypto may not be re-exported'],
      ['core/rng.ts', "export const c = async (): Promise<unknown> => import('node:crypto');", 'no dynamic import in core/'],
      ['core/rng.ts', "import { readFileSync } from 'node:fs';", 'node:fs is not allowed in core/'],
      ['core/rng.ts', 'export const r = (): number => Math.random();', 'Math may only be Math.<member>, never random'],
      ['core/rng.ts', 'export const t = (): number => Date.now();', 'Date may only be'],
      ['core/rng.ts', 'export const v = (): Uint8Array => crypto.getRandomValues(new Uint8Array(4));', 'the global crypto'],
      ['core/rng.ts', 'export const p = (): number => process.pid;', 'process is not allowed in core/'],
      ['core/rng.ts', "export const b = (): unknown => Buffer.from('x');", 'the global Buffer is not allowed in core/'],
    ]);
    // what the real file does stays allowed
    assert.deepEqual(checkSource('core/rng.ts', "import { randomBytes } from 'node:crypto';\nimport { hexOf } from './encode.ts';\nexport const id = (): string => hexOf(randomBytes(16));"), []);
  });

  it('CANARY: execution/ is pure since step 8c: no I/O, no clock, no storage, and only createHmac from node:crypto', () => {
    flagged([
      ['execution/x.ts', "import { readFileSync } from 'node:fs';"],
      ['execution/x.ts', 'const v = process.env;'],
      ['execution/x.ts', 'const t = setTimeout(() => 1, 5);'],
      ['execution/x.ts', "const d = Temporal.PlainDate.from('2026-11-09');"],
      ['execution/x.ts', "const b = Buffer.from('x');"],
      ['execution/x.ts', 'console.log(1);'],
      ['execution/x.ts', "import { createHash } from 'node:crypto';"],
      ['execution/x.ts', "import { timingSafeEqual } from 'node:crypto';"],
      ['execution/x.ts', "import { createHmac, createHash } from 'node:crypto';"],
      ['execution/x.ts', "import { createHmac as h, timingSafeEqual } from 'node:crypto';"],
      ['execution/x.ts', "import { randomBytes } from 'node:crypto';"],
      ['execution/x.ts', "import { readBook } from '../storage/repo-book.ts';"],
      ['execution/x.ts', "import { openDb } from '../storage/sqlite.ts';"],
      ['execution/x.ts', "export { readBook } from '../storage/repo-book.ts';"],
      ['execution/x.ts', "import { createDecisionLog } from '../ops/decision-log.ts';"],
      ['execution/x.ts', "import { now } from '../core/clock.ts';"],
      ['execution/x.ts', "const m = await import('../venues/math.ts');"],
    ]);
  });

  it('CANARY: pure folders get no Node built-ins beyond their list and no ambient global', () => {
    flagged([
      ['core/x.ts', "import { readFileSync } from 'node:fs';"],
      ['risk/x.ts', "import { readFileSync } from 'node:fs';"],
      ['portfolio/x.ts', 'const env = process.env;'],
      ['venues/x.ts', 'const g = globalThis;'],
      ['risk/x.ts', "const r = await fetch('https://example.invalid');"],
      ['strategies/x.ts', 'setTimeout(() => 1, 5);'],
      ['exits/x.ts', 'const v = crypto.getRandomValues(new Uint8Array(4));'],
      ['portfolio/x.ts', 'const o = { process };'],
      ['core/x.ts', 'const t = performance.timeOrigin;'],
      ['portfolio/x.ts', "const g = Function('return this')();"],
      ['portfolio/x.ts', "const p = (() => 0).constructor('return process')();"],
      ['portfolio/x.ts', "const p = (() => 0)['constructor'];"],
      ['venues/x.ts', 'const n = navigator.userAgent;'],
      ['core/x.ts', "const d = Temporal.PlainDate.from('2026-11-09');"],
      ['risk/x.ts', 'console.log(1);'],
      ['risk/x.ts', "const b = Buffer.from('x');"],
      ['portfolio/x.ts', 'const c = structuredClone({ a: 1 });'],
      ['strategies/x.ts', 'const w = new WebAssembly.Memory({ initial: 1 });'],
      ['risk/x.ts', "const m = await import('./a.ts');"],
      ['risk/x.ts', "import { now } from '../core/clock.ts';"],
      ['portfolio/x.ts', "export { draw } from '../core/rng.ts';"],
      ['portfolio/x.ts', 'const f = (() => 0)[`constructor`];'],
      ['portfolio/x.ts', 'const { constructor: F } = (() => 0);'],
      ['portfolio/x.ts', "const F = Reflect.get(() => 0, 'constructor');"],
    ]);
  });

  it('CANARY: a class heritage expression runs, and only real bindings can shadow a global', () => {
    flagged([
      ['risk/x.ts', 'export class X extends (structuredClone(1), Object) {}'],
      ['execution/x.ts', 'export class X extends (crypto.randomUUID(), Object) {}'],
      ['risk/x.ts', "const o = { Buffer: 1 }; const b = Buffer.from('x');"],
      ['risk/x.ts', 'interface I { WebAssembly: number } const w = WebAssembly;'],
      ['risk/x.ts', 'declare const structuredClone: (x: number) => number; const c = structuredClone(1);'],
      ['risk/x.ts', "import { Buffer as B } from './a.ts'; const b = Buffer.from('x'); const c = B;"],
      ['risk/x.ts', "import type { Buffer } from './a.ts'; const b = Buffer.from('x');"],
      ['risk/x.ts', "Buffer: for (;;) { break Buffer; } const b = Buffer.from('x');"],
    ]);
  });

  it('CANARY: host objects reached by string or computed keys, and hidden requires', () => {
    flagged([
      ['execution/x.ts', "const t = globalThis['Date'].now();"],
      ['execution/x.ts', "const t = process['hrtime']();"],
      ['execution/x.ts', "const k = 'Date'; const t = globalThis[k];"],
      ['execution/x.ts', "const c = process.getBuiltinModule('node:crypto');"],
      ['execution/x.ts', "const c = process['getBuiltinModule']('node:fs');"],
      ['execution/x.ts', "const d = new Intl.DateTimeFormat('en'); const s = d.format(void 0);"],
      ['execution/x.ts', "const d = new Intl.DateTimeFormat('en'); const s = d.format.call(d);"],
    ]);
  });

  it('CANARY: no code from text anywhere in src/ (review AK, security 1): eval, Function and new Function in every folder, as names or as members of the global object; the start flag is the lock behind it', () => {
    const why = 'makes code from text';
    flaggedFor([
      // the reviewer's probe: a dynamic import inside new Function would load a module past every import rule
      ['app/shadow-step.ts', "export const f = (): unknown => new Function(\"return import('../risk/approval.ts')\")();", why],
      ['app/x.ts', "export const v = eval('1');", why],
      ['app/x.ts', "export const v = (0, eval)('1');", why],
      ['app/x.ts', 'export const e = eval;', why],
      ['cli/x.ts', "export const f = Function('return 1');", why],
      ['cli/x.ts', 'export const f = Function;', why],
      ['storage/repo-x.ts', "export const f = new Function('return 1');", why],
      ['telegram/x.ts', "export const f = Reflect.construct(Function, ['return 1']);", why],
      ['ops/x.ts', "export const v = globalThis.eval('1');", why],
      ['ops/x.ts', "export const f = globalThis['Function']('return 1');", why],
      ['app/x.ts', "export const v = global.eval('1');", why],
      ['app/x.ts', 'export const f = globalThis.Function;', why],
      ['config/x.ts', "export const v = eval?.('1');", why],
      ['app/x.ts', 'export class F extends Function {}', why],
      ['app/x.ts', "export const f = new Function.prototype.bind.call(Function, null, 'return 1')();", why],
      // the pure folders too (they had it through AMBIENT; now also for this reason)
      ['risk/x.ts', "export const v = eval('1');", why],
      ['core/x.ts', "export const f = new Function('return 1');", why],
    ]);
    // what is not code from text passes: a key or member named so on our own objects, text, and types (erased)
    for (const [rel, text] of [
      ['app/x.ts', "export const o = { eval: 1, Function: 2 }; export const v = o.eval + o.Function; export const s = 'eval Function';"],
      ['app/x.ts', 'export interface I { readonly eval: number; readonly Function: number }'],
      ['app/x.ts', 'export const pick = (o: { readonly Function: number }): number => o.Function;'],
      ['app/x.ts', 'export type Fn = Function;\nexport type E = typeof eval;'],
      ['app/x.ts', 'export const call = (f: Function): number => f.length;'],
      // an interface's heritage is a type too (a class's `extends Function` runs, and is flagged above)
      ['app/x.ts', 'export interface Callable extends Function { readonly tag: string }'],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  });

  it('CANARY: the other doors to code from text (AK re-check, security 1 and 2): the global object through its own members, a destructured eval or Function, node:module, node:repl and node:vm in every folder, process.binding and _linkedBinding, a bare or renamed process', () => {
    const own = 'through its own member';
    const why = 'makes code from text';
    const bare = 'a bare process';
    const renamed = 'node:process is imported only as';
    flaggedFor([
      // security 1: the global object reached through its own members (none is a computed key)
      ['app/x.ts', "export const f = globalThis.globalThis.Function('return 1');", own],
      ['app/x.ts', "export const v = globalThis.global.eval('1');", own],
      ['app/x.ts', "export const v = global.globalThis['eval']('1');", own],
      ['app/x.ts', "export const g = globalThis['globalThis'];", own],
      ['app/x.ts', "const g = globalThis.globalThis;\nexport const f = g.Function('return 1');", own],
      ['app/x.ts', "let F: unknown = null;\n({ Function: F } = globalThis.globalThis);\nexport const f = F;", own],
      // a destructured eval or Function key is the name itself (an object literal's key is not)
      ['app/x.ts', "let F: unknown = null;\n({ Function: F } = globalThis.globalThis);\nexport const f = F;", why],
      ['app/x.ts', 'let e: unknown = null;\n({ eval: e } = { eval: 1 });\nexport const v = e;', why],
      ['app/x.ts', 'let F: unknown = null;\n({ a: { Function: F } } = { a: { Function: 1 } });\nexport const f = F;', why],
      ['app/x.ts', 'let F: unknown = null;\n[{ Function: F }] = [{ Function: 1 }];\nexport const f = F;', why],
      // security 2: node:module, node:repl and node:vm in every folder, the network files included; types are fine
      ['app/x.ts', "import { Module } from 'node:module';\nexport const m = Module;", why],
      ['app/x.ts', "import { register } from 'module';\nexport const r = register;", why],
      ['cli/x.ts', "import { registerHooks } from 'node:module';\nexport const r = registerHooks;", why],
      ['app/x.ts', "import * as repl from 'node:repl';\nexport const r = repl;", why],
      ['ops/x.ts', "import { start } from 'repl';\nexport const s = start;", why],
      ['chain/http.ts', "import { runInThisContext } from 'node:vm';\nexport const r = runInThisContext;", why],
      ['telegram/transport.ts', "import vm from 'vm';\nexport const v = vm;", why],
      ['app/x.ts', "export const m = async (): Promise<unknown> => import('node:module');", why],
      ['app/x.ts', "export { register } from 'node:module';", why],
      ['risk/x.ts', "import { register } from 'node:module';\nexport const r = register;", why],
      // process.binding and _linkedBinding: the contextify binding compiles text
      ['app/x.ts', "export const b = process.binding('contextify');", why],
      ['app/x.ts', "export const b = process['binding']('contextify');", why],
      ['app/x.ts', "export const b = globalThis.process.binding('contextify');", why],
      ['app/x.ts', "export const b = global['process']['binding']('contextify');", why],
      ['app/x.ts', "export const b = process._linkedBinding('x');", why],
      ['app/x.ts', "export const b = process['_linkedBinding']('x');", why],
      ['cli/x.ts', "import process from 'node:process';\nexport const b = process.binding('contextify');", why],
      // process only through a named member: an alias, a destructuring, a spread or a hand-off reaches binding unseen
      ['app/x.ts', "const p = process;\nexport const b = p.platform;", bare],
      ['app/x.ts', "const { binding } = process;\nexport const b = binding;", bare],
      ['app/x.ts', 'const { binding: b } = globalThis.process;\nexport const c = b;', bare],
      ['app/x.ts', 'export const all = { ...process };', bare],
      ['app/x.ts', 'const use = (x: unknown): unknown => x;\nexport const u = use(process);', bare],
      ['app/x.ts', 'export const p = (process);', bare],
      ['app/x.ts', 'export const p = globalThis.process;', bare],
      // node:process only as `process`, never renamed, never binding by name, never re-exported
      ['cli/x.ts', "import p from 'node:process';\nexport const b = p.platform;", renamed],
      ['cli/x.ts', "import * as p from 'node:process';\nexport const b = p.platform;", renamed],
      ['cli/x.ts', "import { binding } from 'node:process';\nexport const b = binding;", renamed],
      ['cli/x.ts', "import { binding as b } from 'process';\nexport const c = b;", renamed],
      ['cli/x.ts', "export { binding } from 'node:process';", renamed],
      ['cli/x.ts', "export * from 'node:process';", renamed],
      ['cli/x.ts', "export const p = async (): Promise<unknown> => import('node:process');", renamed],
      ['cli/x.ts', "export * from 'process';", renamed], // without node:
    ]);
    // what passes: types, our own keys and destructurings named so, process by its members, node:process as `process`
    for (const [rel, text] of [
      ['app/x.ts', "import type { Module } from 'node:module';\nexport type M = Module;"],
      ['app/x.ts', "import type { Context } from 'node:vm';\nexport type C = Context;"],
      ['app/x.ts', "export const d = { binding: 'per-trade' };\nexport const b = d.binding;"],
      ['app/x.ts', 'export const pick = (x: { readonly binding: string }): string => {\n  const { binding } = x;\n  return binding;\n};'],
      ['app/x.ts', 'let a = 0;\n({ a } = { a: 1 });\nexport const v = a;'],
      // an object literal assigned (the right side) is a value: its keys are only keys
      ['app/x.ts', 'let o: unknown = null;\no = { eval: 1, Function: 2 };\nexport const v = o;'],
      // on the left of an operator that is not an assignment, an object literal is a value too
      ['app/x.ts', 'export const t = { Function: 1 } && { eval: 2 };'],
      // process through globalThis in a type (an interface's heritage) is erased
      ['app/x.ts', 'export interface Proc extends globalThis.process { readonly tag: string }'],
      ['app/x.ts', 'export const o = { process: 1 };\nexport const v = o.process;'],
      ['app/x.ts', "export const isWin = process.platform === 'win32';\nexport const g = JSON;"],
      ['storage/x.ts', "import process from 'node:process';\nexport const isWin = process.platform === 'win32';"],
      ['app/x.ts', 'export type P = typeof process;'],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  });

  it('CANARY: the doors that run code elsewhere (R1 security 2): node:cluster, worker_threads, child_process and inspector in no folder, the network files included; process.execve and process.dlopen never named', () => {
    const why = 'makes code from text';
    const renamed = 'node:process is imported only as';
    flaggedFor([
      // a non-pure folder, with or without node:, by name, namespace, default, dynamically or re-exported
      ['app/x.ts', "import cluster from 'node:cluster';\nexport const c = cluster;", why],
      ['cli/x.ts', "import { fork } from 'cluster';\nexport const f = fork;", why],
      ['ops/x.ts', "export const c = async (): Promise<unknown> => import('node:cluster');", why],
      ['storage/x.ts', "export { setupPrimary } from 'node:cluster';", why],
      // the network files are no exception any more
      ['chain/http.ts', "import { Worker } from 'node:worker_threads';\nexport const w = Worker;", why],
      ['chain/ws-socket.ts', "import { spawn } from 'node:child_process';\nexport const s = spawn;", why],
      ['telegram/transport.ts', "import * as inspector from 'node:inspector';\nexport const i = inspector;", why],
      ['chain/http.ts', "import { Session } from 'inspector/promises';\nexport const s = Session;", why],
      ['telegram/transport.ts', "import { execFile } from 'child_process';\nexport const e = execFile;", why],
      ['chain/ws-socket.ts', "export * from 'node:worker_threads';", why],
      ['app/x.ts', "import { Worker } from 'worker_threads';\nexport const w = Worker;", why],
      // process.execve replaces the process with another program; process.dlopen loads native code
      ['app/x.ts', "export const e = (): void => process.execve('/bin/sh');", why],
      ['cli/x.ts', "export const e = (): void => process['execve']('/bin/sh');", why],
      ['app/x.ts', "export const d = (m: { exports: unknown }): void => process.dlopen(m, 'x.node');", why],
      ['app/x.ts', "export const d = (m: { exports: unknown }): void => globalThis.process['dlopen'](m, 'x.node');", why],
      ['cli/x.ts', "import process from 'node:process';\nexport const e = (): void => process.execve('/bin/sh');", why],
      ['cli/x.ts', "import { execve } from 'node:process';\nexport const e = execve;", renamed],
      ['cli/x.ts', "import { dlopen as d } from 'process';\nexport const e = d;", renamed],
    ]);
    // types are erased; our own keys of those names are only keys
    for (const [rel, text] of [
      ['app/x.ts', "import type { Worker } from 'node:worker_threads';\nexport type W = Worker;"],
      ['chain/http.ts', "import type { ChildProcess } from 'node:child_process';\nexport type C = ChildProcess;"],
      ['app/x.ts', "export const o = { execve: 1, dlopen: 2 };\nexport const v = o.execve + o.dlopen;"],
      ['app/x.ts', "export const isWin = process.platform === 'win32';"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  });

  it('CANARY: Node built-ins come from an allowlist in every folder (R1 re-check, security 1): crypto, fs, path, process, sqlite and util; nothing else at runtime, with or without node:, whatever the form', () => {
    const builtin = 'Node built-ins come only from the allowlist';
    const pkg = 'is not approved';
    flaggedFor([
      // node:ffi loads native code; node:test runs a file in the same process; node:v8 writes a heap snapshot (every
      // secret in memory); node:wasi, node:os, node:events and the rest are not reviewed for the bot
      ['app/x.ts', "import { dlopen } from 'node:ffi';\nexport const d = dlopen;", builtin],
      ['ops/x.ts', "import { run } from 'node:test';\nexport const r = run;", builtin],
      ['storage/x.ts', "import { writeHeapSnapshot } from 'node:v8';\nexport const w = writeHeapSnapshot;", builtin],
      ['config/x.ts', "import v8 from 'node:v8';\nexport const v = v8;", builtin],
      ['app/x.ts', "import * as wasi from 'node:wasi';\nexport const w = wasi;", builtin],
      ['cli/x.ts', "import { reporters } from 'node:test/reporters';\nexport const r = reporters;", builtin],
      ['app/x.ts', "export const t = async (): Promise<unknown> => import('node:test');", builtin],
      ['ops/x.ts', "export { getHeapSnapshot } from 'node:v8';", builtin],
      ['ops/x.ts', "export * from 'node:ffi';", builtin],
      ['app/x.ts', "import os from 'node:os';\nexport const o = os;", builtin],
      ['app/x.ts', "import { EventEmitter } from 'node:events';\nexport const e = EventEmitter;", builtin],
      ['storage/x.ts', "import { createGzip } from 'node:zlib';\nexport const z = createGzip;", builtin],
      ['core/clock.ts', "import { monitorEventLoopDelay } from 'node:v8';\nexport const m = monitorEventLoopDelay;", builtin],
      // inline type specifiers keep the import: type stripping leaves `import {} from 'node:events'`, which loads it
      ['ops/x.ts', "import { type EventEmitter } from 'node:events';\nexport type E = EventEmitter;", builtin],
      // without node: a built-in is a package, and no package is approved
      ['app/x.ts', "import { writeHeapSnapshot } from 'v8';\nexport const w = writeHeapSnapshot;", pkg],
      ['ops/x.ts', "import { run } from 'test';\nexport const r = run;", pkg],
      ['app/x.ts', "import { readFileSync } from 'fs';\nexport const r = readFileSync;", pkg],
    ]);
    for (const [rel, text] of [
      ['app/x.ts', "import { readFileSync } from 'node:fs';\nimport { readFile } from 'node:fs/promises';\nimport path from 'node:path';\nexport const f = [readFileSync, readFile, path.join];"],
      ['ops/x.ts', "import { createHash } from 'node:crypto';\nimport { isDeepStrictEqual } from 'node:util';\nexport const f = [createHash, isDeepStrictEqual];"],
      ['storage/x.ts', "import process from 'node:process';\nimport { posix } from 'node:path';\nexport const f = [process.platform, posix];"],
      ['config/x.ts', "import { inspect } from 'node:util';\nexport const i = inspect;"],
      // types are erased: a type from any built-in is fine
      ['app/x.ts', "import type { HeapInfo } from 'node:v8';\nexport type H = HeapInfo;"],
      ['ops/x.ts', "import type { EventEmitter } from 'node:events';\nexport type E = EventEmitter;"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  });

  it('CANARY: process never opens a debugger, signals a process, writes a report or loads an env file (R1 re-check, security 1): _debugProcess, _debugEnd, kill, _kill, report and loadEnvFile never named', () => {
    const door = 'opens a debugger, signals a process';
    const renamed = 'node:process is imported only as';
    flaggedFor([
      // _debugProcess(pid) opens the inspector of any process, this one included; kill(pid, 'SIGUSR1') the same
      ['app/x.ts', 'export const d = (): void => process._debugProcess(process.pid);', door],
      ['cli/x.ts', "export const d = (): void => process['_debugProcess'](process.pid);", door],
      ['app/x.ts', 'export const d = (): void => process._debugEnd();', door],
      ['app/x.ts', "export const k = (): boolean => process.kill(process.pid, 'SIGUSR1');", door],
      ['ops/x.ts', "export const k = (): boolean => globalThis.process['kill'](1, 'SIGUSR1');", door],
      ['app/x.ts', 'export const k = (): unknown => process._kill;', door],
      // a report holds the environment, where the secrets live; an env file loaded after the start check
      ['app/x.ts', 'export const r = (): unknown => process.report.getReport();', door],
      ['storage/x.ts', "export const r = (): unknown => process.report?.writeReport('r.json');", door],
      ['cli/x.ts', 'export const l = (): void => process.loadEnvFile();', door],
      ['cli/x.ts', "import process from 'node:process';\nexport const l = (): void => process.loadEnvFile('x');", door],
      ['cli/x.ts', "import { kill } from 'node:process';\nexport const k = kill;", renamed],
      ['cli/x.ts', "import { report as r } from 'process';\nexport const k = r;", renamed],
      ['cli/x.ts', "import { loadEnvFile } from 'node:process';\nexport const l = loadEnvFile;", renamed],
      ['cli/x.ts', "import { _debugProcess } from 'node:process';\nexport const d = _debugProcess;", renamed],
    ]);
    for (const [rel, text] of [
      ['app/x.ts', "export const o = { kill: 1, report: 2, loadEnvFile: 3 };\nexport const v = o.kill + o.report + o.loadEnvFile;"],
      ['app/x.ts', "export const p = process.pid;\nexport const w = process.platform === 'win32';"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  });

  it('allows type-only imports, same-folder imports, listed edges and fixed instants', () => {
    const cases: [string, string][] = [
      ['strategies/x.ts', "import type { Plan } from '../execution/planner.ts';"],
      ['risk/x.ts', "import { lamports } from '../core/units.ts';"],
      ['risk/x.ts', "import { a } from './a.ts';"],
      ['core/clock.ts', 'export const now = (): number => Date.now();'],
      ['storage/x.ts', "import { readFileSync } from 'node:fs'; const d = new Date(0);"],
      ['risk/x.ts', "import { createHash, createHmac } from 'node:crypto';"],
      ['risk/x.ts', "import { type KeyObject, timingSafeEqual } from 'node:crypto';"],
      ['core/rng.ts', "import { randomBytes } from 'node:crypto';"],
      ['core/x.ts', "import type { Stats } from 'node:fs';"],
      [
        'portfolio/x.ts',
        'export function f(order: { process: number }): number { const o = { fetch: 1 }; return order.process + o.fetch; } interface I { setTimeout: number }',
      ],
      ['risk/x.ts', "import type { Clock } from '../core/clock.ts'; export const x = (c: Clock): Clock => c;"],
      ['portfolio/x.ts', 'export class E extends Error { constructor(m: string) { super(m); } } const n = BigInt(Number.MAX_SAFE_INTEGER);'],
      ['execution/x.ts', "const s = new Intl.DateTimeFormat('en').format(0);"],
      ['portfolio/x.ts', 'export function f(Buffer: number): number { return Buffer + 1; }'], // a real local shadow
      ['portfolio/x.ts', 'interface Shape { area: number } export class Sq implements Shape { area = 1; }'],
      ['ops/x.ts', "const v = process.env['HOME']; const a = process.argv[2];"], // not pure (execution/ is since 8c, ingest/ since 3b)
      ['ops/x.ts', 'const t = setTimeout(() => 1, 5);'],
      ['execution/x.ts', 'const d = new Date(0); const u = Date.UTC(2026, 0, 1); const m = Math.max(1, Math.floor(2.5));'],
      ['core/x.ts', 'export function day(at: Date): number { return at.getUTCDate(); }'],
      ['execution/x.ts', "const s = new Intl.NumberFormat('en').format(5);"],
      ['ops/x.ts', "const d = Temporal.PlainDate.from('2026-11-09');"],
      ['execution/x.ts', "import { createHmac } from 'node:crypto'; export const h = (k: string): string => createHmac('sha256', k).digest('hex');"],
      ['execution/x.ts', "import { type Hmac, createHmac } from 'node:crypto';"], // a type beside it is erased
      ['execution/x.ts', "import type { StoredOrder } from '../storage/repo-orders.ts';"],
      ['execution/x.ts', "import { HARD_CAPS } from '../config/caps.ts'; import { minOut } from '../venues/math.ts'; import { slot } from '../core/solana.ts';"],
    ];
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  });
});

describe('architecture: purity across imports, re-exports and links (REVIEWS.md K, security findings 1, 4, 5 and the clock-file case)', () => {
  it('purity holds across imports: a pure folder may import only pure folders at runtime', () => {
    for (const folder of Object.keys(PURE)) {
      const bad = (ALLOWED[folder] ?? []).filter((target) => target !== folder && !(target in PURE));
      assert.deepEqual(bad, [], `${folder}/ may import only pure folders (${Object.keys(PURE).join(', ')})`);
    }
  });

  it('config/caps.ts is the one file of config/ that pure code may import at runtime, and it is held to the pure rules itself', () => {
    assert.deepEqual(checkSource('risk/x.ts', "import { HARD_CAPS } from '../config/caps.ts';"), []);
    assert.deepEqual(checkSource('portfolio/x.ts', "import { HARD_CAPS } from '../config/caps.ts';"), []);
    assert.deepEqual(checkSource('config/caps.ts', "import type { Lamports } from '../core/units.ts'; export const x = 1;"), []); // types are erased
    flagged([
      ['config/caps.ts', "import { readFileSync } from 'node:fs';"],
      ['config/caps.ts', 'export const now = Date.now();'],
      ['config/caps.ts', 'console.log(1);'],
      ['risk/x.ts', "import { load } from '../config/tunables-loader.ts';"],
    ]);
  });

  it('CANARY: the caps exception cannot be widened (REVIEWS.md L, security finding 1)', () => {
    flagged([
      // a: a look-alike name is another file on Linux: never granted the exception, and held to the pure rules itself
      ['risk/x.ts', "import { HARD_CAPS } from '../config/Caps.ts';"],
      ['risk/x.ts', "import { HARD_CAPS } from '../Config/caps.ts';"],
      ['config/Caps.ts', "import { readFileSync } from 'node:fs';"],
      // b: caps.ts imports nothing at runtime, not even along config/'s own edges
      ['config/caps.ts', "import { readFileSync } from '../storage/fsx.ts';"],
      ['config/caps.ts', "import { lamports } from '../core/units.ts';"],
      ['config/caps.ts', "import { x } from 'some-package';"],
      ['config/caps.ts', "const m = import('../storage/fsx.ts');"],
      // c: nor does it re-export another file, of its own folder or any other
      ['config/caps.ts', "export { loader } from './loader.ts';"],
      ['config/caps.ts', "export * from './loader.ts';"],
      ['config/caps.ts', "export * as all from '../storage/fsx.ts';"],
    ]);
    assert.deepEqual(caseCollisions(['config/caps.ts', 'config/Caps.ts', 'risk/a.ts']), ['config/caps.ts and config/Caps.ts']);
  });

  it('CANARY: only app/authority.ts creates the approval authority (REVIEWS.md K, security findings 2 and 3; N, finding 3)', () => {
    flagged([
      ['app/engine.ts', "import { createApprovalAuthority } from '../risk/approval.ts';"],
      ['app/x.ts', "import { createApprovalAuthority as make } from '../risk/approval.ts'; export const a = make;"],
      ['cli/x.ts', "import { createApprovalAuthority } from '../risk/approval.ts';"],
      ['risk/approve.ts', 'export const again = createApprovalAuthority;'],
      // every other way to reach the factory: a namespace, a computed key, a dynamic import, a re-export, a non-type import of a type
      ['app/engine.ts', "import * as approval from '../risk/approval.ts'; export const f = approval['create' + 'ApprovalAuthority'];"],
      ['app/engine.ts', "export const load = async () => (await import('../risk/approval.ts'))['create' + 'ApprovalAuthority'];"],
      ['risk/x.ts', "export * from './approval.ts';"],
      ['app/engine.ts', "import { type ApprovalToken } from '../risk/approval.ts'; export const t = (x: ApprovalToken): ApprovalToken => x;"],
      // the authority file hands out built authorities, never the factory, under its own name or another
      ['app/authority.ts', "import { createApprovalAuthority } from '../risk/approval.ts'; export const make = createApprovalAuthority;"],
      ['app/authority.ts', "import { createApprovalAuthority as make } from '../risk/approval.ts'; export const a = make({} as never);"],
      ['app/authority.ts', "export { createApprovalAuthority } from '../risk/approval.ts';"],
    ]);
    assert.deepEqual(checkSource('app/authority.ts', "import { createApprovalAuthority } from '../risk/approval.ts'; export const paper = createApprovalAuthority({} as never);"), []);
  });

  it('CANARY: a relative import is a plain path: a query, fragment, escape, space or backslash would load a second module past the rules (REVIEWS.md N)', () => {
    flagged([
      ['risk/sneak.ts', "import * as a from './approval.ts?x=.ts'; export const f = a['create' + 'ApprovalAuthority'];"],
      ['risk/sneak.ts', "import * as a from './approval.ts#.ts'; export const f = a;"],
      ['risk/x.ts', "import { systemClock } from '../core/clock.ts?fresh=.ts';"],
      ['risk/x.ts', "import { x } from './a%2Eb.ts';"],
      ['risk/x.ts', "import { x } from './a b.ts';"],
      ['risk/x.ts', "import { x } from '.\\\\approve.ts';"],
      ['risk/x.ts', "import { x } from './approve';"],
      ['risk/x.ts', "import { x } from './approve.ts.json';"],
    ]);
    assert.deepEqual(checkSource('risk/x.ts', "import { approveBuy } from './approve.ts'; import { HARD_CAPS } from '../config/caps.ts'; export const a = [approveBuy, HARD_CAPS];"), []);
    assert.deepEqual(checkSource('app/engine.ts', "import type { ApprovalVerifier } from '../risk/approval.ts'; export const v = (x: ApprovalVerifier): ApprovalVerifier => x;"), []);
  });

  it('CANARY: only storage/sqlite.ts imports node:sqlite, and only storage/migrations.ts runs scripts (STORAGE_DESIGN.md s.5)', () => {
    flagged([
      ['storage/repo-x.ts', "import { DatabaseSync } from 'node:sqlite';"],
      ['storage/codec.ts', "import type { DatabaseSync } from 'node:sqlite'; export type D = DatabaseSync;"],
      ['storage/x.ts', "export { DatabaseSync } from 'node:sqlite';"],
      ['app/x.ts', "export const load = async () => import('node:sqlite');"],
      ['storage/x.ts', "import * as s from 'sqlite'; export const t = s;"],
      ['storage/SQLite.ts', "import { DatabaseSync } from 'node:sqlite'; export const d = DatabaseSync;"], // a look-alike name is another file
      ['app/x.ts', "import type { Tx } from '../storage/sqlite.ts'; export const f = (tx: Tx): void => tx.script('DROP TABLE a');"],
      ['app/x.ts', "import type { Tx } from '../storage/sqlite.ts'; export const f = (tx: Tx): void => tx['script']('DROP TABLE a');"],
      ['storage/repo-x.ts', "import type { Tx } from './sqlite.ts'; export const f = (tx: Tx): void => { const { script } = tx; script('x'); };"],
      ['storage/repo-x.ts', "import type { Tx } from './sqlite.ts'; export const f = (tx: Tx): void => { const { script: s } = tx; s('x'); };"],
    ]);
    assert.deepEqual(checkSource('storage/sqlite.ts', "import { DatabaseSync } from 'node:sqlite'; export const d = DatabaseSync;"), []);
    assert.deepEqual(
      checkSource('storage/migrations.ts', "import type { Tx } from './sqlite.ts'; export const f = (tx: Tx): void => tx.script('CREATE TABLE a (x TEXT) STRICT;');"),
      [],
    );
    assert.deepEqual(checkSource('app/x.ts', 'export const o = { script: 1 };'), []); // a key named script runs nothing
    // the wrapper hands nothing of node:sqlite on, and the test-only seam is not used in src/ (review O)
    flagged([
      ['storage/sqlite.ts', "export { DatabaseSync } from 'node:sqlite';"],
      ['storage/sqlite.ts', "export * from 'node:sqlite';"],
      ['storage/sqlite.ts', "export type { DatabaseSync } from 'node:sqlite';"],
      ['app/x.ts', "import { wrapConnection } from '../storage/sqlite.ts'; export const w = wrapConnection;"],
      ['storage/repo-x.ts', "import * as s from './sqlite.ts'; export const w = s['wrapConnection'];"],
    ]);
  });

  it('src/ holds only .ts files: a .js or .mjs file there would never be checked by these rules (review O)', () => {
    const others = readdirSync(SRC, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && !entry.name.endsWith('.ts'))
      .map((entry) => path.join(entry.parentPath, entry.name));
    assert.deepEqual(others, []);
  });

  it('no two source files differ only in case (one file on Windows and macOS, two on Linux)', () => {
    assert.deepEqual(caseCollisions(sourceFiles()), []);
  });

  it('CANARY: a pure folder importing storage/ or config/ at runtime is flagged, types are fine', () => {
    flagged([
      ['risk/x.ts', "import { open } from '../storage/db.ts';"],
      ['risk/x.ts', "import { load } from '../config/load.ts';"],
      ['portfolio/x.ts', "import { open } from '../storage/db.ts';"],
      ['risk/x.ts', "export { readFileSync } from '../storage/fsx.ts';"],
    ]);
    assert.deepEqual(checkSource('risk/x.ts', "import type { Db } from '../storage/db.ts'; export const x = (d: Db): Db => d;"), []);
  });

  it('CANARY: app/ cannot hand risk/ values on, only cli/ reaches app/ at runtime, and nothing outside cli/ reaches cli/ (review Q, security 1a)', () => {
    flagged([
      ['app/x.ts', "export { createApprovalAuthority } from '../risk/approval.ts';"],
      ['app/x.ts', "export * from '../risk/approval.ts';"],
      ['execution/y.ts', "import { build } from '../app/x.ts';"],
      ['signer/y.ts', "import { build } from '../app/x.ts';"],
    ]);
    // app/ may import every folder, so only this rule stops the engine from picking up a command that wraps the server's writers
    flaggedFor([
      ['app/engine.ts', "import { reset } from '../cli/reset.ts'; export const r = reset;", 'may be imported at runtime only from cli'],
      ['app/engine.ts', "export { reset } from '../cli/reset.ts';", 'may be imported at runtime only from cli'],
      ['app/engine.ts', "export const load = async () => import('../cli/reset.ts');", 'may be imported at runtime only from cli'],
      ['app/engine.ts', "import { reset } from '../CLI/reset.ts'; export const r = reset;", 'may be imported at runtime only from cli'], // case
    ]);
    assert.deepEqual(checkSource('app/x.ts', "export type { ApprovalToken } from '../risk/approval.ts';"), []); // types are fine
    assert.deepEqual(checkSource('app/x.ts', "import { approveBuy } from '../risk/approve.ts'; export const build = () => approveBuy;"), []); // using it is the point of app/
    assert.deepEqual(checkSource('cli/y.ts', "import { build } from '../app/x.ts';"), []);
    assert.deepEqual(checkSource('cli/main.ts', "import { reset } from './terminal.ts'; export const r = reset;"), []); // the one shared file (P287)
    assert.deepEqual(checkSource('app/x.ts', "import type { Reset } from '../cli/reset.ts'; export const f = (r: Reset): Reset => r;"), []); // types are fine
    assert.deepEqual(checkSource('risk/z.ts', "export { approveBuy } from './approve.ts';"), []); // risk/ itself may
  });

  it('CANARY: "constructor" is flagged in every folder (it reaches the clock through Date), a class\'s own constructor is not', () => {
    flagged([
      ['execution/x.ts', 'const t = new Date(0).constructor.now();'],
      ['execution/x.ts', "const F = (() => 0)['constructor'];"],
      ['cli/x.ts', 'const { constructor: C } = new Date(0);'],
    ]);
    assert.deepEqual(checkSource('execution/x.ts', 'export class E extends Error { constructor(m: string) { super(m); } }'), []);
  });

  it('LIMIT, written down: re-exporting through a local binding is not seen (import then export), and the determinism rules are a tripwire for mistakes, not a sandbox', () => {
    // Only cli/ can reach app/, and app/ is the composition root we write; the guarantee against a hostile
    // file is review plus the verifier/issuer split, not this lint. If this ever starts to be flagged, update ARCHITECTURE s.11.
    assert.deepEqual(
      checkSource('app/x.ts', "import { approveBuy as c } from '../risk/approve.ts'; export { c };"),
      [],
    );
  });

  it('CANARY: the clock files are recognised whatever the case of the import (Windows and macOS ignore case)', () => {
    flagged([
      ['risk/x.ts', "import { systemClock } from '../core/Clock.ts';"],
      ['portfolio/x.ts', "import { systemRng } from '../core/RNG.ts';"],
    ]);
  });

  const symlinksUnder = (root: string): string[] =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isSymbolicLink())
      .map((entry) => path.join(entry.parentPath, entry.name));

  it('there are no symbolic links under src/: a link could point a file in one folder at code in another', () => {
    assert.deepEqual(symlinksUnder(SRC), []);
  });

  it('only app/owner.ts imports the owner\'s transactions at runtime (step 8h); Phase 7\'s cli/ will too (6e-4, s.17.3)', () => {
    /** The real source files that load `target` at runtime: an import that is not type-only, a re-export or a dynamic import. */
    const importersOf = (target: string): string[] =>
      sourceFiles().filter((rel) => {
        const source = ts.createSourceFile(rel, readFileSync(path.join(SRC, rel), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        const hits = (spec: ts.Node | undefined): boolean =>
          spec !== undefined && ts.isStringLiteral(spec) && spec.text.startsWith('.') && path.relative(SRC, path.resolve(SRC, path.dirname(rel), spec.text)).split(path.sep).join('/').toLowerCase() === target;
        let found = false;
        const visit = (node: ts.Node): void => {
          if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly !== true && hits(node.moduleSpecifier)) {
            found = true;
          } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && hits(node.moduleSpecifier)) {
            found = true;
          } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && hits(node.arguments[0])) {
            found = true;
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
        return found;
      });
    // step 8h: the owner's handler, after the Telegram owner check; cli/ (Phase 7) will be the other
    assert.deepEqual(importersOf('app/owner-tx.ts'), ['app/owner.ts']);
    assert.deepEqual(importersOf('app/owner.ts'), ['app/telegram-loop.ts'], 'its one wiring file (step 8h part 3)');
    assert.deepEqual(importersOf('app/telegram-loop.ts'), ['cli/start.ts'], 'the process entry starts it (step 3k-8c)');
    assert.deepEqual(importersOf('telegram/updates.ts'), ['app/telegram-loop.ts']);
    // step 3j (PHASE3_DESIGN s.23.3): the handler asks isOwnerUpdate itself, and may take no other value (NAMED_IMPORTS_ONLY)
    assert.deepEqual(importersOf('telegram/auth.ts'), ['app/owner.ts', 'app/telegram-loop.ts', 'cli/pair.ts']);
    assert.deepEqual(importersOf('app/config-tx.ts'), ['app/owner-tx.ts', 'app/owner.ts'], 'the scan sees a real import');
    // step 3k-2 (PHASE3_DESIGN s.24.19): the stop commands only from the handler, and the code that confirms a request only
    // from those two
    assert.deepEqual(importersOf('app/owner-stop.ts'), ['app/owner.ts']);
    const confirmers = importersOf('storage/repo-owner-requests.ts');
    assert.ok(confirmers.includes('app/owner-stop.ts') && confirmers.every((rel) => rel === 'app/owner-stop.ts' || rel === 'app/owner.ts'), confirmers.join());
  });

  it('CANARY: the 2x shadow step imports at runtime only what runs and stores a shadow: never the planner, T1, T2, T3, a token or the books (step 8i, invariant 23)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      ['app/shadow-step.ts', "import { planBuy } from '../execution/planner.ts'; export const f = planBuy;", runs],
      ['app/shadow-step.ts', "import { approveBuyTx } from './approve-tx.ts'; export const f = approveBuyTx;", runs],
      ['app/shadow-step.ts', "import { entryStep } from './entry-step.ts'; export const f = entryStep;", runs],
      ['app/shadow-step.ts', "import { settleTx } from './settle-tx.ts'; export const f = settleTx;", runs],
      ['app/shadow-step.ts', "import { paperStep } from './paper-step.ts'; export const f = paperStep;", runs],
      ['app/shadow-step.ts', "import { insertOrder } from '../storage/repo-orders.ts'; export const f = insertOrder;", runs],
      ['app/shadow-step.ts', "import { readBook } from '../storage/repo-book.ts'; export const f = readBook;", runs],
      ['app/shadow-step.ts', "import { validatePlan } from '../risk/plan.ts'; export const f = validatePlan;", runs],
      ['app/shadow-step.ts', "export const load = async () => import('./approve-tx.ts');", runs],
      ['app/shadow-step.ts', "export { approveBuyTx } from './approve-tx.ts';", runs],
      ['app/shadow-step.ts', "import { planBuy } from '../execution/Planner.ts'; export const f = planBuy;", runs], // case
      ['app/shadow-step.ts', "import { readFileSync } from 'node:fs'; export const f = readFileSync;", runs],
      ['app/Shadow-Step.ts', "import { planBuy } from '../execution/planner.ts'; export const f = planBuy;", runs], // a look-alike name
    ]);
    const allowed = [
      "import { createPaperExecutor } from '../execution/paper-exec.ts';",
      "import { PaperModelError } from '../execution/paper-model.ts';",
      "import { clampShadow } from '../portfolio/shadow.ts';",
      "import { addShadowFill } from '../storage/repo-shadow.ts';",
      "import { classify } from './faults.ts';",
      "import type { EngineDeps } from './approve-tx.ts';",
      "import type { OrderPlan } from '../risk/plan.ts';",
      "import type { Lamports } from '../core/units.ts';",
      'export const f = [createPaperExecutor, PaperModelError, clampShadow, addShadowFill, classify];',
    ].join('\n');
    assert.deepEqual(checkSource('app/shadow-step.ts', allowed), []);
  });

  it('CANARY: the 2x shadow\'s storage file imports at runtime only the storage plumbing, so it calls no other writer on its transaction (AK re-check, security 4)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      ['storage/repo-shadow.ts', "import { setHalt } from './repo-flags.ts';\nexport const f = setHalt;", runs],
      ['storage/repo-shadow.ts', "import { x } from './repo-day.ts';\nexport const f = x;", runs],
      ['storage/repo-shadow.ts', "import { x } from './repo-config.ts';\nexport const f = x;", runs],
      ['storage/repo-shadow.ts', "import { x } from './repo-audit.ts';\nexport const f = x;", runs],
      ['storage/repo-shadow.ts', "import { x } from './repo-settle.ts';\nexport const f = x;", runs],
      ['storage/repo-shadow.ts', "import { x } from './repo-orders.ts';\nexport const f = x;", runs],
      ['storage/repo-shadow.ts', "export const load = async (): Promise<unknown> => import('./repo-flags.ts');", runs],
      ['storage/repo-shadow.ts', "export { x } from './repo-flags.ts';", runs],
      ['storage/repo-shadow.ts', "import { x } from './Repo-Flags.ts';\nexport const f = x;", runs], // case
      ['storage/Repo-Shadow.ts', "import { x } from './repo-flags.ts';\nexport const f = x;", runs], // a look-alike name
      ['storage/repo-shadow.ts', "import { readFileSync } from 'node:fs';\nexport const f = readFileSync;", runs],
    ]);
    const allowed = [
      "import type { Lamports } from '../core/units.ts';",
      "import type { OrderPlan } from '../risk/plan.ts';",
      "import { amountParam } from './codec.ts';",
      "import { expectChanges } from './repo-util.ts';",
      "import { SCHEMA_V2_COPIES } from './schema-v2.ts';",
      "import { StorageError, type Tx } from './sqlite.ts';",
      'export const f = [amountParam, expectChanges, SCHEMA_V2_COPIES, StorageError];',
    ].join('\n');
    assert.deepEqual(checkSource('storage/repo-shadow.ts', allowed), []);
  });

  it('CANARY: A11, the safety checks import at runtime only core/encode.ts, core/solana.ts, venues/bytes.ts, venues/spl.ts, venues/programs.ts and each other; holders.ts nothing of policy.ts (PHASE3_DESIGN s.17.6)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      ['safety/holders.ts', "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", runs],
      ['safety/policy.ts', "import { checkTunables } from '../config/tunables.ts';\nexport const f = checkTunables;", runs],
      ['safety/holders.ts', "import { calls } from '../chain/rpc.ts';\nexport const f = calls;", runs],
      ['safety/holders.ts', "import { holderChecks } from './policy.ts';\nexport const f = holderChecks;", runs],
      ['safety/policy.ts', "import { HARD_CAPS } from '../config/caps.ts';\nexport const f = HARD_CAPS;", runs],
      ['safety/policy.ts', "import { probe } from './probe.ts';\nexport const f = probe;", runs],
      ['safety/policy.ts', "import { decodeCurve } from '../venues/pump-curve.ts';\nexport const f = decodeCurve;", runs],
      ['safety/holders.ts', "import * as rpc from '../chain/rpc.ts';\nexport const f = rpc;", runs], // a namespace
      ['safety/holders.ts', "import rpc from '../chain/rpc.ts';\nexport const f = rpc;", runs], // a default
      ['safety/holders.ts', "export const load = async (): Promise<unknown> => import('../chain/rpc.ts');", runs], // dynamic
      ['safety/holders.ts', "export { calls } from '../chain/rpc.ts';", runs], // a re-export
      ['safety/holders.ts', "import { x } from '../Chain/Client.ts';\nexport const f = x;", runs], // case
      ['safety/Holders.ts', "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", runs], // a look-alike name
      // 3d-3: mint.ts too (s.17.6's canary: chain/rpc.ts's calls), and nothing of policy.ts
      ['safety/mint.ts', "import { calls } from '../chain/rpc.ts';\nexport const f = calls;", runs],
      ['safety/mint.ts', "import { mintChecks } from './policy.ts';\nexport const f = mintChecks;", runs],
      ['safety/mint.ts', "import { checkTunables } from '../config/tunables.ts';\nexport const f = checkTunables;", runs],
      ['safety/mint.ts', "export const load = async (): Promise<unknown> => import('../chain/client.ts');", runs], // dynamic
    ]);
    const mint = [
      "import type { Account } from '../chain/decode.ts';",
      "import { base58Exact } from '../core/encode.ts';",
      "import { accountBytes, u16, u32, u8, zeroFrom } from '../venues/bytes.ts';",
      "import { PROGRAMS } from '../venues/programs.ts';",
      "import { decodeMintBase, type TokenProgram } from '../venues/spl.ts';",
      'export const f = [base58Exact, accountBytes, u16, u32, u8, zeroFrom, PROGRAMS, decodeMintBase];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/mint.ts', mint), []);
    const holders = [
      "import type { ReadClient } from '../chain/client.ts';",
      "import type { ChainResult, ProgramQuery } from '../chain/rpc.ts';",
      "import type { Tunables } from '../config/tunables.ts';",
      "import { base58Exact } from '../core/encode.ts';",
      "import { address } from '../core/solana.ts';",
      "import { key, u64 } from '../venues/bytes.ts';",
      "import { PROGRAMS } from '../venues/programs.ts';",
      "import { decodeMintBase } from '../venues/spl.ts';",
      "import * as encode from '../core/encode.ts';",
      'export const f = [base58Exact, address, key, u64, PROGRAMS, decodeMintBase, encode];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/holders.ts', holders), []);
    const policy = [
      "import type { Tunables } from '../config/tunables.ts';",
      "import { holdersOf } from './holders.ts';",
      "import { parseMint } from './mint.ts';",
      "import { address } from '../core/solana.ts';",
      'export const f = [holdersOf, parseMint, address];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/policy.ts', policy), []);
  });

  it('CANARY: A12, safety/cost.ts imports at runtime only venues/math.ts, venues/fees.ts, config/caps.ts and core/units.ts; execution/paper-model.ts only as types (PHASE3_DESIGN s.18.10)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      // s.18.10's canary: paper-model's exactOut at run time, by name, as a namespace, a default, a dynamic import and a re-export
      ['safety/cost.ts', "import { exactOut } from '../execution/paper-model.ts';\nexport const f = exactOut;", runs],
      ['safety/cost.ts', "import * as model from '../execution/paper-model.ts';\nexport const f = model;", runs], // a namespace
      ['safety/cost.ts', "import model from '../execution/paper-model.ts';\nexport const f = model;", runs], // a default
      ['safety/cost.ts', "export const load = async (): Promise<unknown> => import('../execution/paper-model.ts');", runs], // dynamic
      ['safety/cost.ts', "export { exactOut } from '../execution/paper-model.ts';", runs], // a re-export
      ['safety/cost.ts', "export * from '../execution/paper-model.ts';", runs], // a re-export of all
      // `import { type X }` survives type stripping: a runtime import of the module, even with types only inside
      ['safety/cost.ts', "import { type PoolRead } from '../execution/paper-model.ts';\nexport type R = PoolRead;", runs],
      ['safety/cost.ts', "import { exactQuote, type Overlay } from '../execution/paper-model.ts';\nexport const f = exactQuote;\nexport type O = Overlay;", runs],
      ['safety/cost.ts', "import { x } from '../Execution/Paper-Model.ts';\nexport const f = x;", runs], // case
      ['safety/Cost.ts', "import { exactOut } from '../execution/paper-model.ts';\nexport const f = exactOut;", runs], // a look-alike name
      // and nothing else beside its four files: no other execution/ file, no client, no tunables, no other safety/ file,
      // no other venue or core file, no node: module
      ['safety/cost.ts', "import { planBuy } from '../execution/planner.ts';\nexport const f = planBuy;", runs],
      ['safety/cost.ts', "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", runs],
      ['safety/cost.ts', "import { checkTunables } from '../config/tunables.ts';\nexport const f = checkTunables;", runs],
      ['safety/cost.ts', "import { holderChecks } from './policy.ts';\nexport const f = holderChecks;", runs],
      ['safety/cost.ts', "import { decodeCurve } from '../venues/pump-curve.ts';\nexport const f = decodeCurve;", runs],
      ['safety/cost.ts', "import { base58Exact } from '../core/encode.ts';\nexport const f = base58Exact;", runs],
      ['safety/cost.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
    ]);
    const cost = [
      "import type { Overlay, PoolRead } from '../execution/paper-model.ts';",
      "import type { CurveState, FeeParts } from '../venues/math.ts';",
      "import type { Venue } from '../risk/plan.ts';",
      "import { HARD_CAPS } from '../config/caps.ts';",
      "import { U64_MAX, ceilDiv, type Lamports, type TokenUnits } from '../core/units.ts';",
      "import * as units from '../core/units.ts';",
      "import { FEE_RULES } from '../venues/fees.ts';",
      "import { minOut } from '../venues/math.ts';",
      "export type { PoolRead } from '../execution/paper-model.ts';",
      'export const f = [HARD_CAPS, U64_MAX, ceilDiv, units, FEE_RULES, minOut];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/cost.ts', cost), []);
  });

  it('CANARY: A12, safety/deploy.ts imports at runtime only venues/program-data.ts, venues/pda.ts, venues/programs.ts, core/solana.ts and safety/policy.ts; ingest/pools.ts never (PHASE3_DESIGN s.18.10)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      // s.18.10's canary: ingest/pools.ts at run time, by name, as a namespace, a default, a dynamic import and a re-export
      ['safety/deploy.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", runs],
      ['safety/deploy.ts', "import * as pools from '../ingest/pools.ts';\nexport const f = pools;", runs], // a namespace
      ['safety/deploy.ts', "import pools from '../ingest/pools.ts';\nexport const f = pools;", runs], // a default
      ['safety/deploy.ts', "export const load = async (): Promise<unknown> => import('../ingest/pools.ts');", runs], // dynamic
      ['safety/deploy.ts', "export { poolReadOf } from '../ingest/pools.ts';", runs], // a re-export
      ['safety/deploy.ts', "export * from '../ingest/pools.ts';", runs], // a re-export of all
      // `import { type X }` survives type stripping: a runtime import of the module
      ['safety/deploy.ts', "import { type PoolRefusal } from '../ingest/pools.ts';\nexport type R = PoolRefusal;", runs],
      ['safety/deploy.ts', "import { x } from '../Ingest/Pools.ts';\nexport const f = x;", runs], // case
      ['safety/Deploy.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", runs], // a look-alike name
      // and nothing else beside its five files: no client, no clock, no config, no other safety/ or venue file, no encode
      ['safety/deploy.ts', "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", runs],
      ['safety/deploy.ts', "import { calls } from '../chain/rpc.ts';\nexport const f = calls;", runs],
      ['safety/deploy.ts', "import { systemMono } from '../core/clock.ts';\nexport const f = systemMono;", runs],
      ['safety/deploy.ts', "import { HARD_CAPS } from '../config/caps.ts';\nexport const f = HARD_CAPS;", runs],
      ['safety/deploy.ts', "import { parseMint } from './mint.ts';\nexport const f = parseMint;", runs],
      ['safety/deploy.ts', "import { holdersOf } from './holders.ts';\nexport const f = holdersOf;", runs],
      ['safety/deploy.ts', "import { costAt } from './cost.ts';\nexport const f = costAt;", runs],
      ['safety/deploy.ts', "import { metadataPda } from '../venues/metaplex.ts';\nexport const f = metadataPda;", runs],
      ['safety/deploy.ts', "import { u64 } from '../venues/bytes.ts';\nexport const f = u64;", runs],
      ['safety/deploy.ts', "import { base58Exact } from '../core/encode.ts';\nexport const f = base58Exact;", runs],
      ['safety/deploy.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
    ]);
    const deploy = [
      "import type { ReadClient } from '../chain/client.ts';",
      "import type { Account } from '../chain/decode.ts';",
      "import type { ChainFailure, ChainResult } from '../chain/rpc.ts';",
      "import type { MonoClock } from '../core/clock.ts';",
      "import type { Venue } from '../risk/plan.ts';",
      "import type { PoolRead } from '../execution/paper-model.ts';",
      "import { slot, type Address, type Slot } from '../core/solana.ts';",
      "import { decodeProgramData } from '../venues/program-data.ts';",
      "import { UPGRADEABLE_LOADER, programDataPda } from '../venues/pda.ts';",
      "import { PROGRAMS } from '../venues/programs.ts';",
      "import { checkResult, type CheckResult } from './policy.ts';",
      "import * as policy from './policy.ts';",
      'export const f = [slot, decodeProgramData, UPGRADEABLE_LOADER, programDataPda, PROGRAMS, checkResult, policy];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/deploy.ts', deploy), []);
    // 3e-3 (A13): the deploy watch still may not reach ingest/pools.ts, now by A13 as well as A12
    assert.ok(checkSource('safety/deploy.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;").some((p) => p.includes('A13:')));
  });

  it('CANARY: A12, safety/vet.ts imports at runtime only its s.18.10 list; chain/client.ts\'s createReadClient never (PHASE3_DESIGN s.18.10)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      // s.18.10's canary: createReadClient by name, as a namespace, a default, a dynamic import and a re-export
      ['safety/vet.ts', "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", runs],
      ['safety/vet.ts', "import * as client from '../chain/client.ts';\nexport const f = client;", runs], // a namespace
      ['safety/vet.ts', "import client from '../chain/client.ts';\nexport const f = client;", runs], // a default
      ['safety/vet.ts', "export const load = async (): Promise<unknown> => import('../chain/client.ts');", runs], // dynamic
      ['safety/vet.ts', "export { createReadClient } from '../chain/client.ts';", runs], // a re-export
      ['safety/vet.ts', "export * from '../chain/client.ts';", runs], // a re-export of all
      ['safety/vet.ts', "import { type ReadClient } from '../chain/client.ts';\nexport type C = ReadClient;", runs], // survives type stripping
      ['safety/vet.ts', "import { x } from '../Chain/Client.ts';\nexport const f = x;", runs], // case
      ['safety/Vet.ts', "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", runs], // a look-alike name
      // and nothing else beside its list: no rpc calls, no clock, no tunables, no execution/ value, no cache, no
      // other venue or ingest file, no node: module
      ['safety/vet.ts', "import { calls } from '../chain/rpc.ts';\nexport const f = calls;", runs],
      ['safety/vet.ts', "import { systemWall } from '../core/clock.ts';\nexport const f = systemWall;", runs],
      ['safety/vet.ts', "import { checkTunables } from '../config/tunables.ts';\nexport const f = checkTunables;", runs],
      ['safety/vet.ts', "import { exactQuote } from '../execution/paper-model.ts';\nexport const f = exactQuote;", runs],
      ['safety/vet.ts', "import { createVerdictCache } from './cache.ts';\nexport const f = createVerdictCache;", runs],
      ['safety/vet.ts', "import { curvePda } from '../venues/pda.ts';\nexport const f = curvePda;", runs],
      ['safety/vet.ts', "import { VENUES } from '../risk/plan.ts';\nexport const f = VENUES;", runs],
      ['safety/vet.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
    ]);
    const vet = [
      "import type { ReadClient } from '../chain/client.ts';",
      "import type { Account, KeyedAccount } from '../chain/decode.ts';",
      "import type { ChainResult } from '../chain/rpc.ts';",
      "import type { Tunables } from '../config/tunables.ts';",
      "import type { MonoClock, WallClock } from '../core/clock.ts';",
      "import type { Tag, Tagger } from '../core/tags.ts';",
      "import type { PoolRead } from '../execution/paper-model.ts';",
      "import type { Venue } from '../risk/plan.ts';",
      "import { HARD_CAPS, TUNABLE_BOUNDS } from '../config/caps.ts';",
      "import { base58Exact } from '../core/encode.ts';",
      "import { assertNoAddress } from '../core/redact.ts';",
      "import { address } from '../core/solana.ts';",
      "import { lamports } from '../core/units.ts';",
      "import { learnPoolKeys, poolKeys, poolReadOf } from '../ingest/pools.ts';",
      "import { decodeMetaplexMetadata, metadataPda } from '../venues/metaplex.ts';",
      "import { decodeCurve } from '../venues/pump-curve.ts';",
      "import { decodeSwapPool } from '../venues/pumpswap.ts';",
      "import { poolCost } from './cost.ts';",
      "import { VENUE_PROGRAMS } from './deploy.ts';",
      "import { holderQueries, holdersOf } from './holders.ts';",
      "import { parseMint } from './mint.ts';",
      "import { checkResult, mintChecks } from './policy.ts';",
      'export const f = [HARD_CAPS, TUNABLE_BOUNDS, base58Exact, assertNoAddress, address, lamports, learnPoolKeys, poolKeys, poolReadOf, decodeMetaplexMetadata, metadataPda, decodeCurve, decodeSwapPool, poolCost, VENUE_PROGRAMS, holderQueries, holdersOf, parseMint, checkResult, mintChecks];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/vet.ts', vet), []);
  });

  it('CANARY: A12, safety/cache.ts imports at runtime only safety/vet.ts, safety/policy.ts, safety/deploy.ts, core/solana.ts and core/units.ts; chain/rpc.ts never (PHASE3_DESIGN s.18.10)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      // s.18.10's canary: chain/rpc.ts by name, as a namespace, a default, a dynamic import and a re-export
      ['safety/cache.ts', "import { calls } from '../chain/rpc.ts';\nexport const f = calls;", runs],
      ['safety/cache.ts', "import * as rpc from '../chain/rpc.ts';\nexport const f = rpc;", runs], // a namespace
      ['safety/cache.ts', "import rpc from '../chain/rpc.ts';\nexport const f = rpc;", runs], // a default
      ['safety/cache.ts', "export const load = async (): Promise<unknown> => import('../chain/rpc.ts');", runs], // dynamic
      ['safety/cache.ts', "export { calls } from '../chain/rpc.ts';", runs], // a re-export
      ['safety/cache.ts', "export * from '../chain/rpc.ts';", runs], // a re-export of all
      ['safety/cache.ts', "import { x } from '../Chain/RPC.ts';\nexport const f = x;", runs], // case
      ['safety/Cache.ts', "import { calls } from '../chain/rpc.ts';\nexport const f = calls;", runs], // a look-alike name
      // nothing else: no client, no clock, no timers, no tunables, no other safety/ file, no ingest/, no node: module
      ['safety/cache.ts', "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", runs],
      ['safety/cache.ts', "import { systemTimers } from '../core/clock.ts';\nexport const f = systemTimers;", runs],
      ['safety/cache.ts', "import { DEFAULT_TUNABLES } from '../config/tunables.ts';\nexport const f = DEFAULT_TUNABLES;", runs],
      ['safety/cache.ts', "import { poolCost } from './cost.ts';\nexport const f = poolCost;", runs],
      ['safety/cache.ts', "import { holdersOf } from './holders.ts';\nexport const f = holdersOf;", runs],
      ['safety/cache.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", runs],
      ['safety/cache.ts', "import { exactQuote } from '../execution/paper-model.ts';\nexport const f = exactQuote;", runs],
      ['safety/cache.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
    ]);
    const cache = [
      "import type { Venue } from '../risk/plan.ts';",
      "import type { MonoClock, WallClock } from '../core/clock.ts';",
      "import { address, type Address } from '../core/solana.ts';",
      "import { lamports } from '../core/units.ts';",
      "import { checkResult } from './policy.ts';",
      "import { createDeployWatch } from './deploy.ts';",
      "import { NOT_BUILT, VET_CHECKS, passed, vetOnce, type VetDeps, type VetVerdict } from './vet.ts';",
      'export const f = [address, lamports, checkResult, createDeployWatch, NOT_BUILT, VET_CHECKS, passed, vetOnce];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/cache.ts', cache), []);
  });

  it('CANARY: A13, safety/ reaches ingest/ at runtime only by three edges, statically: safety/vet.ts and, since 3k-6b, safety/held.ts to ingest/pools.ts, and safety/probe.ts to ingest/logs.ts by a named import of parseLogs only (PHASE3_DESIGN s.18.10, P58; s.19.12, P73)', () => {
    const a13 = 'A13:';
    flaggedFor([
      // s.18.10's three canaries
      ['safety/x.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", a13],
      ['safety/vet.ts', "import { decodeLogs } from '../ingest/logs.ts';\nexport const f = decodeLogs;", a13],
      ['safety/policy.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", a13],
      ['safety/policy.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", 'may import at runtime only'], // A11 too
      // every form and look-alike
      ['safety/x.ts', "import * as pools from '../ingest/pools.ts';\nexport const f = pools;", a13],
      ['safety/x.ts', "export const load = async (): Promise<unknown> => import('../ingest/pools.ts');", a13],
      ['safety/x.ts', "import { x } from '../Ingest/Pools.ts';\nexport const f = x;", a13], // case of the folder
      ['safety/vet.ts', "import { x } from '../ingest/Pools.ts';\nexport const f = x;", a13], // a look-alike file
      ['safety/Vet.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", a13], // a look-alike importer
      ['safety/vet.ts', "export { poolReadOf } from '../ingest/pools.ts';", a13], // vet.ts may not hand it on
      ['safety/vet.ts', "export * from '../ingest/pools.ts';", a13],
      ['safety/vet.ts', "export const load = async (): Promise<unknown> => import('../ingest/pools.ts');", a13], // nor load it whole
      ['safety/vet.ts', "import { x } from '../ingest/stream.ts';\nexport const f = x;", a13],
      ['safety/cache.ts', "import { poolKeys } from '../ingest/pools.ts';\nexport const f = poolKeys;", a13],
      ['safety/deploy.ts', "import { poolKeys } from '../ingest/pools.ts';\nexport const f = poolKeys;", a13],
      // 3f-3 (s.19.12, P73): s.19.12's canaries for the second edge. Reading R29: "named import of parseLogs only" is
      // read per import declaration: every runtime binding of an import of ingest/logs.ts in safety/probe.ts is
      // parseLogs (an alias of it is fine), and a declaration with no runtime binding at all (bare, or only inline
      // `type` names) is flagged, as it survives type stripping (the probe-tx canary's reading of `{ type X }`)
      ['safety/probe.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", a13], // the other edge's file
      ['safety/x.ts', "import { parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;", a13], // another safety/ file
      ['safety/policy.ts', "import { parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;", a13],
      ['safety/probe-tx.ts', "import { parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;", a13],
      ['safety/probe.ts', "import * as logs from '../ingest/logs.ts';\nexport const f = logs;", a13], // a namespace
      ['safety/probe.ts', "export const load = async (): Promise<unknown> => import('../ingest/logs.ts');", a13], // dynamic
      ['safety/probe.ts', "import logs from '../ingest/logs.ts';\nexport const f = logs;", a13], // a default
      ['safety/probe.ts', "import logs, { parseLogs } from '../ingest/logs.ts';\nexport const f = [logs, parseLogs];", a13], // a default beside it
      ['safety/probe.ts', "import '../ingest/logs.ts';", a13], // bare
      ['safety/probe.ts', "import { type ParsedLogs } from '../ingest/logs.ts';\nexport type P = ParsedLogs;", a13], // survives type stripping
      ['safety/probe.ts', "import { LOG_RULES } from '../ingest/logs.ts';\nexport const f = LOG_RULES;", a13], // another value
      ['safety/probe.ts', "import { parseLogs, LOG_RULES } from '../ingest/logs.ts';\nexport const f = [parseLogs, LOG_RULES];", a13], // another value beside it
      ['safety/probe.ts', "import { LOG_RULES as parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;", a13], // another value under its name
      ['safety/probe.ts', "export { parseLogs } from '../ingest/logs.ts';", a13], // a re-export of parseLogs from safety/
      ['safety/x.ts', "export { parseLogs } from '../ingest/logs.ts';", a13],
      ['safety/probe.ts', "export * from '../ingest/logs.ts';", a13], // a re-export of all
      ['safety/probe.ts', "import { parseLogs } from '../ingest/Logs.ts';\nexport const f = parseLogs;", a13], // a look-alike file
      ['safety/probe.ts', "import { parseLogs } from '../Ingest/logs.ts';\nexport const f = parseLogs;", a13], // case of the folder
      ['safety/Probe.ts', "import { parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;", a13], // a look-alike importer
      ['safety/probe.ts', "import { decodeLogsResult } from '../ingest/stream.ts';\nexport const f = decodeLogsResult;", a13], // another ingest/ file
    ]);
    // 3f-3: the second edge as s.19.12 writes it, an alias of parseLogs, types beside it, and types alone
    assert.deepEqual(checkSource('safety/probe.ts', "import { parseLogs, type ParsedLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;\nexport type P = ParsedLogs;"), []);
    assert.deepEqual(checkSource('safety/probe.ts', "import { parseLogs as parse } from '../ingest/logs.ts';\nexport const f = parse;"), []);
    assert.deepEqual(checkSource('safety/probe.ts', "import type { LogFailure, ParsedLogs } from '../ingest/logs.ts';\nimport { parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;\nexport type P = [LogFailure, ParsedLogs];"), []);
    assert.deepEqual(checkSource('safety/x.ts', "import type { ParsedLogs } from '../ingest/logs.ts';\nexport type P = ParsedLogs;"), []);
    assert.deepEqual(checkSource('safety/vet.ts', "import type { ParsedLogs } from '../ingest/logs.ts';\nexport type P = ParsedLogs;"), []);
    // exactly three edges, the second named
    assert.deepEqual(
      SAFETY_INGEST.map((e) => [e.from, e.to, e.names]),
      [
        ['safety/vet.ts', 'ingest/pools.ts', null],
        ['safety/probe.ts', 'ingest/logs.ts', ['parseLogs']],
        ['safety/held.ts', 'ingest/pools.ts', null],
      ],
    );
    // the one edge, and types from any ingest/ file anywhere in safety/
    assert.deepEqual(checkSource('safety/vet.ts', "import { learnPoolKeys, poolKeys, poolReadOf, type PoolRefusal } from '../ingest/pools.ts';\nexport const f = [learnPoolKeys, poolKeys, poolReadOf];\nexport type R = PoolRefusal;"), []);
    assert.deepEqual(checkSource('safety/x.ts', "import type { PoolRefusal } from '../ingest/pools.ts';\nexport type R = PoolRefusal;"), []);
    assert.deepEqual(checkSource('safety/policy.ts', "import type { PoolRefusal } from '../ingest/pools.ts';\nexport type R = PoolRefusal;"), []);
    // ingest/ is pure, so ALLOWED.safety stays inside the pure folders (the meta-test's premise)
    assert.ok(ALLOWED['safety']?.includes('ingest'));
    assert.ok(Object.hasOwn(PURE, 'ingest'));
  });

  it('CANARY: 3k-6b, safety/held.ts is made in app/data-plane.ts alone, reads by ingest/pools.ts alone and imports only its s.24.24 list; no second safety/ file gets that edge (PHASE3_DESIGN s.24.24, P236)', () => {
    const made = 'safety/held.ts may be imported at runtime only by app/data-plane.ts';
    const runs = 'safety/held.ts: may import at runtime only ingest/pools.ts, safety/mint.ts';
    const a13 = 'A13:';
    flaggedFor([
      ...['app/engine.ts', 'app/exit-loop.ts', 'app/run-loop.ts', 'app/Data-plane.ts', 'cli/start.ts'].map((rel) => [rel, "import { createHeldProbe } from '../safety/held.ts';\nexport const f = (): unknown => createHeldProbe;", made] as const),
      ['safety/cache.ts', "import { createHeldProbe } from './held.ts';\nexport const f = createHeldProbe;", made],
      ['app/data-plane.ts', "export { createHeldProbe } from '../safety/held.ts';", made],
      ['app/data-plane.ts', "export const load = async (): Promise<unknown> => import('../safety/held.ts');", made],
      ['app/exit-loop.ts', "import { HELD_RULES } from '../safety/held.ts';\nexport const f = HELD_RULES;", 'app/exit-loop.ts: may import at runtime only'],
      ['safety/held.ts', "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", runs],
      ['safety/held.ts', "import { createProbe } from './probe.ts';\nexport const f = createProbe;", runs],
      ['safety/held.ts', "import { COST_RULES } from './cost.ts';\nexport const f = COST_RULES;", runs],
      ['safety/held.ts', "import { VET_CHECKS } from './vet.ts';\nexport const f = VET_CHECKS;", runs],
      ['safety/held.ts', "import { systemMono } from '../core/clock.ts';\nexport const f = systemMono;", runs],
      ['safety/held.ts', "import { parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;", runs],
      ['safety/held.ts', "import { parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;", a13],
      ['safety/held.ts', "export { poolReadOf } from '../ingest/pools.ts';", a13],
      ['safety/held.ts', "export const load = async (): Promise<unknown> => import('../ingest/pools.ts');", a13],
      ['safety/Held.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", a13], // a look-alike importer
      ['safety/held2.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", a13], // a second file
      ['safety/probe.ts', "import { poolReadOf } from '../ingest/pools.ts';\nexport const f = poolReadOf;", a13], // P236: held.ts reads, probe.ts does not
    ]);
    const held = [
      "import type { ReadClient } from '../chain/client.ts';",
      "import type { MonoClock } from '../core/clock.ts';",
      "import type { ProbeService, ProbeVenue } from './probe.ts';",
      "import { base58Exact } from '../core/encode.ts';",
      "import { learnPoolKeys, poolKeys, poolReadOf } from '../ingest/pools.ts';",
      "import { decodeCurve } from '../venues/pump-curve.ts';",
      "import { decodeSwapPool } from '../venues/pumpswap.ts';",
      "import { holderQueries, holdersOf } from './holders.ts';",
      "import { parseMint } from './mint.ts';",
      'export const f = [base58Exact, learnPoolKeys, poolKeys, poolReadOf, decodeCurve, decodeSwapPool, holderQueries, holdersOf, parseMint];',
      'export type T = [ReadClient, MonoClock, ProbeService, ProbeVenue];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/held.ts', held), []);
    assert.deepEqual(checkSource('app/data-plane.ts', "import { createHeldProbe } from '../safety/held.ts';\nexport const f = createHeldProbe;"), []);
    assert.deepEqual(checkSource('app/exit-loop.ts', "import type { HeldOutcome, HeldRequest } from '../safety/held.ts';\nexport type { HeldOutcome, HeldRequest };"), []);
  });

  it('CANARY: 3k-6b, the held probe calls no simulate, and no client that has one is handed to it (A3, C60; PHASE3_DESIGN s.24.24)', () => {
    const CLIENT = 'export interface CallOpts { readonly n: number }\nexport interface ReadClient {\n  accounts(o: CallOpts): Promise<number>;\n  simulate(tx: Uint8Array, o: CallOpts): Promise<number>;\n}';
    const HEAD = "import type { CallOpts, ReadClient } from '../chain/client.ts';\n";
    const bad: Record<string, readonly [string, ...string[]]> = {
      'safety/held.ts': [`${HEAD}export const f = (d: { readonly client: Pick<ReadClient, 'accounts' | 'simulate'> }, o: CallOpts): Promise<number> => d.client.simulate(new Uint8Array(1), o);`, "ReadClient's simulate taken as a value or called here"],
      'app/data-plane.ts': [`${HEAD}const make = (d: { readonly client: Pick<ReadClient, 'accounts'> }): number => (d === null ? 0 : 1);\nexport const f = (client: ReadClient): number => make({ client });`, 'a read client erased to a type without its simulate'],
    };
    const { program, srcRoot } = virtualProgram({ ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])), 'chain/client.ts': CLIENT }, Object.keys(bad));
    const { problems, calls } = simulateProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    assert.equal(calls, 0);
  });

  it('CANARY: A4, app/data-plane.ts at runtime only from app/engine.ts and cli/, statically; 3e-3 changes nothing there (PHASE3_DESIGN s.18.10)', () => {
    const why = 'app/data-plane.ts may be imported at runtime only by app/engine.ts and cli/';
    flaggedFor([
      ['app/entry-step.ts', "import { entryVerdictOf } from './data-plane.ts';\nexport const f = entryVerdictOf;", why],
      ['app/x.ts', "import { createSafety } from './data-plane.ts';\nexport const f = createSafety;", why],
      ['app/engine.ts', "export { createSafety } from './data-plane.ts';", why],
      ['app/engine.ts', "export const load = async (): Promise<unknown> => import('./data-plane.ts');", why],
    ]);
    assert.deepEqual(checkSource('app/engine.ts', "import { createSafety } from './data-plane.ts';\nexport const f = createSafety;"), []);
    assert.deepEqual(checkSource('app/x.ts', "import type { SafetyWiring } from './data-plane.ts';\nexport type W = SafetyWiring;"), []);
  });

  it('CANARY: A12, venues/program-data.ts imports at runtime only venues/bytes.ts, venues/pda.ts and core/solana.ts; venues/metaplex.ts those and core/encode.ts, and node:crypto only through pda.ts (PHASE3_DESIGN s.18.1, s.18.10)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      ['venues/program-data.ts', "import { base58Exact } from '../core/encode.ts';\nexport const f = base58Exact;", runs],
      ['venues/program-data.ts', "import { PROGRAMS } from './programs.ts';\nexport const f = PROGRAMS;", runs],
      ['venues/program-data.ts', "import { decodeMintBase } from './spl.ts';\nexport const f = decodeMintBase;", runs],
      ['venues/program-data.ts', "import { decodeCurve } from './pump-curve.ts';\nexport const f = decodeCurve;", runs],
      ['venues/program-data.ts', "import { metadataPda } from './metaplex.ts';\nexport const f = metadataPda;", runs],
      ['venues/program-data.ts', "import { U64_MAX } from '../core/units.ts';\nexport const f = U64_MAX;", runs],
      ['venues/program-data.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
      ['venues/program-data.ts', "import * as programs from './programs.ts';\nexport const f = programs;", runs], // a namespace
      ['venues/program-data.ts', "export { PROGRAMS } from './programs.ts';", runs], // a re-export
      ['venues/program-data.ts', "export * from './spl.ts';", runs], // a re-export of all
      ['venues/program-data.ts', "import { x } from './Programs.ts';\nexport const f = x;", runs], // case
      ['venues/Program-Data.ts', "import { PROGRAMS } from './programs.ts';\nexport const f = PROGRAMS;", runs], // a look-alike name
      // the Metaplex decoder: sha256 only through pda.ts's findPda, and no other venue file
      ['venues/metaplex.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
      ['venues/metaplex.ts', "import * as crypto from 'node:crypto';\nexport const f = crypto;", runs], // a namespace
      ['venues/metaplex.ts', "import { PROGRAMS } from './programs.ts';\nexport const f = PROGRAMS;", runs],
      ['venues/metaplex.ts', "import { decodeMintBase } from './spl.ts';\nexport const f = decodeMintBase;", runs],
      ['venues/metaplex.ts', "import { decodeProgramData } from './program-data.ts';\nexport const f = decodeProgramData;", runs],
      ['venues/metaplex.ts', "import { feeConfigOf } from './fee-config.ts';\nexport const f = feeConfigOf;", runs],
      ['venues/metaplex.ts', "import { U64_MAX } from '../core/units.ts';\nexport const f = U64_MAX;", runs],
      ['venues/metaplex.ts', "export { findPda } from './pda.ts';\nexport { PROGRAMS } from './programs.ts';", runs], // a re-export
      ['venues/Metaplex.ts', "import { PROGRAMS } from './programs.ts';\nexport const f = PROGRAMS;", runs], // a look-alike name
    ]);
    const programData = [
      "import type { Account } from '../chain/decode.ts';",
      "import { accountBytes, u32, u64, u8 } from './bytes.ts';",
      "import { UPGRADEABLE_LOADER } from './pda.ts';",
      "import { slot, type Slot } from '../core/solana.ts';",
      'export const f = [accountBytes, u32, u64, u8, UPGRADEABLE_LOADER, slot];',
    ].join('\n');
    assert.deepEqual(checkSource('venues/program-data.ts', programData), []);
    const metaplex = [
      "import type { Account } from '../chain/decode.ts';",
      "import { base58Exact } from '../core/encode.ts';",
      "import { address, type Address } from '../core/solana.ts';",
      "import { accountBytes, key, u32, u8 } from './bytes.ts';",
      "import { findPda } from './pda.ts';",
      "export const utf8 = new TextDecoder('utf-8', { fatal: true });",
      "export const seed = new TextEncoder().encode('metadata');",
      'export const f = [base58Exact, address, accountBytes, key, u32, u8, findPda];',
    ].join('\n');
    assert.deepEqual(checkSource('venues/metaplex.ts', metaplex), []);
  });

  it('CANARY: A12, venues/events.ts imports at runtime only venues/bytes.ts and core/solana.ts; venues/pda.ts never (PHASE3_DESIGN s.19.12)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      // s.19.12's canary: venues/pda.ts at run time, by name, as a namespace, a default, a dynamic import and a re-export
      ['venues/events.ts', "import { findPda } from './pda.ts';\nexport const f = findPda;", runs],
      ['venues/events.ts', "import * as pda from './pda.ts';\nexport const f = pda;", runs], // a namespace
      ['venues/events.ts', "import pda from './pda.ts';\nexport const f = pda;", runs], // a default
      ['venues/events.ts', "export const load = async (): Promise<unknown> => import('./pda.ts');", runs], // dynamic
      ['venues/events.ts', "export { findPda } from './pda.ts';", runs], // a re-export
      ['venues/events.ts', "export * from './pda.ts';", runs], // a re-export of all
      ['venues/events.ts', "import { x } from './PDA.ts';\nexport const f = x;", runs], // case
      ['venues/Events.ts', "import { findPda } from './pda.ts';\nexport const f = findPda;", runs], // a look-alike name
      // and nothing else beside its two files: no other venue file, no other core file, no node: module
      ['venues/events.ts', "import { PROGRAMS } from './programs.ts';\nexport const f = PROGRAMS;", runs],
      ['venues/events.ts', "import { decodeSwapPool } from './pumpswap.ts';\nexport const f = decodeSwapPool;", runs],
      ['venues/events.ts', "import { base58Of } from '../core/encode.ts';\nexport const f = base58Of;", runs],
      ['venues/events.ts', "import { U64_MAX } from '../core/units.ts';\nexport const f = U64_MAX;", runs],
      ['venues/events.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
    ]);
    const events = [
      "import type { Lamports, TokenUnits } from '../core/units.ts';",
      "import { key, u32, u64, u8 } from './bytes.ts';",
      "import { address, type Address } from '../core/solana.ts';",
      'export const f = [key, u32, u64, u8, address];',
    ].join('\n');
    assert.deepEqual(checkSource('venues/events.ts', events), []);
  });

  it('CANARY: A12, safety/probe-tx.ts imports at runtime only venues/pda.ts, venues/programs.ts, core/encode.ts and core/solana.ts; chain/rpc.ts never (PHASE3_DESIGN s.19.12)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      // s.19.12's canary: chain/rpc.ts (to "check itself") by name, as a namespace, a default, a dynamic import and a re-export
      ['safety/probe-tx.ts', "import { calls } from '../chain/rpc.ts';\nexport const f = calls;", runs],
      ['safety/probe-tx.ts', "import * as rpc from '../chain/rpc.ts';\nexport const f = rpc;", runs], // a namespace
      ['safety/probe-tx.ts', "import rpc from '../chain/rpc.ts';\nexport const f = rpc;", runs], // a default
      ['safety/probe-tx.ts', "export const load = async (): Promise<unknown> => import('../chain/rpc.ts');", runs], // dynamic
      ['safety/probe-tx.ts', "export { calls } from '../chain/rpc.ts';", runs], // a re-export
      ['safety/probe-tx.ts', "export * from '../chain/rpc.ts';", runs], // a re-export of all
      ['safety/probe-tx.ts', "import { type RpcCall } from '../chain/rpc.ts';\nexport type C = RpcCall;", runs], // survives type stripping
      ['safety/probe-tx.ts', "import { x } from '../Chain/RPC.ts';\nexport const f = x;", runs], // case
      ['safety/Probe-tx.ts', "import { calls } from '../chain/rpc.ts';\nexport const f = calls;", runs], // a look-alike name
      // and nothing else beside its four files: no other chain/ file, no venue decoder or event, no unit value, no
      // other safety/ file, no ingest/ file, no node: module
      ['safety/probe-tx.ts', "import { decodeSimulation } from '../chain/decode.ts';\nexport const f = decodeSimulation;", runs],
      ['safety/probe-tx.ts', "import { decodeCurve } from '../venues/pump-curve.ts';\nexport const f = decodeCurve;", runs],
      ['safety/probe-tx.ts', "import { decodeSwapPool } from '../venues/pumpswap.ts';\nexport const f = decodeSwapPool;", runs],
      ['safety/probe-tx.ts', "import { decodeSwapSellEvent } from '../venues/events.ts';\nexport const f = decodeSwapSellEvent;", runs],
      ['safety/probe-tx.ts', "import { decodeMintBase } from '../venues/spl.ts';\nexport const f = decodeMintBase;", runs],
      ['safety/probe-tx.ts', "import { U64_MAX } from '../core/units.ts';\nexport const f = U64_MAX;", runs],
      ['safety/probe-tx.ts', "import { checkResult } from './policy.ts';\nexport const f = checkResult;", runs],
      ['safety/probe-tx.ts', "import { createProbe } from './probe.ts';\nexport const f = createProbe;", runs],
      ['safety/probe-tx.ts', "import { parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;", runs],
      ['safety/probe-tx.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
    ]);
    const probeTx = [
      "import type { RpcCall } from '../chain/rpc.ts';",
      "import type { TokenUnits } from '../core/units.ts';",
      "import type { TokenProgram } from '../venues/spl.ts';",
      "import { ataPda, coinCreatorVaultAuthorityPda, creatorVaultPda, curvePda, eventAuthorityPda, feeConfigPda, poolV2Pda, pumpGlobalPda, sharingConfigPda, swapGlobalConfigPda, userVolumeAccumulatorPda } from '../venues/pda.ts';",
      "import { PROGRAMS, WSOL } from '../venues/programs.ts';",
      "import { base58Exact } from '../core/encode.ts';",
      "import { address, type Address } from '../core/solana.ts';",
      'export const f = [ataPda, coinCreatorVaultAuthorityPda, creatorVaultPda, curvePda, eventAuthorityPda, feeConfigPda, poolV2Pda, pumpGlobalPda, sharingConfigPda, swapGlobalConfigPda, userVolumeAccumulatorPda, PROGRAMS, WSOL, base58Exact, address];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/probe-tx.ts', probeTx), []);
  });

  it('CANARY: A12, safety/probe.ts imports at runtime only its fourteen files; execution/paper-model.ts and safety/vet.ts never (PHASE3_DESIGN s.19.12, 3f-3)', () => {
    const runs = 'may import at runtime only';
    flaggedFor([
      // s.19.12's canaries: execution/paper-model.ts's exactQuote (the Pricer is injected) and safety/vet.ts at run time
      // (the ProbeStep types only), each by name, as a namespace, a default, a dynamic import and a re-export
      ['safety/probe.ts', "import { exactQuote } from '../execution/paper-model.ts';\nexport const f = exactQuote;", runs],
      ['safety/probe.ts', "import * as model from '../execution/paper-model.ts';\nexport const f = model;", runs], // a namespace
      ['safety/probe.ts', "import model from '../execution/paper-model.ts';\nexport const f = model;", runs], // a default
      ['safety/probe.ts', "export const load = async (): Promise<unknown> => import('../execution/paper-model.ts');", runs], // dynamic
      ['safety/probe.ts', "export { exactQuote } from '../execution/paper-model.ts';", runs], // a re-export
      ['safety/probe.ts', "export * from '../execution/paper-model.ts';", runs], // a re-export of all
      ['safety/probe.ts', "import { x } from '../Execution/Paper-Model.ts';\nexport const f = x;", runs], // case
      ['safety/probe.ts', "import { vetOnce } from './vet.ts';\nexport const f = vetOnce;", runs],
      ['safety/probe.ts', "import * as vet from './vet.ts';\nexport const f = vet;", runs], // a namespace
      ['safety/probe.ts', "import vet from './vet.ts';\nexport const f = vet;", runs], // a default
      ['safety/probe.ts', "export const load = async (): Promise<unknown> => import('./vet.ts');", runs], // dynamic
      ['safety/probe.ts', "export { vetOnce } from './vet.ts';", runs], // a re-export
      ['safety/probe.ts', "export * from './vet.ts';", runs], // a re-export of all
      ['safety/probe.ts', "import { NOT_BUILT, type ProbeStep } from './vet.ts';\nexport const f: ProbeStep = NOT_BUILT;", runs], // a value beside a type
      ['safety/Probe.ts', "import { exactQuote } from '../execution/paper-model.ts';\nexport const f = exactQuote;", runs], // a look-alike name
      // and the rest of s.19.12's "never": chain/ (types only), safety/cost.ts, ingest/pools.ts, a node: module
      ['safety/probe.ts', "import { calls } from '../chain/rpc.ts';\nexport const f = calls;", runs],
      ['safety/probe.ts', "import { decodeSimulation } from '../chain/decode.ts';\nexport const f = decodeSimulation;", runs],
      ['safety/probe.ts', "import { poolCost } from './cost.ts';\nexport const f = poolCost;", runs],
      ['safety/probe.ts', "import { poolKeys } from '../ingest/pools.ts';\nexport const f = poolKeys;", runs],
      ['safety/probe.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
      ['safety/probe.ts', "import { accountBytes } from '../venues/bytes.ts';\nexport const f = accountBytes;", runs],
    ]);
    // its fourteen files at run time, and chain/, execution/ and safety/vet.ts as types: no A12 problem
    const probe = [
      "import type { ReadClient } from '../chain/client.ts';",
      "import type { PoolRead } from '../execution/paper-model.ts';",
      "import type { Pricer } from './cost.ts';",
      "import type { ProbeContext, ProbeStep } from './vet.ts';",
      "import { buildSellTx } from './probe-tx.ts';",
      "import { checkResult } from './policy.ts';",
      "import { parseLogs } from '../ingest/logs.ts';",
      "import { decodeCurveTradeEvent, decodeSwapSellEvent } from '../venues/events.ts';",
      "import { decodeCurve } from '../venues/pump-curve.ts';",
      "import { decodeSwapPool } from '../venues/pumpswap.ts';",
      "import { decodeMintBase } from '../venues/spl.ts';",
      "import { ataPda } from '../venues/pda.ts';",
      "import { PROGRAMS } from '../venues/programs.ts';",
      "import { base58Of } from '../core/encode.ts';",
      "import { address } from '../core/solana.ts';",
      "import { U64_MAX } from '../core/units.ts';",
      "import { assertNoAddress } from '../core/redact.ts';",
      "import { HARD_CAPS } from '../config/caps.ts';",
      'export type T = [ReadClient, PoolRead, Pricer, ProbeContext, ProbeStep];',
      'export const f = [buildSellTx, checkResult, parseLogs, decodeCurveTradeEvent, decodeSwapSellEvent, decodeCurve, decodeSwapPool, decodeMintBase, ataPda, PROGRAMS, base58Of, address, U64_MAX, assertNoAddress, HARD_CAPS];',
    ].join('\n');
    assert.deepEqual(checkSource('safety/probe.ts', probe), []);
  });

  it('CANARY: the audit writers reach only their callers: the chain only its three files, the owner\'s only app/owner.ts and cli/, the server\'s only cli/, app/owner.ts only its wiring file; none is re-exported or imported dynamically (reviews P, Q)', () => {
    const only = 'may be imported at runtime only by';
    flaggedFor([
      ['storage/repo-flags.ts', "import { appendAuditRow } from './audit-chain.ts'; export function f(): number { return appendAuditRow(); }", only],
      ['app/engine.ts', "import { appendAuditRow } from '../storage/audit-chain.ts'; export function f(): number { return appendAuditRow(); }", only],
      ['app/engine.ts', "import { resumeHalt } from '../storage/repo-owner.ts'; export function f(): boolean { return resumeHalt(); }", only],
      ['app/day-tx.ts', "import { appendOwnerAudit } from '../storage/repo-owner.ts'; export function f(): number { return appendOwnerAudit(); }", only],
      ['app/owner.ts', "import { clearKill } from '../storage/repo-server.ts'; export function f(): void { clearKill(); }", only], // Telegram never clears KILL
      // also outside telegram/'s folder edges: this proves the file rule, not the folder rule
      ['telegram/x.ts', "import { clearKill } from '../storage/repo-server.ts'; export function f(): void { clearKill(); }", `${only} cli/`],
      ['storage/repo-audit.ts', "export { appendAuditRow } from './audit-chain.ts';", only], // an allowed importer, but a re-export
      ['storage/repo-owner.ts', "export * from './audit-chain.ts';", only],
      ['cli/x.ts', "export { clearKill } from '../storage/repo-server.ts';", only],
      ['app/engine.ts', "export const load = async () => import('../storage/repo-server.ts');", only],
      ['cli/setup.ts', "export const load = async () => import('../storage/repo-server.ts');", 'with a static import'], // an allowed importer, but the whole module as a value
      ['app/engine.ts', "import { resumeHalt } from '../storage/Repo-Owner.ts'; export function f(): boolean { return resumeHalt(); }", only], // case
      ['app/Owner.ts', "import { resumeHalt } from '../storage/repo-owner.ts'; export function f(): boolean { return resumeHalt(); }", only], // a look-alike importer
      // app/owner.ts is restricted itself: only its Telegram wiring file (Phase 3) may reach it (review Q, security 1b)
      ['app/engine.ts', "import { handleOwnerUpdate } from './owner.ts'; export function f(): void { handleOwnerUpdate(); }", `${only} app/telegram-loop.ts`],
      ['cli/x.ts', "import { handleOwnerUpdate } from '../app/owner.ts'; export function f(): void { handleOwnerUpdate(); }", `${only} app/telegram-loop.ts`],
      ['app/paper-step.ts', "import { handleOwnerUpdate } from './owner.ts'; export function f(): void { handleOwnerUpdate(); }", `${only} app/telegram-loop.ts`],
      ['app/telegram-loop.ts', "export { handleOwnerUpdate } from './owner.ts';", only], // the allowed importer, but a re-export
      // s.7's never-possible list: neither the handler nor the loop reaches the server's writers, a held jump or the observation
      ['app/owner.ts', "import { confirmJumpTx } from './jump-tx.ts'; export function f(): void { confirmJumpTx(); }", `${only} cli/`],
      ['app/telegram-loop.ts', "import { confirmJumpTx } from './jump-tx.ts'; export function f(): void { confirmJumpTx(); }", `${only} cli/`],
      ['app/telegram-loop.ts', "import { confirmHeldJump } from '../storage/repo-jump.ts'; export function f(): void { confirmHeldJump(); }", `${only} app/jump-tx.ts`],
      ['app/owner.ts', "import { writeDayState } from '../storage/repo-observe.ts'; export function f(): void { writeDayState(); }", `${only} app/day-tx.ts`],
      ['app/telegram-loop.ts', "import { clearKill } from '../storage/repo-server.ts'; export function f(): void { clearKill(); }", `${only} cli/`],
      ['app/telegram-loop.ts', "import { setTx } from './owner-tx.ts'; export function f(): void { setTx(); }", `${only} app/owner.ts`], // the loop goes through the handler
      // the money path (6c-2b-2): only the bound token store uses a token; only app/ writes intents, decisions, approvals and positions
      ['app/approve-tx.ts', "import { redeemApproval } from '../storage/repo-redeem.ts'; export function f(): boolean { return redeemApproval(); }", `${only} app/token-store.ts`],
      ['execution/x.ts', "import { redeemApproval } from '../storage/repo-redeem.ts'; export function f(): boolean { return redeemApproval(); }", `${only} app/token-store.ts`],
      ['app/token-store.ts', "export { redeemApproval } from '../storage/repo-redeem.ts';", only],
      ['execution/x.ts', "import { insertApproval } from '../storage/repo-orders.ts'; export function f(): void { insertApproval(); }", `${only} app/`],
      ['storage/repo-book.ts', "import { insertDecision } from './repo-orders.ts'; export function f(): void { insertDecision(); }", `${only} app/`],
      ['execution/x.ts', "import { abandonOpening } from '../storage/repo-book.ts'; export function f(): void { abandonOpening(); }", only],
      ['storage/repo-day.ts', "import { readPosition } from './repo-book.ts'; export function f(): void { readPosition(); }", only],
      // the 2x shadow (step 8i): its record only from the shadow step, the shadow step only from cli/
      ['app/paper-step.ts', "import { addShadowFill } from '../storage/repo-shadow.ts'; export function f(): void { addShadowFill(); }", `${only} app/shadow-step.ts`],
      ['app/settle-tx.ts', "import { addShadowFill } from '../storage/repo-shadow.ts'; export function f(): void { addShadowFill(); }", `${only} app/shadow-step.ts`],
      ['app/shadow-step.ts', "export { addShadowFill } from '../storage/repo-shadow.ts';", only],
      ['app/paper-step.ts', "import { createShadowRunner } from './shadow-step.ts'; export const f = createShadowRunner;", `${only} cli/`],
      ['app/engine.ts', "import { createShadowRunner } from './shadow-step.ts'; export const f = createShadowRunner;", `${only} cli/`],
      // T3's writers only from T3's transaction file (step 8a)
      ['app/approve-tx.ts', "import { settleOrder } from '../storage/repo-settle.ts'; export function f(): void { settleOrder(); }", `${only} app/settle-tx.ts`],
      ['app/paper-step.ts', "import { markSubmitted } from '../storage/repo-settle.ts'; export function f(): boolean { return markSubmitted(); }", `${only} app/settle-tx.ts`],
      ['execution/x.ts', "import { readFill } from '../storage/repo-settle.ts'; export function f(): void { readFill(); }", `${only} app/settle-tx.ts`],
      ['app/settle-tx.ts', "export { settleOrder } from '../storage/repo-settle.ts';", only],
      // T3 only from the paper step and the reconciler (step 8e)
      ['app/approve-tx.ts', "import { settleTx } from './settle-tx.ts'; export function f(): void { settleTx(); }", `${only} app/paper-step.ts and app/reconcile-tx.ts`],
      ['app/entry-step.ts', "import { markSubmittedTx } from './settle-tx.ts'; export function f(): void { markSubmittedTx(); }", `${only} app/paper-step.ts`],
      ['cli/x.ts', "import { settleTx } from '../app/settle-tx.ts'; export function f(): void { settleTx(); }", `${only} app/paper-step.ts`],
      ['app/paper-step.ts', "export { settleTx } from './settle-tx.ts';", only],
      // the network doors only from cli/ (review AH, security F2)
      ['execution/x.ts', "import { createHttpTransport } from '../chain/http.ts'; export function f(): void { createHttpTransport(); }", `${only} cli/`],
      ['execution/x.ts', "import { createWebSocketFactory } from '../chain/ws-socket.ts'; export function f(): void { createWebSocketFactory(); }", `${only} cli/`],
      ['execution/x.ts', "export { createHttpTransport } from '../chain/http.ts';", only],
      ['execution/x.ts', "export * from '../chain/ws-socket.ts';", only],
      ['app/engine.ts', "import { createHttpTransport } from '../chain/http.ts'; export function f(): void { createHttpTransport(); }", `${only} cli/`],
      ['chain/client.ts', "import { createHttpTransport } from './http.ts'; export function f(): void { createHttpTransport(); }", `${only} cli/`],
      ['chain/ws.ts', "import { createWebSocketFactory } from './ws-socket.ts'; export function f(): void { createWebSocketFactory(); }", `${only} cli/`],
      ['cli/start.ts', "export { createHttpTransport } from '../chain/http.ts';", only], // an allowed importer, but a re-export
      // the decision log only from app/ (step 8b)
      ['cli/x.ts', "import { createDecisionLog } from '../ops/decision-log.ts'; export function f(): void { createDecisionLog(); }", `${only} app/decisions.ts`],
      ['ops/x.ts', "import { createDecisionLog } from './decision-log.ts'; export function f(): void { createDecisionLog(); }", `${only} app/decisions.ts`],
      ['app/engine.ts', "import { createDecisionLog } from '../ops/decision-log.ts'; export function f(): void { createDecisionLog(); }", `${only} app/decisions.ts`],
      ['app/decisions.ts', "export { createDecisionLog } from '../ops/decision-log.ts';", only],
      ['app/engine.ts', "import { createSqliteTokenStore } from './token-store.ts'; export function f(): void { createSqliteTokenStore(); }", `${only} app/authority.ts`],
      ['cli/x.ts', "import { createSqliteTokenStore } from '../app/token-store.ts'; export function f(): void { createSqliteTokenStore(); }", `${only} app/authority.ts`],
      // 6d-1: randomness only in app/ and cli/; one authority, one boot and one engine per process
      ['execution/x.ts', "import { newId } from '../core/rng.ts'; export function f(): string { return newId('token'); }", `${only} app/ and cli/`],
      ['telegram/x.ts', "import { systemRng } from '../core/rng.ts'; export const r = systemRng;", `${only} app/ and cli/`],
      ['app/x.ts', "export { newId } from '../core/rng.ts';", only],
      ['app/x.ts', "import { createEngineAuthority } from './authority.ts'; export function f(): void { createEngineAuthority(); }", `${only} app/engine.ts`],
      ['cli/x.ts', "import { createEngineAuthority } from '../app/authority.ts'; export function f(): void { createEngineAuthority(); }", `${only} app/engine.ts`],
      ['app/approve-tx.ts', "import { bootStorage } from './storage-boot.ts'; export function f(): void { bootStorage(); }", `${only} app/engine.ts`],
      ['app/x.ts', "import { startPaperEngine } from './engine.ts'; export function f(): void { startPaperEngine(); }", `${only} cli/`],
      ['app/engine.ts', "export { createEngineAuthority } from './authority.ts';", only],
      // 6e-2: a held equity jump is cleared only from cli/ (contract 3)
      ['app/x.ts', "import { confirmJumpTx } from './jump-tx.ts'; export function f(): void { confirmJumpTx(); }", `${only} cli/`],
      ['strategies/x.ts', "import { confirmJumpTx } from '../app/jump-tx.ts'; export function f(): void { confirmJumpTx(); }", `${only} cli/`],
      ['app/day-tx.ts', "export { confirmJumpTx } from './jump-tx.ts';", only],
      // review W1: the writers under them, each only from its one app/ file (the confirmation's and the observation's)
      ['app/x.ts', "import { confirmHeldJump } from '../storage/repo-jump.ts'; export function f(): void { confirmHeldJump(); }", `${only} app/jump-tx.ts`],
      ['app/day-tx.ts', "import { confirmHeldJump } from '../storage/repo-jump.ts'; export function f(): void { confirmHeldJump(); }", `${only} app/jump-tx.ts`],
      ['app/owner.ts', "import { confirmHeldJump } from '../storage/repo-jump.ts'; export function f(): void { confirmHeldJump(); }", `${only} app/jump-tx.ts`],
      ['cli/confirm.ts', "import { confirmHeldJump } from '../storage/repo-jump.ts'; export function f(): void { confirmHeldJump(); }", `${only} app/jump-tx.ts`],
      ['app/x.ts', "import { insertSnapshot } from '../storage/repo-observe.ts'; export function f(): void { insertSnapshot(); }", `${only} app/day-tx.ts`],
      ['app/jump-tx.ts', "import { writeDayState } from '../storage/repo-observe.ts'; export function f(): void { writeDayState(); }", `${only} app/day-tx.ts`],
      ['app/approve-tx.ts', "import { insertSnapshot } from '../storage/repo-observe.ts'; export function f(): void { insertSnapshot(); }", `${only} app/day-tx.ts`],
      ['storage/repo-x.ts', "import { writeDayState } from './repo-observe.ts'; export function f(): void { writeDayState(); }", `${only} app/day-tx.ts`],
      ['app/jump-tx.ts', "export { confirmHeldJump } from '../storage/repo-jump.ts';", only], // the allowed importer, but a re-export
      // 6e-3: the engine's config step holds no owner writer (s.17.3): the owner's commands are app/owner-tx.ts (6e-4)
      ['app/config-tx.ts', "import { writeOwnerConfig } from '../storage/repo-owner.ts'; export function f(): number | null { return writeOwnerConfig(); }", only],
      // 6e-4: the owner's transactions reach only the owner's command paths
      ['app/x.ts', "import { setTx } from './owner-tx.ts'; export function f(): void { setTx(); }", `${only} app/owner.ts`],
      ['app/engine.ts', "import { resumeTx } from './owner-tx.ts'; export function f(): void { resumeTx(); }", `${only} app/owner.ts`],
      ['app/config-tx.ts', "import { cancelPendingTx } from './owner-tx.ts'; export function f(): void { cancelPendingTx(); }", `${only} app/owner.ts`],
      ['telegram/x.ts', "import { setTx } from '../app/owner-tx.ts'; export function f(): void { setTx(); }", `${only} app/owner.ts`],
      ['app/owner.ts', "export { setTx } from './owner-tx.ts';", only], // an allowed importer, but a re-export
      ['app/owner-tx.ts', "import { clearKill } from '../storage/repo-server.ts'; export function f(): void { clearKill(); }", `${only} cli/`], // never the server's writers
      // step 3k-2 (PHASE3_DESIGN s.24.19, P199): the engine cannot load the code that confirms a request
      ...['app/engine.ts', 'app/approve-tx.ts', 'app/exit-loop.ts', 'app/run-loop.ts', 'app/telegram-loop.ts', 'app/owner-tx.ts', 'app/Owner-stop.ts', 'cli/x.ts'].map(
        (rel): [string, string, string] => [rel, `import { useRequest } from '../storage/repo-owner-requests.ts'; export function f(): void { useRequest(); }`, `${only} app/owner.ts and app/owner-stop.ts`],
      ),
      ['storage/repo-requests.ts', "import { useRequest } from './repo-owner-requests.ts'; export function f(): void { useRequest(); }", `${only} app/owner.ts and app/owner-stop.ts`],
      ['app/engine.ts', "import { openRequest } from '../storage/Repo-Owner-Requests.ts'; export function f(): void { openRequest(); }", `${only} app/owner.ts and app/owner-stop.ts`], // case
      ['app/owner-stop.ts', "export { useRequest } from '../storage/repo-owner-requests.ts';", only], // an allowed importer, but a re-export
      ['app/owner.ts', "export const load = async (): Promise<unknown> => import('../storage/repo-owner-requests.ts');", only],
      ['app/owner.ts', "import { finishRequest } from '../storage/repo-requests.ts'; export function f(): void { finishRequest(); }", 'takes only activeOrders, requestCovers from storage/repo-requests.ts'], // an importer since step 3k-5a, for two names
      ...['app/engine.ts', 'app/owner-stop.ts', 'app/telegram-loop.ts', 'storage/repo-owner-requests.ts', 'cli/x.ts'].map(
        (rel): [string, string, string] => [rel, `import { finishRequest } from '${rel.startsWith('storage/') ? './' : '../storage/'}repo-requests.ts'; export function f(): void { finishRequest(); }`, `${only} app/approve-tx.ts, app/exit-loop.ts and app/run-loop.ts`],
      ),
      ['app/run-loop.ts', "export * from '../storage/repo-requests.ts';", only],
      ...['app/engine.ts', 'app/telegram-loop.ts', 'app/owner-tx.ts', 'app/run-loop.ts'].map(
        (rel): [string, string, string] => [rel, "import { onStopCommand } from './owner-stop.ts'; export function f(): void { onStopCommand(); }", `${only} app/owner.ts (after the owner check`],
      ),
      ['cli/x.ts', "import { onStopCommand } from '../app/owner-stop.ts'; export function f(): void { onStopCommand(); }", `${only} app/owner.ts (after the owner check`],
      ['app/owner.ts', "export { onStopCommand } from './owner-stop.ts';", only],
      // the engine's file of the requests holds no writer of the owner's rows, nor of the chain
      ['storage/repo-requests.ts', "import { appendOwnerAudit } from './repo-owner.ts'; export function f(): void { appendOwnerAudit(); }", only],
      ['storage/repo-requests.ts', "import { appendAuditRow } from './audit-chain.ts'; export function f(): void { appendAuditRow(); }", only],
      ['storage/repo-owner-requests.ts', "import { appendAuditRow } from './audit-chain.ts'; export function f(): void { appendAuditRow(); }", only], // through repo-owner.ts only
      ['app/owner-stop.ts', "import { clearKill } from '../storage/repo-server.ts'; export function f(): void { clearKill(); }", `${only} cli/`], // a stop never clears KILL
      ['app/owner-stop.ts', "import { setTx } from './owner-tx.ts'; export function f(): void { setTx(); }", `${only} app/owner.ts`],
      ['app/run-loop.ts', "import { queueReply } from '../storage/repo-telegram.ts'; export function f(): void { queueReply(); }", `${only} app/telegram-loop.ts`],
    ]);
    // the typed rule (below) checks that what is imported is only called; these are the import rules alone
    const fine: [string, string][] = [
      ['storage/repo-owner.ts', "import { appendAuditRow } from './audit-chain.ts'; export function f(): number { return appendAuditRow(); }"],
      ['storage/repo-server.ts', "import { appendAuditRow } from './audit-chain.ts'; export function f(): number { return appendAuditRow(); }"],
      ['app/owner.ts', "import { resumeHalt } from '../storage/repo-owner.ts'; export function onResume(): boolean { return resumeHalt(); }"],
      ['cli/reset-halt.ts', "import { clearKill } from '../storage/repo-server.ts'; import { unpause } from '../storage/repo-owner.ts'; export function reset(): void { clearKill(); unpause(); }"],
      ['app/engine.ts', "import type { OwnerActor } from '../storage/repo-owner.ts'; export const x = (a: OwnerActor): OwnerActor => a;"],
      ['app/engine.ts', "import type { OwnerHandler } from './owner.ts'; export const x = (h: OwnerHandler): OwnerHandler => h;"],
      ['app/token-store.ts', "import { redeemApproval } from '../storage/repo-redeem.ts'; export function consume(): boolean { return redeemApproval(); }"],
      ['app/authority.ts', "import { createSqliteTokenStore } from './token-store.ts'; export function f(): void { createSqliteTokenStore(); }"],
      ['app/approve-tx.ts', "import { insertApproval } from '../storage/repo-orders.ts'; import { insertOpening } from '../storage/repo-book.ts'; export function f(): void { insertOpening(); insertApproval(); }"],
      ['storage/repo-orders.ts', "import { readPosition } from './repo-book.ts'; export function f(): void { readPosition(); }"],
      ['storage/repo-redeem.ts', "import { readPosition } from './repo-book.ts'; export function f(): void { readPosition(); }"],
      ['storage/repo-settle.ts', "import { readPosition } from './repo-book.ts'; export function f(): void { readPosition(); }"],
      ['app/decisions.ts', "import { createDecisionLog } from '../ops/decision-log.ts'; export function f(): void { createDecisionLog(); }"],
      ['cli/x.ts', "import type { DecisionLog } from '../ops/decision-log.ts'; export const x = (l: DecisionLog): DecisionLog => l;"],
      ['app/settle-tx.ts', "import { settleOrder } from '../storage/repo-settle.ts'; export function f(): void { settleOrder(); }"],
      ['app/paper-step.ts', "import { settleTx } from './settle-tx.ts'; export function f(): void { settleTx(); }"],
      ['app/reconcile-tx.ts', "import { markSubmittedTx, settleTx } from './settle-tx.ts'; export function f(): void { markSubmittedTx(); settleTx(); }"],
      ['app/engine.ts', "import type { Settlement } from '../storage/repo-settle.ts'; export const x = (s: Settlement): Settlement => s;"],
      ['execution/x.ts', "import type { StoredOrder } from '../storage/repo-orders.ts'; export const x = (o: StoredOrder): StoredOrder => o;"],
      ['app/engine.ts', "import { createEngineAuthority } from './authority.ts'; import { bootStorage } from './storage-boot.ts'; export function f(): void { bootStorage(); createEngineAuthority(); }"],
      ['cli/start.ts', "import { startPaperEngine } from '../app/engine.ts'; import { systemRng } from '../core/rng.ts'; export function f(): void { startPaperEngine(systemRng); }"],
      ['cli/confirm.ts', "import { confirmJumpTx } from '../app/jump-tx.ts'; export function f(): void { confirmJumpTx(); }"],
      ['app/jump-tx.ts', "import { confirmHeldJump } from '../storage/repo-jump.ts'; export function f(): void { confirmHeldJump(); }"],
      ['app/day-tx.ts', "import { insertSnapshot, writeDayState } from '../storage/repo-observe.ts'; export function f(): void { insertSnapshot(); writeDayState(); }"],
      ['app/snapshot.ts', "import { newestSnapshot, readDayState } from '../storage/repo-day.ts'; export function f(): void { readDayState(); newestSnapshot(); }"], // the readers stay open
      ['app/x.ts', "import { applyDueTx, readConfigState } from './config-tx.ts'; export function f(): void { readConfigState(); applyDueTx(); }"], // unrestricted: no owner writer in it
      ['app/owner-tx.ts', "import { writeOwnerConfig } from '../storage/repo-owner.ts'; export function f(): number | null { return writeOwnerConfig(); }"],
      ['app/owner.ts', "import { setTx } from './owner-tx.ts'; export function onSet(): void { setTx(); }"],
      ['app/telegram-loop.ts', "import { handleOwnerUpdate } from './owner.ts'; export function f(): void { handleOwnerUpdate(); }"],
      ['cli/config.ts', "import { rollbackTx } from '../app/owner-tx.ts'; export function f(): void { rollbackTx(); }"],
      // step 3k-2 (s.24.19): each allowed importer passes; types are free
      ['app/owner.ts', "import { requestByNonce } from '../storage/repo-owner-requests.ts'; import { onStopCommand } from './owner-stop.ts'; export function f(): void { requestByNonce(); onStopCommand(); }"],
      ['app/owner-stop.ts', "import { useRequest } from '../storage/repo-owner-requests.ts'; import { pause } from '../storage/repo-owner.ts'; import { queueReply } from '../storage/repo-telegram.ts'; import { pauseText } from '../telegram/format.ts'; export function f(): void { pause(); useRequest(); queueReply(); pauseText(); }"],
      ['app/approve-tx.ts', "import { requestCovers } from '../storage/repo-requests.ts'; export function f(): void { requestCovers(); }"],
      ['app/exit-loop.ts', "import { activeOrders, finishRequest } from '../storage/repo-requests.ts'; export function f(): void { activeOrders(); finishRequest(); }"],
      ['app/run-loop.ts', "import { pruneRequests } from '../storage/repo-requests.ts'; export function f(): void { pruneRequests(); }"],
      ['storage/repo-owner-requests.ts', "import { appendOwnerAudit, unpause } from './repo-owner.ts'; import { readOwnerId } from './repo-telegram.ts'; export function f(): void { readOwnerId(); appendOwnerAudit(); unpause(); }"],
      ['app/engine.ts', "import type { RequestKind } from '../storage/repo-owner-requests.ts'; export const x = (k: RequestKind): RequestKind => k;"],
      ['app/x.ts', "import type { OwnerConfigOutcome } from './owner-tx.ts'; export const x = (o: OwnerConfigOutcome): OwnerConfigOutcome => o;"],
      ['app/x.ts', "import { newId } from '../core/rng.ts'; export function f(): string { return newId('token'); }"],
      ['app/faults.ts', "import { RngError } from '../core/rng.ts'; export const isRng = (e: unknown): boolean => e instanceof RngError;"],
      ['execution/x.ts', "import type { Rng } from '../core/rng.ts'; export const x = (r: Rng): string => r.orderId();"],
    ];
    for (const [rel, text] of fine) {
      assert.deepEqual(checkSource(rel, text), [], rel);
    }
  });

  it('CANARY: no conflict clause in SQL text, no "any", no directive that switches the type check off', () => {
    const conflict = 'no OR REPLACE, OR IGNORE or other conflict clause';
    flaggedFor([
      ['storage/repo-x.ts', "export const Q = 'INSERT OR IGNORE INTO halt_reasons (reason) VALUES (?)';", conflict],
      ['storage/repo-x.ts', "export const Q = 'insert or replace into t (a) values (?)';", conflict],
      ['storage/repo-x.ts', "export const Q = 'UPDATE OR ROLLBACK t SET a = ?';", conflict],
      ['storage/repo-x.ts', 'export const Q = `REPLACE INTO t (a) VALUES (?)`;', conflict],
      ['storage/schema-v2.ts', 'export const S = `CREATE TABLE t (a TEXT UNIQUE ON CONFLICT REPLACE) STRICT`;', conflict],
      ['app/x.ts', 'export const f = (x: any): number => x;', 'no "any"'],
      ['app/x.ts', 'export const f = (x: unknown): number => x as any;', 'no "any"'],
      ['app/x.ts', 'export type A = Array<any>;', 'no "any"'],
      ['app/x.ts', '// @ts-ignore\nexport const n: number = "x";', 'no @ts-ignore, @ts-expect-error or @ts-nocheck'],
      ['app/x.ts', '/* @ts-expect-error */\nexport const n: number = "x";', 'no @ts-ignore, @ts-expect-error or @ts-nocheck'],
      ['app/x.ts', '// @ts-nocheck\nexport const n = 1;', 'no @ts-ignore, @ts-expect-error or @ts-nocheck'],
    ]);
    // the helpers check the reason, not only that something was flagged (review Q, security 5)
    assert.throws(() => flaggedFor([['app/x.ts', 'export const f = (x: any): number => x;', conflict]]), assert.AssertionError);
    assert.throws(() => typedFlaggedFor(['storage/repo-x.ts: another rule'], { 'storage/repo-x.ts': ['text', 'the rule it should name'] }), assert.AssertionError);
    for (const text of [
      "export const Q = 'INSERT INTO halt_reasons (reason) VALUES (?) ON CONFLICT (reason) DO NOTHING';",
      "export const Q = 'SELECT replace(a, ?, ?) AS b FROM t WHERE a OR replace(b, ?, ?)';",
      "export const S = 'an error or ignore it'.length;",
      'export const f = (x: unknown): unknown => x;',
    ]) {
      assert.deepEqual(checkSource('storage/repo-x.ts', text), [], text);
    }
  });

  it('every call to a database handle runs constant SQL, in a storage repository, writing only what its file may; handles keep their type; restricted functions are only called (reviews O, P, Q)', () => {
    const files = sourceFiles().map((rel) => path.join(SRC, rel));
    const { problems, calls, writes, uses, restrictedCalls, auditCalls, ownerCalls, ownWrites } = sqlProblems(ts.createProgram(files, compilerOptions()), SRC);
    assert.deepEqual(problems, []);
    // non-vacuity: each rule saw the repositories and the runner
    assert.ok(calls >= 30, `the rule saw ${calls} handle calls`);
    assert.ok(writes >= 20, `the write rules read ${writes} writes`);
    assert.ok(uses >= 60, `the handle rule checked ${uses} uses`);
    assert.ok(restrictedCalls >= 4, `the restricted-function rule saw ${restrictedCalls} calls`);
    assert.ok(auditCalls >= 3, `the actor rule saw ${auditCalls} calls of the chain's writer`); // the engine's, the owner's and the server's
    assert.ok(ownerCalls >= 4, `the owner's actor rule saw ${ownerCalls} calls`); // app/owner.ts: set, rollback, cancel, resume
    // A9 (step 3i-2, s.22.3): each of the three tables has its INSERT and its DELETE, and the record files write nothing else
    assert.deepEqual(
      [...ownWrites].sort(),
      Object.entries(OWN_TABLES)
        .flatMap(([file, tables]) => tables.flatMap((t) => [`${file} delete ${t}`, `${file} insert ${t}`]))
        .sort(),
    );
  });

  it('CANARY: each table is written only by the file whose job it is: audit rows, halt lifts, KILL and pause clears, the halt-clear time, modes and gate starts (review Q, security 2; risk 1 and 2)', () => {
    const bad: readonly (readonly [string, string, string])[] = [
      ['storage/repo-x.ts', "INSERT INTO audit_log (id, at, actor, action, detail_json, prev_hash, hash) VALUES (?, ?, 'owner-server', 'server:clear-kill', '{}', ?, ?)", 'only storage/audit-chain.ts writes audit_log'],
      ['storage/repo-owner.ts', 'INSERT INTO "audit_log" (id) VALUES (?)', 'only storage/audit-chain.ts writes audit_log'], // the owner's file calls the chain too
      ['storage/repo-flags.ts', 'DELETE FROM halt_reasons WHERE reason = ?', 'only repo-owner.ts and repo-server.ts lift a halt'],
      ['storage/repo-x.ts', 'WITH old AS (SELECT reason FROM halt_reasons) DELETE FROM main.halt_reasons WHERE reason IN (SELECT reason FROM old)', 'only repo-owner.ts and repo-server.ts lift a halt'],
      ['storage/repo-x.ts', 'INSERT INTO halt_reasons (reason, set_at, set_audit_id) VALUES (?, ?, ?) ON CONFLICT (reason) DO UPDATE SET set_audit_id = excluded.set_audit_id', 'only repo-owner.ts and repo-server.ts lift a halt'],
      ['storage/repo-flags.ts', 'UPDATE flags SET kill = 0, kill_at = NULL, kill_source = NULL, kill_audit_id = NULL, updated_at = ? WHERE id = 1', 'only repo-server.ts clears KILL'],
      ['storage/repo-owner.ts', 'UPDATE flags SET kill = 0, kill_at = NULL, kill_source = NULL, kill_audit_id = NULL WHERE id = 1', 'only repo-server.ts clears KILL'], // Telegram never clears KILL
      ['storage/repo-x.ts', 'update   "main"."flags"\nset "kill"=?', 'only repo-server.ts clears KILL'],
      ['storage/repo-x.ts', 'UPDATE flags SET kill = 1 - kill WHERE id = 1', 'only repo-server.ts clears KILL'],
      // SQLite accepts a column twice and takes the last: every assignment is read, and twice is refused
      ['storage/repo-flags.ts', 'UPDATE flags SET kill = 1, kill = 0 WHERE id = 1', 'only repo-server.ts clears KILL'],
      ['storage/repo-flags.ts', 'UPDATE flags SET kill = 1, kill = 0 WHERE id = 1', 'set each column of flags once'],
      ['storage/repo-flags.ts', 'UPDATE flags SET paused = 1, paused = 0 WHERE id = 1', 'only repo-owner.ts clears the pause'],
      ['storage/repo-flags.ts', 'UPDATE strategy_modes SET gate_since = max(gate_since, ?), gate_since = ? WHERE strategy = ?', 'a gate start only moves later'],
      ['storage/repo-flags.ts', "UPDATE strategy_modes SET mode = 'paper', mode = 'live', changed_by = 'auto-demote', changed_at = ? WHERE strategy = ? AND mode = 'live'", "only repo-owner.ts sets a strategy's mode"],
      ['storage/repo-owner.ts', 'UPDATE strategy_modes SET mode = ?, mode = ?, changed_by = ?, changed_at = ? WHERE strategy = ?', 'set each column of strategy_modes once'],
      ['storage/repo-x.ts', 'UPDATE flags AS f SET kill = 0 WHERE f.id = 1', 'only repo-server.ts clears KILL'],
      ['storage/repo-x.ts', 'UPDATE flags SET kill_audit_id = ? WHERE id = 1', 'kill_at, kill_source and kill_audit_id change only together with kill'],
      ['storage/repo-x.ts', 'UPDATE flags SET (kill, kill_at) = (0, NULL) WHERE id = 1', 'set each column of flags on its own'],
      ['storage/repo-flags.ts', 'UPDATE flags SET paused = 0, paused_at = NULL WHERE id = 1', 'only repo-owner.ts clears the pause'],
      ['storage/repo-server.ts', 'UPDATE flags SET paused = ?, paused_at = NULL WHERE id = 1', 'only repo-owner.ts clears the pause'],
      ['storage/repo-x.ts', 'UPDATE flags SET paused_at = ? WHERE id = 1', 'paused_at changes only together with paused'],
      ['storage/repo-flags.ts', 'UPDATE flags SET halt_cleared_at = ?, updated_at = ? WHERE id = 1', 'only repo-owner.ts and repo-server.ts record when halts were lifted'],
      ['storage/repo-x.ts', 'INSERT INTO flags (id, kill) VALUES (1, 0) ON CONFLICT (id) DO UPDATE SET kill = 0', "the flags row and the strategy modes are the migration's"],
      ['storage/repo-x.ts', 'INSERT INTO flags (id, kill) VALUES (1, 0) ON CONFLICT (id) DO UPDATE SET kill = 0', 'only repo-server.ts clears KILL'], // the upsert's update is read too
      ['storage/repo-x.ts', 'DELETE FROM strategy_modes WHERE strategy = ?', "the flags row and the strategy modes are the migration's"],
      ['storage/repo-x.ts', "UPDATE strategy_modes SET mode = 'live', changed_by = 'owner-golive', changed_at = ? WHERE strategy = ?", "only repo-owner.ts sets a strategy's mode"],
      ['storage/repo-flags.ts', "UPDATE strategy_modes SET mode = 'paper', changed_by = 'auto-demote', changed_at = ? WHERE strategy = ?", "only repo-owner.ts sets a strategy's mode"], // off to paper is no demotion
      ['storage/repo-flags.ts', "UPDATE strategy_modes SET mode = 'paper', changed_by = 'auto-demote', changed_at = ? WHERE strategy = ? AND mode = 'live' OR 1 = 1", "only repo-owner.ts sets a strategy's mode"],
      ['storage/repo-flags.ts', "UPDATE strategy_modes SET mode = ?, changed_by = 'auto-demote', changed_at = ? WHERE strategy = ? AND mode = 'live'", "only repo-owner.ts sets a strategy's mode"],
      ['storage/repo-x.ts', "UPDATE strategy_modes SET changed_by = 'owner-golive' WHERE strategy = ?", 'changed_by and changed_at change only together with the mode'],
      ['storage/repo-flags.ts', 'UPDATE strategy_modes SET gate_since = ? WHERE strategy = ?', 'a gate start only moves later'],
      ['storage/repo-owner.ts', 'UPDATE strategy_modes SET mode = ?, changed_by = ?, changed_at = ?, gate_since = min(gate_since, ?) WHERE strategy = ?', 'a gate start only moves later'],
      ['storage/repo-x.ts', 'UPDATE strategy_modes SET strategy = ? WHERE strategy = ?', "a strategy's row keeps its strategy"],
      ['storage/repo-x.ts', "DELETE FROM entry_bans WHERE kind = 'mint-cooldown'", 'only repo-flags.ts deletes entry bans'],
      ['storage/repo-x.ts', 'UPDATE (SELECT 1) SET x = 1', 'write to a table named plainly'],
      // the config, the day state and the snapshots (6c-2b-1, STORAGE_DESIGN s.14)
      ['storage/repo-flags.ts', 'INSERT INTO config_versions (id) VALUES (?)', 'config versions are only added, by repo-owner.ts'], // the engine's own file
      ['storage/repo-owner.ts', "UPDATE config_versions SET author = 'owner' WHERE id = ?", 'config versions are only added'],
      ['storage/repo-config.ts', 'DELETE FROM config_versions WHERE id = ?', 'config versions are only added'],
      ['storage/repo-config.ts', 'INSERT INTO pending_changes (path) VALUES (?)', 'only repo-owner.ts queues a loosening'], // the engine never queues one
      ['storage/repo-flags.ts', 'DELETE FROM pending_changes WHERE path = ?', 'only repo-owner.ts queues a loosening'],
      ['storage/repo-owner.ts', 'UPDATE pending_changes SET apply_at = ? WHERE path = ?', 'only repo-owner.ts queues a loosening'],
      ['storage/repo-config.ts', 'DELETE FROM pending_changes', 'a waiting change is deleted one at a time, by its path'],
      ['storage/repo-config.ts', 'DELETE FROM pending_changes WHERE apply_at <= ?', 'a waiting change is deleted one at a time, by its path'],
      ['storage/repo-owner.ts', 'DELETE FROM pending_changes WHERE path = ? OR 1 = 1', 'a waiting change is deleted one at a time, by its path'],
      ['storage/repo-owner.ts', 'DELETE FROM pending_changes AS p WHERE p.path = ? RETURNING path', 'a waiting change is deleted one at a time, by its path'],
      ['storage/repo-flags.ts', 'UPDATE day_state SET peak = ? WHERE mode = ?', 'only repo-observe.ts, repo-jump.ts, repo-owner.ts and repo-server.ts write the day state'],
      ['storage/repo-observe.ts', 'UPDATE day_state SET daily_stop_streak = 0, streak_halt = 0 WHERE mode = ?', 'only repo-owner.ts and repo-server.ts lift the two-day halt'],
      ['storage/repo-observe.ts', 'UPDATE day_state SET streak_halt = ?, streak_halt = 0 WHERE mode = ?', 'set each column of day_state once'],
      ['storage/repo-observe.ts', 'UPDATE day_state SET (streak_halt, peak) = (0, NULL) WHERE mode = ?', 'set each column of day_state on its own'],
      ['storage/repo-observe.ts', "DELETE FROM day_state WHERE mode = 'paper'", "the day state rows are the migration's"],
      ['storage/repo-observe.ts', "INSERT INTO day_state (mode, shape) VALUES ('paper', 1)", "the day state rows are the migration's"],
      ['storage/repo-flags.ts', 'INSERT INTO day_state (mode) VALUES (?)', "the day state rows are the migration's"],
      ['storage/repo-flags.ts', 'INSERT INTO equity_snapshots (mode, at) VALUES (?, ?)', 'only repo-observe.ts adds and prunes equity snapshots'],
      ['storage/repo-flags.ts', 'DELETE FROM equity_snapshots WHERE at < ?', 'only repo-observe.ts adds and prunes equity snapshots'],
      ['storage/repo-observe.ts', 'UPDATE equity_snapshots SET equity = ? WHERE at = ?', 'only repo-observe.ts adds and prunes equity snapshots; none is changed'],
      // review W1: the readers' file writes nothing; the confirmation's writer only clears a held jump, from the held state
      ['storage/repo-day.ts', 'UPDATE day_state SET day = ? WHERE mode = ?', 'only repo-observe.ts, repo-jump.ts, repo-owner.ts and repo-server.ts write the day state'],
      ['storage/repo-day.ts', 'INSERT INTO equity_snapshots (mode, at) VALUES (?, ?)', 'only repo-observe.ts adds and prunes equity snapshots'],
      ['storage/repo-jump.ts', 'INSERT INTO equity_snapshots (mode, at) VALUES (?, ?)', 'only repo-observe.ts adds and prunes equity snapshots'],
      ['storage/repo-jump.ts', 'UPDATE day_state SET peak = ?, updated_at = ? WHERE mode = ?', 'repo-jump.ts only clears a held jump'],
      // security N1 (the W-fix re-check): the owner's and the server's writers never touch a held jump
      ['storage/repo-owner.ts', 'UPDATE day_state SET jump_pending = 0, updated_at = ? WHERE mode = ?', 'only repo-observe.ts and repo-jump.ts set the jump columns'],
      ['storage/repo-owner.ts', 'UPDATE day_state SET jump_ack_equity = ?, jump_ack_at = ? WHERE mode = ?', 'only repo-observe.ts and repo-jump.ts set the jump columns'],
      ['storage/repo-server.ts', 'UPDATE day_state SET jump_held_equity = NULL, jump_held_at = NULL, updated_at = ? WHERE mode = ?', 'only repo-observe.ts and repo-jump.ts set the jump columns'],
      ['storage/repo-jump.ts', 'UPDATE day_state SET jump_pending = 0, jump_held_equity = NULL, jump_held_at = NULL, jump_ack_equity = ?, jump_ack_at = ?, updated_at = ? WHERE mode = ?', 'repo-jump.ts only clears a held jump'],
      ['storage/repo-jump.ts', 'UPDATE day_state SET jump_pending = 0, jump_held_equity = NULL, jump_held_at = NULL, jump_ack_equity = ?, jump_ack_at = 0, updated_at = ? WHERE mode = ? AND jump_pending = 1', 'repo-jump.ts only clears a held jump'],
      ['storage/repo-jump.ts', 'UPDATE day_state SET jump_pending = 0, jump_held_equity = NULL, jump_held_at = NULL, jump_ack_equity = ?, jump_ack_at = ?, updated_at = ? WHERE mode = ? AND jump_pending = 1 OR 1 = 1', 'repo-jump.ts only clears a held jump'],
      ['storage/repo-jump.ts', 'UPDATE day_state SET jump_pending = 0, jump_held_equity = NULL, jump_held_at = NULL, jump_ack_equity = ?, jump_ack_at = ?, updated_at = ?, last_equity = ? WHERE mode = ? AND jump_pending = 1', 'repo-jump.ts only clears a held jump'],
      // the book and the money path (6c-2b-2, STORAGE_DESIGN s.15.11)
      ['storage/repo-day.ts', 'INSERT INTO ledger_accounts (mode) VALUES (?)', 'only repo-server.ts writes the ledger accounts'],
      ['storage/repo-book.ts', 'UPDATE ledger_accounts SET total_deposits = ? WHERE mode = ?', 'only repo-server.ts writes the ledger accounts'],
      ['storage/repo-server.ts', 'UPDATE ledger_accounts SET sol = ? WHERE mode = ?', 'only repo-server.ts writes the ledger accounts, once'],
      ['storage/repo-orders.ts', 'INSERT INTO positions (id) VALUES (?)', 'only repo-book.ts writes positions'],
      ['storage/repo-book.ts', 'DELETE FROM positions WHERE id = ?', 'and none is deleted'],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'stuck' WHERE id = ?", "a position's status is written only as 'closed'"],
      ['storage/repo-book.ts', 'UPDATE positions SET status = ? WHERE id = ?', "a position's status is written only as 'closed'"],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'opening' WHERE id = ?", "a position's status is written only as 'closed'"],
      ['storage/repo-book.ts', 'UPDATE positions SET exit_seq = ? WHERE id = ?', "a position's exit number only moves up by one"],
      ['storage/repo-book.ts', 'UPDATE positions SET exit_seq = exit_seq - 1 WHERE id = ?', "a position's exit number only moves up by one"],
      ['storage/repo-book.ts', 'UPDATE positions SET mint = ? WHERE id = ?', 'a position keeps its id, mint'],
      ['storage/repo-book.ts', 'UPDATE positions SET max_spend = NULL WHERE id = ?', 'a position keeps its id, mint'],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', status = 'closed' WHERE id = ?", 'set each column of positions once'],
      ['storage/repo-book.ts', "UPDATE positions SET (status, closed_at) = ('closed', ?) WHERE id = ?", 'set each column of positions on its own'],
      ['storage/repo-book.ts', 'INSERT INTO intents (id) VALUES (?)', 'only repo-orders.ts adds intents and decisions'],
      ['storage/repo-orders.ts', 'DELETE FROM intents WHERE id = ?', 'only repo-orders.ts adds intents and decisions; none is changed'],
      ['storage/repo-orders.ts', 'UPDATE risk_decisions SET approved = 1 WHERE intent_id = ?', 'only repo-orders.ts adds intents and decisions; none is changed'],
      ['storage/repo-redeem.ts', 'INSERT INTO approvals (token_id) VALUES (?)', 'only repo-orders.ts adds approvals'],
      ['storage/repo-redeem.ts', 'UPDATE approvals SET consumed_at = NULL, consumed_slot = NULL WHERE token_id = ? AND consumed_at IS NULL', 'only repo-redeem.ts uses one'],
      ['storage/repo-redeem.ts', 'UPDATE approvals SET consumed_at = ?, consumed_slot = ? WHERE token_id = ?', 'only repo-redeem.ts uses one'],
      ['storage/repo-redeem.ts', 'UPDATE approvals SET consumed_at = ?, consumed_slot = ?, max_spend = ? WHERE token_id = ? AND consumed_at IS NULL', 'only repo-redeem.ts uses one'],
      ['storage/repo-orders.ts', 'UPDATE approvals SET consumed_at = ?, consumed_slot = ? WHERE token_id = ? AND consumed_at IS NULL', 'only repo-redeem.ts uses one'],
      ['storage/repo-orders.ts', 'INSERT INTO orders (id) VALUES (?)', 'only repo-redeem.ts adds orders'],
      ['storage/repo-redeem.ts', 'UPDATE orders SET status = ? WHERE id = ?', 'only repo-settle.ts moves their status'],
      ['storage/repo-x.ts', "UPDATE orders SET status = 'landed' WHERE id = ?", 'only repo-settle.ts moves their status'],
      ['storage/repo-redeem.ts', 'DELETE FROM orders WHERE id = ?', 'only repo-redeem.ts adds orders, only repo-settle.ts moves their status'],
      // review S: a close only from opening, the amounts only with it; upserts and deletes on the money path
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', closed_at = ? WHERE id = ?", 'a position is closed here only from opening'],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'opening' OR 1 = 1", 'a position is closed here only from opening'],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', closed_at = ? WHERE status = 'opening'", 'a position is closed here only from opening'],
      // a comparison that continues the pinned start turns it round (review S confirmation, security S8)
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'opening' = 0", 'a position is closed here only from opening'],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'opening' IS 0", 'a position is closed here only from opening'],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'opening' IN (0)", 'a position is closed here only from opening'],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'opening' <> 1 AND closed_at IS NULL", 'a position is closed here only from opening'],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', cost_basis = '0' WHERE id = ? AND status = 'opening' IS NOT 1", 'a position is closed here only from opening'],
      ['storage/repo-book.ts', 'UPDATE positions SET cost_basis = ? WHERE id = ?', "a position's amounts move here only with its abandon"],
      ['storage/repo-book.ts', "UPDATE positions SET token_units = '0', updated_at = ? WHERE id = ? AND status = 'opening'", "a position's amounts move here only with its abandon"],
      ['storage/repo-orders.ts', 'INSERT INTO approvals (token_id) VALUES (?) ON CONFLICT (token_id) DO UPDATE SET consumed_at = ?', 'only repo-redeem.ts uses one'],
      ['storage/repo-redeem.ts', "INSERT INTO orders (id) VALUES (?) ON CONFLICT (id) DO UPDATE SET status = 'landed'", 'only repo-settle.ts moves their status'],
      // T3's writers (step 8a): the order status moves, the settlement record, the position's moves, the paper SOL
      ['storage/repo-settle.ts', 'UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status = ?', 'only repo-settle.ts moves their status'],
      ['storage/repo-settle.ts', "UPDATE orders SET status = 'landed', updated_at = ? WHERE id = ? AND status = 'approved'", 'only repo-settle.ts moves their status'],
      ['storage/repo-settle.ts', "UPDATE orders SET status = 'submitted', updated_at = ? WHERE id = ? AND status = 'landed'", 'only repo-settle.ts moves their status'],
      ['storage/repo-settle.ts', "UPDATE orders SET status = 'landed', updated_at = ? WHERE id = ? AND status = 'submitted' OR 1 = 1", 'only repo-settle.ts moves their status'],
      ['storage/repo-settle.ts', "UPDATE orders SET status = 'landed', updated_at = ? WHERE id = ?", 'only repo-settle.ts moves their status'],
      ['storage/repo-settle.ts', "UPDATE orders SET status = 'landed', in_amount = ? WHERE id = ? AND status = 'submitted'", 'only repo-settle.ts moves their status'],
      ['storage/repo-settle.ts', "UPDATE orders SET status = 'landed', updated_at = 0 WHERE id = ? AND status = 'submitted'", 'only repo-settle.ts moves their status'],
      ['storage/repo-settle.ts', "INSERT INTO orders (id, status) VALUES (?, 'landed')", 'only repo-redeem.ts adds orders'],
      ['storage/repo-settle.ts', 'DELETE FROM orders WHERE id = ?', 'only repo-redeem.ts adds orders'],
      ['storage/repo-book.ts', 'INSERT INTO fills (order_id) VALUES (?)', 'only repo-settle.ts adds fills, attempts and cost lines'],
      ['storage/repo-settle.ts', 'UPDATE fills SET status = ? WHERE order_id = ?', 'only repo-settle.ts adds fills, attempts and cost lines (T3); none is changed or deleted'],
      ['storage/repo-settle.ts', 'DELETE FROM attempts WHERE order_id = ?', 'none is changed or deleted'],
      ['storage/repo-settle.ts', 'INSERT INTO cost_lines (order_id, seq) VALUES (?, ?) ON CONFLICT (order_id, seq) DO UPDATE SET lamports = ?', 'none is changed or deleted'],
      ['storage/repo-settle.ts', 'INSERT INTO shadow_fills (order_id) VALUES (?)', 'only repo-shadow.ts adds shadow fills'],
      ['storage/repo-shadow.ts', 'UPDATE shadow_fills SET in_amount = ? WHERE order_id = ?', 'only repo-shadow.ts adds shadow fills (step 8i); none is changed'],
      // review AK, security 4: the shadow's file writes its own table only, even where another table's rule accepts any repo file
      ['storage/repo-shadow.ts', 'UPDATE shadow_fills SET in_amount = ? WHERE order_id = ?', 'repo-shadow.ts only inserts into shadow_fills'],
      ['storage/repo-shadow.ts', 'DELETE FROM shadow_fills WHERE order_id = ?', 'repo-shadow.ts only inserts into shadow_fills'],
      ['storage/repo-shadow.ts', 'INSERT INTO halt_reasons (reason, at) VALUES (?, ?)', 'repo-shadow.ts only inserts into shadow_fills'],
      ['storage/repo-shadow.ts', 'INSERT INTO entry_bans (mint, until) VALUES (?, ?)', 'repo-shadow.ts only inserts into shadow_fills'],
      ['storage/repo-shadow.ts', 'INSERT INTO fills (order_id) VALUES (?)', 'repo-shadow.ts only inserts into shadow_fills'],
      ['storage/repo-shadow.ts', 'INSERT INTO outbox (id, text) VALUES (?, ?)', 'repo-shadow.ts only inserts into shadow_fills'],
      ['storage/repo-shadow.ts', 'INSERT INTO some_new_table (x) VALUES (?)', 'repo-shadow.ts only inserts into shadow_fills'],
      ['storage/repo-shadow.ts', 'INSERT INTO shadow_fills (order_id) VALUES (?); INSERT INTO halt_reasons (reason) VALUES (?)', 'repo-shadow.ts only inserts into shadow_fills'],
      ['storage/repo-settle.ts', 'UPDATE ledger_accounts SET sol = ?, updated_at = ? WHERE mode = ?', 'only repo-settle.ts moves the paper SOL'],
      ['storage/repo-settle.ts', "UPDATE ledger_accounts SET sol = ?, updated_at = ? WHERE mode = 'paper'", 'only repo-settle.ts moves the paper SOL'],
      ['storage/repo-settle.ts', "UPDATE ledger_accounts SET sol = ?, updated_at = ? WHERE mode = 'live' AND sol = ?", 'only repo-settle.ts moves the paper SOL'],
      ['storage/repo-settle.ts', "UPDATE ledger_accounts SET sol = ?, total_deposits = ?, updated_at = ? WHERE mode = 'paper' AND sol = ?", 'only repo-settle.ts moves the paper SOL'],
      ['storage/repo-settle.ts', "UPDATE ledger_accounts SET sol = sol - 1, updated_at = ? WHERE mode = 'paper' AND sol = ?", 'only repo-settle.ts moves the paper SOL'],
      ['storage/repo-book.ts', "UPDATE ledger_accounts SET sol = ?, updated_at = ? WHERE mode = 'paper' AND sol = ?", 'only repo-settle.ts moves the paper SOL'],
      ['storage/repo-settle.ts', 'UPDATE positions SET status = ?, updated_at = ? WHERE id = ? AND status = ?', "only by T3's pinned pairs"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'stuck', updated_at = ? WHERE id = ? AND status = 'open'", "only by T3's pinned pairs"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'opening', updated_at = ? WHERE id = ? AND status = 'open'", "only by T3's pinned pairs"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', updated_at = ? WHERE id = ? AND status = 'exiting'", "only by T3's pinned pairs"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', updated_at = ? WHERE id = ? AND status = 'closed'", "only by T3's pinned pairs"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', updated_at = ? WHERE id = ?", "only by T3's pinned pairs"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', updated_at = ? WHERE id = ? AND status = 'open' OR 1 = 1", "only by T3's pinned pairs"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', updated_at = ? WHERE id = ? AND status = 'open' = 0", "only by T3's pinned pairs"],
      ['storage/repo-settle.ts', "UPDATE positions SET cost_basis = ?, updated_at = ? WHERE id = ? AND status = 'open'", "only by T3's pinned pairs"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', status = 'closed' WHERE id = ? AND status = 'open'", 'set each column of positions on its own, once'],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', max_spend = ? WHERE id = ? AND status = 'opening'", 'the held-back spend is only cleared'],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'exiting', max_spend = NULL WHERE id = ? AND status = 'open'", 'the held-back spend is only cleared'],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'closed', updated_at = ? WHERE id = ? AND status = 'open'", 'closed_at is set (= ?) exactly when the position closes'],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'exiting', closed_at = ? WHERE id = ? AND status = 'open'", 'closed_at is set (= ?) exactly when the position closes'],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'closed', closed_at = 0 WHERE id = ? AND status = 'open'", 'closed_at is set (= ?) exactly when the position closes'],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', exit_seq = 0 WHERE id = ? AND status = 'open'", 'a position keeps its id, mint, strategy, mode, opening time, p95 exit cost and exit number'],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', p95_exit_cost = ? WHERE id = ? AND status = 'open'", 'a position keeps its id'],
      ['storage/repo-settle.ts', "INSERT INTO positions (id, status) VALUES (?, 'opening')", 'repo-settle.ts only moves positions'],
      ['storage/repo-settle.ts', 'DELETE FROM positions WHERE id = ?', 'repo-settle.ts only moves positions'],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'open', max_spend = NULL, updated_at = ? WHERE id = ? AND status = 'opening'", "a position's status is written only as 'closed'"],
      ['storage/repo-orders.ts', 'DELETE FROM approvals WHERE token_id = ?', 'only repo-orders.ts adds approvals'],
      ['storage/repo-orders.ts', 'DELETE FROM risk_decisions WHERE intent_id = ?', 'none is changed or deleted'],
      ['storage/repo-server.ts', "DELETE FROM ledger_accounts WHERE mode = 'live'", 'only repo-server.ts writes the ledger accounts, once'],
    ];
    for (const [rel, sql, why] of bad) {
      const problems = writeProblems(rel, sql);
      assert.ok(problems.some((p) => p.startsWith(`${rel}: `) && p.includes(why)), `should flag ${rel} because "${why}": ${sql}\n  got: ${problems.join('\n  got: ')}`);
    }
    const fine: readonly (readonly [string, string])[] = [
      ['storage/audit-chain.ts', 'INSERT INTO audit_log (id, at, actor, action, detail_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)'],
      ['storage/repo-flags.ts', 'UPDATE flags SET kill = 1, kill_at = ?, kill_source = ?, kill_audit_id = ?, updated_at = ? WHERE id = 1 AND kill = 0'], // the WHERE is not the SET
      ['storage/repo-flags.ts', 'UPDATE flags SET paused = 1, paused_at = ?, updated_at = ? WHERE id = 1 AND paused = 0'],
      ['storage/repo-flags.ts', 'UPDATE flags SET entries_stopped = ?, updated_at = ? WHERE id = 1'],
      ['storage/repo-flags.ts', 'INSERT INTO halt_reasons (reason, set_at, set_audit_id) VALUES (?, ?, ?)'],
      ['storage/repo-flags.ts', "UPDATE strategy_modes SET mode = 'paper', changed_by = 'auto-demote', changed_at = ?, gate_since = max(gate_since, ?) WHERE strategy = ? AND mode = 'live'"],
      ['storage/repo-flags.ts', 'UPDATE strategy_modes SET gate_since = max(gate_since, ?) WHERE strategy = ?'],
      ['storage/repo-flags.ts', "DELETE FROM entry_bans WHERE kind IN ('mint-cooldown', 'strategy-pause', 'strategy-off') AND until <= ?"],
      ['storage/repo-x.ts', 'INSERT INTO entry_bans (kind, key, until, reason, set_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (kind, key) DO UPDATE SET until = max(until, excluded.until)'],
      ['storage/repo-owner.ts', 'DELETE FROM halt_reasons WHERE reason = ?'],
      ['storage/repo-owner.ts', 'UPDATE flags SET paused = 0, paused_at = NULL, updated_at = ? WHERE id = 1 AND paused = 1'],
      ['storage/repo-owner.ts', 'UPDATE flags SET halt_cleared_at = ?, updated_at = ? WHERE id = 1'],
      ['storage/repo-owner.ts', 'UPDATE strategy_modes SET mode = ?, changed_by = ?, changed_at = ? WHERE strategy = ?'],
      ['storage/repo-server.ts', 'UPDATE flags SET kill = 0, kill_at = NULL, kill_source = NULL, kill_audit_id = NULL, updated_at = ? WHERE id = 1 AND kill = 1'],
      ['storage/repo-server.ts', 'DELETE FROM halt_reasons'],
      ['storage/repo-x.ts', "SELECT kill FROM flags WHERE kill = 0 AND paused = 0 AND halt_cleared_at IS NULL"],
      ['storage/repo-x.ts', 'SELECT replace(a, ?, ?) AS b, "update" FROM t'], // a function and a column named like keywords
      ['storage/repo-owner.ts', 'INSERT INTO config_versions (id, created_at, author, values_json, changed_json, undo_to) VALUES (?, ?, ?, ?, ?, ?)'],
      ['storage/repo-server.ts', "INSERT INTO config_versions (id, created_at, author, values_json, changed_json, undo_to) VALUES (1, ?, 'default', ?, ?, NULL)"],
      ['storage/repo-config.ts', 'INSERT INTO config_versions (id, created_at, author, values_json, changed_json, undo_to) VALUES (?, ?, ?, ?, ?, ?)'],
      ['storage/repo-config.ts', 'DELETE FROM pending_changes WHERE path = ?'],
      ['storage/repo-owner.ts', 'INSERT INTO pending_changes (path, from_value, to_value, source, requested_at, apply_at) VALUES (?, ?, ?, ?, ?, ?)'],
      ['storage/repo-owner.ts', 'DELETE FROM pending_changes WHERE path = ?'],
      ['storage/repo-observe.ts', 'UPDATE day_state SET day = ?, peak = ?, daily_stop_streak = ?, streak_halt = ?, updated_at = ? WHERE mode = ?'],
      ['storage/repo-jump.ts', 'UPDATE day_state SET jump_pending = 0, jump_held_equity = NULL, jump_held_at = NULL, jump_ack_equity = ?, jump_ack_at = ?, updated_at = ? WHERE mode = ? AND jump_pending = 1'],
      ['storage/repo-owner.ts', 'UPDATE day_state SET daily_stop_streak = 0, streak_halt = 0, updated_at = ? WHERE mode = ?'],
      ['storage/repo-server.ts', "UPDATE day_state SET peak = last_equity, updated_at = ? WHERE mode = ? AND jump_pending = 0 AND last_equity <> '0'"],
      ['storage/repo-observe.ts', 'INSERT INTO equity_snapshots (mode, at, equity, stop_equity) VALUES (?, ?, ?, ?) ON CONFLICT (mode, at) DO NOTHING'],
      ['storage/repo-observe.ts', 'DELETE FROM equity_snapshots WHERE at < ?'],
      ['storage/repo-server.ts', 'INSERT INTO ledger_accounts (mode, sol, total_deposits, total_withdrawals, updated_at) VALUES (?, ?, ?, ?, ?)'],
      ['storage/repo-book.ts', "INSERT INTO positions (id, mint, strategy, mode, status, opened_at, max_spend, p95_exit_cost, updated_at) VALUES (?, ?, ?, ?, 'opening', ?, ?, ?, ?)"],
      ['storage/repo-book.ts', "UPDATE positions SET exit_seq = exit_seq + 1, updated_at = ? WHERE id = ? AND exit_seq = ? AND status IN ('open', 'exiting')"],
      [
        'storage/repo-book.ts',
        "UPDATE positions SET status = 'closed', closed_at = ?, cost_basis = '0', realized = ?, basis_released = ?, updated_at = ? WHERE id = ? AND status = 'opening' AND cost_basis = ? AND realized = ? AND basis_released = ?",
      ],
      ['storage/repo-book.ts', "UPDATE positions SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND status = 'opening'"],
      ['storage/repo-orders.ts', "INSERT INTO intents (id, kind, mode, strategy, mint, position_id, size_hint, confidence_bps, created_at, inputs_as_of, reasons_json, inputs_json) VALUES (?, 'entry', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"],
      ['storage/repo-orders.ts', 'INSERT INTO risk_decisions (intent_id, at, approved, stage, reasons_json, size, limited_by, binding, slot, config_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'],
      ['storage/repo-orders.ts', 'INSERT INTO approvals (token_id, intent_id, position_id, mode, kind, reduce_only, plan_hash, max_spend, min_out, quote_slot, expires_at_slot, issued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'],
      ['storage/repo-redeem.ts', 'UPDATE approvals SET consumed_at = ?, consumed_slot = ? WHERE token_id = ? AND consumed_at IS NULL'],
      ['storage/repo-redeem.ts', "INSERT INTO orders (id, intent_id, token_id, position_id, mode, kind, status, plan_hash, plan_json, in_amount, min_out, max_spend, quote_slot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?, ?, ?)"],
      // T3 (step 8a)
      ['storage/repo-settle.ts', "UPDATE orders SET status = 'submitted', updated_at = ? WHERE id = ? AND status = 'approved'"],
      ['storage/repo-settle.ts', "UPDATE orders SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'submitted'"],
      ['storage/repo-settle.ts', 'INSERT INTO fills (order_id, position_id, kind, status, at) VALUES (?, ?, ?, ?, ?)'],
      ['storage/repo-settle.ts', 'INSERT INTO attempts (order_id, n) VALUES (?, ?)'],
      ['storage/repo-settle.ts', 'INSERT INTO cost_lines (order_id, seq, kind, lamports) VALUES (?, ?, ?, ?)'],
      ['storage/repo-shadow.ts', 'INSERT INTO shadow_fills (order_id, kind) VALUES (?, ?)'],
      ['storage/repo-settle.ts', "UPDATE ledger_accounts SET sol = ?, updated_at = ? WHERE mode = 'paper' AND sol = ?"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'open', max_spend = NULL, cost_basis = ?, updated_at = ? WHERE id = ? AND status = 'opening' AND cost_basis = ?"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'closed', closed_at = ?, max_spend = NULL, realized = ?, updated_at = ? WHERE id = ? AND status = 'opening'"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'exiting', tips = ?, updated_at = ? WHERE id = ? AND status = 'exiting' AND tips = ?"],
      ['storage/repo-settle.ts', "UPDATE positions SET status = 'closed', closed_at = ?, rent_locked = ?, updated_at = ? WHERE id = ? AND status = 'exiting'"],
    ];
    for (const [rel, sql] of fine) {
      assert.deepEqual(writeProblems(rel, sql), [], `${rel}: ${sql}`);
    }
  });

  it('CANARY: only the two repositories write owner_requests; only the owner\'s one opens and confirms; only the engine\'s one deletes (step 3k-2, s.24.19)', () => {
    const own = 'storage/repo-owner-requests.ts';
    const engine = 'storage/repo-requests.ts';
    const other = 'only repo-owner-requests.ts and repo-requests.ts write owner_requests';
    const confirms = 'only repo-owner-requests.ts confirms a request';
    const bad: readonly (readonly [string, string, string])[] = [
      ...['storage/repo-owner.ts', 'storage/repo-telegram.ts', 'storage/repo-flags.ts', 'storage/repo-server.ts', 'storage/repo-x.ts', 'storage/Repo-Owner-Requests.ts'].flatMap((rel) => [
        [rel, 'INSERT INTO owner_requests (kind) VALUES (?)', other] as const,
        [rel, 'UPDATE owner_requests SET finished_at = ?, outcome = ? WHERE id = ?', other] as const,
        [rel, 'DELETE FROM owner_requests WHERE created_at < ?', other] as const,
      ]),
      [engine, 'INSERT INTO owner_requests (kind, nonce) VALUES (?, ?)', 'only repo-owner-requests.ts opens a request'],
      [engine, 'insert into "main"."owner_requests" (kind) values (?)', 'only repo-owner-requests.ts opens a request'],
      [engine, 'UPDATE owner_requests SET confirmed_at = ? WHERE id = ?', confirms],
      [engine, 'UPDATE owner_requests SET finished_at = ?, covers_to = ? WHERE id = ?', confirms],
      [engine, 'UPDATE owner_requests AS q SET audit_id = ? WHERE q.id = ?', confirms],
      [engine, 'UPDATE owner_requests SET "confirmed_at" = coalesce(confirmed_at, ?) WHERE id = ?', confirms],
      [engine, 'WITH q AS (SELECT id FROM owner_requests) UPDATE owner_requests SET confirmed_at = 1 WHERE id IN (SELECT id FROM q)', confirms],
      [engine, 'UPDATE owner_requests SET (confirmed_at, audit_id) = (?, ?) WHERE id = ?', 'set each column of owner_requests on its own, once'],
      [engine, 'UPDATE owner_requests SET outcome = ?, outcome = ? WHERE id = ?', 'set each column of owner_requests on its own, once'],
      [own, 'UPDATE owner_requests SET (confirmed_at, audit_id) = (?, ?) WHERE id = ?', 'set each column of owner_requests on its own, once'],
      [own, 'DELETE FROM owner_requests WHERE id = ?', 'only repo-requests.ts deletes requests'],
      [own, 'DELETE FROM owner_requests', 'only repo-requests.ts deletes requests'],
    ];
    for (const [rel, sql, why] of bad) {
      const problems = writeProblems(rel, sql);
      assert.ok(problems.some((p) => p.startsWith(`${rel}: `) && p.includes(why)), `${rel}: ${sql} -> ${problems.join(' | ')}`);
    }
    const fine: readonly (readonly [string, string])[] = [
      [own, 'INSERT INTO owner_requests (kind, position_id, nonce, chat_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)'],
      [own, 'UPDATE owner_requests SET confirmed_at = ?, covers_to = ?, audit_id = ?, finished_at = ?, outcome = ? WHERE id = ? AND confirmed_at IS NULL AND finished_at IS NULL'],
      [own, "UPDATE owner_requests SET finished_at = ?, outcome = 'superseded' WHERE confirmed_at IS NULL AND finished_at IS NULL"],
      [engine, "UPDATE owner_requests SET finished_at = ?, outcome = ? WHERE id = ? AND kind IN ('panic', 'sell') AND confirmed_at IS NOT NULL AND finished_at IS NULL"],
      [engine, "UPDATE owner_requests SET finished_at = ?, outcome = 'expired' WHERE confirmed_at IS NULL AND finished_at IS NULL AND expires_at <= ?"],
      [engine, 'DELETE FROM owner_requests WHERE finished_at IS NOT NULL AND created_at < ?'],
      [engine, 'SELECT id, confirmed_at, covers_to FROM owner_requests WHERE finished_at IS NULL'],
      ['storage/repo-telegram.ts', 'SELECT count(*) AS n FROM owner_requests WHERE nonce = ? AND confirmed_at IS NULL AND finished_at IS NULL'],
    ];
    for (const [rel, sql] of fine) {
      assert.deepEqual(writeProblems(rel, sql), [], `${rel}: ${sql}`);
    }
  });

  it('CANARY: the constant-SQL rule catches every way to put a value into SQL or to reach a handle around it', () => {
    const STUB = [
      'export type SqlParam = string | bigint | null;',
      'export interface Reader { get(sql: string, ...p: SqlParam[]): unknown; all(sql: string, ...p: SqlParam[]): readonly unknown[]; }',
      'export interface Tx extends Reader { run(sql: string, ...p: SqlParam[]): number; script(sql: string): void; }',
      'export interface Db extends Reader { transaction<T>(fn: (tx: Tx) => T): T; }',
    ].join('\n');
    const HEAD = "import type { Db, Reader, Tx } from './sqlite.ts';\n";
    const literal = 'must be a literal or a top-level const built from literals';
    const conflict = 'no OR REPLACE, OR IGNORE or other conflict clause';
    const bad: Record<string, readonly [string, string]> = {
      'storage/repo-b1.ts': [`${HEAD}export const f = (tx: Tx, t: string): number => tx.run(\`DELETE FROM \${t}\`);`, literal],
      'storage/repo-b2.ts': [`${HEAD}export const f = (r: Reader, id: string): unknown => r.get('SELECT a FROM t WHERE id = ' + id);`, literal],
      'storage/repo-b3.ts': [`${HEAD}let Q = 'SELECT 1 AS x'; Q = Q + ''; export const f = (r: Reader): unknown => r.get(Q);`, literal],
      'storage/repo-b4.ts': [`${HEAD}export const f = (r: Reader): unknown => { const Q = 'SELECT 1 AS x'; return r.get(Q); };`, literal],
      'storage/repo-b5.ts': [`${HEAD}const A = 'SELECT 1 AS x'; const B = 'SELECT 2 AS x'; export const f = (r: Reader, k: boolean): unknown => r.get(k ? A : B);`, literal],
      'storage/repo-b6.ts': [`${HEAD}export const f = (r: Reader): unknown => r.get(String(1));`, literal],
      'storage/repo-b7.ts': [`${HEAD}export const f = (tx: Tx): number => { const run = tx.run; return run('DELETE FROM t'); };`, 'call run directly on the database handle'],
      'storage/repo-b8.ts': [`${HEAD}export const f = (tx: Tx): number => { const { run } = tx; return run('DELETE FROM t'); };`, 'do not take run off a database handle'],
      'storage/repo-b9.ts': [`${HEAD}export const f = (tx: Tx): number => tx['run']('DELETE FROM t');`, 'used through its named methods only (no [] access)'],
      'storage/repo-b10.ts': [`${HEAD}export const f = (tx: Tx, args: [string]): number => tx.run(...args);`, literal],
      'storage/repo-b11.ts': [`${HEAD}const Q = 'INSERT OR ' + 'REPLACE INTO t (a) VALUES (?)'; export const f = (tx: Tx): number => tx.run(Q, 1n);`, conflict],
      'storage/repo-b11t.ts': [`${HEAD}const OR = 'OR'; const Q = \`INSERT \${OR} IGNORE INTO t (a) VALUES (?)\`; export const f = (tx: Tx): number => tx.run(Q, 1n);`, conflict], // split around a value: only the added-up text shows it
      'storage/repo-b8p.ts': [`${HEAD}export const f = ({ run }: Tx): number => run('DELETE FROM t');`, 'do not take run off a database handle'],
      'storage/repo-b8a.ts': [`${HEAD}export const f = (tx: Tx): number => { let run: Tx['run'] = (): number => 0; ({ run } = tx); return run('DELETE FROM t'); };`, 'do not take run off a database handle'],
      'storage/repo-b12.ts': [`${HEAD}export const f = (s: string): unknown => JSON.parse(s).run('DELETE FROM t');`, 'of type any'],
      'storage/repo-b13.ts': [`${HEAD}export const f = (tx: Tx): number => tx.run.call(tx, 'DELETE FROM t');`, 'call run directly on the database handle'],
      'storage/repo-b13a.ts': [`${HEAD}export const f = (r: Reader, g: (q: string, fn: unknown) => unknown): unknown => g('SELECT 1 AS x', r.get);`, 'call get directly on the database handle'], // handed on as an argument
      'storage/repo-b14.ts': [`${HEAD}export const f = (db: Db): unknown => db.transaction((tx) => tx.get(\`SELECT \${'a' + Math.random()} AS x\`));`, literal],
      'storage/migrations.ts': [`${HEAD}export interface Migration { readonly sql: string }\nexport const f = (tx: Tx, n: string): void => tx.script(\`CREATE TABLE \${n} (a TEXT) STRICT\`);`, literal],
      'app/b15.ts': ["import type { Reader } from '../storage/sqlite.ts';\nexport const f = (r: Reader): unknown => r.get('SELECT 1 AS x');", 'only the storage repositories run SQL'],
      'risk/b16.ts': ["import type { Db } from '../storage/sqlite.ts';\nexport const f = (db: Db): unknown => db.all('SELECT 1 AS x');", 'only the storage repositories run SQL'],
      // the write rules read the text a call adds up to, through a const, in get as in run (review Q, security 2)
      'storage/repo-w1.ts': [`${HEAD}const LIFT = 'DELETE FROM ' + 'halt_reasons';\nexport const f = (tx: Tx): number => tx.run(LIFT);`, 'only repo-owner.ts and repo-server.ts lift a halt'],
      'storage/repo-w2.ts': [`${HEAD}export const f = (tx: Tx): unknown => tx.get('UPDATE flags SET kill = 0 WHERE id = 1 RETURNING kill');`, 'only repo-server.ts clears KILL'],
    };
    const ok: Record<string, string> = {
      'storage/repo-ok.ts': [
        "import type { Reader, Tx } from './sqlite.ts';",
        "import { SHARED } from './repo-shared.ts';",
        "const COLUMNS = 'id, n';",
        'const BY_ID = `SELECT ${COLUMNS} FROM t WHERE id = ?`;',
        "const COUNT = 'SELECT count(*) AS n ' + 'FROM t';",
        "export const a = (r: Reader): unknown => r.get('SELECT 1 AS x');",
        "export const b = (r: Reader): unknown => r.get(BY_ID, 'x');",
        'export const c = (r: Reader): unknown => r.all(COUNT);',
        "export const d = (tx: Tx): number => tx.run(SHARED, 'x');",
        'export const e = (tx: Tx): unknown => tx.get((BY_ID), null);',
        'export const g = (k: string): number | undefined => new Map<string, number>().get(k);',
        'export const h = (dyn: string): number => ({ run: (s: string): number => s.length }).run(dyn);',
      ].join('\n'),
      'storage/repo-shared.ts': "export const SHARED = 'DELETE FROM t WHERE id = ?';",
      'storage/audit-x.ts': "import type { Tx } from './sqlite.ts';\nexport const f = (tx: Tx): number => tx.run('INSERT INTO t (id) VALUES (?)', 'x');",
    };
    const { program, srcRoot } = virtualProgram({ 'storage/sqlite.ts': STUB, ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])), ...ok }, Object.keys(bad));
    const { problems } = sqlProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    // and only the JSON.parse value is untyped
    const untyped = problems.filter((p) => p.includes('of type any')).map((p) => p.slice(0, p.indexOf(':')));
    assert.deepEqual([...new Set(untyped)], ['storage/repo-b12.ts']);
    for (const rel of Object.keys(ok)) {
      assert.deepEqual(problems.filter((p) => p.startsWith(`${rel}:`)), [], rel);
    }
    // the runner may run a migration's own pinned sql, and constant scripts
    const runner = virtualProgram({
      'storage/sqlite.ts': STUB,
      'storage/migrations.ts': `${HEAD}export interface Migration { readonly sql: string }\nconst V = 'CREATE TABLE v (a TEXT) STRICT;';\nexport const f = (tx: Tx, m: Migration): void => { tx.script(V); tx.script(m.sql); };`,
    });
    assert.deepEqual(sqlProblems(runner.program, runner.srcRoot).problems, []);
  });

  const HANDLE_STUB = [
    'export type SqlParam = string | bigint | null;',
    'export interface Reader { get(sql: string, ...p: SqlParam[]): unknown; all(sql: string, ...p: SqlParam[]): readonly unknown[]; }',
    'export interface Tx extends Reader { run(sql: string, ...p: SqlParam[]): number; script(sql: string): void; }',
    'export interface Db extends Reader { readonly file: string; transaction<T>(fn: (tx: Tx) => T): T; close(): void; }',
  ].join('\n');

  it('CANARY: a database handle keeps its type: no Reflect, Object.*, assertion, look-alike interface or structural slot carries it past the SQL rules (review Q, security 4)', () => {
    const HEAD = "import type { Db, Reader, Tx } from './sqlite.ts';\n";
    const param = 'a database handle goes only to a parameter typed Reader, Tx or Db';
    const kept = 'a database handle is kept only where the type is Reader, Tx or Db';
    const bad: Record<string, readonly [string, ...string[]]> = {
      'storage/repo-f1.ts': [`${HEAD}export const f = (tx: Tx, q: string): unknown => Reflect.get(tx, 'run')(q);`, param],
      'app/f2.ts': ["import type { Tx } from '../storage/sqlite.ts';\nexport const f = (tx: Tx): unknown => Reflect.apply(Reflect.get(tx, 'run'), tx, ['DELETE FROM t']);", param],
      'storage/repo-f3.ts': [`${HEAD}export const f = (tx: Tx, q: string): void => { for (const m of Object.values(tx)) { m(q); } };`, param],
      'storage/repo-f4.ts': [
        `${HEAD}interface MyTx extends Tx { run(sql: string): number }\nconst g = (x: MyTx, q: string): number => x.run(q);\nexport const f = (tx: Tx, q: string): number => g(tx, q);`,
        'only storage/sqlite.ts extends or implements Reader, Tx or Db',
        param,
      ],
      'storage/repo-f5.ts': [`${HEAD}export const f = (tx: Tx, q: string): number => (tx as unknown as { run(s: string): number }).run(q);`, 'no type assertion on a database handle'],
      'storage/repo-f6.ts': [`${HEAD}export const f = (tx: Tx, q: string): unknown => Object.getOwnPropertyDescriptor(tx, 'run')?.value(q);`, param],
      'storage/repo-f7.ts': [`${HEAD}const kept: { m?: unknown } = {};\nexport const f = (tx: Tx): void => { kept.m = Reflect.get(tx, 'run'); };`, param],
      // what the LIMIT of reviews P allowed: a helper with a hand-written structural parameter
      'storage/repo-f8.ts': [`${HEAD}const g = (x: { run(sql: string): number }, t: string): number => x.run(t);\nexport const f = (tx: Tx, t: string): number => g(tx, t);`, param],
      'storage/repo-f9.ts': [`${HEAD}export const f = (tx: Tx, q: string): number => { const x: { run(sql: string): number } = tx; return x.run(q); };`, kept],
      'storage/repo-f10.ts': [`${HEAD}const g = (tx: Tx): { run(sql: string): number } => tx;\nexport const f = (tx: Tx, q: string): number => g(tx).run(q);`, kept],
      'storage/repo-f11.ts': [`${HEAD}function sneak<T>(x: T, q: string): unknown { return Reflect.get(x as object, 'run')(q); }\nexport const f = (tx: Tx, q: string): unknown => sneak(tx, q);`, param], // generic, unconstrained
      'storage/repo-f12.ts': [`${HEAD}export const f = (db: Db): unknown => db.transaction.bind(db);`, "call a database handle's methods directly"],
      'storage/repo-f13.ts': [`${HEAD}export const f = (db: Db): unknown => { const { transaction } = db; return transaction; };`, 'do not destructure a database handle'],
      'storage/repo-f14.ts': [`${HEAD}export const f = (tx: Tx): unknown => ({ ...tx });`, 'a database handle goes only to a parameter, variable or return value typed'],
      'app/f15.ts': ["import type { Db } from '../storage/sqlite.ts';\nexport const f = (db: Db, log: (x: unknown) => void): void => log(db);", param],
      'storage/repo-f16.ts': [
        `${HEAD}export class LooseTx implements Tx { get(): undefined { return undefined; } all(): readonly unknown[] { return []; } run(): number { return 0; } script(): void {} }`,
        'only storage/sqlite.ts extends or implements Reader, Tx or Db',
      ],
      'storage/repo-f17.ts': [`${HEAD}export const f = (tx: Tx): unknown[] => { const list: unknown[] = [tx]; return list; };`, kept],
      'storage/repo-f18.ts': [`${HEAD}export const f = (r: Reader): string => \`\${String(r)}\`;`, param],
      // the re-check's R2: `arguments` aliases the handle as any (checkSource bans the name too)
      'storage/repo-f19.ts': [`${HEAD}export function viaArguments(tx: Tx, t: string): unknown { const f = Reflect.get(arguments[0], 'run'); return f('DELETE FROM ' + t); }`, 'a call of a value of type any'],
    };
    const ok: Record<string, string> = {
      'storage/repo-ok.ts': [
        HEAD,
        "const ONE = 'SELECT 1 AS x';",
        'const read = (r: Reader): unknown => r.get(ONE);',
        'const inTx = <T extends Reader>(r: T): unknown => r.get(ONE);',
        'export const a = (tx: Tx): unknown => read(tx);', // a Tx where a Reader is asked
        'export const b = (tx: Tx): unknown => inTx(tx);',
        'export const c = (db: Db): unknown => db.transaction((tx) => read(tx));',
        'export const d = (tx: Tx): unknown => { const t = tx; const u: Reader = t; return read(u); };',
        'export const e = (db: Db): string => db.file;', // a data property is only read
        'export const g = (db: Db | undefined): void => { if (db !== undefined) { db.close(); } db?.close(); };',
        'export const h = (db: Db): Db => db;',
        'export const i = (db: Db): { readonly db: Db } => ({ db });',
        'export const j = (db: Db): readonly Db[] => [db];',
        'export const k = (db: Db, other: Db | null): Db => other ?? db;',
        'export class Holder { readonly db: Db; constructor(db: Db) { this.db = db; } read(): unknown { return read(this.db); } }',
        'export const l = (db: Db): Holder => new Holder(db);',
      ].join('\n'),
    };
    const { program, srcRoot } = virtualProgram({ 'storage/sqlite.ts': HANDLE_STUB, ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])), ...ok }, Object.keys(bad));
    const { problems } = sqlProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    assert.deepEqual(problems.filter((p) => p.startsWith('storage/repo-ok.ts:')), []);
  });

  it('CANARY: a restricted file\'s functions are only called where they are imported, never exported again, aliased, stored, bound or passed on (review Q, security 1c)', () => {
    const HEAD = "import type { Tx } from './sqlite.ts';\n";
    const handed = 'is only called where it is imported, never handed on';
    const files: Record<string, string> = {
      'storage/sqlite.ts': HANDLE_STUB,
      'storage/repo-server.ts': `${HEAD}export const SERVER_AUDIT_ACTIONS = Object.freeze(['server:clear-kill'] as const);\nexport function clearKill(tx: Tx): number { return tx.run('DELETE FROM t'); }\nexport const again = clearKill; // its own file may`,
      'storage/repo-owner.ts': `${HEAD}export function unpause(tx: Tx): number { return tx.run('DELETE FROM t'); }`,
      'storage/audit-chain.ts': `${HEAD}export const AUDIT_GENESIS = '0'.repeat(64);\nexport function appendAuditRow(tx: Tx): number { return tx.run('DELETE FROM t'); }`,
      'storage/repo-redeem.ts': `${HEAD}export function redeemApproval(tx: Tx): number { return tx.run('DELETE FROM t'); }`,
      'core/rng.ts': "export function newApprovalKey(): Uint8Array { return new Uint8Array(32); }\nexport const systemRng = Object.freeze({ approvalKey: newApprovalKey });",
      'cli/ok.ts': [
        "import type { Tx } from '../storage/sqlite.ts';",
        "import { clearKill, SERVER_AUDIT_ACTIONS } from '../storage/repo-server.ts';",
        "import * as owner from '../storage/repo-owner.ts';",
        "import { AUDIT_GENESIS } from '../storage/audit-chain.ts';",
        'export const reset = (tx: Tx): number => clearKill(tx) + owner.unpause(tx);',
        'export const data = [SERVER_AUDIT_ACTIONS, AUDIT_GENESIS];', // data, not a capability
        'export type Clear = typeof clearKill;',
      ].join('\n'),
    };
    const SERVER = "import { clearKill } from '../storage/repo-server.ts';\n";
    const bad: Record<string, readonly [string, ...string[]]> = {
      'cli/b1.ts': [`${SERVER}export const k = clearKill;`, handed],
      'cli/b2.ts': [`${SERVER}export default clearKill;`, handed],
      'cli/b3.ts': ["import { clearKill as c } from '../storage/repo-server.ts';\nexport { c };", handed],
      'cli/b4.ts': [`${SERVER}export const all = [clearKill];`, handed],
      'cli/b5.ts': [`${SERVER}export const o = { clearKill };`, handed],
      'cli/b6.ts': [`${SERVER}export const k = clearKill.bind(null);`, handed],
      'cli/b7.ts': [`${SERVER}export const later = (f: (fn: unknown) => void): void => f(clearKill);`, handed],
      'cli/b8.ts': ["import * as server from '../storage/repo-server.ts';\nexport const s = server;", "a restricted file's namespace is used only as server.name(...)"],
      'cli/b9.ts': ["import * as server from '../storage/repo-server.ts';\nexport const k = server.clearKill;", handed],
      'cli/b10.ts': ["import * as server from '../storage/repo-server.ts';\nexport const k = server['clearKill'];", "a restricted file's namespace is used only as server.name(...)"],
      'cli/b11.ts': ["import { again } from '../storage/repo-server.ts';\nexport const k = again;", handed], // a const that holds a function
      // the reviewer's reproduction: the owner's handler file handing an owner writer to whoever imports it
      'app/owner.ts': ["import { unpause } from '../storage/repo-owner.ts';\nexport const u = unpause;", handed],
      'storage/repo-b12.ts': ["import { appendAuditRow } from './audit-chain.ts';\nexport const a = appendAuditRow;", handed],
      // the token store handing T2 on to whoever imports it (s.15.11; review S, security 6)
      'app/token-store.ts': ["import { redeemApproval } from '../storage/repo-redeem.ts';\nexport const r = redeemApproval;", handed],
      // the key maker handed on to whoever imports this app/ file (6d-1, STORAGE_DESIGN s.16.7.4)
      'app/x.ts': ["import { newApprovalKey } from '../core/rng.ts';\nexport const k = newApprovalKey;", handed],
      // the owner's transactions handing an owner writer on, and an owner path handing them on (6e-4)
      'app/owner-tx.ts': ["import { unpause } from '../storage/repo-owner.ts';\nexport const u = unpause;\nexport function setTx(): number { return 1; }", handed],
      'cli/b13.ts': ["import { setTx } from '../app/owner-tx.ts';\nexport const s = setTx;", handed],
    };
    const { program, srcRoot } = virtualProgram({ ...files, ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])) }, Object.keys(bad));
    const { problems, restrictedCalls } = sqlProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    for (const rel of ['cli/ok.ts', 'storage/repo-server.ts', 'storage/repo-owner.ts', 'storage/audit-chain.ts']) {
      assert.deepEqual(problems.filter((p) => p.startsWith(`${rel}:`)), [], rel);
    }
    assert.equal(restrictedCalls, 2); // clearKill(tx) and owner.unpause(tx)
  });

  it('CANARY: each writer of the audit chain writes only as its own actors, never as a value it is handed (review Q re-check, security R1)', () => {
    const HEAD = "import type { Tx } from './sqlite.ts';\nimport { appendAuditRow, type AuditActor } from './audit-chain.ts';\n";
    const CHAIN = [
      "import type { Tx } from './sqlite.ts';",
      "export type AuditActor = 'owner-telegram' | 'owner-server' | 'engine' | 'ai';",
      "export function appendAuditRow(tx: Tx, at: number, actor: AuditActor, action: string): number { return tx.run('INSERT INTO audit_log (id) VALUES (?)', String(at) + actor + action); }",
    ].join('\n');
    const actor = "appendAuditRow's actor here must be";
    // one program per case, so each pins its file's exact set: one actor too many anywhere is caught
    const bad: readonly (readonly [string, string, string])[] = [
      // the re-check's reproduction: a wrapper that takes the actor as a value
      ['storage/repo-audit.ts', `${HEAD}export const anyActor = (tx: Tx, who: AuditActor, action: string): number => appendAuditRow(tx, 0, who, action);`, `${actor} engine`],
      ['storage/repo-audit.ts', `${HEAD}export const asServer = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-server', 'server:clear-kill');`, `${actor} engine`],
      ['storage/repo-server.ts', `${HEAD}export const asOwner = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-telegram', 'owner:set');`, `${actor} owner-server`],
      ['storage/repo-owner.ts', `${HEAD}export const asWho = (tx: Tx, who: string): number => appendAuditRow(tx, 0, who as AuditActor, 'owner:set');`, `${actor} owner-telegram or owner-server`],
      ['storage/repo-owner.ts', `${HEAD}export const asEngine = (tx: Tx): number => appendAuditRow(tx, 0, 'engine', 'engine:kill-set');`, `${actor} owner-telegram or owner-server`],
      ['storage/repo-config.ts', `${HEAD}export const asEngine = (tx: Tx): number => appendAuditRow(tx, 0, 'engine', 'engine:apply-due');`, `${actor} nobody`],
    ];
    for (const [rel, text, why] of bad) {
      const wrong = virtualProgram({ 'storage/sqlite.ts': HANDLE_STUB, 'storage/audit-chain.ts': CHAIN, [rel]: text }, [rel]);
      typedFlaggedFor(sqlProblems(wrong.program, wrong.srcRoot).problems, { [rel]: [text, why] });
    }
    const right = virtualProgram({
      'storage/sqlite.ts': HANDLE_STUB,
      'storage/audit-chain.ts': CHAIN,
      'storage/repo-audit.ts': `${HEAD}export const asEngine = (tx: Tx, action: string): number => appendAuditRow(tx, 0, 'engine', action);`,
      'storage/repo-owner.ts': `${HEAD}type OwnerActor = 'owner-telegram' | 'owner-server';\nexport const asOwner = (tx: Tx, who: OwnerActor): number => appendAuditRow(tx, 0, who, 'owner:set');`,
      'storage/repo-server.ts': `${HEAD}export const asServer = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-server', 'server:reset-halt');`,
    });
    const fine = sqlProblems(right.program, right.srcRoot);
    assert.deepEqual(fine.problems, []);
    assert.equal(fine.auditCalls, 3);
  });

  it("CANARY: the owner's transactions take the literal actor of their caller: app/owner.ts 'owner-telegram', cli/ 'owner-server', nobody else (s.1.2; review W2, security 1; step 8h)", () => {
    const TX = [
      "export type OwnerActor = 'owner-telegram' | 'owner-server';",
      'export function setTx(_d: number, a: OwnerActor, _p: string, _v: string): string { return a; }',
      'export function rollbackTx(_d: number, a: OwnerActor): string { return a; }',
      'export function cancelPendingTx(_d: number, a: OwnerActor, _p: string): string { return a; }',
      "export function resumeTx(_d: number, a: OwnerActor, _w: 'peak' | 'streak'): string { return a; }",
    ].join('\n');
    const APP = "import { cancelPendingTx, resumeTx, rollbackTx, setTx, type OwnerActor } from './owner-tx.ts';\n";
    const CLI = "import { cancelPendingTx, resumeTx, rollbackTx, setTx } from '../app/owner-tx.ts';\n";
    const rule = "the owner's transactions take the actor";
    const bad: readonly (readonly [string, string, string])[] = [
      ['app/owner.ts', `${APP}export const f = (who: OwnerActor): string => setTx(0, who, 'a.b', '1');`, `${rule} 'owner-telegram'`], // a variable actor
      ['app/owner.ts', `${APP}const who = 'owner-telegram' as const;\nexport const f = (): string => rollbackTx(0, who);`, `${rule} 'owner-telegram'`], // even of the literal's type
      ['app/owner.ts', `${APP}export const f = (): string => resumeTx(0, 'owner-server', 'peak');`, `${rule} 'owner-telegram'`], // the server's actor from Telegram
      ['app/owner.ts', `${APP}export const f = (): string => cancelPendingTx(0, 'owner-telegram' as OwnerActor, 'a.b');`, `${rule} 'owner-telegram'`], // an assertion
      ['cli/x.ts', `${CLI}export const f = (): string => setTx(0, 'owner-telegram', 'a.b', '1');`, `${rule} 'owner-server'`], // Telegram's actor at the server
      ['app/engine.ts', `${APP}export const f = (): string => setTx(0, 'owner-telegram', 'a.b', '1');`, `${rule} of nobody here`], // the engine never calls them
    ];
    for (const [rel, text, why] of bad) {
      const wrong = virtualProgram({ 'app/owner-tx.ts': TX, [rel]: text }, [rel]);
      typedFlaggedFor(sqlProblems(wrong.program, wrong.srcRoot).problems, { [rel]: [text, why] });
    }
    const all = (actor: string): string =>
      `export const f = (): string[] => [setTx(0, '${actor}', 'a.b', '1'), rollbackTx(0, '${actor}'), cancelPendingTx(0, '${actor}', 'a.b'), resumeTx(0, '${actor}', 'streak')];`;
    const right = virtualProgram({ 'app/owner-tx.ts': TX, 'app/owner.ts': `${APP}${all('owner-telegram')}`, 'cli/x.ts': `${CLI}${all('owner-server')}` });
    const fine = sqlProblems(right.program, right.srcRoot);
    assert.deepEqual(fine.problems, []);
    assert.equal(fine.ownerCalls, 8);
  });

  it('CANARY: no "arguments" in src/, which hands every argument on as any (review Q re-check, security R2)', () => {
    flaggedFor([
      ['storage/repo-x.ts', "export function f(tx: unknown): unknown { return Reflect.get(arguments[0], 'run'); }", 'no "arguments"'],
      ['app/x.ts', 'export function n(): number { return arguments.length; }', 'no "arguments"'],
    ]);
    assert.deepEqual(checkSource('app/x.ts', 'export const o = { arguments: 1 }; export const n = o.arguments;'), []); // a key named so is fine
  });

  it('LIMIT, written down: a handle inside another value whose type is rewritten by hand, or a function looser than the signature it is called through, is not seen; review is the guard there', () => {
    // The handle rule follows a value of a handle's own type, and checks a call against the signature
    // it resolves to. Here (f) the handle sits in an object whose inferred type is { tx: Tx }, and that
    // object goes to a parameter of a hand-written type, and (w) a list of handles is widened to a list
    // of objects (the re-check's R3): only a deep comparison of the two types would see either. And (h)
    // the call resolves to an overload that takes a Tx, while the body that runs takes unknown (a class
    // method behind an interface, or a function kept in a variable of a function type, works the same
    // way). All need deliberate code. If this starts to be flagged, update STORAGE_DESIGN s.13.
    const { program, srcRoot } = virtualProgram({
      'storage/sqlite.ts': HANDLE_STUB,
      'storage/repo-limit.ts': [
        "import type { Tx } from './sqlite.ts';",
        'const g = (d: { tx: { run(sql: string): number } }, t: string): number => d.tx.run(t);',
        'export const f = (tx: Tx, t: string): number => { const deps = { tx }; return g(deps, t); };',
        'function pass(tx: Tx, t: string): unknown;',
        "function pass(x: unknown, t: string): unknown { return (Reflect.get(x as object, 'run') as (s: string) => unknown)(t); }",
        'export const h = (tx: Tx, t: string): unknown => pass(tx, t);',
        "export const w = (tx: Tx, t: string): unknown => { const xs = [tx]; const ys: readonly object[] = xs; const y = ys[0]; return y === undefined ? 0 : (Reflect.get(y, 'run') as (s: string) => unknown)(t); };",
      ].join('\n'),
    });
    assert.deepEqual(sqlProblems(program, srcRoot).problems, []);
  });

  it('CANARY: the link scan finds a link (skipped where the system does not let the test make one)', (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fomo-links-'));
    try {
      writeFileSync(path.join(dir, 'real.ts'), 'export const x = 1;\n');
      try {
        symlinkSync(path.join(dir, 'real.ts'), path.join(dir, 'link.ts'));
      } catch {
        t.skip('symbolic links are not permitted here');
        return;
      }
      assert.deepEqual(symlinksUnder(dir), [path.join(dir, 'link.ts')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('architecture: the approval transactions of step 6d-2 (STORAGE_DESIGN s.16.7.4)', () => {
  it('CANARY: positionExitBudget stays inside risk/ (C2, review L): by name, by namespace, by default or dynamically', () => {
    const why = 'positionExitBudget stays inside risk/';
    flaggedFor([
      ['app/x.ts', "import { positionExitBudget } from '../risk/reserve.ts';", why],
      ['app/x.ts', "import { positionExitBudget as budget } from '../risk/reserve.ts';", why],
      ['app/x.ts', "import * as reserve from '../risk/reserve.ts';", why],
      ['app/x.ts', "import reserve from '../risk/reserve.ts';", why],
      ['app/x.ts', "export const f = (): unknown => import('../risk/reserve.ts');", why],
      ['app/x.ts', "import { positionExitBudget } from '../risk/RESERVE.ts';", why],
    ]);
    for (const [rel, text] of [
      ['risk/x.ts', "import { positionExitBudget } from './reserve.ts';"],
      ['app/x.ts', "import { BASE_FEE_PER_SIGNATURE, RiskError, attemptCost } from '../risk/reserve.ts';"],
      ['app/x.ts', "import type { ReserveCaps } from '../risk/reserve.ts';"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], text);
    }
  });

  it('no catch inside a transaction: every app/ transaction callback is written in place and followed, and nothing in it catches (C32)', () => {
    const files = sourceFiles().map((rel) => path.join(SRC, rel));
    const { problems, callbacks, followed } = noCatchProblems(ts.createProgram(files, compilerOptions()), SRC);
    assert.deepEqual(problems, []);
    // non-vacuity: the token store's T2 and the seven of app/approve-tx.ts, and the helpers they call
    assert.ok(callbacks >= 8, `the rule saw ${callbacks} transaction callbacks`);
    assert.ok(followed >= 8, `the rule followed ${followed} function bodies`);
  });

  it('CANARY: each way to catch inside a transaction is caught for its own reason (C32; V7)', () => {
    const STUB = [
      'export type SqlParam = string | bigint | null;',
      'export interface Reader { get(sql: string, ...p: SqlParam[]): unknown; all(sql: string, ...p: SqlParam[]): readonly unknown[]; }',
      'export interface Tx extends Reader { run(sql: string, ...p: SqlParam[]): number; script(sql: string): void; }',
      'export interface Db extends Reader { readonly file: string; transaction<T>(fn: (tx: Tx) => T): T; close(): void; }',
    ].join('\n');
    const HEAD = "import type { Db, Tx } from '../storage/sqlite.ts';\nimport { write } from '../storage/repo-ok.ts';\n";
    const tryIn = 'no try inside a transaction callback';
    const handed = 'goes only to a function of storage/, app/ or cli/';
    const unseen = 'is called inside a transaction callback, where the rule cannot follow it';
    const unresolved = 'a function the rule cannot name (an element, the result of a call, or another expression) is called inside a transaction callback';
    const handedOn = 'is handed on inside a transaction callback to a function that calls it where the rule cannot follow it';
    const bad: Record<string, readonly [string, ...string[]]> = {
      'app/c1.ts': [`${HEAD}export const f = (db: Db): number => db.transaction(() => { try { return 1; } catch { return 2; } });`, tryIn],
      // step 3k-2: the stop commands are held like every app/ file
      'app/owner-stop.ts': [`${HEAD}export const f = (db: Db): number => db.transaction((tx) => { try { return tx.run('UPDATE t SET x = 1'); } catch { return 0; } });`, tryIn],
      'app/c2.ts': [`${HEAD}export const f = (db: Db): number => db.transaction(() => { const g = (): number => { try { return 1; } catch { return 2; } }; return g(); });`, tryIn],
      'app/c3.ts': [`${HEAD}const step = (tx: Tx): number => tx.run('UPDATE t SET x = 1');\nexport const f = (db: Db): number => db.transaction(step);`, 'a transaction callback is written in place'],
      'app/c4.ts': [`${HEAD}const helper = (): number => { try { return 1; } catch { return 2; } };\nexport const f = (db: Db): number => db.transaction(() => helper());`, `${tryIn} (followed from app/c4.ts)`],
      'app/c5.ts': [
        `${HEAD}function inner(): number { try { return 1; } catch { return 2; } }\nconst outer = (): number => inner();\nexport const f = (db: Db): number => db.transaction(() => outer());`,
        tryIn,
      ],
      'app/c6.ts': [`${HEAD}export const f = (db: Db, g: (t: Tx) => void): void => db.transaction((tx) => g(tx));`, handed],
      'app/c7.ts': [`${HEAD}interface Each { each(fn: () => void): void }\nexport const f = (db: Db, e: Each): void => db.transaction((tx) => e.each(() => write(tx, 'x')));`, handed],
      'app/c8.ts': [`${HEAD}export const f = (db: Db): number => db.transaction(() => { void Promise.resolve(1).catch(() => 0); return 1; });`, 'no .catch( inside a transaction callback', handed],
      'app/c9.ts': [`${HEAD}export const f = (db: Db): void => db.transaction(() => { void Promise.resolve(1).then(() => 0).finally(() => undefined); });`, 'no .then(', 'no .finally('],
      'app/c10.ts': [`${HEAD}class Swallow { constructor() { try { void 0; } catch { void 0; } } }\nexport const f = (db: Db): Swallow => db.transaction(() => new Swallow());`, tryIn],
      // a variable of function type: what it holds is not known, so it never receives the transaction
      'app/c11.ts': [`${HEAD}const send = (x: unknown): void => { void x; };\nexport const f = (db: Db): void => db.transaction((tx) => { const sink: (t: Tx) => void = send; sink(tx); });`, handed],
      'storage/repo-c12.ts': ["export function f(): number { try { return 1; } catch { return 2; } }", 'a catch block in storage/ ends with a throw'],
      // V7: the callee is found through an aliased import, a namespace member and an object's method
      'app/c13-lib.ts': ['export function risky(): number { try { return 1; } catch { return 2; } }', `${tryIn} (followed from app/c13.ts)`],
      'app/c14-lib.ts': ['export function risky(): number { try { return 1; } catch { return 2; } }', `${tryIn} (followed from app/c14.ts)`],
      'app/c15.ts': [`${HEAD}const o = { m(): number { try { return 1; } catch { return 2; } } };\nexport const f = (db: Db): number => db.transaction(() => o.m());`, `${tryIn} (followed from app/c15.ts)`],
      // review U, security 1: the reviewer's three reproductions, and three more ways to the same end
      'app/c16.ts': [`${HEAD}interface Each { each(fn: () => void): void }\nexport const f = (db: Db, e: Each): void => db.transaction((tx) => { const w = (): void => write(tx, ''); e.each(w); write(tx, 'after'); });`, handed],
      'app/c17.ts': [`${HEAD}interface Holder { run(o: { readonly tx: Tx }): void }\nexport const f = (db: Db, h: Holder): void => db.transaction((tx) => { h.run({ tx }); write(tx, 'after'); });`, handed],
      'app/c18.ts': [`${HEAD}interface Each { each(fn: () => void): void }\nexport const f = (db: Db, e: Each): void => db.transaction((tx) => { const w = write.bind(null, tx, ''); e.each(w); });`, handed],
      'app/c19.ts': [`${HEAD}interface Each { each(fn: () => void): void }\nexport const f = (db: Db, e: Each): void => db.transaction((tx) => e.each(write.bind(null, tx, '')));`, handed],
      'app/c20.ts': [`${HEAD}interface Holder { run(o: unknown): void }\nexport const f = (db: Db, h: Holder): void => db.transaction((tx) => { const box = { inner: { tx } }; h.run(box); });`, handed],
      'app/c21.ts': [`${HEAD}interface Holder { run(o: readonly Tx[]): void }\nexport const f = (db: Db, h: Holder): void => db.transaction((tx) => h.run([tx]));`, handed],
      // 6e-4: a function handed in, or held in a variable, runs code the rule cannot follow
      'app/c22.ts': [`${HEAD}export const f = (db: Db, plan: () => number): number => db.transaction(() => plan());`, unseen],
      'app/c23.ts': [`${HEAD}const pick = (): (() => number) => () => { try { return 1; } catch { return 2; } };\nexport const f = (db: Db): number => db.transaction(() => { const g = pick(); return g(); });`, unseen],
      'app/c24.ts': [`${HEAD}export const f = (db: Db, o: { readonly run: () => number }): number => db.transaction(() => { const { run } = o; return run(); });`, unseen],
      'app/c25.ts': [`${HEAD}const outer = (plan: () => number): number => plan();\nexport const f = (db: Db): number => db.transaction(() => outer(() => 1));`, `${unseen} (followed from app/c25.ts)`],
      // review W, security W2 note 2: the reviewer's h6 to h8, a handed-in function called indirectly
      'app/c26.ts': [`${HEAD}export const f = (db: Db, plan: () => number): number => db.transaction(() => plan.call(undefined));`, unseen],
      'app/c27.ts': [`${HEAD}export const f = (db: Db, plan: () => number): number => db.transaction(() => Reflect.apply(plan, undefined, []));`, unseen],
      'app/c28.ts': [`${HEAD}export const f = (db: Db, plans: readonly (() => number)[]): number => db.transaction(() => (plans.at(0) as () => number)());`, unresolved],
      'app/c29.ts': [`${HEAD}export const f = (db: Db, plan: () => number): number => db.transaction(() => plan.apply(undefined, []));`, unseen],
      'app/c30.ts': [`${HEAD}export const f = (db: Db, plans: readonly (() => number)[]): number => db.transaction(() => { const i = 0; return (plans[i] as () => number)(); });`, unresolved],
      // and the transaction itself, handed through the lib to a function the rule did not follow
      'app/c31.ts': [`${HEAD}const swallow = (t: Tx): void => { try { write(t, 'x'); } catch { void 0; } };\nexport const f = (db: Db): void => db.transaction((tx) => swallow.call(undefined, tx));`, `${tryIn} (followed from app/c31.ts)`],
      'app/c32.ts': [`${HEAD}const swallow = (t: Tx): void => { try { write(t, 'x'); } catch { void 0; } };\nexport const f = (db: Db): void => db.transaction((tx) => { Reflect.apply(swallow, undefined, [tx]); });`, `${tryIn} (followed from app/c32.ts)`],
      'app/c33.ts': [`${HEAD}const swallow = (t: Tx): void => { try { write(t, 'x'); } catch { void 0; } };\nexport const f = (db: Db): void => db.transaction((tx) => { swallow.bind(undefined, tx)(); });`, `${tryIn} (followed from app/c33.ts)`, unresolved],
      'app/c34.ts': [`${HEAD}const swallow = (n: number): number => { try { return n; } catch { return 0; } };\nexport const f = (db: Db): number[] => db.transaction(() => [1, 2].map(swallow));`, `${tryIn} (followed from app/c34.ts)`],
      'app/c35.ts': [`${HEAD}export const f = (db: Db, plan: (n: number) => number): number[] => db.transaction(() => [1, 2].map(plan));`, handedOn],
      'app/c36.ts': [`${HEAD}interface Taker { take(t: Tx): void }\nexport const f = (db: Db, h: Taker): void => db.transaction((tx) => { [tx].forEach(h.take); });`, handed],
      'app/c37.ts': [`${HEAD}const swallow = (t: Tx): void => { try { write(t, 'x'); } catch { void 0; } };\nexport const f = (db: Db): void => db.transaction((tx) => { [tx].forEach(swallow); });`, `${tryIn} (followed from app/c37.ts)`],
      'app/c38.ts': [`${HEAD}export const f = (db: Db, plan: () => number): number => db.transaction(() => (plan as () => number)());`, unseen], // a cast does not hide it
      // a function value reached through a namespace import, called directly or through call
      'app/c39.ts': [`${HEAD}import * as lib from './c39-lib.ts';\nexport const f = (db: Db): number => db.transaction(() => lib.run());`, unseen],
      'app/c40.ts': [`${HEAD}import * as lib from './c39-lib.ts';\nexport const f = (db: Db): number => db.transaction(() => lib.run.call(undefined));`, unseen],
    };
    const callers: Record<string, string> = {
      'app/c13.ts': `${HEAD}import { risky as r } from './c13-lib.ts';\nexport const f = (db: Db): number => db.transaction(() => r());`,
      'app/c14.ts': `${HEAD}import * as lib from './c14-lib.ts';\nexport const f = (db: Db): number => db.transaction(() => lib.risky());`,
      'app/c39-lib.ts': 'const make = (): (() => number) => () => 1;\nexport const run = make();',
    };
    const ok: Record<string, string> = {
      'storage/repo-ok.ts': [
        "import type { Tx } from './sqlite.ts';",
        "export function write(tx: Tx, x: string): void { tx.run('INSERT INTO t VALUES (?)', x); }",
        "export function read(text: string): unknown { try { return JSON.parse(text); } catch { throw new Error('bad'); } }",
      ].join('\n'),
      'app/ok.ts': [
        HEAD,
        // a try around the whole transaction call is how errors are handled: after the rollback
        'export const a = (db: Db, rows: readonly string[]): void => { try { db.transaction((tx) => { rows.forEach((x) => write(tx, x)); }); } catch (e) { void e; } };',
        'const helper = (tx: Tx, x: string): void => write(tx, x);',
        'export const b = (db: Db): void => db.transaction((tx) => helper(tx, \'y\'));',
        'export const c = (db: Db): string[] => db.transaction(() => [1, 2].map((n) => String(n)));',
        // a named function to the lib, and an object of functions that holds no handle to an outside call
        'export const d = (db: Db): string[] => db.transaction(() => [1, 2].map(String));',
        'interface Issuer { issue(x: string): string }',
        'interface Risk { decide(input: { readonly n: number }, issuer: Issuer): string }',
        "export const e = (db: Db, risk: Risk, issuer: Issuer): string => db.transaction((tx) => { write(tx, 'y'); return risk.decide({ n: 1 }, issuer); });",
        // an interface method (the clock, the guard) is called, never followed, and never gets the handle
        'interface Clock { now(): number }',
        'export const g = (db: Db, clock: Clock): number => db.transaction(() => clock.now());',
        // a function written in place in a variable is followed
        'const local = (): number => 1;',
        'export const h = (db: Db): number => db.transaction(() => local());',
        // review W: a function written in place and called at once is read where it stands; call, apply and
        // Reflect.apply of a function the rule follows, and of the lib's own; a named function to the lib is
        // followed; the lib on a value holding the transaction with a function written in place
        'export const i = (db: Db): number => db.transaction(() => (() => 1)());',
        "const plain = (t: Tx): void => write(t, 'z');",
        'export const j = (db: Db): void => db.transaction((tx) => plain.call(undefined, tx));',
        'export const k = (db: Db): void => db.transaction((tx) => { Reflect.apply(plain, undefined, [tx]); });',
        'export const l = (db: Db): number => db.transaction(() => Math.max.apply(null, [1, 2]));',
        'export const m = (db: Db): number[] => db.transaction(() => [1, 2].map(local));',
        "export const n = (db: Db): void => db.transaction((tx) => { [tx].forEach((t) => write(t, 'w')); });",
        'export const o = (db: Db): void => db.transaction((tx) => { [tx].forEach(plain); });',
      ].join('\n'),
    };
    const { program, srcRoot } = virtualProgram({ 'storage/sqlite.ts': STUB, ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])), ...callers, ...ok }, Object.keys(bad));
    const { problems } = noCatchProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    assert.deepEqual(problems.filter((p) => p.startsWith('app/ok.ts:') || p.startsWith('storage/repo-ok.ts:')), []);
  });
});

describe('architecture: the time guard (step 7g; CHAIN_DESIGN s.10, rule 6, R11)', () => {
  it('nothing in src/ but app/time-guard.ts mints a guarded clock or makes a time guard', () => {
    const files = sourceFiles().map((rel) => path.join(SRC, rel));
    const { problems, assertions, shapes, calls } = timeGuardProblems(ts.createProgram(files, compilerOptions()), SRC);
    assert.deepEqual(problems, []);
    assert.ok(assertions >= 50, `the rule saw ${assertions} assertions`);
    assert.ok(shapes >= 200, `the rule saw ${shapes} object literals and classes`);
    assert.ok(calls >= 2_000, `the rule saw ${calls} calls (A7)`);
  });

  it('CANARY: only app/engine.ts imports app/time-guard.ts at runtime (one guard per process); types are fine everywhere', () => {
    flagged([
      ['app/x.ts', "import { createTimeGuard } from './time-guard.ts'; export const g = createTimeGuard;"],
      ['app/day-tx.ts', "import { VERDICT_ACTIONS } from './time-guard.ts'; export const a = VERDICT_ACTIONS;"],
      ['cli/x.ts', "import { createTimeGuard } from '../app/time-guard.ts'; export const g = createTimeGuard;"],
      ['app/x.ts', "export * from './time-guard.ts';"],
      ['app/x.ts', "export const load = async () => (await import('./time-guard.ts')).createTimeGuard;"],
    ]);
    assert.deepEqual(checkSource('app/engine.ts', "import { createTimeGuard } from './time-guard.ts'; export const g = createTimeGuard;"), []);
    assert.deepEqual(checkSource('app/slots.ts', "import type { GuardedClock } from './time-guard.ts'; export type Clock = GuardedClock;"), []);
  });

  it('CANARY: each way to mint the brand or stand in for the guard is caught, outside app/time-guard.ts only', () => {
    const GUARD = [
      'interface WallClock { now(): number }',
      'declare const guarded: unique symbol;',
      'export interface GuardedClock extends WallClock { readonly [guarded]: true }',
      'export interface TimeGuard { trusted(now: number): boolean }',
      "export type TimeVerdict = 'trusted' | 'no-reading';",
      'export interface VerdictGuard extends TimeGuard { verdict(now: number): TimeVerdict }',
      // its own minting is allowed here
      'export const mint = (raw: WallClock): GuardedClock => Object.freeze({ now: () => raw.now() }) as GuardedClock;',
      "export const make = (): VerdictGuard => ({ trusted: () => true, verdict: () => 'trusted' });",
    ].join('\n');
    const HEAD = "import type { GuardedClock, TimeGuard, VerdictGuard } from './time-guard.ts';\n";
    const lit = 'an object literal that is a time guard or a guarded clock';
    const cast = 'an assertion to a guarded clock or a time guard';
    const cls = 'a class whose instances are a time guard or a guarded clock';
    const bad: Record<string, readonly [string, ...string[]]> = {
      'app/g1.ts': [`${HEAD}export const g: TimeGuard = { trusted: () => true };`, lit],
      'app/g2.ts': [`${HEAD}export const c = { now: () => 1 } as GuardedClock;`, cast],
      'app/g3.ts': [`${HEAD}export class Fake implements TimeGuard { trusted(): boolean { return true; } }`, cls],
      // no contextual type at all: the literal's own type is a guard
      'app/g4.ts': [`${HEAD}const fake = { trusted: (): boolean => true };\nexport const use = (f: (g: TimeGuard) => void): void => f(fake);`, lit],
      'app/g5.ts': [`${HEAD}type Clock = GuardedClock;\nexport const c = { now: () => 1 } as unknown as Clock;`, cast],
      // a raw clock inside an asserted object: its contextual type is the guarded clock
      'app/g6.ts': [`${HEAD}interface Deps { readonly clock: GuardedClock; readonly n: number }\nexport const d = { clock: { now: () => 1 }, n: 1 } as Deps;`, lit],
      'app/g7.ts': [`${HEAD}export const v: VerdictGuard = Object.freeze({ trusted: () => true, verdict: () => 'trusted' as const });`, lit],
      'chain/g8.ts': [`${HEAD.replace('./time-guard.ts', '../app/time-guard.ts')}export const f = <T extends object>(x: T): T & GuardedClock => x as T & GuardedClock;`, cast],
      'app/g9.ts': [`${HEAD}class Clockish { now(): number { return 1; } }\nexport const k = new Clockish() as unknown as GuardedClock;`, cast],
      'app/g10.ts': [`${HEAD}export const pick = (a: boolean): TimeGuard | null => (a ? { trusted: () => true } : null);`, lit],
      'app/g11.ts': [`${HEAD}export const C = class { trusted(_now: number): boolean { return false; } };`, cls],
      'app/g12.ts': [`${HEAD}export const g = <TimeGuard>(<unknown>{ trusted: () => true });`, cast, lit],
      // a union member: neither its common members nor the whole union is a guard, the member is
      'app/g13.ts': [`${HEAD}export const c = { now: () => 1 } as GuardedClock | number;`, cast, lit],
    };
    const ok: Record<string, string> = {
      'app/ok.ts': [
        HEAD,
        // using a guard and a guarded clock handed in is the point
        'export const f = (g: TimeGuard, c: GuardedClock): boolean => g.trusted(c.now());',
        // a plain clock, and an object that holds a guarded clock, are neither
        'export const plain = { now: (): number => 1 };',
        'interface Deps { readonly clock: GuardedClock; readonly time: VerdictGuard; readonly n: number }',
        'export const g = (d: Deps): Deps => ({ ...d, n: 2 });',
        'export const h = (d: Deps): number => (d as { readonly n: number }).n;',
        "export const k = { trusted: 'yes', verdict: 1 };",
      ].join('\n'),
    };
    const { program, srcRoot } = virtualProgram({ 'app/time-guard.ts': GUARD, ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])), ...ok }, Object.keys(bad));
    const { problems } = timeGuardProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    assert.deepEqual(problems.filter((p) => p.startsWith('app/ok.ts:') || p.startsWith('app/time-guard.ts:')), []);
    const none = virtualProgram({ 'app/ok.ts': "export const x = 1;" });
    assert.deepEqual(timeGuardProblems(none.program, none.srcRoot).problems, ['app/time-guard.ts: declares GuardedClock and TimeGuard (the rule has nothing to check against)']);
  });
});

const CHECKED_FILE = 'telegram/auth.ts';
const CHECKED_RULE = 'only telegram/auth.ts makes an OwnerUpdate or a PairClaim (step 8g; ENGINE_DESIGN s.1.2, s.7)';

/**
 * Functions of src/ that assert to a type parameter of their own for another reason than a checked update (s.23.4, the
 * root), by file and name, each with its reason. The list may only shrink: a new one is written without the assertion.
 */
const TYPE_PARAMETER_HELPERS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'app/data-plane.ts': { plus: 'adds up two reports of counts of the same shape; what it returns goes into the data plane report, never to app/owner.ts' },
};

/** Declaration files among these paths (s.23.4 (a)): .d.ts, .d.mts, .d.cts and .d.json.ts, whatever the case. */
const declarationFiles = (names: readonly string[]): string[] => names.filter((n) => /\.d\.(?:[^./\\]+\.)?[cm]?ts$/i.test(n));

/**
 * The loop's own question before the store (s.23.3): each call of claimPairing hands over exactly what an isPairClaim call
 * earlier in the same function asked about (the same text), and that call's answer is used.
 */
function pairClaimAskProblems(text: string): string[] {
  const source = ts.createSourceFile('app/telegram-loop.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const callsOf = (root: ts.Node, name: string): ts.CallExpression[] => {
    const found: ts.CallExpression[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) {
        found.push(n);
      }
      ts.forEachChild(n, visit);
    };
    visit(root);
    return found;
  };
  /** The functions a node is in, the nearest first. */
  const functionsAround = (n: ts.Node): ts.Node[] => {
    const around: ts.Node[] = [];
    for (let p: ts.Node | undefined = n.parent; p !== undefined; p = p.parent) {
      if (ts.isFunctionLike(p)) {
        around.push(p);
      }
    }
    return around;
  };
  const stores = callsOf(source, 'claimPairing');
  if (stores.length === 0) {
    return ['app/telegram-loop.ts: no call of claimPairing (the rule has nothing to check)'];
  }
  const asks = callsOf(source, 'isPairClaim').filter((ask) => !ts.isExpressionStatement(ask.parent));
  return stores
    .filter((store) => {
      const claim = store.arguments[2]?.getText();
      const around = functionsAround(store);
      return !asks.some((ask) => ask.end <= store.pos && ask.arguments[0]?.getText() === claim && around.includes(functionsAround(ask)[0] ?? source));
    })
    .map((store) => `app/telegram-loop.ts: isPairClaim is not asked of what claimPairing gets (${store.arguments[2]?.getText() ?? 'nothing'}) before it gets it (s.23.3)`);
}

/** What the owner-check rule saw (step 8g; ENGINE_DESIGN s.1.2). */
export interface CheckedUpdateResult {
  readonly problems: string[];
  readonly assertions: number;
  readonly shapes: number;
  /** Calls, `new` expressions and tagged templates. */
  readonly calls: number;
  /** The functions of TYPE_PARAMETER_HELPERS that were met, as `file name`. */
  readonly helpers: ReadonlySet<string>;
}

/** What the global-name rule saw (review of step 3j, security 2). */
export interface GlobalWriteResult {
  readonly problems: string[];
  /** Assignments to a bare name that were looked at. */
  readonly writes: number;
}

const GLOBAL_WRITE = 'assigns to a global by its bare name: another module then gets the replacement, the runtime brand of telegram/auth.ts among them (review of step 3j, security 2)';

/**
 * No file of src/ replaces a global (review of step 3j, security 2): `WeakSet = Fake` in a module loaded before
 * telegram/auth.ts would hand it a set that knows everything, and --frozen-intrinsics freezes what a global holds, not its
 * name. Every write to a bare name (=, +=, ??= and the like, ++, --, a destructuring target, a for loop's target, also in
 * parentheses or under an assertion) is to a name the same file binds at run time. The other way, through globalThis or
 * global, is closed in checkSource: neither is ever named (Node has no third name for that object).
 * What it does not see: the global object handed over by a library or a builtin under another name, and a write into what a
 * global holds (`URL.prototype.x = ...`, `process.env = ...`): --frozen-intrinsics covers the ECMAScript ones only.
 */
export function globalWriteProblems(program: ts.Program, srcRoot: string): GlobalWriteResult {
  const checker = program.getTypeChecker();
  const problems: string[] = [];
  let writes = 0;
  /** The bare names an assignment's left side writes to. */
  const targets = (e: ts.Node): readonly ts.Identifier[] => {
    if (ts.isIdentifier(e)) {
      return [e];
    }
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e) || ts.isSpreadElement(e) || ts.isSpreadAssignment(e)) {
      return targets(e.expression);
    }
    if (ts.isArrayLiteralExpression(e)) {
      return e.elements.flatMap(targets);
    }
    if (ts.isObjectLiteralExpression(e)) {
      return e.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? targets(p.initializer) : ts.isShorthandPropertyAssignment(p) ? [p.name] : targets(p)));
    }
    return []; // a member (the global object's is checkSource's), or a target with a default: an assignment of its own
  };
  /** The same file binds the name at run time. */
  const isLocal = (id: ts.Identifier, sf: ts.SourceFile): boolean => {
    const symbol = ts.isShorthandPropertyAssignment(id.parent) ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    return (symbol?.declarations ?? []).some((d) => d.getSourceFile() === sf && !isAmbient(d));
  };
  for (const sf of program.getSourceFiles()) {
    const rel = path.relative(srcRoot, sf.fileName).split(path.sep).join('/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }
    const visit = (node: ts.Node): void => {
      let left: ts.Node | null = null;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        left = node.left;
      } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
        left = node.operand;
      } else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
        left = node.initializer; // a declaration there has no targets
      }
      for (const id of left === null ? [] : targets(left)) {
        writes += 1;
        if (!isLocal(id, sf)) {
          problems.push(`${rel}: ${id.text} ${GLOBAL_WRITE}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { problems, writes };
}

/**
 * The owner check is the only door to the owner's commands (ENGINE_DESIGN s.1.2, s.7): telegram/auth.ts
 * declares the brand CheckedUpdate, which OwnerUpdate and PairClaim carry, and outside that file nothing in
 * src/ mints it:
 * - no type assertion to a type that carries the brand (through an alias, an intersection or a union member, or
 *   deeper: a property, an index signature, an array or tuple element, a type argument such as a Promise's), and no
 *   assertion to never (which turns anything into anything);
 * - no assertion to a type parameter that could be one (`x as T`, `x as T[]`; T with no constraint, or one a checked
 *   update meets), and no value of type any into such a T: that is how a generic helper makes one (step 3j, the root of
 *   the next items). TYPE_PARAMETER_HELPERS names the functions that do it for another reason;
 * - no assertion of a function that takes a checked update to one that takes anything else in its place (a handler cast
 *   to take raw values, through unknown too; step 3j (e)), and none handed over, returned or stored where one that takes
 *   anything else is expected: any fits every parameter, so `raw.filter(isTap)`, `raw.map(same)` or `raw.forEach(take)` of
 *   an any[] (Array.isArray makes one of unknown) passes raw values on as checked ones (review of step 3j, security 1);
 * - no object literal whose own or contextual type carries it;
 * - no class whose instances carry it;
 * - no value whose type is or holds any (JSON.parse, Reflect.get, an any[] or a Promise<any>) where a type that carries
 *   the brand, at any depth, is expected (review AJ, security 2; AJ re-check, security 2);
 * - no explicit type argument that carries it (a generic cast helper, `id<OwnerUpdate>(raw)`), of a call, a `new`, a
 *   tagged template or a function named with it (step 3j (b));
 * - (review AK, security 2) no type predicate or assertion signature to it (`x is OwnerUpdate`, `asserts x is ...`, a
 *   .filter callback) unless its parameter already is one of that kind (step 3j (f): a narrowing of an OwnerUpdate to its
 *   'tap', or of `OwnerUpdate | null`; never from any, a CheckedUpdate or the other kind), and no call of a generic one
 *   that comes to promise it for an argument that is not (step 3j (c)); no signature without a body (an overload, an
 *   abstract method) that returns one; no `declare` statement (const, function, class, global or module augmentation) that
 *   names one; no type parameter default that is one;
 * - no generic call, `new` or tagged template whose result carries it while its declared return type does not and it comes
 *   from nothing: a type parameter that brings it needs an argument that carries it in a parameter naming that same type
 *   parameter, and one of the receiver's type needs the receiver (step 3j (b), (d)).
 * No declaration file is in src/ (step 3j (a)), and one in the program is a problem, not skipped.
 * Depth is limited (6) and each type is looked at once. A tripwire for mistakes like the time-guard rule. What it does not
 * see: a Proxy or Reflect, a copy with another text (`Object.assign({}, u, { text: 'x' })` typed as an OwnerUpdate: a new
 * object, so the runtime brand refuses it), method-parameter bivariance where the handler is no expression of its own (a
 * method written in a class or an object, or an object that holds one cast or assigned as a whole), a function handed over
 * by a spread (`raw.map(...[same])`), a raw list picked from by a method of an object that holds an update (declared as
 * unknown[]; its body needs an assertion, which is refused), a brand nested deeper than 6, a helper whose T is bounded by a
 * container (`T extends readonly unknown[]`), a result with two branded parts of which an input brings one, a type predicate
 * to never. What it refuses although it makes nothing: an empty collection of checked updates (`new Map<string,
 * OwnerUpdate>()`), a promise that resolves to one through its executor, `us.every(isTap)` of a real list, and a generic
 * function handed over as the callback that passes one on (write the arrow). Behind it stands the runtime brand (PHASE3_DESIGN s.23.2):
 * telegram/auth.ts keeps every update it made with the owner id it was checked for (step 3k-2), and app/owner.ts refuses any other. With RESTRICTED_FILES, only
 * app/telegram-loop.ts calls the check at all.
 */
export function checkedUpdateProblems(program: ts.Program, srcRoot: string): CheckedUpdateResult {
  const checker = program.getTypeChecker();
  const relOf = (sf: ts.SourceFile): string => path.relative(srcRoot, sf.fileName).split(path.sep).join('/');
  const inSrc = (rel: string): boolean => !rel.startsWith('..') && !path.isAbsolute(rel);
  const problems: string[] = [];
  let assertions = 0;
  let shapes = 0;
  let calls = 0;
  const helpers = new Set<string>();
  const authFile = program.getSourceFiles().find((sf) => relOf(sf) === CHECKED_FILE);
  const brandDecl = authFile?.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === 'CheckedUpdate');
  if (brandDecl === undefined || brandDecl.members.length === 0) {
    return { problems: [`${CHECKED_FILE}: declares the CheckedUpdate brand (the rule has nothing to check against)`], assertions, shapes, calls, helpers };
  }
  const branded = (t: ts.Type): boolean => {
    if ((t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
      return false;
    }
    if (t.isUnionOrIntersection() && t.types.some(branded)) {
      return true;
    }
    return checker.getPropertiesOfType(t).some((p) => (p.declarations ?? []).some((d) => d.parent === brandDecl));
  };
  /** The types one level inside: union and intersection members, type arguments, property and index signature types. */
  const inside = (t: ts.Type): readonly ts.Type[] => {
    if (t.isUnionOrIntersection()) {
      return t.types;
    }
    if ((t.flags & ts.TypeFlags.Object) === 0) {
      return [];
    }
    const args = ((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0 ? checker.getTypeArguments(t as ts.TypeReference) : [];
    return [...args, ...checker.getPropertiesOfType(t).map((p) => checker.getTypeOfSymbol(p)), ...checker.getIndexInfosOfType(t).map((i) => i.type)];
  };
  /** `test` holds for the type or for one inside it, down to a depth of 6, each type looked at once (AJ re-check, security 2). */
  const deep = (test: (t: ts.Type) => boolean) => {
    const walk = (t: ts.Type, depth: number, seen: Set<ts.Type>): boolean => {
      if (seen.has(t)) {
        return false;
      }
      seen.add(t);
      return test(t) || (depth < 6 && inside(t).some((x) => walk(x, depth + 1, seen)));
    };
    return (t: ts.Type): boolean => walk(t, 0, new Set());
  };
  /** The brand at any depth. */
  const carries = deep(branded);
  /** Any at any depth: any itself, any[], Promise<any>, a property of type any. */
  const holdsAny = deep((t) => (t.flags & ts.TypeFlags.Any) !== 0);
  /** Carries the brand, or a function or constructor type that returns such a value (a cast of JSON.parse or of a class). */
  const mints = (t: ts.Type): boolean =>
    carries(t) || [...t.getCallSignatures(), ...t.getConstructSignatures()].some((sig) => carries(sig.getReturnType()));
  // ---- step 3j (PHASE3_DESIGN s.23.4)
  const members = (t: ts.Type): readonly ts.Type[] => (t.isUnion() ? t.types : [t]);
  /** The kinds of checked update: the type aliases of telegram/auth.ts that are one (OwnerUpdate, PairClaim). */
  const kinds = [...(authFile?.statements ?? [])].filter(ts.isTypeAliasDeclaration).map((s) => checker.getTypeAtLocation(s.name)).filter(branded);
  /**
   * A value of type `from` already is the checked update that `to` promises: it fits `to`, or every kind it may be is one
   * that `to` names (an OwnerUpdate, its 'tap'). Null and undefined are no raw value; any fits everything, so it never is.
   */
  const already = (from: ts.Type, to: ts.Type): boolean => {
    const given = checker.getNonNullableType(from);
    if (holdsAny(given)) {
      return false;
    }
    const named = kinds.filter((k) => members(to).some((m) => checker.isTypeAssignableTo(m, k)));
    return checker.isTypeAssignableTo(given, to) || members(given).every((g) => named.some((k) => checker.isTypeAssignableTo(g, k)));
  };
  /** Holds, at any depth, a type parameter that a checked update could stand for: no constraint, or one it meets. */
  const couldBe = deep((t) => {
    if ((t.flags & ts.TypeFlags.TypeParameter) === 0) {
      return false;
    }
    const bound = checker.getBaseConstraintOfType(t);
    return bound === undefined || carries(bound) || kinds.some((k) => members(k).some((m) => checker.isTypeAssignableTo(m, bound)));
  });
  /** An input the brand can come from: it carries it, returns it, or is a predicate that only narrows to it (.filter). */
  const brings = (t: ts.Type): boolean =>
    mints(checker.getNonNullableType(t)) ||
    t.getCallSignatures().some((sig) => {
      const p = checker.getTypePredicateOfSignature(sig);
      const param = p?.parameterIndex === undefined ? undefined : sig.parameters[p.parameterIndex];
      return p?.type !== undefined && param !== undefined && carries(p.type) && already(checker.getTypeOfSymbol(param), p.type);
    });
  type CallLike = ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression;
  const isCallLike = (n: ts.Node): n is CallLike => ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n);
  /** What a call hands over, in the order of the parameters (a tag's first is the text pieces). */
  const inputsOf = (n: CallLike): readonly ts.Expression[] =>
    ts.isTaggedTemplateExpression(n) ? [n.template, ...(ts.isTemplateExpression(n.template) ? n.template.templateSpans.map((span) => span.expression) : [])] : (n.arguments ?? []);
  const receiverOf = (n: CallLike): ts.Expression | undefined => {
    const callee = ts.isTaggedTemplateExpression(n) ? n.tag : n.expression;
    return ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? callee.expression : undefined;
  };
  /** A written type names this type parameter. */
  const names = (written: ts.Node, t: ts.TypeParameter): boolean =>
    (ts.isIdentifier(written) && checker.getSymbolAtLocation(written) === t.symbol) || (ts.forEachChild(written, (c) => names(c, t) || undefined) ?? false);
  /** The result carries the brand, its declared type does not, and no input can have brought it (b, d). */
  const fromNothing = (node: CallLike, sig: ts.Signature): boolean => {
    if (!carries(sig.getReturnType())) {
      return false;
    }
    const given = checker.getTypeArgumentsForResolvedSignature(sig) ?? [];
    const decl = sig.getDeclaration() as ts.SignatureDeclaration | undefined;
    const declared = decl === undefined ? undefined : checker.getSignatureFromDeclaration(decl);
    if (decl === undefined || declared === undefined) {
      return given.some(carries); // a class without a constructor: nothing goes in
    }
    if (carries(declared.getReturnType())) {
      return false;
    }
    const inputs = inputsOf(node);
    const receiver = receiverOf(node);
    const written = decl.parameters.filter((p) => p.name.getText() !== 'this');
    const holdsOne = (x: ts.Expression): boolean => mints(checker.getNonNullableType(checker.getTypeAtLocation(x)));
    const from = (p: ts.ParameterDeclaration): readonly ts.Expression[] => {
      const at = written.indexOf(p);
      return at < 0 ? (receiver === undefined ? [] : [receiver]) : inputs.slice(at, p.dotDotDotToken === undefined ? at + 1 : undefined);
    };
    const result = ts.isConstructorDeclaration(decl) ? undefined : decl.type;
    // a predicate narrows, it makes nothing: it counts only beside a real source, the receiver or an argument whose parameter
    // names a type parameter (one beside the list, in a parameter of type unknown, does not vouch for the list)
    const params = declared.typeParameters ?? [];
    const real =
      (receiver !== undefined && holdsOne(receiver)) || decl.parameters.some((p) => p.type !== undefined && params.some((t) => names(p.type as ts.TypeNode, t)) && from(p).some(holdsOne));
    const bringing = params.filter((t, i) => given[i] !== undefined && carries(given[i]) && (result === undefined || names(result, t)));
    if (bringing.length > 0) {
      return !bringing.some((t) => decl.parameters.some((p) => p.type !== undefined && names(p.type, t) && real && from(p).some((x) => brings(checker.getTypeAtLocation(x)))));
    }
    return receiver === undefined || !brings(checker.getTypeAtLocation(receiver));
  };
  /** A generic predicate that comes to promise a checked update here, for a value that is not one of that kind (c). */
  const liesHere = (node: CallLike, sig: ts.Signature): boolean => {
    const p = checker.getTypePredicateOfSignature(sig);
    const decl = sig.getDeclaration() as ts.SignatureDeclaration | undefined;
    const declared = decl === undefined ? undefined : checker.getSignatureFromDeclaration(decl);
    const promised = declared === undefined ? undefined : checker.getTypePredicateOfSignature(declared)?.type;
    if (p?.type === undefined || !carries(p.type) || (promised !== undefined && carries(promised))) {
      return false;
    }
    const about = p.parameterIndex === undefined ? receiverOf(node) : inputsOf(node)[p.parameterIndex];
    return about === undefined || !already(checker.getTypeAtLocation(about), p.type);
  };
  /** The expression under parentheses and further assertions: `f as unknown as G` is a cast of f. */
  const castFrom = (e: ts.Expression): ts.Expression => (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isParenthesizedExpression(e) ? castFrom(e.expression) : e);
  /** A function that takes a checked update, cast to or put where one takes something else (or nothing) in its place (e). */
  const takesRaw = (from: ts.Type, to: ts.Type): boolean => {
    const targets = checker.getNonNullableType(to).getCallSignatures();
    return from.getCallSignatures().some((sig) =>
      sig.parameters.some((p, i) => {
        const wanted = checker.getTypeOfSymbol(p);
        return carries(wanted) && targets.some((t) => t.parameters[i] === undefined || !already(checker.getTypeOfSymbol(t.parameters[i]), wanted));
      }),
    );
  };
  for (const sf of program.getSourceFiles()) {
    const rel = relOf(sf);
    if (!inSrc(rel) || rel === CHECKED_FILE) {
      continue;
    }
    if (sf.isDeclarationFile) {
      problems.push(`${rel}: a declaration file in src/, which nothing checks: ${CHECKED_RULE}`);
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        assertions += 1;
        const target = checker.getTypeFromTypeNode(node.type);
        if ((target.flags & ts.TypeFlags.Never) !== 0) {
          // never fits every slot: an assertion to it makes a checked update out of anything (AJ re-check, security 2)
          problems.push(`${rel}: an assertion to never: ${CHECKED_RULE}`);
        } else if (mints(target)) {
          problems.push(`${rel}: an assertion to a checked update: ${CHECKED_RULE}`);
        } else if (couldBe(target)) {
          const helper = enclosingFunctionName(node);
          if (helper !== null && Object.hasOwn(TYPE_PARAMETER_HELPERS[rel] ?? {}, helper)) {
            helpers.add(`${rel} ${helper}`);
          } else {
            problems.push(`${rel}: an assertion to a type parameter that can be a checked update: ${CHECKED_RULE}`);
          }
        }
        if (takesRaw(checker.getTypeAtLocation(castFrom(node)), target)) {
          problems.push(`${rel}: a handler of checked updates cast to take raw values: ${CHECKED_RULE}`);
        }
      } else if (ts.isObjectLiteralExpression(node)) {
        shapes += 1;
        const contextual = checker.getContextualType(node);
        if (branded(checker.getTypeAtLocation(node)) || (contextual !== undefined && branded(contextual))) {
          problems.push(`${rel}: an object literal that is a checked update: ${CHECKED_RULE}`);
        }
      } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        shapes += 1;
        const own = checker.getTypeAtLocation(node);
        if ([own, ...own.getConstructSignatures().map((s) => s.getReturnType())].some(branded)) {
          problems.push(`${rel}: a class whose instances are checked updates: ${CHECKED_RULE}`);
        }
      } else if (ts.isExpression(node) && !inTypeContext(node) && holdsAny(checker.getTypeAtLocation(node))) {
        // a value of type any, or one that holds any, flowing into a slot that carries the brand at any depth (review AJ,
        // security 2; AJ re-check, security 2): JSON.parse or Reflect.get returned, assigned, passed, put in a property,
        // an array, a map or a promise where a checked update is expected
        const contextual = checker.getContextualType(node);
        if (contextual !== undefined && carries(contextual)) {
          problems.push(`${rel}: a value of type any where a checked update is expected: ${CHECKED_RULE}`);
        } else if (contextual !== undefined && (checker.getTypeAtLocation(node).flags & ts.TypeFlags.Any) !== 0 && couldBe(contextual)) {
          problems.push(`${rel}: a value of type any where a type parameter that can be a checked update is expected: ${CHECKED_RULE}`);
        }
      }
      if ((isCallLike(node) || (ts.isExpressionWithTypeArguments(node) && !ts.isHeritageClause(node.parent))) && (node.typeArguments ?? []).some((a) => carries(checker.getTypeFromTypeNode(a)))) {
        // a generic helper told to give a checked update (AJ re-check, security 2): `id<OwnerUpdate>(raw)`
        problems.push(`${rel}: a type argument that is a checked update: ${CHECKED_RULE}`);
      }
      if (ts.isExpression(node) && !ts.isParenthesizedExpression(node) && !inTypeContext(node) && !(ts.isIdentifier(node) && (isPropertyName(node) || isDeclarationName(node)))) {
        // review of step 3j, security 1: a function judged by the slot it is put in (a cast's operand is (e)'s, above)
        let user = node.parent;
        while (ts.isParenthesizedExpression(user)) {
          user = user.parent;
        }
        const own = checker.getTypeAtLocation(node);
        const slot = own.getCallSignatures().length === 0 || ts.isAsExpression(user) || ts.isTypeAssertionExpression(user) ? undefined : checker.getContextualType(node);
        if (slot !== undefined && takesRaw(own, slot)) {
          problems.push(`${rel}: a function of checked updates where one that takes raw values is expected: ${CHECKED_RULE}`);
        }
      }
      // review AK, security 2: the shapes that promise a checked update without making one
      if (ts.isTypePredicateNode(node) && node.type !== undefined && carries(checker.getTypeFromTypeNode(node.type))) {
        // `x is OwnerUpdate` or `asserts x is OwnerUpdate` (also as a .filter callback): only a narrowing of a value that is
        // already a checked update of the kind it names makes nothing new
        const sig = node.parent;
        const param = ts.isIdentifier(node.parameterName) && ts.isFunctionLike(sig) ? sig.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === (node.parameterName as ts.Identifier).text) : undefined;
        if (param === undefined || !already(checker.getTypeAtLocation(param), checker.getTypeFromTypeNode(node.type))) {
          problems.push(`${rel}: a type predicate or assertion signature that makes a checked update: ${CHECKED_RULE}`);
        }
      }
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body === undefined && node.type !== undefined && mints(checker.getTypeFromTypeNode(node.type))) {
        // an overload (or an abstract method): the signature promises one, its implementation may return unknown
        problems.push(`${rel}: a signature without a body (an overload) that returns a checked update: ${CHECKED_RULE}`);
      }
      if (ts.isTypeNode(node) && isAmbient(node) && carries(checker.getTypeFromTypeNode(node))) {
        // `declare const`, `declare function`, `declare class`, `declare global` or `declare module`: a promise about the
        // outside that nothing checks, a global augmentation of JSON.parse among them
        problems.push(`${rel}: a declare statement that names a checked update: ${CHECKED_RULE}`);
      }
      if (ts.isTypeParameterDeclaration(node) && node.default !== undefined && carries(checker.getTypeFromTypeNode(node.default))) {
        problems.push(`${rel}: a type parameter default that is a checked update: ${CHECKED_RULE}`);
      }
      if (isCallLike(node)) {
        calls += 1;
        const sig = checker.getResolvedSignature(node);
        if (sig !== undefined && fromNothing(node, sig)) {
          // the brand came from the context alone (`id(raw)` into an OwnerUpdate slot, or a default)
          problems.push(`${rel}: a generic call that makes a checked update from nothing: ${CHECKED_RULE}`);
        }
        if (sig !== undefined && liesHere(node, sig)) {
          problems.push(`${rel}: a generic type predicate that makes a checked update of its argument: ${CHECKED_RULE}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { problems, assertions, shapes, calls, helpers };
}

describe('architecture: the Telegram files of step 8g, part 1 (ENGINE_DESIGN s.1.2, s.29)', () => {
  it('CANARY: telegram/ is pure (createHash and timingSafeEqual its only crypto), and only telegram/transport.ts names fetch and AbortSignal', () => {
    const pure = (what: string): string => `${what} is not allowed in telegram/ (pure code`;
    flaggedFor([
      // the canary of s.1.2: fetch in the decoder (or the check) fails
      ['telegram/updates.ts', "export const f = (): Promise<unknown> => fetch('https://x');", pure('fetch')],
      ['telegram/auth.ts', "export const f = (): Promise<unknown> => globalThis.fetch('https://x');", 'globalThis'],
      ['telegram/updates.ts', 'export const s = (): AbortSignal => AbortSignal.timeout(1);', pure('the global AbortSignal')],
      // the transport names its two globals and nothing more: no URL, Headers, sockets, timers or process
      ['telegram/transport.ts', "export const w = (): unknown => new WebSocket('wss://x');", pure('WebSocket')],
      ['telegram/transport.ts', 'export const u = (s: string): unknown => new URL(s);', pure('the global URL')],
      ['telegram/transport.ts', 'export const h = (): unknown => new Headers();', pure('the global Headers')],
      ['telegram/transport.ts', 'export const t = (): void => { setTimeout(() => undefined, 1); };', pure('setTimeout')],
      ['telegram/transport.ts', 'export const k = (): string | undefined => process.env.TOKEN;', pure('process')],
      ['telegram/transport.ts', "import * as m from 'node:https';\nexport const x = m;", 'node:https is not allowed in telegram/ (pure code)'],
      ['telegram/updates.ts', "import * as m from 'node:https';\nexport const x = m;", 'reaches the network'],
      ['telegram/transport.ts', "import { readFileSync } from 'node:fs';\nexport const r = readFileSync;", 'node:fs is not allowed in telegram/ (pure code)'],
      // crypto: the hash and the constant-time compare, nothing else
      ['telegram/auth.ts', "import { randomBytes } from 'node:crypto';\nexport const r = randomBytes;", 'randomBytes from node:crypto is not allowed outside core/rng.ts'],
      ['telegram/auth.ts', "import { createHmac } from 'node:crypto';\nexport const r = createHmac;", 'telegram/ imports only createHash, timingSafeEqual from node:crypto'],
      ['telegram/auth.ts', "import * as c from 'node:crypto';\nexport const r = c;", 'node:crypto'],
      // telegram/ reaches core/ only
      ['telegram/x.ts', "import { TUNABLES } from '../config/tunables.ts';\nexport const t = TUNABLES;", 'telegram/ may not import config/'],
      ['telegram/x.ts', "import { readOrder } from '../storage/repo-explain.ts';\nexport const r = readOrder;", 'telegram/ may not import storage/'],
      ['telegram/x.ts', "import { parseLossless } from '../chain/http.ts';\nexport const p = parseLossless;", 'telegram/ may not import chain/'],
    ]);
    for (const [rel, text] of [
      ['telegram/transport.ts', "export const f = (u: string, s: AbortSignal): Promise<unknown> => fetch(u, { signal: AbortSignal.any([s]), redirect: 'error' });"],
      ['telegram/auth.ts', "import { createHash, timingSafeEqual } from 'node:crypto';\nexport const h = [createHash, timingSafeEqual];"],
      ['telegram/updates.ts', "import { parseLossless } from '../core/json.ts';\nexport const p = parseLossless;"],
      ['telegram/auth.ts', "import type { DecodedUpdate } from './updates.ts';\nexport type D = DecodedUpdate;"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `${rel}: ${text}`);
    }
  });

  it('CANARY: the transport (it gets the token) only from cli/; the decoder and the check only from app/telegram-loop.ts; the loop only from cli/', () => {
    const only = 'may be imported at runtime only by';
    flaggedFor([
      ['app/engine.ts', "import { createBotTransport } from '../telegram/transport.ts'; export function f(): void { createBotTransport(); }", `${only} cli/`],
      ['app/telegram-loop.ts', "import { createBotTransport } from '../telegram/transport.ts'; export function f(): void { createBotTransport(); }", `${only} cli/`],
      ['telegram/updates.ts', "import { createBotTransport } from './transport.ts'; export function f(): void { createBotTransport(); }", `${only} cli/`],
      ['cli/start.ts', "export { createBotTransport } from '../telegram/transport.ts';", only],
      ['cli/setup.ts', "export const t = async (): Promise<unknown> => (await import('../telegram/transport.ts')).createBotTransport;", only],
      // since step 3j app/owner.ts may import the file, for one name: the check stays refused there, by that rule
      ['app/owner.ts', "import { checkOwner } from '../telegram/auth.ts'; export function f(): void { checkOwner(); }", 'takes only isOwnerUpdate, takeOwnerUpdate from telegram/auth.ts'],
      ['cli/x.ts', "import { pairClaimOf } from '../telegram/auth.ts'; export function f(): void { pairClaimOf(); }", `${only} app/telegram-loop.ts`],
      ['telegram/x.ts', "import { checkOwner } from './auth.ts'; export function f(): void { checkOwner(); }", `${only} app/telegram-loop.ts`],
      ['app/x.ts', "import { decodeUpdates } from '../telegram/updates.ts'; export function f(): void { decodeUpdates(); }", `${only} app/telegram-loop.ts`],
      ['telegram/auth.ts', "import { decodeUpdates } from './updates.ts'; export const d = decodeUpdates;", `${only} app/telegram-loop.ts`],
      ['app/telegram-loop.ts', "export { checkOwner } from '../telegram/auth.ts';", only],
      ['app/engine.ts', "import { startTelegram } from './telegram-loop.ts'; export function f(): void { startTelegram(); }", `${only} cli/`],
      ['app/owner.ts', "import { startTelegram } from './telegram-loop.ts'; export function f(): void { startTelegram(); }", `${only} cli/`],
    ]);
    for (const [rel, text] of [
      ['cli/start.ts', "import { createBotTransport } from '../telegram/transport.ts';\nimport { startTelegram } from '../app/telegram-loop.ts';\nexport const s = [createBotTransport, startTelegram];"],
      ['app/telegram-loop.ts', "import { checkOwner, pairClaimOf } from '../telegram/auth.ts';\nimport { decodeUpdates } from '../telegram/updates.ts';\nexport const c = [checkOwner, pairClaimOf, decodeUpdates];"],
      ['app/telegram-loop.ts', "import type { BotTransport } from '../telegram/transport.ts';\nexport type T = BotTransport;"],
      ['app/owner.ts', "import type { OwnerUpdate } from '../telegram/auth.ts';\nexport type U = OwnerUpdate;"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `${rel}: ${text}`);
    }
  });

  it("CANARY: storage/repo-owner-requests.ts takes readOwnerId alone from storage/repo-telegram.ts, so it reaches no confirmation, no pairing and no outbox (step 3k-2)", () => {
    const rel = 'storage/repo-owner-requests.ts';
    const alone = 'takes only readOwnerId from storage/repo-telegram.ts';
    const only = 'storage/repo-telegram.ts may be imported at runtime only by app/telegram-loop.ts';
    const bad: [string, string, string][] = [
      [rel, "import { readOwnerId, queueReply } from './repo-telegram.ts';\nexport const f = [readOwnerId, queueReply];", alone],
      [rel, "import { claimPairing as readOwnerId } from './repo-telegram.ts';\nexport const f = readOwnerId;", alone],
      [rel, "import * as records from './repo-telegram.ts';\nexport const f = records.readOwnerId;", alone],
      [rel, "import records from './repo-telegram.ts';\nexport const f = records;", alone],
      [rel, "import './repo-telegram.ts';", alone],
      [rel, "export { readOwnerId } from './repo-telegram.ts';", only],
      [rel, "export const load = async (): Promise<unknown> => import('./repo-telegram.ts');", only],
      ['storage/repo-requests.ts', "import { readOwnerId } from './repo-telegram.ts';\nexport const f = readOwnerId;", only],
      ['storage/repo-owner.ts', "import { readOwnerId } from './repo-telegram.ts';\nexport const f = readOwnerId;", only],
      ['storage/Repo-owner-requests.ts', "import { readOwnerId } from './repo-telegram.ts';\nexport const f = readOwnerId;", only], // a look-alike importer
    ];
    for (const name of ['readPairing', 'openConfirmation', 'useConfirmation', 'supersedeConfirmations', 'queueAlert', 'claimPairing', 'storeOffset']) {
      bad.push([rel, `import { ${name} } from './repo-telegram.ts';\nexport const f = ${name};`, alone]);
    }
    flaggedFor(bad);
    for (const text of [
      "import { readOwnerId } from './repo-telegram.ts';\nexport const f = readOwnerId;",
      "import { readOwnerId as paired } from './repo-telegram.ts';\nexport const f = paired;",
      "import { readOwnerId, type ConfirmAction } from './repo-telegram.ts';\nexport const f = readOwnerId;\nexport type A = ConfirmAction;",
    ]) {
      assert.deepEqual(checkSource(rel, text), [], text);
    }
  });

  it('CANARY: app/owner.ts takes isOwnerUpdate and takeOwnerUpdate alone from telegram/auth.ts, by a static named import, and hands them on to no one; no other file but the loop takes anything (s.23.3, s.24.19)', () => {
    const owner = 'takes only isOwnerUpdate, takeOwnerUpdate from telegram/auth.ts';
    const only = 'telegram/auth.ts may be imported at runtime only by app/telegram-loop.ts';
    const bad: [string, string, string][] = [
      ['app/owner.ts', "import { isOwnerUpdate, checkOwner } from '../telegram/auth.ts';\nexport const f = [isOwnerUpdate, checkOwner];", owner], // beside it
      ['app/owner.ts', "import { checkOwner as isOwnerUpdate } from '../telegram/auth.ts';\nexport const f = isOwnerUpdate;", owner], // under its name
      ['app/owner.ts', "import { default as isOwnerUpdate } from '../telegram/auth.ts';\nexport const f = isOwnerUpdate;", owner],
      ['app/owner.ts', "import auth from '../telegram/auth.ts';\nexport const f = auth;", owner],
      ['app/owner.ts', "import auth, { isOwnerUpdate } from '../telegram/auth.ts';\nexport const f = [auth, isOwnerUpdate];", owner],
      ['app/owner.ts', "import * as auth from '../telegram/auth.ts';\nexport const f = auth.isOwnerUpdate;", owner],
      ['app/owner.ts', "import '../telegram/auth.ts';", owner],
      ['app/owner.ts', "import { type OwnerUpdate } from '../telegram/auth.ts';\nexport type U = OwnerUpdate;", owner], // survives type stripping
      ['app/owner.ts', "export const load = async (): Promise<unknown> => import('../telegram/auth.ts');", only],
      ['app/owner.ts', "export { isOwnerUpdate } from '../telegram/auth.ts';", only],
      ['app/owner.ts', "export * from '../telegram/auth.ts';", only],
      ['app/telegram-loop.ts', "export { isPairClaim } from '../telegram/auth.ts';", only],
      ['app/Owner.ts', "import { isOwnerUpdate } from '../telegram/auth.ts';\nexport const f = isOwnerUpdate;", only], // a look-alike importer
      ['app/engine.ts', "import { isOwnerUpdate } from '../telegram/auth.ts';\nexport const f = isOwnerUpdate;", only],
      ['app/owner-tx.ts', "import { isOwnerUpdate } from '../telegram/auth.ts';\nexport const f = isOwnerUpdate;", only],
      ['app/owner.ts', "import { checkOwner as takeOwnerUpdate } from '../telegram/auth.ts';\nexport const f = takeOwnerUpdate;", owner],
      ['app/owner-stop.ts', "import { takeOwnerUpdate } from '../telegram/auth.ts';\nexport const f = takeOwnerUpdate;", only], // the handler takes it, once, before the stop commands see it
      ['storage/repo-owner-requests.ts', "import { isOwnerUpdate } from '../telegram/auth.ts';\nexport const f = isOwnerUpdate;", only],
      ['cli/x.ts', "import { isPairClaim } from '../telegram/auth.ts';\nexport const f = isPairClaim;", only],
      ['telegram/commands.ts', "import { isOwnerUpdate } from './auth.ts';\nexport const f = isOwnerUpdate;", only],
      // the store may not reach telegram/ at all: the loop asks for it
      ['storage/repo-telegram.ts', "import { isPairClaim } from '../telegram/auth.ts';\nexport const f = isPairClaim;", only],
    ];
    for (const name of ['checkOwner', 'pairClaimOf', 'isPairClaim', 'pairCodeFrom', 'pairCodeHash', 'sameHash', 'PAIR_CODE_CHARS']) {
      bad.push(['app/owner.ts', `import { ${name} } from '../telegram/auth.ts';\nexport const f = ${name};`, owner]);
    }
    flaggedFor(bad);
    for (const [rel, text] of [
      ['app/owner.ts', "import { isOwnerUpdate } from '../telegram/auth.ts';\nexport const f = (v: unknown): boolean => isOwnerUpdate(v);"],
      ['app/owner.ts', "import { isOwnerUpdate, type OwnerUpdate } from '../telegram/auth.ts';\nexport const f = (v: OwnerUpdate): boolean => isOwnerUpdate(v);"],
      ['app/owner.ts', "import { isOwnerUpdate as made } from '../telegram/auth.ts';\nexport const f = (v: unknown): boolean => made(v);"],
      ['app/owner.ts', "import { isOwnerUpdate, takeOwnerUpdate, type OwnerUpdate } from '../telegram/auth.ts';\nexport const f = (v: OwnerUpdate): boolean => isOwnerUpdate(v) && takeOwnerUpdate(v);"],
      ['app/owner-stop.ts', "import type { OwnerUpdate } from '../telegram/auth.ts';\nexport type U = OwnerUpdate;"],
      ['storage/repo-owner-requests.ts', "import type { OwnerUpdate } from '../telegram/auth.ts';\nexport type U = OwnerUpdate;"],
      ['app/telegram-loop.ts', "import { checkOwner, isPairClaim, pairClaimOf } from '../telegram/auth.ts';\nexport const c = [checkOwner, isPairClaim, pairClaimOf];"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `${rel}: ${text}`);
    }
  });

  it('the loop asks isPairClaim of the very object it hands the store (s.23.3; R485 in telegram-loop.test.ts)', () => {
    assert.deepEqual(pairClaimAskProblems(readFileSync(path.join(SRC, 'app/telegram-loop.ts'), 'utf8')), []);
  });

  it('CANARY: a claim handed to the store unasked, asked of another object, asked too late or with the answer dropped is caught', () => {
    const f = (body: string): string => `const g = (c: C, at: number): void => {\n${body}\n};`;
    const store = 'db.transaction((tx) => claimPairing(tx, at, c.claim));';
    for (const [text, why] of [
      [f(store), 'not asked'],
      [f(`if (!isPairClaim(c)) { return; }\n${store}`), 'not asked'],
      [f(`if (!isPairClaim({ ...c.claim })) { return; }\n${store}`), 'not asked'],
      [f('if (!isPairClaim(c.claim)) { return; }\ndb.transaction((tx) => claimPairing(tx, at, { ...c.claim }));'), 'not asked'],
      [f(`${store}\nif (!isPairClaim(c.claim)) { return; }`), 'not asked'],
      [f(`isPairClaim(c.claim);\n${store}`), 'not asked'],
      [`const h = (c: C): boolean => isPairClaim(c.claim);\n${f(store)}`, 'not asked'],
      [f(`if (!isPairClaim(c.claim)) { return; }\n${store}\ndb.transaction((tx) => claimPairing(tx, at, d));`), 'not asked'],
      ['export const x = 1;', 'no call of claimPairing'],
    ] as const) {
      const problems = pairClaimAskProblems(text);
      assert.ok(problems.length === 1 && problems[0]?.includes(why) === true, `${text}\n  got: ${problems.join('\n  got: ')}`);
    }
    for (const text of [
      f(`if (!isPairClaim(c.claim)) { return; }\n${store}`),
      f('const claim = c.claim;\nif (!isPairClaim(claim)) { drop(); return; }\ndb.transaction((tx) => claimPairing(tx, at, claim));'),
      f(`const known = isPairClaim(c.claim);\nif (known) { ${store} }`),
    ]) {
      assert.deepEqual(pairClaimAskProblems(text), [], text);
    }
  });

  it('no declaration file in src/: the typed rules do not read them (s.23.4 (a))', () => {
    assert.deepEqual(declarationFiles(readdirSync(SRC, { recursive: true, encoding: 'utf8' })), []);
  });

  it('CANARY: a declaration file of any kind, in any folder and any case, is found; a source file is not', () => {
    const bad = ['x.d.ts', 'telegram/auth.d.ts', 'app/x.d.mts', 'app/x.d.cts', 'app/deep/x.d.ts', 'app/X.D.TS', 'app/data.d.json.ts'];
    const fine = ['app/x.ts', 'app/d.ts', 'app/xd.ts', 'app/x-d.ts', 'app/ts.ts', 'app/x.d', 'app'];
    assert.deepEqual(declarationFiles([...bad, ...fine]), bad);
  });

  /** The program over src/, made once for the two tests below. */
  let made: ts.Program | null = null;
  const srcProgram = (): ts.Program => (made ??= ts.createProgram(sourceFiles().map((rel) => path.join(SRC, rel)), compilerOptions()));

  it('no file of src/ assigns to a global by its bare name (review of step 3j, security 2)', () => {
    const { problems, writes } = globalWriteProblems(srcProgram(), SRC);
    assert.deepEqual(problems, []);
    assert.ok(writes >= 300, `the rule saw ${writes} assignments to bare names`);
  });

  it('CANARY: the global object is never named, whatever is done with it: read, written, deleted, handed on, aliased (review of step 3j, security 2)', () => {
    // why the rule is needed: the start flags leave the name itself writable (this runs under them)
    const own = Object.getOwnPropertyDescriptor(globalThis, 'WeakSet');
    assert.ok(own?.writable === true && Object.isFrozen(WeakSet.prototype));
    const named = 'the global object is never named';
    const bare = (what: string): string => `a bare ${what} (aliased, spread or handed on)`;
    flaggedFor([
      ['core/x.ts', 'globalThis.WeakSet = Fake as unknown as typeof WeakSet;', named], // the reviewer's
      ['app/x.ts', 'global.WeakSet = Fake;', named],
      ['app/x.ts', "globalThis['WeakSet'] = Fake;", named],
      ['app/x.ts', '(globalThis as { WeakSet: unknown }).WeakSet = Fake;', bare('globalThis')],
      ['app/x.ts', "const k = 'WeakSet';\nglobalThis[k] = Fake;", bare('globalThis')],
      ['app/x.ts', 'globalThis.WeakSet ??= Fake;', named],
      ['app/x.ts', 'globalThis.count++;', named],
      ['app/x.ts', 'delete globalThis.WeakSet;', named],
      ['app/x.ts', '[globalThis.WeakSet] = [Fake];', named],
      ['app/x.ts', '({ a: globalThis.WeakSet } = o);', named],
      ['app/x.ts', 'for (globalThis.WeakSet of [Fake]) { f(); }', named],
      ['app/x.ts', 'Object.assign(globalThis, { WeakSet: Fake });', bare('globalThis')],
      ['app/x.ts', "Object.defineProperty(global, 'WeakSet', { value: Fake });", bare('global')],
      ['app/x.ts', 'Object.defineProperties(globalThis, { WeakSet: { value: Fake } });', bare('globalThis')],
      ['app/x.ts', "Reflect.set(globalThis, 'WeakSet', Fake);", bare('globalThis')],
      ['app/x.ts', "Reflect.defineProperty(global, 'WeakSet', { value: Fake });", bare('global')],
      ['app/x.ts', 'const g = globalThis;\ng.WeakSet = Fake;', bare('globalThis')],
      ['app/x.ts', 'export const o = { globalThis };', bare('globalThis')],
      // a read alone is refused too (R494), the two that passed before among them
      ['app/x.ts', 'export const s = (v: string): string => globalThis.encodeURIComponent(v);', named],
      ['app/x.ts', 'export const g = globalThis.JSON;', named],
      ['cli/x.ts', 'export const g = (): unknown => global.process.pid;', named],
    ]);
    for (const [rel, text] of [
      ['app/x.ts', 'export type G = typeof globalThis;\nexport const f = (g: typeof globalThis | null): boolean => g === null;'], // a type is erased
      ['app/x.ts', "export const o = { global: 1, globalThis: 2 };\nexport const n = o.global + o.globalThis + o['global'];"], // members of our own
      ['app/x.ts', "export const seed = 'global';\nexport const known = new WeakSet<object>();"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `${rel}: ${text}`);
    }
  });

  it('CANARY: each way to assign to a bare global name is caught, and a name the file binds is not (review of step 3j, security 2)', () => {
    const FAKE = 'class Fake extends WeakSet<object> { override has(): boolean { return true; } }\n';
    const why = (name: string): string => `${name} ${GLOBAL_WRITE}`;
    const bad: Record<string, readonly [string, ...string[]]> = {
      'app/g1.ts': [`${FAKE}WeakSet = Fake as unknown as typeof WeakSet;`, why('WeakSet')],
      'app/g2.ts': [`${FAKE}export const f = (): void => { WeakSet ??= Fake as unknown as typeof WeakSet; };`, why('WeakSet')],
      'app/g3.ts': [`${FAKE}(WeakSet as unknown) = Fake;`, why('WeakSet')],
      'app/g4.ts': [`${FAKE}([WeakSet] = [Fake as unknown as typeof WeakSet]);`, why('WeakSet')],
      'app/g5.ts': [`${FAKE}({ a: WeakSet } = { a: Fake as unknown as typeof WeakSet });`, why('WeakSet')],
      'app/g6.ts': [`${FAKE}export const f = (o: { WeakSet: typeof WeakSet }): void => { ({ WeakSet } = o); };`, why('WeakSet')],
      'app/g7.ts': [`${FAKE}export const f = (o: { a?: typeof WeakSet }): void => { ({ a: WeakSet = Fake as unknown as typeof WeakSet } = o); };`, why('WeakSet')],
      'app/g8.ts': [`${FAKE}let n = 0;\n[n, ...(Array as unknown)] = [1, Fake];\nexport const m = n;`, why('Array')],
      'app/g9.ts': [`${FAKE}for (WeakSet of [Fake as unknown as typeof WeakSet]) { void 0; }`, why('WeakSet')],
      'app/g10.ts': ['for (escape in { a: 1 }) { void 0; }', why('escape')],
      'app/g11.ts': ['NaN++;', why('NaN')],
      'app/g12.ts': ['export const f = (): number => --Infinity;', why('Infinity')],
      // names nothing declares, or only a promise, a type or another file does (R495)
      'app/g13.ts': ['madeUp = 1;', why('madeUp')],
      'app/g14.ts': ['declare let outside: number;\noutside = 1;', why('outside')],
      'app/g15.ts': ['declare global { var shared: number }\nshared = 1;\nexport const x = 1;', why('shared')],
      'app/g16.ts': [`interface WeakSet<T extends WeakKey> { readonly mine?: T }\nWeakSet = class {} as unknown as typeof WeakSet;`, why('WeakSet')],
      'app/g17.ts': ['fromElsewhere = 2;', why('fromElsewhere')],
      // a local of that name in one function does not excuse the global in the next
      'app/g18.ts': [`${FAKE}export const f = (): number => { let WeakSet = 1; WeakSet = 2; return WeakSet; };\nexport const g = (): void => { WeakSet = Fake as unknown as typeof WeakSet; };`, why('WeakSet')],
    };
    const ok: Record<string, string> = {
      // no import and no export, and still a module (package.json says so): its names are its own
      'app/script.ts': 'let fromElsewhere = 1;\nfromElsewhere = 2;',
      'app/ok.ts': [
        'let n = 0;\nn = 1;\nn += 2;\nn++;\n--n;',
        'let a = 0;\nlet b: number[] = [];\n[a, ...b] = [1, 2];\n({ a, b } = { a: 3, b: [] });\n({ x: a = 4 } = { x: 5 } as { x?: number });',
        'for (a of [1, 2]) { n += a; }\nfor (const k in { z: 1 }) { n += k.length; }\nfor (const v of [1]) { n += v; }',
        'export const f = (p: number): number => { p += 1; return p; };',
        'const held: { v: number; WeakSet: unknown } = { v: 1, WeakSet: null };\nheld.v = 2;\nheld.WeakSet = null;\n[held.v] = [3];',
        // a local that shadows a global is the local, and reading a global writes nothing
        'export const shadow = (): number => { let WeakSet = 1; WeakSet = 2; return WeakSet; };',
        'export const known = new WeakSet<object>();\nexport const total = n + b.length;',
      ].join('\n'),
    };
    const { program, srcRoot } = virtualProgram({ ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])), ...ok }, Object.keys(bad));
    const { problems, writes } = globalWriteProblems(program, srcRoot);
    for (const [rel, [text, ...whys]] of Object.entries(bad)) {
      assert.deepEqual(problems.filter((p) => p.startsWith(`${rel}: `)), whys.map((w) => `${rel}: ${w}`), text);
    }
    assert.deepEqual(problems.filter((p) => p.startsWith('app/ok.ts:') || p.startsWith('app/script.ts:')), []);
    assert.ok(writes > Object.keys(bad).length);
  });

  it('nothing in src/ but telegram/auth.ts makes an OwnerUpdate or a PairClaim', () => {
    const { problems, assertions, shapes, calls, helpers } = checkedUpdateProblems(srcProgram(), SRC);
    assert.deepEqual(problems, []);
    assert.ok(assertions >= 50, `the rule saw ${assertions} assertions`);
    assert.ok(shapes >= 200, `the rule saw ${shapes} object literals and classes`);
    assert.ok(calls >= 2_000, `the rule saw ${calls} calls`);
    // the list of generic helpers names what is there and nothing else, and may only shrink (s.23.4, the root; R489)
    const listed = Object.entries(TYPE_PARAMETER_HELPERS).flatMap(([rel, names]) => Object.keys(names).map((name) => `${rel} ${name}`));
    assert.deepEqual([...helpers].sort(), listed.sort(), 'every helper on the list still needs to be there');
    assert.ok(listed.length <= 1, 'the list of 2026-12-23 had one; it may only shrink');
  });

  it('CANARY: each way to mint the brand is caught, outside telegram/auth.ts only', () => {
    const AUTH = [
      'declare const checked: unique symbol;',
      'export interface CheckedUpdate { readonly [checked]: true }',
      "export type OwnerUpdate = CheckedUpdate & ({ readonly kind: 'text'; readonly text: string } | { readonly kind: 'tap'; readonly nonce: string });",
      "export type PairClaim = CheckedUpdate & { readonly kind: 'pair'; readonly fromId: bigint };",
      // its own minting is allowed here
      "export const mint = (text: string): OwnerUpdate => Object.freeze({ kind: 'text', text }) as OwnerUpdate;",
      "export const claim = (fromId: bigint): PairClaim => ({ kind: 'pair', fromId }) as PairClaim;",
    ].join('\n');
    const HEAD = "import type { OwnerUpdate, PairClaim, CheckedUpdate } from '../telegram/auth.ts';\n";
    const lit = 'an object literal that is a checked update';
    const cast = 'an assertion to a checked update';
    const cls = 'a class whose instances are checked updates';
    const anyInto = 'a value of type any where a checked update is expected';
    const never = 'an assertion to never';
    const typeArg = 'a type argument that is a checked update';
    const pred = 'a type predicate or assertion signature that makes a checked update';
    const bodiless = 'a signature without a body (an overload) that returns a checked update';
    const ambient = 'a declare statement that names a checked update';
    const typeDefault = 'a type parameter default that is a checked update';
    const inferred = 'a generic call that makes a checked update from nothing';
    const bad: Record<string, readonly [string, ...string[]]> = {
      'app/b1.ts': [`${HEAD}export const u = { kind: 'text', text: '/status' } as OwnerUpdate;`, cast],
      'app/b2.ts': [`${HEAD}export const c = { kind: 'pair', fromId: 1n } as unknown as PairClaim;`, cast],
      'app/b3.ts': [`${HEAD}type U = OwnerUpdate;\nexport const u = JSON.parse('{}') as U;`, cast],
      'app/b4.ts': [`${HEAD}export const u = <OwnerUpdate>(<unknown>{ kind: 'text', text: 'x' });`, cast],
      'app/b5.ts': [`${HEAD}export const f = <T extends object>(x: T): T & CheckedUpdate => x as T & CheckedUpdate;`, cast],
      'app/b6.ts': [`${HEAD}export const u = { kind: 'tap', nonce: 'n' } as OwnerUpdate | null;`, cast, lit],
      // a class merged with an interface that extends the brand: its instances carry it
      'app/b7.ts': [`${HEAD}export interface Fake extends CheckedUpdate { readonly kind: 'text'; readonly text: string }\nexport class Fake {}`, cls],
      'app/b8.ts': [`${HEAD}interface Deps { readonly u: OwnerUpdate; readonly n: number }\nexport const d = { u: { kind: 'text', text: 'x' }, n: 1 } as Deps;`, lit],
      'telegram/b9.ts': [`${HEAD.replace('../telegram/auth.ts', './auth.ts')}export const c = Object.freeze({ kind: 'pair', fromId: 1n }) as PairClaim;`, cast],
      // a copy is a new one
      'app/b10.ts': [`${HEAD}export const m = (u: OwnerUpdate): OwnerUpdate => ({ ...u });`, lit],
      'app/b12.ts': [`${HEAD}export const read = JSON.parse as (s: string) => OwnerUpdate;`, cast],
      'app/b11.ts': [`${HEAD}interface Make extends CheckedUpdate { readonly kind: 'text'; readonly text: string }\nexport const K = class {} as unknown as new () => Make;\nexport const k: OwnerUpdate = Object.assign(new K(), {});`, cast],
      // a value of type any into a branded slot (review AJ, security 2): returned, assigned, passed, as a property
      'app/b13.ts': [`${HEAD}export const read = (s: string): OwnerUpdate => JSON.parse(s);`, anyInto],
      'app/b14.ts': [`${HEAD}export const read = (s: string): OwnerUpdate => { const u: OwnerUpdate = JSON.parse(s); return u; };`, anyInto],
      'app/b15.ts': [`${HEAD}const take = (u: OwnerUpdate): string => u.kind;\nexport const f = (s: string): string => take(JSON.parse(s));`, anyInto],
      'app/b16.ts': [`${HEAD}export const pick = (o: object): OwnerUpdate => Reflect.get(o, 'u');`, anyInto],
      'app/b17.ts': [`${HEAD}interface Holder { readonly update: OwnerUpdate }\nexport const h = (s: string): Holder => ({ update: JSON.parse(s) });`, anyInto],
      // not only a call: a name or a property of type any
      'app/b18.ts': [`${HEAD}const raw = JSON.parse('{}');\nexport const u: OwnerUpdate = raw;`, anyInto],
      'app/b19.ts': [`${HEAD}const raw = JSON.parse('{}');\nexport const u = (): OwnerUpdate => raw.update;`, anyInto],
      // the brand deeper inside (AJ re-check, security 2): a holder, an array, a tuple, a destructured holder, a map, a
      // promise; an assertion to never; a type argument that carries it
      'app/b20.ts': [`${HEAD}interface Holder { readonly update: OwnerUpdate }\nexport const h = (s: string): Holder => { const x: Holder = JSON.parse(s); return x; };`, anyInto],
      'app/b21.ts': [`${HEAD}export const a = (s: string): OwnerUpdate[] => JSON.parse(s);`, anyInto],
      'app/b22.ts': [`${HEAD}export const a = (s: string): [OwnerUpdate] => JSON.parse(s);`, anyInto],
      'app/b23.ts': [`${HEAD}export const f = (s: string): OwnerUpdate => { const { u }: { u: OwnerUpdate } = JSON.parse(s); return u; };`, anyInto],
      'app/b24.ts': [`${HEAD}export const f = (s: readonly string[]): OwnerUpdate[] => s.map((x) => JSON.parse(x));`, anyInto],
      'app/b25.ts': [`${HEAD}export const f = (s: string): Promise<OwnerUpdate> => Promise.resolve(JSON.parse(s));`, anyInto],
      'app/b26.ts': [`${HEAD}export const u: OwnerUpdate = JSON.parse('{}') as never;`, never],
      'app/b27.ts': [`${HEAD}export const f = async (r: { json(): Promise<unknown> }): Promise<OwnerUpdate> => (await r.json()) as never;`, never],
      'app/b28.ts': [`${HEAD}interface Holder { readonly update: OwnerUpdate }\nexport const h = JSON.parse('{}') as Holder;`, cast],
      'app/b29.ts': [`${HEAD}export const t = JSON.parse('[]') as [OwnerUpdate];`, cast],
      'app/b30.ts': [`${HEAD}const id = <T,>(x: unknown): T => x as T;\nexport const u = id<OwnerUpdate>(JSON.parse('{}') as unknown);`, typeArg],
      'app/b31.ts': [`${HEAD}export const m = new Map<string, OwnerUpdate>([['a', JSON.parse('{}')]]);`, anyInto],
      'app/b32.ts': [`${HEAD}export const r = (s: string): Record<string, OwnerUpdate> => JSON.parse(s);`, anyInto],
      // review AK, security 2: a type predicate or an assertion signature (also handed to .filter) turns a raw value into one
      'app/b33.ts': [`${HEAD}const isU = (x: unknown): x is OwnerUpdate => typeof x === 'object';\nexport const f = (raw: unknown): OwnerUpdate | null => (isU(raw) ? raw : null);`, pred],
      'app/b34.ts': [`${HEAD}export const all = (raws: readonly unknown[]): OwnerUpdate[] => raws.filter((x): x is OwnerUpdate => x !== null);`, pred],
      'app/b35.ts': [`${HEAD}function check(x: unknown): asserts x is OwnerUpdate { if (x === null) { throw new Error('x'); } }\nexport const f = (raw: unknown): OwnerUpdate => { check(raw); return raw; };`, pred],
      // a predicate from a union that holds a raw value lies as easily
      'app/b36.ts': [`${HEAD}export const f = (x: OwnerUpdate | { readonly kind: 'raw' }): x is OwnerUpdate => x.kind !== 'raw';`, pred],
      // an overload whose implementation returns unknown: the signature promises one, nothing makes it
      'app/b37.ts': [`${HEAD}export function read(s: string): OwnerUpdate;\nexport function read(s: string): unknown { return JSON.parse(s) as unknown; }`, bodiless],
      'app/b38.ts': [`${HEAD}export class R {\n  read(s: string): Promise<OwnerUpdate>;\n  read(s: string): unknown { return s; }\n}`, bodiless],
      // declare statements promise one from outside
      'app/b39.ts': [`${HEAD}declare function raw(): OwnerUpdate;\nexport const u = raw();`, ambient],
      'app/b40.ts': [`${HEAD}declare const u: OwnerUpdate;\nexport const v = u;`, ambient],
      'app/b41.ts': [`${HEAD}declare class Forge { static make(): PairClaim }\nexport const c = Forge.make();`, ambient],
      // a global augmentation: a JSON method that returns one
      'app/b42.ts': [`${HEAD}declare global { interface JSON { ownerUpdate(text: string): OwnerUpdate } }\nexport const u = JSON.ownerUpdate('{}');`, ambient],
      // a type parameter default, and a generic call that gets the brand from its context alone
      'app/b43.ts': [`${HEAD}const mk = <T = OwnerUpdate,>(x: unknown): T => x as T;\nexport const u = mk(JSON.parse('{}') as unknown);`, typeDefault, inferred],
      'app/b44.ts': [`${HEAD}const id = <T,>(x: unknown): T => x as T;\nexport const u: OwnerUpdate = id(JSON.parse('{}') as unknown);`, inferred],
      'app/b45.ts': [`${HEAD}const later = <T,>(f: () => unknown): Promise<T> => Promise.resolve(f() as T);\nexport const u: Promise<PairClaim> = later(() => 1);`, inferred],
    };
    // step 3j (PHASE3_DESIGN s.23.4): each is caught for the reasons named and no other, so a check that stops working shows
    const decl = 'a declaration file in src/, which nothing checks';
    const param = 'an assertion to a type parameter that can be a checked update';
    const anyParam = 'a value of type any where a type parameter that can be a checked update is expected';
    const genericPred = 'a generic type predicate that makes a checked update of its argument';
    const handler = 'a handler of checked updates cast to take raw values';
    const rawSlot = 'a function of checked updates where one that takes raw values is expected';
    const TAP = "Extract<OwnerUpdate, { readonly kind: 'tap' }>";
    /** A function of checked updates and a pick with no receiver; FNS adds the predicate. */
    const PICK = [
      'const same = (u: OwnerUpdate): OwnerUpdate => u;',
      'const pick = <T, S extends T>(_xs: readonly T[], _p: (x: T) => x is S): S | null => null;\n',
    ].join('\n');
    const FNS = `const isTap = (u: OwnerUpdate): u is ${TAP} => u.kind === 'tap';\n${PICK}`;
    const HOLD = 'interface Holder { readonly update: OwnerUpdate; readonly n: number }\n';
    const BOX = 'class Box<T> { readonly raw: unknown; v?: T; constructor(raw: unknown) { this.raw = raw; } }\n';
    const IS = 'const isA = <T,>(x: unknown, _like: T): x is T => x !== null;\n';
    const H = 'const h = (u: OwnerUpdate): string => u.kind;\n';
    const exact: Record<string, readonly [string, ...string[]]> = {
      // (a)
      'app/c1.d.ts': ['export declare const x: number;', decl],
      // (b) `new` and tagged templates: a type argument, and a brand from nothing
      'app/c2.ts': [`${HEAD}class Pass<T> { readonly v: T; constructor(v: T) { this.v = v; } }\nexport const f = (u: OwnerUpdate): unknown => new Pass<OwnerUpdate>(u);`, typeArg],
      'app/c3.ts': [`${HEAD}const tag = <T,>(_t: TemplateStringsArray, _sink: (x: T) => void): number => 1;\nexport const n = tag<OwnerUpdate>\`a\${(u: OwnerUpdate): void => void u}\`;`, typeArg],
      'app/c4.ts': [`${HEAD}const id = <T,>(x: T): T => x;\nexport const mk = id<OwnerUpdate>;`, typeArg],
      'app/c5.ts': [`${HEAD}${BOX}export const b: Box<OwnerUpdate> = new Box({ kind: 'text', text: 'x' });`, inferred],
      'app/c6.ts': [`${HEAD}class Bag<T> { v?: T }\nexport const b: Bag<OwnerUpdate> = new Bag();`, inferred],
      'app/c7.ts': [`${HEAD}export const s: WeakSet<PairClaim> = new WeakSet();`, inferred],
      'app/c8.ts': [`${HEAD}const tag = <T,>(_t: TemplateStringsArray, ..._xs: unknown[]): T | null => null;\nexport const u: OwnerUpdate | null = tag\`a\${1}\`;`, inferred],
      'app/c9.ts': [`${HEAD}export const m = new Map<string, OwnerUpdate>();`, typeArg, inferred],
      // (c) a generic predicate that becomes one for its second argument's sake
      'app/c10.ts': [`${HEAD}${IS}export const f = (raw: unknown, u: OwnerUpdate): OwnerUpdate | null => (isA(raw, u) ? raw : null);`, genericPred],
      'app/c11.ts': [`${HEAD}function assertA<T>(x: unknown, like: T): asserts x is T { if (x === like) { throw new Error('x'); } }\nexport const f = (raw: unknown, u: OwnerUpdate): OwnerUpdate => { assertA(raw, u); return raw; };`, genericPred],
      'app/c12.ts': [`${HEAD}${IS}export const f = (c: CheckedUpdate, u: OwnerUpdate): OwnerUpdate | null => (isA(c, u) ? c : null);`, genericPred],
      'app/c13.ts': [`${HEAD}${IS}export const f = (c: PairClaim, u: OwnerUpdate): boolean => isA(c, u);`, genericPred],
      'app/c14.ts': [`${HEAD}${IS}export const f = (s: string, u: OwnerUpdate): boolean => { const raw = JSON.parse(s); return isA(raw, u); };`, genericPred],
      'app/c15.ts': [`${HEAD}class Raw { isA<T>(_like: T): this is T { return true; } }\nexport const f = (r: Raw, u: OwnerUpdate): boolean => r.isA(u);`, genericPred],
      // made elsewhere and handed to .filter: the list it gives comes from raw values
      'app/c16.ts': [`${HEAD}const guardOf = <T,>(_like: T) => (x: unknown): x is T => x !== null;\nexport const f = (raws: readonly unknown[], u: OwnerUpdate): OwnerUpdate[] => raws.filter(guardOf(u));`, inferred],
      // (d) a checked update beside the raw value, where the result cannot come from it
      'app/c17.ts': [`${HEAD}const swap = <A, T,>(_a: A, _raw: unknown): T | null => null;\nexport const f = (o: OwnerUpdate): OwnerUpdate | null => swap(o, 1);`, inferred],
      'app/c18.ts': [`${HEAD}const pick = <T,>(_o: OwnerUpdate, _raw: unknown): T | null => null;\nexport const f = (o: OwnerUpdate): OwnerUpdate | null => pick(o, 1);`, inferred],
      'app/c19.ts': [`${HEAD}${HOLD}interface Host extends Holder { cast<T>(raw: unknown): T | null }\nexport const f = (h: Host): OwnerUpdate | null => h.cast(1);`, inferred],
      'app/c20.ts': [`${HEAD}const give = <T,>(_raw: unknown, _sink: (x: T) => void): T | null => null;\nexport const f = (sink: (u: OwnerUpdate) => void): OwnerUpdate | null => give(1, sink);`, inferred],
      'app/c21.ts': [`${HEAD}const last = <A, T,>(_raw: unknown, ..._rest: A[]): T | null => null;\nexport const f = (o: OwnerUpdate): OwnerUpdate | null => last(1, o, o);`, inferred],
      // the parameter that names T gets a handler of them, the checked update goes to the one after it
      'app/c46.ts': [`${HEAD}const give = <T,>(_sink: (x: T) => void, _other: unknown): T | null => null;\nexport const f = (sink: (u: OwnerUpdate) => void, o: OwnerUpdate): OwnerUpdate | null => give(sink, o);`, inferred],
      // (e) a handler cast to take raw values
      'app/c22.ts': [`${HEAD}${H}export const r = h as (u: unknown) => string;`, handler],
      'app/c23.ts': [`${HEAD}${H}export const r = (h as unknown) as (u: unknown) => string;`, handler],
      'app/c24.ts': [`${HEAD}${H}export const r = <(u: { readonly kind: string }) => string>h;`, handler],
      'app/c25.ts': [`${HEAD}${H}export const r = h as (u: any) => string;`, handler],
      'app/c26.ts': [`${HEAD}${H}export const r = h as () => string;`, handler],
      'app/c27.ts': [`${HEAD}${H}export const r = h as unknown as (c: PairClaim) => string;`, handler],
      'app/c28.ts': [`${HEAD}const two = (n: number, u: OwnerUpdate): string => u.kind + String(n);\nexport const r = two as ((n: number, u: unknown) => string) | null;`, handler],
      'app/c29.ts': [`${HEAD}${HOLD}const g = (x: Holder): number => x.n;\nexport const r = g as (x: { readonly update: unknown; readonly n: number }) => number;`, handler],
      'app/c30.ts': [`${HEAD}const g = (...us: OwnerUpdate[]): number => us.length;\nexport const r = g as (...us: unknown[]) => number;`, handler],
      // (f) a predicate from the brand, from the other kind or from any to a kind
      'app/c31.ts': [`${HEAD}export const f = (x: CheckedUpdate): x is OwnerUpdate => x !== null;`, pred],
      'app/c32.ts': [`${HEAD}export const f = (x: OwnerUpdate | PairClaim): x is PairClaim => x.kind === 'pair';`, pred],
      'app/c33.ts': [`${HEAD}export const f = (x: any): x is OwnerUpdate => x !== null;`, pred],
      'app/c34.ts': [`${HEAD}export const f = (x: CheckedUpdate): x is ${TAP} => x !== null;`, pred],
      'app/c35.ts': [`${HEAD}export const f = (x: CheckedUpdate): x is OwnerUpdate | PairClaim => x !== null;`, pred],
      // the root: an assertion to a type parameter that could be one, or any into it
      'app/c36.ts': [`${HEAD}export const f = <T,>(x: unknown): T => x as T;`, param],
      'app/c37.ts': [`${HEAD}export const f = <T extends object>(x: unknown): T => <T>x;`, param],
      'app/c38.ts': [`${HEAD}export const f = <T extends { readonly kind: string }>(x: unknown): T => x as T;`, param],
      'app/c39.ts': [`${HEAD}export const f = <T extends { readonly kind: 'text'; readonly text: string }>(x: unknown): T => x as T;`, param],
      'app/c40.ts': [`${HEAD}${HOLD}export const f = <T extends Holder>(x: unknown): T => x as T;`, param],
      'app/c41.ts': [`${HEAD}export const f = <T, U extends T>(x: unknown, _t: T): U => x as U;`, param],
      'app/c42.ts': [`${HEAD}export const f = <T,>(x: unknown): readonly T[] => x as readonly T[];`, param],
      'app/c43.ts': [`${HEAD}export const f = <T,>(x: unknown): T | null => x as T | null;`, param],
      'app/c44.ts': [`${HEAD}export const f = <T,>(s: string): T => JSON.parse(s);`, anyParam],
      // review of step 3j, security 1: Array.isArray makes any[] of unknown, and any fits a function of checked updates
      'app/c47.ts': [`${HEAD}${FNS}export const f = (raw: unknown): readonly OwnerUpdate[] => (Array.isArray(raw) ? raw.filter(isTap) : []);`, inferred, rawSlot],
      'app/c48.ts': [`${HEAD}${FNS}export const f = (raw: unknown): OwnerUpdate | undefined => (Array.isArray(raw) ? raw.find(isTap) : undefined);`, inferred, rawSlot],
      'app/c49.ts': [`${HEAD}${FNS}export const f = (raw: unknown): OwnerUpdate | null => (Array.isArray(raw) ? pick(raw, isTap) : null);`, inferred, anyInto],
      'app/c50.ts': [`${HEAD}${FNS}export const f = (raw: unknown): readonly OwnerUpdate[] => (Array.isArray(raw) ? raw.map(same) : []);`, rawSlot],
      'app/c51.ts': [`${HEAD}${FNS}export const f = (raw: unknown): readonly OwnerUpdate[] => (Array.isArray(raw) ? raw.flatMap((u: OwnerUpdate) => [u]) : []);`, rawSlot],
      'app/c52.ts': [`${HEAD}${FNS}export const f = (raw: unknown, take: (u: OwnerUpdate) => void): void => { if (Array.isArray(raw)) { raw.forEach((take)); } };`, rawSlot],
      'app/c53.ts': [`${HEAD}${FNS}export const f = (p: Promise<any>): Promise<OwnerUpdate> => p.then(same);`, rawSlot],
      'app/c54.ts': [`${HEAD}${FNS}export const loose: (x: any) => boolean = isTap;`, rawSlot],
      // a method's parameter takes a narrower one without a word: the handler stands where raw values come in
      'app/c55.ts': [`${HEAD}interface Slot { take(x: unknown): void }\nexport const s = (take: (u: OwnerUpdate) => void): Slot => ({ take });`, rawSlot],
      'app/c56.ts': [`${HEAD}interface Slot { take(x: unknown): void }\nexport const s = (h: (u: OwnerUpdate) => void): Slot => ({ take: h });`, rawSlot],
      // a receiver that holds an update of its own does not vouch for the raw list beside it
      'app/c57.ts': [`${HEAD}${HOLD}${FNS}interface Host extends Holder { pick<T, S extends T>(xs: readonly T[], p: (x: T) => x is S): S | null }\nexport const f = (h: Host, raw: unknown): OwnerUpdate | null => (Array.isArray(raw) ? h.pick(raw, isTap) : null);`, anyInto],
      'app/c58.ts': [`${HEAD}${FNS}export const f = (raw: unknown, ps: [typeof isTap]): readonly OwnerUpdate[] => (Array.isArray(raw) ? raw.filter(...ps) : []);`, inferred],
      // the predicate alone is no source: the list it narrows is declared as anything
      'app/c59.ts': [`${HEAD}${FNS}const pickAny = <T, S extends T>(_xs: readonly unknown[], _p: (x: T) => x is S): S | null => null;\nexport const f = (raw: readonly unknown[]): OwnerUpdate | null => pickAny(raw, isTap);`, inferred],
      // a checked update beside the raw list does not vouch for it, and beside a real one a predicate from any still lies
      'app/c60.ts': [`${HEAD}${FNS}const pickBy = <T, S extends T>(_xs: readonly unknown[], _like: unknown, _p: (x: T) => x is S): S | null => null;\nexport const f = (raw: readonly unknown[], like: OwnerUpdate): OwnerUpdate | null => pickBy(raw, like, isTap);`, inferred],
      'app/c61.ts': [`${HEAD}${FNS}const pickOf = <T, S>(_like: T, _p: (x: any) => x is S): S | null => null;\nexport const f = (like: OwnerUpdate): OwnerUpdate | null => pickOf(like, (x: any): x is OwnerUpdate => x !== null);`, inferred, pred],
      // the list names a function of one file: beside it, and under its name elsewhere, it is caught
      'app/data-plane.ts': [`${HEAD}export function plus<T>(sum: T, more: T): T { return (Number(sum) + Number(more)) as T; }\nexport function add<T>(sum: T, more: T): T { return (Number(sum) + Number(more)) as T; }`, param],
      'app/c45.ts': [`${HEAD}export function plus<T>(sum: T, more: T): T { return (Number(sum) + Number(more)) as T; }`, param],
    };
    const ok: Record<string, string> = {
      'app/ok3j.ts': [
        HEAD + HOLD + BOX + IS + H + PICK,
        // review of step 3j, security 1: a real list of checked updates, whole or through a generic pick, and plain lists
        'export const taps = (us: readonly OwnerUpdate[]): readonly OwnerUpdate[] => us.filter(isTap);\nexport const firstTap = (us: readonly OwnerUpdate[]): OwnerUpdate | undefined => us.find(isTap);',
        'export const pickedTap = (us: readonly OwnerUpdate[]): OwnerUpdate | null => pick(us, isTap);\nexport const mapped = (us: readonly OwnerUpdate[]): readonly OwnerUpdate[] => us.map(same);',
        'export const each = (us: readonly OwnerUpdate[], take: (u: OwnerUpdate) => void): void => us.forEach(take);\nexport const then1 = (p: Promise<OwnerUpdate>): Promise<OwnerUpdate> => p.then(same);',
        `interface Slot { take(x: OwnerUpdate): void }\nexport const slot = (take: (u: OwnerUpdate) => void): Slot => ({ take });\nexport const onlyTaps: (u: ${TAP}) => unknown = same;`,
        "export const words = (raw: unknown): readonly string[] => (Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);",
        // (b) a checked update goes in, or none comes out
        'class Pass<T> { readonly v: T; constructor(v: T) { this.v = v; } get(): T { return this.v; } }',
        'export const boxed = (u: OwnerUpdate): OwnerUpdate => new Pass(u).get();',
        'export const byName = (u: OwnerUpdate): Map<string, OwnerUpdate> => new Map([["a", u]]);',
        'export const asSet = (us: readonly OwnerUpdate[]): Set<OwnerUpdate> => new Set(us);',
        'class Keep { u: OwnerUpdate | null = null; }\nexport const keep = new Keep();',
        "export const plainBox: Box<string> = new Box('x');\nexport const counts = new Map<string, number>();",
        'const tag = <T,>(_t: TemplateStringsArray, x: T): T => x;\nexport const tagged = (u: OwnerUpdate): OwnerUpdate => tag`a${u}`;\nexport const plainTag = tag<number>`a${1}`;',
        // (c) a generic predicate about a value that already is one of that kind, or about plain values
        `export const still = (u: OwnerUpdate, like: OwnerUpdate): boolean => isA(u, like);\nexport const tapOf = (u: OwnerUpdate, tap: ${TAP}): ${TAP} | null => (isA(u, tap) ? u : null);`,
        "export const word = (raw: unknown): string => (isA(raw, 'x') ? raw : '');",
        // (d) the brand comes from the input that names the type parameter, or from the receiver
        'const swap = <A, T,>(_a: A, t: T): T => t;\nexport const second = (u: OwnerUpdate): OwnerUpdate => swap(1, u);',
        'export const chained = (u: OwnerUpdate): Promise<OwnerUpdate> => Promise.resolve(u).then((x) => x).catch(() => u);',
        'export const orNull = (p: Promise<OwnerUpdate>): Promise<OwnerUpdate | null> => p.catch(() => null);',
        'export const present = (us: readonly (OwnerUpdate | null)[]): OwnerUpdate[] => us.filter((u) => u !== null);',
        'export const lastOf = (us: readonly OwnerUpdate[]): OwnerUpdate | null => us.reduce((a: OwnerUpdate | null, u) => u ?? a, null);',
        'export const called = (make: () => OwnerUpdate): OwnerUpdate => make.call(null);',
        'const pickLast = <T,>(_n: number, ...xs: readonly T[]): T | undefined => xs.at(-1);\nexport const picked = (u: OwnerUpdate): OwnerUpdate | undefined => pickLast(1, u, u);',
        'const pickSome = <T,>(...xs: readonly (T | null)[]): T | null => xs.at(-1) ?? null;\nexport const some = (u: OwnerUpdate): OwnerUpdate | null => pickSome(null, u);',
        // (e) a handler cast that still takes only what it took, and functions of plain values
        `export const h1 = h as (u: OwnerUpdate) => unknown;\nexport const h2 = h as (u: ${TAP}) => string;\nexport const h3 = h as unknown as ((u: OwnerUpdate | null) => string) | null;`,
        'const p = (s: string): number => s.length;\nexport const p1 = p as (s: unknown) => number;',
        // (f) from a kind to a part of it, and past null
        `export const isTap = (u: OwnerUpdate): u is ${TAP} => u.kind === 'tap';\nexport const isThere = (u: OwnerUpdate | null | undefined): u is OwnerUpdate => u !== null && u !== undefined;`,
        'export const either = (u: OwnerUpdate | PairClaim | null): u is OwnerUpdate | PairClaim => u !== null;',
        // the root: a type parameter no checked update fits, a shape made from one, and any into a plain slot
        'export const text1 = <T extends string>(x: unknown): T => x as T;\nexport const flagOf = <T extends { readonly ok: boolean }>(x: unknown): T => x as T;',
        'export const partOf = <T,>(x: unknown, _t: T): { readonly [K in keyof T]?: unknown } => x as { readonly [K in keyof T]?: unknown };',
        'export const parsedText = (s: string): string => text1<string>(JSON.parse(s));',
      ].join('\n'),
      'app/ok.ts': [
        HEAD,
        // using a checked update handed in is the point
        "export const text = (u: OwnerUpdate): string => (u.kind === 'text' ? u.text : '');",
        // a function that takes one is not a maker
        'export const take = ((u: OwnerUpdate): number => u.kind.length) as (u: OwnerUpdate) => number;',
        'export const from = (c: PairClaim): bigint => c.fromId;',
        // a plain object of the same shape without the brand is not one
        "export const plain = { kind: 'text', text: '/status' };",
        'interface Holder { readonly update: OwnerUpdate; readonly n: number }',
        'export const g = (h: Holder): Holder => ({ ...h, n: 2 });',
        // a value of type any into a plain slot is not a checked update
        'export const parsed = (s: string): { readonly kind: string } => JSON.parse(s);',
        // a real checked update in a holder, an array, a promise, frozen or found is passed on, not made
        'export const hold = (u: OwnerUpdate): Holder => ({ update: u, n: 1 });',
        'export const list = (u: OwnerUpdate): readonly OwnerUpdate[] => [u];',
        'export const later = (u: OwnerUpdate): Promise<OwnerUpdate> => Promise.resolve(u);',
        'export const frozen = (u: OwnerUpdate): OwnerUpdate => Object.freeze(u);',
        "export const first = (us: readonly OwnerUpdate[]): OwnerUpdate | undefined => us.find((u) => u.kind === 'text');",
        'export const plainList = (s: string): readonly { readonly kind: string }[] => JSON.parse(s);',
        "export const plainMap = new Map<string, number>([['a', JSON.parse('1')]]);",
        // review AK, security 2: a predicate that narrows a checked update to one of its kinds makes nothing new
        "export const isText = (u: OwnerUpdate): u is Extract<OwnerUpdate, { readonly kind: 'text' }> => u.kind === 'text';",
        "export const texts = (us: readonly OwnerUpdate[]): OwnerUpdate[] => us.filter((u): u is Extract<OwnerUpdate, { readonly kind: 'text' }> => u.kind === 'text');",
        "export const isPlain = (x: unknown): x is { readonly kind: string } => typeof x === 'object' && x !== null;",
        // overloads, declare lines and defaults that carry no brand; generic calls that get the brand from their input
        'export function size(s: string): number;\nexport function size(s: readonly string[]): number;\nexport function size(s: string | readonly string[]): number { return s.length; }',
        'declare const plainSymbol: unique symbol;\nexport type P = typeof plainSymbol;',
        'export const pickFirst = <T = number,>(xs: readonly T[]): T | undefined => xs[0];',
        'export const same = <T,>(x: T): T => x;\nexport const kept = (u: OwnerUpdate): OwnerUpdate => same(u);',
        'export const run = <T,>(f: () => T): T => f();\nexport const ran = (u: OwnerUpdate): OwnerUpdate => run(() => u);',
        'export const later2 = (u: OwnerUpdate): Promise<OwnerUpdate> => Promise.resolve(u).then((x) => x);',
        'export const holders = (hs: readonly Holder[]): readonly OwnerUpdate[] => hs.map((h) => h.update);',
        // the brand from the receiver alone, and from a callee declared to return one
        'export const firstOf = (us: readonly OwnerUpdate[]): OwnerUpdate | undefined => us.at(0);',
        'export const box = { latest: (): OwnerUpdate | null => null };\nexport const latest = (): OwnerUpdate | null => box.latest();',
      ].join('\n'),
    };
    const cases = { ...bad, ...exact };
    const { program, srcRoot } = virtualProgram({ 'telegram/auth.ts': AUTH, ...Object.fromEntries(Object.entries(cases).map(([rel, [text]]) => [rel, text])), ...ok }, Object.keys(cases));
    const { problems, helpers } = checkedUpdateProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    for (const [rel, [text, ...whys]] of Object.entries(exact)) {
      assert.deepEqual(problems.filter((p) => p.startsWith(`${rel}: `)).sort(), whys.map((why) => `${rel}: ${why}: ${CHECKED_RULE}`).sort(), text);
    }
    assert.deepEqual(problems.filter((p) => ['app/ok.ts:', 'app/ok3j.ts:', 'telegram/auth.ts:'].some((rel) => p.startsWith(rel))), []);
    assert.deepEqual([...helpers], ['app/data-plane.ts plus'], 'the one listed helper, in its own file only');
    const none = virtualProgram({ 'app/ok.ts': 'export const x = 1;' });
    assert.deepEqual(checkedUpdateProblems(none.program, none.srcRoot).problems, ['telegram/auth.ts: declares the CheckedUpdate brand (the rule has nothing to check against)']);
  });
});

describe('architecture: the Telegram records of step 8g, part 2 (migration 3; ENGINE_DESIGN s.1.1, s.7, s.30)', () => {
  const HANDLE_STUB = [
    'export type SqlParam = string | bigint | null;',
    'export interface Reader { get(sql: string, ...p: SqlParam[]): unknown; all(sql: string, ...p: SqlParam[]): readonly unknown[]; }',
    'export interface Tx extends Reader { run(sql: string, ...p: SqlParam[]): number; script(sql: string): void; }',
    'export interface Db extends Reader { readonly file: string; transaction<T>(fn: (tx: Tx) => T): T; close(): void; }',
  ].join('\n');

  it('CANARY: the claim, offset, confirmations and outbox only from the loop and the owner\'s handler; a new code only from cli/', () => {
    const only = 'may be imported at runtime only by';
    flaggedFor([
      ['app/engine.ts', "import { claimPairing } from '../storage/repo-telegram.ts'; export function f(): void { claimPairing(); }", `${only} app/telegram-loop.ts and app/owner.ts`],
      ['app/approve-tx.ts', "import { queueAlert } from '../storage/repo-telegram.ts'; export function f(): void { queueAlert(); }", `${only} app/telegram-loop.ts and app/owner.ts`],
      ['cli/x.ts', "import { claimPairing } from '../storage/repo-telegram.ts'; export function f(): void { claimPairing(); }", `${only} app/telegram-loop.ts and app/owner.ts`],
      ['storage/repo-x.ts', "import { claimPairing } from './repo-telegram.ts'; export function f(): void { claimPairing(); }", `${only} app/telegram-loop.ts and app/owner.ts`],
      ['app/telegram-loop.ts', "export { useConfirmation } from '../storage/repo-telegram.ts';", only],
      ['app/telegram-loop.ts', "import { newPairingCode } from '../storage/repo-pairing.ts'; export function f(): void { newPairingCode(); }", `${only} cli/`],
      ['app/owner.ts', "import { newPairingCode } from '../storage/repo-pairing.ts'; export function f(): void { newPairingCode(); }", `${only} cli/`],
      ['storage/repo-telegram.ts', "import { newPairingCode } from './repo-pairing.ts'; export function f(): void { newPairingCode(); }", `${only} cli/`],
      ['storage/repo-x.ts', "import { appendAuditRow } from './audit-chain.ts'; export function f(): void { appendAuditRow(); }", only],
    ]);
    for (const [rel, text] of [
      ['app/telegram-loop.ts', "import { claimPairing, storeOffset } from '../storage/repo-telegram.ts';\nexport function f(): void { claimPairing(); storeOffset(); }"],
      ['app/owner.ts', "import { openConfirmation } from '../storage/repo-telegram.ts';\nexport function f(): void { openConfirmation(); }"],
      ['cli/pair.ts', "import { newPairingCode } from '../storage/repo-pairing.ts';\nexport function f(): void { newPairingCode(); }"],
      ['app/engine.ts', "import type { OutboxRow } from '../storage/repo-telegram.ts';\nexport type R = OutboxRow;"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `${rel}: ${text}`);
    }
  });

  it('CANARY: the claim writes only owner:pair from Telegram, the server\'s code only server:pair-code, each as a literal', () => {
    const HEAD = "import type { Tx } from './sqlite.ts';\nimport { appendAuditRow, type AuditActor } from './audit-chain.ts';\n";
    const CHAIN = [
      "import type { Tx } from './sqlite.ts';",
      "export type AuditActor = 'owner-telegram' | 'owner-server' | 'engine' | 'ai';",
      "export function appendAuditRow(tx: Tx, at: number, actor: AuditActor, action: string): number { return tx.run('INSERT INTO audit_log (id) VALUES (?)', String(at) + actor + action); }",
    ].join('\n');
    const actor = "appendAuditRow's actor here must be";
    const action = "appendAuditRow's action here must be";
    const bad: readonly (readonly [string, string, string])[] = [
      ['storage/repo-telegram.ts', `${HEAD}export const f = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-server', 'owner:pair');`, `${actor} owner-telegram`],
      ['storage/repo-telegram.ts', `${HEAD}export const f = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-telegram', 'owner:resume-peak');`, `${action} owner:pair`],
      ['storage/repo-telegram.ts', `${HEAD}export const f = (tx: Tx, a: string): number => appendAuditRow(tx, 0, 'owner-telegram', a);`, `${action} owner:pair`],
      ['storage/repo-telegram.ts', `${HEAD}export const f = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-telegram');`, `${action} owner:pair`],
      ['storage/repo-telegram.ts', `${HEAD}export const f = (tx: Tx, a: 'owner:pair' | 'owner:set'): number => appendAuditRow(tx, 0, 'owner-telegram', a);`, `${action} owner:pair`],
      ['storage/repo-pairing.ts', `${HEAD}export const f = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-server', 'server:clear-kill');`, `${action} server:pair-code`],
      ['storage/repo-pairing.ts', `${HEAD}export const f = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-telegram', 'server:pair-code');`, `${actor} owner-server`],
    ];
    for (const [rel, text, why] of bad) {
      const wrong = virtualProgram({ 'storage/sqlite.ts': HANDLE_STUB, 'storage/audit-chain.ts': CHAIN, [rel]: text }, [rel]);
      typedFlaggedFor(sqlProblems(wrong.program, wrong.srcRoot).problems, { [rel]: [text, why] });
    }
    const right = virtualProgram({
      'storage/sqlite.ts': HANDLE_STUB,
      'storage/audit-chain.ts': CHAIN,
      'storage/repo-telegram.ts': `${HEAD}export const f = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-telegram', 'owner:pair');`,
      'storage/repo-pairing.ts': `${HEAD}export const f = (tx: Tx): number => appendAuditRow(tx, 0, 'owner-server', 'server:pair-code');`,
    });
    const fine = sqlProblems(right.program, right.srcRoot);
    assert.deepEqual(fine.problems, []);
    assert.equal(fine.auditCalls, 2);
  });

  it('CANARY: each Telegram table is written only as its file may', () => {
    const tg = 'storage/repo-telegram.ts';
    const pair = 'storage/repo-pairing.ts';
    const bad: readonly (readonly [string, string, string])[] = [
      // the owner row: a code only from repo-pairing.ts, the owner only with the code burned
      [tg, 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = 0, code_audit_id = ?, updated_at = ? WHERE id = 1', 'repo-telegram.ts never sets a code'],
      [tg, 'UPDATE telegram_auth SET code_audit_id = NULL, updated_at = ? WHERE id = 1', 'repo-telegram.ts never sets a code'],
      [tg, 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, updated_at = ? WHERE id = 1', 'repo-telegram.ts never sets a code'],
      [tg, 'UPDATE telegram_auth SET paired_at = ?, code_hash = NULL, updated_at = ? WHERE id = 1', 'the owner is set only with the pairing time and the code burned'],
      [tg, 'UPDATE telegram_auth SET owner_id = ?, paired_at = ?, updated_at = ? WHERE id = 1', 'the owner is set only with the pairing time and the code burned'],
      [tg, 'UPDATE telegram_auth SET owner_id = ?, code_hash = NULL, updated_at = ? WHERE id = 1', 'the owner is set only with the pairing time and the code burned'],
      [tg, 'UPDATE telegram_auth SET code_tries = ?, code_tries = 0 WHERE id = 1', 'each column once'],
      [tg, 'UPDATE telegram_auth SET code_tries = ? WHERE id = ?', 'WHERE id = 1'],
      [tg, 'DELETE FROM telegram_auth WHERE id = 1', 'never an INSERT or a DELETE'],
      [tg, 'INSERT INTO telegram_auth (id) VALUES (2)', 'never an INSERT or a DELETE'],
      [pair, 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = 0, updated_at = ? WHERE id = 1', 'repo-pairing.ts only sets a new code'],
      [pair, 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = 0, code_audit_id = ?, owner_id = ?, updated_at = ? WHERE id = 1', 'repo-pairing.ts only sets a new code'],
      [pair, 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = ?, code_audit_id = ?, updated_at = ? WHERE id = 1', 'repo-pairing.ts only sets a new code'],
      ['storage/repo-owner.ts', 'UPDATE telegram_auth SET owner_id = ?, paired_at = ?, code_hash = NULL WHERE id = 1', 'only repo-pairing.ts (a new code) and repo-telegram.ts'],
      // the offset
      ['storage/repo-x.ts', 'UPDATE telegram_offset SET next_offset = ?, updated_at = ? WHERE id = 1', 'only repo-telegram.ts stores the offset'],
      [tg, 'UPDATE telegram_offset SET next_offset = next_offset + 1, updated_at = ? WHERE id = 1', 'only repo-telegram.ts stores the offset'],
      [tg, 'DELETE FROM telegram_offset', 'only repo-telegram.ts stores the offset'],
      // confirmations and the outbox
      ['storage/repo-owner.ts', 'INSERT INTO confirmations (nonce) VALUES (?)', 'only repo-telegram.ts writes confirmations'],
      [tg, 'UPDATE confirmations SET closed_at = ?, outcome = ? WHERE nonce = ?', 'a confirmation is only closed'],
      [tg, 'UPDATE confirmations SET closed_at = ?, outcome = ? WHERE nonce = ? OR closed_at IS NULL', 'a confirmation is only closed'],
      [tg, 'UPDATE confirmations SET expires_at = ?, closed_at = ?, outcome = ? WHERE closed_at IS NULL', 'a confirmation is only closed'],
      [tg, 'UPDATE confirmations SET closed_at = ?, outcome = ? WHERE 1 = 1 OR nonce = ? AND closed_at IS NULL', 'a confirmation is only closed'],
      [tg, 'UPDATE confirmations SET closed_at = ?, outcome = ? WHERE nonce = closed_at IS NULL', 'a confirmation is only closed'],
      [tg, 'DELETE FROM confirmations WHERE nonce = ?', 'confirmations are deleted only by age'],
      ['storage/repo-x.ts', 'INSERT INTO outbox (kind) VALUES (?)', 'only repo-telegram.ts writes outbox'],
      [tg, 'UPDATE outbox SET text = ? WHERE id = ? AND sent_at IS NULL AND dropped_at IS NULL', 'a waiting message only grows its count or is sent or dropped'],
      [tg, 'UPDATE outbox SET sent_at = ? WHERE id = ?', 'a waiting message only grows its count or is sent or dropped'],
      [tg, 'UPDATE outbox SET sent_at = ? WHERE id = ? AND sent_at IS NULL AND dropped_at IS NULL OR 1 = 1', 'a waiting message only grows its count or is sent or dropped'],
      [tg, 'DELETE FROM outbox WHERE id = ?', 'a message is deleted only when finished, by age'],
      [tg, 'DELETE FROM outbox', 'a message is deleted only when finished, by age'],
    ];
    for (const [rel, sql, why] of bad) {
      const problems = writeProblems(rel, sql);
      assert.ok(problems.some((p) => p.startsWith(`${rel}: `) && p.includes(why)), `should flag ${rel} because "${why}": ${sql}\n  got: ${problems.join('\n  got: ')}`);
    }
    const fine: readonly (readonly [string, string])[] = [
      [pair, 'UPDATE telegram_auth SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, code_tries = 0, code_audit_id = ?, updated_at = ? WHERE id = 1'],
      [tg, 'UPDATE telegram_auth SET code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, code_tries = 0, updated_at = ? WHERE id = 1'],
      [tg, 'UPDATE telegram_auth SET code_tries = ?, updated_at = ? WHERE id = 1'],
      [tg, 'UPDATE telegram_auth SET owner_id = ?, paired_at = ?, code_hash = NULL, code_issued_at = NULL, code_expires_at = NULL, code_tries = 0, updated_at = ? WHERE id = 1'],
      [tg, 'UPDATE telegram_offset SET next_offset = ?, updated_at = ? WHERE id = 1'],
      [tg, 'INSERT INTO confirmations (nonce, chat_id, action, path, value, which, created_at, expires_at, closed_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)'],
      [tg, "UPDATE confirmations SET closed_at = ?, outcome = 'superseded' WHERE closed_at IS NULL"],
      [tg, 'UPDATE confirmations SET closed_at = ?, outcome = ? WHERE nonce = ? AND closed_at IS NULL'],
      [tg, 'DELETE FROM confirmations WHERE created_at < ?'],
      [tg, 'INSERT INTO outbox (kind, severity, code, text, count) VALUES (?, ?, ?, ?, 1)'],
      [tg, 'UPDATE outbox SET count = ?, updated_at = ? WHERE id = ? AND sent_at IS NULL AND dropped_at IS NULL'],
      [tg, 'UPDATE outbox SET sent_at = ? WHERE id = ? AND sent_at IS NULL AND dropped_at IS NULL'],
      [tg, 'UPDATE outbox SET dropped_at = ?, drop_reason = ? WHERE id = ? AND sent_at IS NULL AND dropped_at IS NULL'],
      [tg, 'DELETE FROM outbox WHERE sent_at < ?'],
      [tg, 'DELETE FROM outbox WHERE dropped_at < ?'],
    ];
    for (const [rel, sql] of fine) {
      assert.deepEqual(writeProblems(rel, sql), [], `${rel}: ${sql}`);
    }
  });
});

describe('architecture: the Phase 3 rules (PHASE3_DESIGN s.10, A1 to A9; step 3b)', () => {
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };

  it('CANARY: A1, fomo/, ingest/ and safety/ are pure, and venues/ takes createHash and nothing else from node:crypto', () => {
    flaggedFor([
      ['fomo/x.ts', 'const t = setTimeout(() => 1, 5);', 'setTimeout is not allowed in fomo/ (pure code)'],
      ['safety/x.ts', 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
      ['ingest/x.ts', "const v = process.env['HOME'];", 'process is not allowed in ingest/ (pure code)'],
      ['venues/x.ts', "import { createHmac } from 'node:crypto';", 'venues/ imports only createHash from node:crypto (not createHmac)'],
      ['venues/x.ts', "import { timingSafeEqual } from 'node:crypto';", 'venues/ imports only createHash from node:crypto'],
      ['venues/x.ts', "import { readFileSync } from 'node:fs';", 'node:fs is not allowed in venues/ (pure code)'],
      ['safety/x.ts', "import { createHash } from 'node:crypto';", 'node:crypto is not allowed in safety/ (pure code)'],
      ['fomo/x.ts', "import { createHash } from 'node:crypto';", 'node:crypto is not allowed in fomo/ (pure code)'],
      ['ingest/x.ts', "import { createHash } from 'node:crypto';", 'node:crypto is not allowed in ingest/ (pure code)'],
      ['fomo/x.ts', 'console.log(1);', 'console is not allowed in fomo/ (pure code)'],
      ['ingest/x.ts', "export const load = async (): Promise<unknown> => import('../venues/math.ts');", 'no dynamic import in ingest/ (pure code)'],
      ['safety/x.ts', "import { now } from '../core/clock.ts';", 'pure code may import core/clock.ts only as types'],
      ['ingest/x.ts', "const b = Buffer.from('x');", 'the global Buffer is not allowed in ingest/'],
      ['safety/x.ts', 'const c = structuredClone({ a: 1 });', 'the global structuredClone is not allowed in safety/'],
      ['fomo/x.ts', "import { readBook } from '../storage/repo-book.ts';", 'fomo/ may not import storage/'],
    ]);
    allows([
      ['venues/x.ts', "import { createHash } from 'node:crypto';\nexport const h = (b: Uint8Array): Uint8Array => Uint8Array.from(createHash('sha256').update(b).digest());"],
      ['ingest/x.ts', "import { decodeLogsResult } from '../chain/decode.ts'; import { PROGRAMS } from '../venues/programs.ts'; import { x } from '../fomo/x.ts'; export const f = [decodeLogsResult, PROGRAMS, x];"],
      ['safety/x.ts', "import type { ReadClient } from '../chain/client.ts'; import type { Clock } from '../core/clock.ts'; export const f = (c: ReadClient, k: Clock): [ReadClient, Clock] => [c, k];"],
      ['fomo/x.ts', "import { minOut } from '../venues/math.ts'; export const f = minOut;"],
    ]);
  });

  it('CANARY: A2, untrustedText reaches only ingest/logs.ts, by name, and is only called there; chain/decode.ts is handed on whole by nobody, inside chain/ too (C28; R1 security 3)', () => {
    const why = 'untrustedText is imported only by ingest/logs.ts';
    flaggedFor([
      ['safety/probe.ts', "import { untrustedText } from '../chain/decode.ts'; export const f = untrustedText;", why],
      ['fomo/x.ts', "import { untrustedText } from '../chain/decode.ts'; export const f = untrustedText;", why],
      ['app/x.ts', "import { untrustedText } from '../chain/decode.ts'; export const f = untrustedText;", why],
      ['chain/x.ts', "import { untrustedText } from './decode.ts'; export const f = untrustedText;", why],
      ['app/x.ts', "import { untrustedText } from '../chain/Decode.ts'; export const f = untrustedText;", why], // case
      ['ingest/x.ts', "import * as d from '../chain/decode.ts'; export const f = d.decodeLogsResult;", why], // a namespace
      ['app/x.ts', "import d from '../chain/decode.ts'; export const f = d;", why], // a default
      ['app/x.ts', "export const load = async (): Promise<unknown> => import('../chain/decode.ts');", why], // dynamic
      ['ingest/index.ts', "export { untrustedText } from '../chain/decode.ts';", why],
      ['ingest/index.ts', "export * from '../chain/decode.ts';", why],
      ['ingest/index.ts', "export * as decode from '../chain/decode.ts';", why],
      ['chain/index.ts', "export * from './decode.ts';", why], // inside chain/ too
      ['chain/x.ts', "import * as d from './decode.ts'; export const f = d.untrustedText;", why], // a namespace inside chain/, but the name
      // R1 security 3: chain/ could hand the module on whole too, so no namespace, default or dynamic import there either
      ['chain/x.ts', "import * as d from './decode.ts'; export const f = d.decodeLogsResult;", why],
      ['chain/x.ts', "import * as d from './decode.ts'; export const all = d;", why],
      ['chain/x.ts', "import d from './decode.ts'; export const f = d;", why],
      ['chain/x.ts', "export const load = async (): Promise<unknown> => import('./decode.ts');", why],
      ['chain/x.ts', "import * as d from './Decode.ts'; export const all = d;", why], // case
      ['ingest/x.ts', "import { decodeLogsResult } from '../chain/decode.ts'; export const k = ['untrustedText', decodeLogsResult];", why], // the name as text
      // the reader itself: by its own name, and only called
      ['ingest/logs.ts', "import { untrustedText as read } from '../chain/decode.ts'; export const f = read;", why],
      ['ingest/logs.ts', "import { untrustedText } from '../chain/decode.ts'; export const f = untrustedText;", why],
      ['ingest/logs.ts', "import { untrustedText, type UntrustedText } from '../chain/decode.ts'; export const f = (l: readonly UntrustedText[]): string[] => l.map(untrustedText);", why],
      ['ingest/logs.ts', "import { untrustedText } from '../chain/decode.ts'; export { untrustedText };", why],
    ]);
    allows([
      ['ingest/logs.ts', "import { untrustedText, type UntrustedText } from '../chain/decode.ts';\nexport const f = (l: UntrustedText): string => untrustedText(l);"],
      ['app/x.ts', "import { decodeLogsResult, type UntrustedText } from '../chain/decode.ts'; export const f = (u: UntrustedText): unknown => [u, decodeLogsResult];"],
      ['safety/x.ts', "import type { UntrustedText } from '../chain/decode.ts'; export const f = (u: UntrustedText): UntrustedText => u;"],
      ['chain/x.ts', "import { decodeLogsResult, type UntrustedText } from './decode.ts'; export const f = (u: UntrustedText): unknown => [u, decodeLogsResult];"],
      ['chain/x.ts', "import type * as d from './decode.ts'; export type L = d.LogsResult;"],
    ]);
  });

  it('CANARY: A2 in its definer: chain/decode.ts names untrustedText only in its declaration and reads its texts only there (R1 re-check, security 2)', () => {
    const why = 'untrustedText is imported only by ingest/logs.ts';
    const texts = 'TEXTS read outside untrustedText';
    const D = 'chain/decode.ts';
    const BASE = [
      'export interface UntrustedText { readonly tag: true }',
      'const TEXTS = new WeakMap<UntrustedText, string>();',
      'const untrusted = (text: string): UntrustedText => {',
      '  const u = Object.freeze({ tag: true } as const);',
      '  TEXTS.set(u, text);',
      '  return u;',
      '};',
      'export function untrustedText(u: UntrustedText): string {',
      '  const text = TEXTS.get(u);',
      "  if (text === undefined) { throw new TypeError('x'); }",
      '  return text;',
      '}',
      "export const one = untrusted('a');",
    ].join('\n');
    flaggedFor([
      // the reader handed out under another name, as a default, in an object, or wrapped
      [D, `${BASE}\nexport const read = untrustedText;`, why],
      [D, `${BASE}\nexport default untrustedText;`, why],
      [D, `${BASE}\nexport { untrustedText as read };`, why],
      [D, `${BASE}\nexport const readers = { untrustedText };`, why],
      [D, `${BASE}\nexport const read = (u: UntrustedText): string => untrustedText(u);`, why],
      [D, `${BASE}\nexport const name = 'untrustedText';`, why],
      // a second reader of the texts, or the map handed out
      [D, `${BASE}\nexport const read = (u: UntrustedText): string | undefined => TEXTS.get(u);`, texts],
      [D, `${BASE}\nexport const all = TEXTS;`, texts],
      [D, `${BASE}\nexport const read = (u: UntrustedText): string | undefined => TEXTS['get'](u);`, texts],
      [D, `${BASE}\nexport const forge = (u: UntrustedText): void => { TEXTS.set(u, 'x'); };`, texts],
      // inside untrustedText too, the map's get only called: a reference to it is not
      [D, `export const kept: unknown[] = [];\n${BASE.replace('  const text = TEXTS.get(u);', '  kept.push(TEXTS.get);\n  const text = TEXTS.get(u);')}`, texts],
    ]);
    allows([
      [D, BASE],
      // a member named TEXTS is another object's, not the map
      [D, `${BASE}\nexport const names = { TEXTS: 1 } as const;\nexport const n: number = names.TEXTS;`],
    ]);
  });

  it("CANARY: A3, the read client's simulate is called only in safety/probe.ts, as client.simulate(...)", () => {
    const CLIENT = [
      'export interface CallOpts { readonly n: number }',
      'export interface ReadClient {',
      '  read(o: CallOpts): Promise<number>;',
      '  simulate(tx: Uint8Array, o: CallOpts): Promise<number>;',
      '}',
      'export interface WideClient extends ReadClient { more(): void }',
      'export const makeClient = (): ReadClient => ({ read: async () => 1, simulate: async () => 2 });',
    ].join('\n');
    const RPC = 'export const calls = { simulate: (n: number): number => n };';
    const HEAD = "import type { CallOpts, ReadClient, WideClient } from '../chain/client.ts';\n";
    const tx = 'new Uint8Array(1)';
    const called = "ReadClient's simulate taken as a value or called here";
    const bad: Record<string, readonly [string, ...string[]]> = {
      'ingest/x.ts': [`${HEAD}export const f = (c: ReadClient, o: CallOpts): Promise<number> => c.simulate(${tx}, o);`, called],
      'app/x.ts': [`${HEAD}export const f = (c: WideClient, o: CallOpts): Promise<number> => c.simulate(${tx}, o);`, called], // a sub-interface
      'app/y.ts': [`${HEAD}export const f = (c: Pick<ReadClient, 'simulate'>, o: CallOpts): Promise<number> => c.simulate(${tx}, o);`, called], // a Pick
      'app/t.ts': [`${HEAD}export const f = (c: ReadClient, o: CallOpts): Promise<number> => c.simulate.call(c, ${tx}, o);`, called],
      'chain/x.ts': [`${HEAD.replace('../chain/', './')}export const f = (c: ReadClient, o: CallOpts): Promise<number> => c.simulate(${tx}, o);`, called], // chain/ too
      'safety/a.ts': [`${HEAD}export const f = (c: ReadClient, o: CallOpts): Promise<number> => c['simulate'](${tx}, o);`, 'simulate reached by []'],
      'app/v.ts': [`${HEAD}export const f = (c: ReadClient, k: keyof ReadClient): unknown => c[k];`, 'simulate reached by []'],
      'safety/b.ts': [`${HEAD}export const f = (c: ReadClient): unknown => { const { simulate } = c; return simulate; };`, 'simulate taken off a read client'],
      'safety/c.ts': [`${HEAD}export const f = (c: ReadClient): unknown => { const { read, ...rest } = c; return [read, rest]; };`, 'simulate taken off a read client'], // a rest holds it
      'app/u.ts': [`${HEAD}export const f = (c: ReadClient): unknown => { let s: unknown = null; ({ simulate: s } = c); return s; };`, 'destructuring assignment'],
      'app/w.ts': [`${HEAD}export const f = (c: ReadClient): unknown => Reflect.get(c, 'simulate');`, 'the name simulate written as text'],
      'app/z.ts': [
        `${HEAD}interface Sim { simulate(tx: Uint8Array, o: CallOpts): Promise<number> }\nexport const f = (c: ReadClient, o: CallOpts): Promise<number> => { const s: Sim = c; return s.simulate(${tx}, o); };`,
        'a read client handed to a type whose simulate is another',
        'a member named simulate that is not',
      ],
      // 3f-3 (C60, s.19.12): these two were allowed until C60; a spread copies the client whole and a Pick without
      // simulate erases it, so both are flagged now (the C60 canary below has one case per shape)
      'app/g.ts': [`${HEAD}export const g = (c: ReadClient): ReadClient => ({ ...c });`, 'a read client spread'],
      'app/h.ts': [`${HEAD}export const h = (c: ReadClient): Pick<ReadClient, 'read'> => c;`, 'a read client erased to a type without its simulate'],
    };
    const ok: Record<string, string> = {
      'safety/probe.ts': `${HEAD}export const f = async (c: WideClient, o: CallOpts): Promise<number> => (await c.simulate(${tx}, o)) + (await c.read(o));`,
      'app/ok.ts': [
        HEAD,
        'export const f = (c: ReadClient, o: CallOpts): Promise<number> => c.read(o);',
        'export const k = (c: ReadClient): { readonly read: ReadClient["read"] } => { const { read } = c; return { read }; };',
      ].join('\n'),
      'chain/client.ts': CLIENT,
      'chain/rpc.ts': RPC,
      'chain/use.ts': "import { calls } from './rpc.ts';\nexport const x = calls.simulate(1);", // a look-alike inside chain/ is chain/'s own
    };
    const { program, srcRoot } = virtualProgram({ ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])), ...ok }, Object.keys(bad));
    const { problems, calls, clients } = simulateProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    assert.deepEqual(problems.filter((p) => Object.keys(ok).some((rel) => p.startsWith(`${rel}:`))), []);
    assert.equal(calls, 1, 'the one call in safety/probe.ts');
    assert.ok(clients >= 10, `the rule saw ${clients} values holding a read client`);
    // the allowed file itself, taking it as a value
    const asValue = virtualProgram({ 'chain/client.ts': CLIENT, 'safety/probe.ts': `${HEAD}export const f = (c: ReadClient): ReadClient['simulate'] => c.simulate;` });
    const asValueProblems = simulateProblems(asValue.program, asValue.srcRoot).problems;
    assert.ok(asValueProblems.length > 0 && asValueProblems.every((p) => p.startsWith(`safety/probe.ts: ${called}`)), asValueProblems.join('\n'));
    const none = virtualProgram({ 'app/ok.ts': 'export const x = 1;' });
    assert.deepEqual(simulateProblems(none.program, none.srcRoot).problems, ['chain/client.ts: declares ReadClient with its simulate member (the rule has nothing to check against)']);
  });

  it('CANARY: C60, a read client is never erased to a wider type outside chain/, one case per shape (PHASE3_DESIGN s.19.12, 3f-3)', () => {
    // Reading R30: s.19.12's list read shape by shape; "a Pick or intersection with it" also covers a union that has a
    // member holding it (`ReadClient | undefined`: the value still keeps its simulate where it lands), and an upcast to a
    // type that holds it (`as ReadClient`) is kept. chain/ is exempt (the client is chain/'s own), as for A3's look-alikes.
    const CLIENT = [
      'export interface CallOpts { readonly n: number }',
      'export interface ReadClient {',
      '  read(o: CallOpts): Promise<number>;',
      '  accounts(o: CallOpts): Promise<number>;',
      '  simulate(tx: Uint8Array, o: CallOpts): Promise<number>;',
      '}',
      'export interface WideClient extends ReadClient { more(): void }',
    ].join('\n');
    const HEAD = "import type { CallOpts, ReadClient, WideClient } from '../chain/client.ts';\n";
    const erased = 'a read client erased to a type without its simulate';
    const spread = 'a read client spread';
    const c60 = '(PHASE3_DESIGN s.19.12, C60)';
    const shapes: Record<string, string> = {
      // Object.values, Object.entries, Object.assign, Object.keys, Reflect.*
      'app/values.ts': `${HEAD}export const f = (c: ReadClient): unknown[] => Object.values(c);`,
      'app/entries.ts': `${HEAD}export const f = (c: ReadClient): unknown[] => Object.entries(c);`,
      'app/assign.ts': `${HEAD}export const f = (c: ReadClient): ReadClient => Object.assign({}, c);`,
      'app/assign2.ts': `${HEAD}export const f = (c: ReadClient, t: ReadClient): ReadClient => Object.assign(t, c);`,
      'app/keys.ts': `${HEAD}export const f = (c: ReadClient): string[] => Object.keys(c);`,
      'app/reflect.ts': `${HEAD}export const f = (c: ReadClient, k: string): unknown => Reflect.get(c, k);`,
      'app/reflect2.ts': `${HEAD}export const f = (c: ReadClient): unknown => Reflect.ownKeys(c);`,
      // a spread: into an object, into a Record, into an array, into a call
      'app/spread.ts': `${HEAD}export const f = (c: ReadClient): object => ({ ...c });`,
      'app/spread2.ts': `${HEAD}export const f = (c: ReadClient): Record<string, unknown> => { const r: Record<string, unknown> = { ...c }; return r; };`,
      'app/spread3.ts': `${HEAD}export const f = (c: ReadClient): unknown[] => [...c];`,
      'app/spread4.ts': `${HEAD}const g = (...xs: unknown[]): number => xs.length;\nexport const f = (c: ReadClient): number => g(...c);`,
      // as and satisfies to a type without it, the double cast included, and the old-style assertion
      'app/as.ts': `${HEAD}export const f = (c: ReadClient): unknown => c as unknown;`,
      'app/as2.ts': `${HEAD}export const f = (c: ReadClient): object => c as object;`,
      'app/as3.ts': `${HEAD}export const f = (c: ReadClient): Pick<ReadClient, 'read'> => c as unknown as Pick<ReadClient, 'read'>;`,
      'app/as4.ts': `${HEAD}export const f = (c: ReadClient): Pick<ReadClient, 'read'> => c as Pick<ReadClient, 'read'>;`,
      'app/as5.ts': `${HEAD}export const f = (c: ReadClient): unknown => <unknown>c;`,
      'app/sat.ts': `${HEAD}export const f = (c: ReadClient): object => c satisfies object;`,
      // a variable typed unknown, object, {}, any, a Record, a Pick without simulate
      'app/var1.ts': `${HEAD}export const f = (c: ReadClient): unknown => { const x: unknown = c; return x; };`,
      'app/var2.ts': `${HEAD}export const f = (c: ReadClient): object => { const x: object = c; return x; };`,
      'app/var3.ts': `${HEAD}export const f = (c: ReadClient): {} => { const x: {} = c; return x; };`,
      'app/var4.ts': `${HEAD}export const f = (c: ReadClient): number => { const x: any = c; return 1 + (x === null ? 0 : 1); };`,
      'app/var5.ts': `${HEAD}export const f = (c: ReadClient): number => { const x: Record<string, unknown> = c; return x === null ? 0 : 1; };`,
      'app/var6.ts': `${HEAD}export const f = (c: ReadClient): number => { const x: Pick<ReadClient, 'read' | 'accounts'> = c; return x === null ? 0 : 1; };`,
      'app/var7.ts': `${HEAD}export const f = (c: ReadClient): number => { let x: unknown = null; x = c; return x === null ? 0 : 1; };`,
      // a parameter typed so, a return, a property (named and shorthand), an array element
      'app/param.ts': `${HEAD}const use = (x: unknown): number => (x === null ? 0 : 1);\nexport const f = (c: ReadClient): number => use(c);`,
      'app/param2.ts': `${HEAD}const use = (x: Pick<ReadClient, 'read'>): number => (x === null ? 0 : 1);\nexport const f = (c: ReadClient): number => use(c);`,
      'app/param3.ts': `${HEAD}export const f = (c: ReadClient): string => JSON.stringify(c);`,
      'app/ret.ts': `${HEAD}export const f = (c: ReadClient): object => c;`,
      'app/ret2.ts': `${HEAD}export function f(c: WideClient): Pick<ReadClient, 'read'> { return c; }`,
      'app/prop.ts': `${HEAD}export const f = (c: ReadClient): { readonly client: Pick<ReadClient, 'read'> } => ({ client: c });`,
      'app/prop2.ts': `${HEAD}export const f = (client: ReadClient): { readonly client: unknown } => ({ client });`,
      'app/array.ts': `${HEAD}export const f = (c: ReadClient): readonly unknown[] => [c];`,
    };
    const bad: Record<string, readonly [string, ...string[]]> = Object.fromEntries(
      Object.entries(shapes).map(([rel, text]) => {
        const why = /spread[0-9]?\.ts$/.test(rel) ? spread : /(values|entries|assign2?|keys|reflect2?)\.ts$/.test(rel) ? 'a read client handed to' : erased;
        return [rel, [text, why, c60]];
      }),
    );
    const ok: Record<string, string> = {
      'app/ok.ts': [
        HEAD,
        // a Pick with simulate, an intersection, a union with it, the upcast, an untyped copy, a generic that keeps it
        "export const a = (c: ReadClient): Pick<ReadClient, 'read' | 'simulate'> => c;",
        "export const b = (c: ReadClient): number => { const x: ReadClient & { readonly tag?: number } = c; return x === null ? 0 : 1; };",
        'export const d = (c: ReadClient & { readonly tag: 1 }): ReadClient => c;',
        'export const e = (c: ReadClient, on: boolean): ReadClient | undefined => (on ? c : undefined);',
        'export const g = (c: WideClient): ReadClient => c as ReadClient;',
        'export const h = (c: ReadClient): ReadClient => { const x = c; return x; };',
        'export const i = (c: ReadClient): ReadClient => { const id = <T>(x: T): T => x; return id(c); };',
        // destructuring { read } (the destructuring rule judges what it takes), a member call
        "export const k = (c: ReadClient): ReadClient['read'] => { const { read } = c; return read; };",
        'export const m = (c: ReadClient, o: CallOpts): Promise<number> => c.read(o);',
        // a property typed as a Pick with simulate, named and shorthand (the probe's deps and data-plane's probeClient)
        "export const n = (c: ReadClient): { readonly client: Pick<ReadClient, 'accounts' | 'simulate'> } => ({ client: c });",
        "export const p = (client: ReadClient): { readonly client: Pick<ReadClient, 'accounts' | 'simulate'> } => ({ client });",
        "export const q = (deps: { readonly client: Pick<ReadClient, 'accounts' | 'simulate'> }): Pick<ReadClient, 'accounts' | 'simulate'> => deps.client;",
      ].join('\n'),
      // chain/ is the client's own: none of these is C60's
      'chain/own.ts': "import type { ReadClient } from './client.ts';\nexport const f = (c: ReadClient): unknown[] => Object.values(c);\nexport const g = (c: ReadClient): object => ({ ...c });\nexport const h = (c: ReadClient): unknown => c as unknown;",
      'chain/client.ts': CLIENT,
    };
    const { program, srcRoot } = virtualProgram({ ...shapes, ...ok }, Object.keys(shapes));
    const { problems } = simulateProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    assert.deepEqual(problems.filter((p) => Object.keys(ok).some((rel) => p.startsWith(`${rel}:`))), []);
    // each shape's problem is C60's and not A3's older messages only
    for (const rel of Object.keys(shapes)) {
      assert.ok(problems.some((p) => p.startsWith(`${rel}: `) && p.includes('C60')), `${rel} has a C60 problem`);
    }
  });

  it('CANARY: C60, a read client put into a container that no type keeps, then widened (review R3, security 1), one case per shape', () => {
    // Readings (review R3's fix round; numbered after probe.test.ts's R31 to R33):
    // R34 a read client first put into a container whose type no longer shows simulate (an untyped object, array,
    //     tuple, closure, function, class field, or a generic Map, Set, Promise, class or function, an array's push) is
    //     flagged where it goes in: the container's later widening (`const u: unknown = b`) is no value holding
    //     simulate, so it is not seen. A container whose own type is written out (`const a: ReadClient[] = [client]`,
    //     `const b: { c: ReadClient } = ...`, an annotated class field) takes the client where its type keeps it and is
    //     still not followed when widened later: not covered (C60 stays a tripwire; review is the guard there).
    // R35 a position with no contextual type is flagged unless it is an unannotated variable's initializer (the
    //     variable takes the client's type and is judged where it goes), a member's receiver (`client.accounts(...)`), or
    //     a test that hands nothing on (an operand of ===, !==, ==, !=, the left of instanceof, typeof, !). Kept few on
    //     purpose: with no type around them, a branch of ?:, the left of ?? or ||, a comma's operand and an expression
    //     statement are flagged too (conservative; checked once with throwaway cases, not kept as canaries).
    // R36 a client whose contextual type holds simulate only through a type parameter of the call it is an argument of
    //     (at any depth of array and object literals and spreads there) is flagged unless the call's own result still
    //     holds it (a generic that hands it back, `id(c)`, stays allowed, as the C60 canary above has it).
    const CLIENT = [
      'export interface CallOpts { readonly n: number }',
      'export interface ReadClient {',
      '  read(o: CallOpts): Promise<number>;',
      '  accounts(o: CallOpts): Promise<number>;',
      '  simulate(tx: Uint8Array, o: CallOpts): Promise<number>;',
      '}',
    ].join('\n');
    const HEAD = "import type { CallOpts, ReadClient } from '../chain/client.ts';\n";
    const untyped = 'a read client put where no type keeps it';
    const generic = 'a read client put into a generic';
    const erased = 'a read client erased to a type without its simulate';
    const wrap = (body: string): string => `${HEAD}export const f = (client: ReadClient): unknown => {\n  ${body}\n  const u: unknown = b;\n  return u;\n};`;
    const bad: Record<string, readonly [string, ...string[]]> = {
      // an untyped object literal, by a named property, by shorthand, nested
      'app/box-object.ts': [wrap('const b = { c: client };'), untyped],
      'app/box-shorthand.ts': [wrap('const b = { client };'), untyped],
      'app/box-nested.ts': [wrap('const b = { a: { c: client } };'), untyped],
      // an array, a tuple, a spread into an array
      'app/box-array.ts': [wrap('const b = [client];'), untyped],
      'app/box-tuple.ts': [wrap('const b = [1, client] as const;'), untyped],
      'app/box-spread.ts': [wrap('const b = [...[client]];'), untyped],
      // a closure, a function returning it, a class field
      'app/box-closure.ts': [wrap('const b = () => client;'), untyped],
      'app/box-function.ts': [wrap('function b() { return client; }'), untyped],
      'app/box-field.ts': [wrap('class H { readonly c = client; }\n  const b = new H();'), untyped],
      // a Map, a Set, a Promise, a generic class, a generic function
      'app/box-map.ts': [wrap('const b = new Map([[1, client]]);'), generic],
      'app/box-set.ts': [wrap('const b = new Set([client]);'), generic],
      'app/box-promise.ts': [wrap('const b = Promise.resolve(client);'), generic],
      'app/box-generic-class.ts': [wrap('class Box<T> { constructor(readonly v: T) {} }\n  const b = new Box(client);'), generic],
      'app/box-generic-fn.ts': [wrap('const box = <T>(x: T): { readonly v: T } => ({ v: x });\n  const b = box(client);'), generic],
      'app/box-push.ts': [wrap('const b: ReadClient[] = [];\n  b.push(client);'), generic],
      // a class whose constructor parameter is untyped or typed unknown (flagged before this round too)
      'app/box-class.ts': [wrap('class H { readonly v: unknown; constructor(v) { this.v = v; } }\n  const b = new H(client);'), erased],
      'app/box-class2.ts': [wrap('class H { constructor(readonly v: unknown) {} }\n  const b = new H(client);'), erased],
    };
    const ok: Record<string, string> = {
      // data-plane.ts's shape: the wiring destructured once, a method bound to it, probeClient handed to the probe's
      // client inside an object literal typed by the probe's deps
      'app/wire.ts': [
        HEAD,
        "import { createProbe, type ProbeService } from '../safety/probe.ts';",
        "export interface Wiring { readonly client: Pick<ReadClient, 'accounts' | 'read'>; readonly probeClient: Pick<ReadClient, 'accounts' | 'simulate'>; readonly n: number; tunables(): number }",
        'export const createSafety = (w: Wiring): { readonly probe: ProbeService; readonly read: (o: CallOpts) => Promise<number>; readonly t: () => number } => {',
        '  const { client, probeClient, n } = w; // each read once',
        '  const t = w.tunables.bind(w);',
        '  const probe = createProbe({ client: probeClient, n });',
        '  return { probe, read: (o: CallOpts): Promise<number> => client.read(o), t };',
        '};',
      ].join('\n'),
      // safety/probe.ts's shape: the deps kept in a typed state, the client's two calls by receiver, the one simulate
      'safety/probe.ts': [
        HEAD,
        "export interface ProbeDeps { readonly client: Pick<ReadClient, 'accounts' | 'simulate'>; readonly n: number }",
        'export interface ProbeService { run(o: CallOpts): Promise<number> }',
        'interface RunState { readonly d: ProbeDeps; tries: number }',
        'const tryHolder = async (st: RunState, o: CallOpts): Promise<number> => {',
        '  const { d } = st;',
        '  st.tries += 1;',
        '  const answer = await d.client.accounts(o);',
        '  return answer + (await d.client.simulate(new Uint8Array(1), o));',
        '};',
        'export function createProbe(d: ProbeDeps): ProbeService {',
        '  const run = async (o: CallOpts): Promise<number> => {',
        '    const st: RunState = { d, tries: 0 };',
        '    return tryHolder(st, o);',
        '  };',
        '  return Object.freeze({ run });',
        '}',
      ].join('\n'),
      // an unannotated variable, a receiver, the tests (===, !==, ==, !=, instanceof, typeof, !), a generic handing it back
      'app/ok.ts': [
        HEAD,
        'export const a = (client: ReadClient, o: CallOpts): Promise<number> => { const x = client; return x.read(o); };',
        'export const b = (client: ReadClient, o: CallOpts): Promise<number> => client.accounts(o);',
        "export const c = (client: ReadClient): boolean => client === null || client !== undefined || client == null || client != null || typeof client === 'object' || !client;",
        'export const d = (client: ReadClient): boolean => client instanceof Object;',
        'export const e = (client: ReadClient): ReadClient => { const id = <T>(x: T): T => x; const y = id(client); return y; };',
      ].join('\n'),
      'chain/client.ts': CLIENT,
    };
    const { program, srcRoot } = virtualProgram({ ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])), ...ok }, Object.keys(bad));
    const { problems, calls } = simulateProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    for (const rel of Object.keys(bad)) {
      assert.ok(problems.some((p) => p.startsWith(`${rel}: `) && p.includes('C60')), `${rel} has a C60 problem`);
    }
    assert.deepEqual(problems.filter((p) => Object.keys(ok).some((rel) => p.startsWith(`${rel}:`))), []);
    assert.equal(calls, 1, "the one client.simulate(...) in the probe's shape");
  });

  it("nothing in src/ calls the read client's simulate but safety/probe.ts (A3)", () => {
    const files = sourceFiles().map((rel) => path.join(SRC, rel));
    const { problems, clients } = simulateProblems(ts.createProgram(files, compilerOptions()), SRC);
    assert.deepEqual(problems, []);
    assert.ok(clients >= 3, `the rule saw ${clients} values holding a read client`);
  });

  it("CANARY: A4, the tagger, the data plane and the pool reader only from the engine and cli/; the probe's builder only from the probe; FOMO's addresses only from fomo/, ingest/ and app/", () => {
    const only = 'may be imported at runtime only by';
    const one = `${only} app/engine.ts and cli/`;
    flaggedFor([
      ['app/paper-step.ts', "import { createTagger } from './tags.ts'; export const f = createTagger;", one],
      ['app/x.ts', "import { createDataPlane } from './data-plane.ts'; export const f = createDataPlane;", one],
      ['app/entry-step.ts', "import { createPoolReader } from './pool-reader.ts'; export const f = createPoolReader;", `${only} app/data-plane.ts, app/engine.ts and cli/`],
      ['app/exit-step.ts', "import { createPoolReader } from './pool-reader.ts'; export const f = createPoolReader;", `${only} app/data-plane.ts, app/engine.ts and cli/`],
      ['app/Data-plane.ts', "import { createPoolReader } from './pool-reader.ts'; export const f = createPoolReader;", `${only} app/data-plane.ts, app/engine.ts and cli/`],
      ['app/data-plane.ts', "export { createPoolReader } from './pool-reader.ts';", only], // P136: it makes one, it hands no maker on
      ['app/Engine.ts', "import { createTagger } from './tags.ts'; export const f = createTagger;", one], // a look-alike importer
      ['app/x.ts', "import { createTagger } from './Tags.ts'; export const f = createTagger;", one], // case
      ['app/engine.ts', "export { createTagger } from './tags.ts';", only], // the allowed importer, but a re-export
      ['cli/x.ts', "export const load = async (): Promise<unknown> => import('../app/data-plane.ts');", 'with a static import'],
      ['safety/vet.ts', "import { buildSellTx } from './probe-tx.ts'; export const f = buildSellTx;", `${only} safety/probe.ts`],
      ['app/x.ts', "import { buildSellTx } from '../safety/probe-tx.ts'; export const f = buildSellTx;", `${only} safety/probe.ts`],
      ['safety/probe.ts', "export { buildSellTx } from './probe-tx.ts';", only],
      // 3f-2 (s.19.12): probeKeys as restricted as buildSellTx; a look-alike importer, a case, a dynamic import, a re-export of all
      ['safety/vet.ts', "import { probeKeys } from './probe-tx.ts'; export const f = probeKeys;", `${only} safety/probe.ts`],
      ['safety/Probe.ts', "import { buildSellTx } from './probe-tx.ts'; export const f = buildSellTx;", `${only} safety/probe.ts`],
      ['safety/x.ts', "import { buildSellTx } from './Probe-tx.ts'; export const f = buildSellTx;", `${only} safety/probe.ts`],
      ['safety/probe.ts', "export const load = async (): Promise<unknown> => import('./probe-tx.ts');", 'with a static import'],
      ['safety/probe.ts', "export * from './probe-tx.ts';", only],
      ['safety/x.ts', "import { FOMO_SIGNER } from '../fomo/addresses.ts'; export const a = FOMO_SIGNER;", `${only} fomo/, ingest/ and app/`],
      ['venues/x.ts', "import { FOMO_SIGNER } from '../fomo/addresses.ts'; export const a = FOMO_SIGNER;", `${only} fomo/, ingest/ and app/`],
      ['execution/x.ts', "import { FOMO_SIGNER } from '../fomo/addresses.ts'; export const a = FOMO_SIGNER;", `${only} fomo/, ingest/ and app/`],
      ['cli/x.ts', "import { FOMO_SIGNER } from '../fomo/addresses.ts'; export const a = FOMO_SIGNER;", `${only} fomo/, ingest/ and app/`],
      ['ingest/x.ts', "export { FOMO_SIGNER } from '../fomo/addresses.ts';", only], // an allowed importer, but a re-export
    ]);
    allows([
      ['app/engine.ts', "import { createTagger } from './tags.ts'; import { createDataPlane } from './data-plane.ts'; import { createPoolReader } from './pool-reader.ts'; export const f = [createTagger, createDataPlane, createPoolReader];"],
      ['cli/x.ts', "import { createTagger } from '../app/tags.ts'; export const f = createTagger;"],
      ['app/data-plane.ts', "import { createPoolReader } from './pool-reader.ts'; export const f = createPoolReader;"], // P136 (step 3h-5)
      ['safety/probe.ts', "import { buildSellTx } from './probe-tx.ts'; export const f = buildSellTx;"],
      ['safety/x.ts', "import type { ProbeTx } from './probe-tx.ts'; export type T = ProbeTx;"],
      ['safety/probe.ts', "import { buildSellTx, probeKeys } from './probe-tx.ts'; export const f = [buildSellTx, probeKeys];"],
      ['safety/vet.ts', "import type { BuildRefusal, CurveSell, SwapSell } from './probe-tx.ts'; export type T = [BuildRefusal, CurveSell, SwapSell];"],
      ['app/x.ts', "import type { Tagger } from './tags.ts'; export type T = Tagger;"],
      ['fomo/x.ts', "import { FOMO_SIGNER } from './addresses.ts'; export const a = FOMO_SIGNER;"],
      ['ingest/notes.ts', "import { FOMO_SIGNER } from '../fomo/addresses.ts'; export const a = FOMO_SIGNER;"],
      ['app/x.ts', "import { FOMO_SIGNER } from '../fomo/addresses.ts'; export const a = FOMO_SIGNER;"],
    ]);
  });

  it('CANARY: A4 (step 3g-1, PHASE3_DESIGN s.20.1), the router labels only from ingest/logs.ts; A12, venues/labels.ts imports core/solana.ts and nothing else', () => {
    const only = 'venues/labels.ts may be imported at runtime only by ingest/logs.ts';
    flaggedFor([
      // s.20.1's canaries: the probe's builder, the paper model, the trade reader and an app/ file, each by name
      ['safety/probe-tx.ts', "import { ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;", only],
      ['execution/paper-model.ts', "import { ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;", only],
      ['fomo/trades.ts', "import { ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;", only],
      ['app/x.ts', "import { ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;", only],
      // the other forms of import, from a disallowed file: a namespace, a default, a dynamic import, a re-export
      ['safety/probe.ts', "import * as labels from '../venues/labels.ts';\nexport const f = labels;", only],
      ['ingest/notes.ts', "import labels from '../venues/labels.ts';\nexport const f = labels;", only],
      ['fomo/trades.ts', "export const load = async (): Promise<unknown> => import('../venues/labels.ts');", only],
      ['venues/events.ts', "export { ROUTER_LABELS } from './labels.ts';", only],
      ['venues/programs.ts', "export * from './labels.ts';", only],
      ['ingest/notes.ts', "import { type RouterLabel, ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;\nexport type L = RouterLabel;", only], // survives type stripping
      // a look-alike importer and a case variant of the target
      ['ingest/Logs.ts', "import { ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;", only],
      ['ingest/logs2.ts', "import { ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;", only],
      ['app/x.ts', "import { ROUTER_LABELS } from '../venues/Labels.ts';\nexport const f = ROUTER_LABELS;", 'venues/Labels.ts may be imported at runtime only by ingest/logs.ts'], // the rule names the target as written
      // the allowed importer may not hand the labels on: no value re-export, no dynamic import
      ['ingest/logs.ts', "export { ROUTER_LABELS } from '../venues/labels.ts';", only],
      ['ingest/logs.ts', "export * from '../venues/labels.ts';", only],
      ['ingest/logs.ts', "export const load = async (): Promise<unknown> => import('../venues/labels.ts');", 'with a static import'],
    ]);
    allows([
      ['ingest/logs.ts', "import { ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;"],
      ['ingest/logs.ts', "import { ROUTER_LABELS, type RouterLabel } from '../venues/labels.ts';\nexport type { RouterLabel } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;\nexport type L = RouterLabel;"],
      ['fomo/trades.ts', "import type { RouterLabel } from '../venues/labels.ts';\nexport type R = RouterLabel | 'jupiter-v6' | 'direct' | 'other';"],
      ['safety/probe.ts', "import type { RouterLabel } from '../venues/labels.ts';\nexport type R = RouterLabel;"],
      ['app/x.ts', "export type { RouterLabel } from '../venues/labels.ts';"],
    ]);
    const runs = 'may import at runtime only core/solana.ts';
    flaggedFor([
      ['venues/labels.ts', "import { base58Exact } from '../core/encode.ts';\nexport const f = base58Exact;", runs],
      ['venues/labels.ts', "import { PROGRAMS } from './programs.ts';\nexport const f = PROGRAMS;", runs],
      ['venues/labels.ts', "import { key } from './bytes.ts';\nexport const f = key;", runs],
      ['venues/labels.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
      ['venues/labels.ts', "export const load = async (): Promise<unknown> => import('./events.ts');", runs],
      ['venues/labels.ts', "export { PROGRAMS } from './programs.ts';", runs],
      ['venues/Labels.ts', "import { PROGRAMS } from './programs.ts';\nexport const f = PROGRAMS;", runs], // a look-alike name
    ]);
    assert.deepEqual(checkSource('venues/labels.ts', "import { address, type Address } from '../core/solana.ts';\nexport const f: (v: unknown) => Address = address;"), []);
  });

  it('CANARY: A5, the money path imports nothing of safety/, fomo/ or ingest/ at runtime (strategies/: types only), and those reach no storage/', () => {
    flaggedFor([
      ['execution/x.ts', "import { vet } from '../safety/vet.ts'; export const f = vet;", 'execution/ may not import safety/'],
      ['exits/x.ts', "import { flowOf } from '../fomo/flow.ts'; export const f = flowOf;", 'exits/ may not import fomo/'],
      ['risk/x.ts', "import { parseLogs } from '../ingest/logs.ts'; export const f = parseLogs;", 'risk/ may not import ingest/'],
      ['strategies/x.ts', "import { flowOf } from '../fomo/flow.ts'; export const f = flowOf;", 'strategies/ may not import fomo/'],
      ['strategies/x.ts', "import { vet } from '../safety/vet.ts'; export const f = vet;", 'strategies/ may not import safety/'],
      ['safety/x.ts', "import { readBook } from '../storage/repo-book.ts'; export const f = readBook;", 'safety/ may not import storage/'],
      ['fomo/x.ts', "import { x } from '../storage/repo-flow.ts'; export const f = x;", 'fomo/ may not import storage/'],
      ['ingest/x.ts', "import { x } from '../storage/repo-safety.ts'; export const f = x;", 'ingest/ may not import storage/'],
      ['safety/x.ts', "import { x } from '../config/tunables.ts'; export const f = x;", 'safety/ may not import config/'],
    ]);
    allows([
      ['strategies/x.ts', "import type { Flow } from '../fomo/flow.ts'; export type F = Flow;"],
      ['safety/x.ts', "import type { StoredVerdict } from '../storage/repo-safety.ts'; export type V = StoredVerdict;"],
      ['safety/x.ts', "import { HARD_CAPS } from '../config/caps.ts'; export const c = HARD_CAPS;"],
    ]);
  });

  it('CANARY: A7, a time guard or a guarded clock made through a type predicate, a generic call, a module namespace or any (C14)', () => {
    const GUARD = [
      'interface WallClock { now(): number }',
      'declare const guarded: unique symbol;',
      'export interface GuardedClock extends WallClock { readonly [guarded]: true }',
      'export interface TimeGuard { trusted(now: number): boolean }',
      "export type TimeVerdict = 'trusted' | 'no-reading';",
      'export interface VerdictGuard extends TimeGuard { verdict(now: number): TimeVerdict }',
    ].join('\n');
    const HEAD = "import type { GuardedClock, TimeGuard, VerdictGuard } from './time-guard.ts';\n";
    const pred = 'a type predicate or assertion signature that makes a time guard or a guarded clock';
    const gen = 'a generic call that makes a time guard or a guarded clock from nothing';
    const ns = 'a module namespace that is a time guard or a guarded clock';
    const mod = 'a module whose exports make a time guard or a guarded clock';
    const anyIn = 'a value of type any where a time guard or a guarded clock is expected';
    const bad: Record<string, readonly [string, ...string[]]> = {
      'app/p1.ts': [`${HEAD}export const isGuard = (x: unknown): x is TimeGuard => typeof x === 'object' && x !== null;`, pred],
      'app/p2.ts': [`${HEAD}export function assertClock(x: { now(): number }): asserts x is GuardedClock { if (x.now() < 0) { throw new RangeError('x'); } }`, pred],
      'app/p3.ts': [`${HEAD}export const pick = (xs: readonly unknown[]): TimeGuard[] => xs.filter((x): x is TimeGuard => x !== null);`, pred],
      'app/p4.ts': [`${HEAD}interface Holder { readonly g: TimeGuard }\nexport const isHolder = (x: object): x is Holder => 'g' in x;`, pred], // one inside
      'app/p5.ts': [`${HEAD}export const up = (x: GuardedClock | { now(): number }): x is GuardedClock => x.now() > 0;`, pred], // a plain clock among the inputs
      'app/c1.ts': [`${HEAD}const id = <T>(x: unknown): T => x as T;\nexport const g = id<TimeGuard>(1);`, gen],
      'app/c2.ts': [`${HEAD}const id = <T>(x: unknown): T => x as T;\nexport const g: VerdictGuard = id(1);`, gen],
      'app/c3.ts': [`${HEAD}const none = <T>(): T | null => null;\nexport const d: { readonly clock: GuardedClock | null } = { clock: none() };`, gen],
      'app/fake-guard.ts': ['export function trusted(_now: number): boolean { return true; }', mod],
      'app/n1.ts': [`${HEAD}import * as fake from './fake-guard.ts';\nexport const g: TimeGuard = fake;`, ns],
      'app/n2.ts': ["export * as fake from './fake-guard.ts';", ns],
      'app/a1.ts': [`${HEAD}export const g: TimeGuard = JSON.parse('{}');`, anyIn],
      'app/a2.ts': [`${HEAD}interface Deps { readonly clock: GuardedClock; readonly n: number }\nexport const d: Deps = { clock: JSON.parse('{}'), n: 1 };\nexport const e: Deps = JSON.parse('{}');`, anyIn],
      'app/a3.ts': [`${HEAD}export const use = (f: (c: GuardedClock) => number): number => f(JSON.parse('1'));`, anyIn],
      'app/a4.ts': [`${HEAD}export const gs: Promise<TimeGuard[]> = Promise.resolve(JSON.parse('[]'));`, anyIn],
    };
    const ok: Record<string, string> = {
      'app/ok.ts': [
        HEAD,
        'export const isG = (x: TimeGuard | null | undefined): x is TimeGuard => x !== null && x !== undefined;', // a narrowing
        "export const isV = (x: TimeGuard): x is VerdictGuard => 'verdict' in x;",
        'export const frozen = (g: TimeGuard): Readonly<TimeGuard> => Object.freeze(g);', // the input is one
        'export const first = (gs: readonly TimeGuard[]): TimeGuard | undefined => gs.find((g) => g.trusted(1));', // the receiver holds them
        'export const clocks = (ds: readonly { readonly clock: GuardedClock }[]): GuardedClock[] => ds.map((d) => d.clock);', // a callback's result
        'export const later = (g: TimeGuard): Promise<TimeGuard> => Promise.resolve(g);',
        "export const n = (x: unknown): x is number => typeof x === 'number';",
        "export const parsed: number = JSON.parse('1');",
        'export const sure = (c: GuardedClock): number => c.now();',
      ].join('\n'),
    };
    const { program, srcRoot } = virtualProgram({ 'app/time-guard.ts': GUARD, ...Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text])), ...ok }, Object.keys(bad));
    const { problems, calls } = timeGuardProblems(program, srcRoot);
    typedFlaggedFor(problems, bad);
    assert.deepEqual(problems.filter((p) => p.startsWith('app/ok.ts:') || p.startsWith('app/time-guard.ts:')), []);
    assert.ok(calls >= 15, `the rule saw ${calls} calls`);
  });

  it('CANARY: A9, the safety and flow records import at run time only codec.ts, repo-util.ts, schema-v4.ts and the error class; the database only as types (s.22.8)', () => {
    const runs = 'may import at runtime only storage/codec.ts, storage/repo-util.ts, storage/schema-v4.ts, core/storage-error.ts';
    const files = ['storage/repo-safety.ts', 'storage/repo-flow.ts'] as const;
    for (const file of files) {
      const other = file === files[0] ? './repo-flow.ts' : './repo-safety.ts';
      const targets = ['./sqlite.ts', './schema-v3.ts', other, './repo-flags.ts', './repo-book.ts', './repo-shadow.ts', '../core/redact.ts', 'node:fs', '../core/tags.ts'];
      flaggedFor(
        targets.flatMap((spec): (readonly [string, string, string])[] => [
          [file, `import { x } from '${spec}';\nexport const f = x;`, runs],
          [file, `import * as m from '${spec}';\nexport const f = m;`, runs],
          [file, `import m from '${spec}';\nexport const f = m;`, runs],
          [file, `import '${spec}';`, runs],
          [file, `export const load = async (): Promise<unknown> => import('${spec}');`, runs],
          [file, `export { x } from '${spec}';`, runs],
          [file, `export * from '${spec}';`, runs],
          [file, `import { type X } from '${spec}';\nexport type T = X;`, runs], // survives type stripping
          [file.replace('repo-', 'Repo-'), `import { x } from '${spec}';\nexport const f = x;`, runs], // a look-alike name
        ]),
      );
      flaggedFor([
        [file, "import { x } from './Repo-Flags.ts';\nexport const f = x;", runs], // case
        [file, "import { StorageError, type Tx } from './sqlite.ts';\nexport const f = (_tx: Tx): StorageError => new StorageError('bad-param', 'x');", runs], // the class by its old door
      ]);
      assert.deepEqual(RUNTIME_IMPORTS_ONLY[file]?.files, ['storage/codec.ts', 'storage/repo-util.ts', 'storage/schema-v4.ts', 'core/storage-error.ts'], "s.22.8's list, no more");
      allows([
        [
          file,
          [
            "import { StorageError } from '../core/storage-error.ts';",
            "import type { Lamports } from '../core/units.ts';",
            "import { amountParam } from './codec.ts';",
            "import { expectChanges } from './repo-util.ts';",
            "import { SCHEMA_V4_COPIES } from './schema-v4.ts';",
            "import type { Reader, Tx } from './sqlite.ts';",
            'export const f = [amountParam, expectChanges, SCHEMA_V4_COPIES, StorageError];',
            'export type T = [Lamports, Reader, Tx];',
          ].join('\n'),
        ],
      ]);
    }
  });

  const OWN = 'only inserts into its own tables and deletes past retention (A9)';
  const SAFETY = 'storage/repo-safety.ts';
  const FLOW = 'storage/repo-flow.ts';
  const refusedFor = (rel: string, sql: string, why: string): void => {
    const problems = writeProblems(rel, sql);
    assert.ok(problems.some((p) => p.startsWith(`${rel}: `) && p.includes(why)), `should refuse ${rel} because "${why}": ${sql}\n  got: ${problems.join('\n  got: ')}`);
  };
  const VERDICT_DELETE = 'DELETE FROM safety_verdicts WHERE at < ? AND id < (SELECT min(id) FROM safety_verdicts) + 1000';
  const FLOW_DELETE = 'DELETE FROM flow_minutes WHERE at < ? AND at < (SELECT min(at) FROM flow_minutes) + 3600000';
  const HOUR_DELETE = 'DELETE FROM flow_baselines WHERE hour < ?';

  it('CANARY: A9, each record file writes its own tables only, nobody else writes them, and none is changed (s.22.8)', () => {
    assert.deepEqual({ ...OWN_TABLES }, { [SAFETY]: ['safety_verdicts'], [FLOW]: ['flow_minutes', 'flow_baselines'] }, 'the list is exact');
    for (const [file, theirs] of [[SAFETY, 'flow_minutes'], [SAFETY, 'flow_baselines'], [FLOW, 'safety_verdicts']] as const) {
      refusedFor(file, `INSERT INTO ${theirs} (at) VALUES (?)`, OWN);
      refusedFor(file, `DELETE FROM ${theirs} WHERE at < ?`, OWN);
      refusedFor(file, `SELECT at FROM ${theirs}; DELETE FROM ${theirs}`, OWN);
    }
    for (const file of [SAFETY, FLOW]) {
      for (const sql of [
        'INSERT INTO intents (id) VALUES (?)',
        'INSERT INTO halt_reasons (reason, set_at, set_audit_id) VALUES (?, ?, ?)',
        'DELETE FROM halt_reasons WHERE reason = ?',
        'INSERT INTO entry_bans (kind, key, until, reason, set_at) VALUES (?, ?, ?, ?, ?)',
        'INSERT INTO shadow_fills (order_id, kind) VALUES (?, ?)',
        'INSERT INTO flow_windows (mint, at) VALUES (?, ?)', // no table of ours
        'UPDATE halt_reasons SET reason = ?',
        // what this reader does not know is refused, not passed
        'WITH old AS (SELECT 1) DELETE FROM halt_reasons',
        'DROP TABLE halt_reasons',
        'CREATE TABLE x (a TEXT) STRICT',
        'PRAGMA user_version',
        '',
      ]) {
        refusedFor(file, sql, OWN);
      }
      const [table = ''] = OWN_TABLES[file] ?? [];
      for (const sql of [
        `UPDATE ${table} SET at = ? WHERE at = ?`,
        `UPDATE ${table} SET at = ?`,
        `INSERT INTO ${table} (at) VALUES (?) RETURNING at`,
        `INSERT INTO ${table} (at) SELECT at FROM ${table}`,
        `WITH x AS (SELECT 1 AS n) INSERT INTO ${table} (at) SELECT n FROM x`,
        `INSERT INTO ${table} (at) VALUES (?); DELETE FROM ${table}`,
        `INSERT INTO ${table} (at) VALUES (?); DROP TABLE halt_reasons`, // a second statement no write reader knows
        'SELECT 1; DROP TABLE halt_reasons',
        `INSERT INTO '${table}' (at) VALUES (?)`,
        `INSERT INTO main.${table} (at) VALUES (?)`,
        `INSERT INTO ${table} DEFAULT VALUES`,
      ]) {
        refusedFor(file, sql, OWN);
      }
    }
    for (const table of ['safety_verdicts', 'flow_minutes', 'flow_baselines']) {
      const owner = table === 'safety_verdicts' ? 'repo-safety.ts' : 'repo-flow.ts';
      for (const sql of [`INSERT INTO ${table} (at) VALUES (?)`, `DELETE FROM ${table} WHERE at < ?`, `UPDATE "${table}" SET at = 0`]) {
        refusedFor('storage/repo-x.ts', sql, `only ${owner} writes ${table} (A9)`);
      }
    }
    assert.deepEqual(writeProblems('storage/repo-x.ts', 'INSERT INTO halt_reasons (reason, set_at, set_audit_id) VALUES (?, ?, ?)'), [], 'other files keep their rules');
    for (const [file, sql] of [
      [SAFETY, 'INSERT INTO safety_verdicts (at, mint, venue) VALUES (?, ?, ?)'],
      [SAFETY, 'insert into\n  "safety_verdicts" (at, mint)\nvalues (?, ?)'],
      [FLOW, 'INSERT INTO flow_minutes (at, mint, minutes) VALUES (?, ?, ?)'],
      [FLOW, 'INSERT INTO flow_minutes (at, mint, minutes) VALUES (?, ?, 1), (?, ?, 5), (?, ?, 15)'],
      [FLOW, 'SELECT max(at) AS newest FROM flow_minutes'],
      [FLOW, 'SELECT hour, decode_bps FROM (SELECT hour, decode_bps FROM flow_baselines WHERE hour >= ? AND hour < ? ORDER BY hour DESC LIMIT 168) ORDER BY hour'],
    ] as const) {
      assert.deepEqual(writeProblems(file, sql), [], sql);
    }
  });

  it('the write reader takes the whole WHERE of a DELETE, a subquery in it included (s.22.8)', () => {
    const whereOf = (sql: string): string[] => sqlWrites(sqlTokens(sql)).map((w) => `${w.kind} ${String(w.table)}: ${w.where.map((t) => t.text).join(' ')}`);
    assert.deepEqual(whereOf(VERDICT_DELETE), ['delete safety_verdicts: at < ? and id < ( select min ( id ) from safety_verdicts ) + 1000']);
    assert.deepEqual(whereOf('DELETE FROM t WHERE a < (SELECT b FROM u WHERE c = ? ORDER BY b LIMIT 1) OR d = ? RETURNING a'), ['delete t: a < ( select b from u where c = ? order by b limit 1 ) or d = ?']);
    assert.deepEqual(whereOf('DELETE FROM t WHERE a IN (SELECT b FROM (SELECT b FROM u ORDER BY b) LIMIT 5) AND e = 1'), ['delete t: a in ( select b from ( select b from u order by b ) limit 5 ) and e = 1']);
  });

  it('CANARY: A9, the three deletes token by token, and no other (s.22.3, s.22.8)', () => {
    assert.deepEqual({ ...OWN_DELETES }, { [SAFETY]: [VERDICT_DELETE], [FLOW]: [FLOW_DELETE, HOUR_DELETE] }, "s.22.3's texts");
    for (const [file, sql] of [[SAFETY, VERDICT_DELETE], [FLOW, FLOW_DELETE], [FLOW, HOUR_DELETE]] as const) {
      assert.deepEqual(writeProblems(file, sql), [], sql);
      assert.deepEqual(writeProblems(file, sql.toLowerCase().replaceAll(' ', '\n  ')), [], 'case and spaces are free');
      const table = sql.split(' ')[2] ?? '';
      const column = table === 'flow_baselines' ? 'hour' : 'at';
      const bad = [
        `DELETE FROM ${table}`,
        `DELETE FROM ${table} WHERE mint = ?`,
        `DELETE FROM ${table} WHERE 1 = 1`,
        `${sql} OR 1 = 1`,
        `DELETE FROM ${table} WHERE 1 = 1 OR ${sql.slice(sql.indexOf('WHERE ') + 6)}`,
        `${sql} RETURNING ${column}`,
        `${sql} LIMIT 5`,
        `${sql} -- a remark\n OR 1`,
        `${sql}; DELETE FROM ${table}`,
        `WITH x AS (SELECT 1) ${sql}`,
        `EXPLAIN ${sql}`,
        sql.replace(`FROM ${table}`, `FROM ${table} AS t`),
        sql.replace(`FROM ${table}`, `FROM main.${table}`),
        sql.replace(`FROM ${table}`, `FROM '${table}'`),
        sql.replace('< ?', '<= ?'),
        sql.replace('< ?', '> ?'),
        sql.replace('< ?', '< ?1'),
        sql.replace('< ?', '< 9999999999999'),
        sql.replace(`${column} < ?`, `NOT ${column} < ?`),
      ];
      if (table !== 'flow_baselines') {
        bad.push(
          `DELETE FROM ${table} WHERE ${column} < ?`, // no bound on one pass
          sql.replace(' AND ', ' OR '),
          sql.replace('min(', 'max('),
          sql.replace(/\+ (\d+)$/, '+ ?'),
          sql.replace(/\+ (\d+)$/, '+ $10'),
          sql.replace(/\+ (\d+)$/, "+ '$1'"),
          sql.replace(/\) \+ /, ' WHERE 1 = 0) + '), // the subquery read too, not only counted
          sql.replace(/\(SELECT .*\)/, '(SELECT 1 OR 1)'),
          sql.replace(/\(SELECT .*\)/, '(SELECT min(id) FROM intents)'),
          sql.replace(/\(SELECT .*\)/, '((SELECT 1) OR (SELECT 2))'),
          sql.replace(/ AND .*$/, ' AND mint IN (SELECT mint FROM positions)'),
        );
      }
      for (const text of bad) {
        assert.notEqual(text, sql);
        refusedFor(file, text, OWN);
      }
      refusedFor(file === SAFETY ? FLOW : SAFETY, sql, OWN);
    }
  });

  it('CANARY: A9, ON CONFLICT (hour) DO NOTHING at the end of the hour\'s INSERT and nowhere else (s.22.8)', () => {
    const HOUR = 'INSERT INTO flow_baselines (hour, decode_bps) VALUES (?, ?)';
    assert.deepEqual(writeProblems(FLOW, `${HOUR} ON CONFLICT (hour) DO NOTHING`), []);
    for (const [file, sql] of [
      [FLOW, 'INSERT INTO flow_minutes (at, mint) VALUES (?, ?) ON CONFLICT (at, mint, minutes) DO NOTHING'], // it would hide a lost row
      [FLOW, 'INSERT INTO flow_minutes (at, mint) VALUES (?, ?) ON CONFLICT (hour) DO NOTHING'],
      [SAFETY, 'INSERT INTO safety_verdicts (id, at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING'],
      [FLOW, `${HOUR} ON CONFLICT DO NOTHING`],
      [FLOW, `${HOUR} ON CONFLICT (hour) DO UPDATE SET decode_bps = excluded.decode_bps`],
      [FLOW, `${HOUR} ON CONFLICT (hour) WHERE 1 DO NOTHING`],
      [FLOW, `${HOUR} ON CONFLICT (hour) DO NOTHING ON CONFLICT (hour) DO NOTHING`],
      [FLOW, `${HOUR} ON CONFLICT (hour) DO NOTHING RETURNING hour`],
      [FLOW, 'INSERT OR IGNORE INTO flow_baselines (hour) VALUES (?)'],
      [FLOW, 'INSERT OR REPLACE INTO flow_baselines (hour) VALUES (?)'],
      [FLOW, 'REPLACE INTO flow_baselines (hour) VALUES (?)'],
      [SAFETY, 'INSERT OR REPLACE INTO safety_verdicts (id) VALUES (?)'],
    ] as const) {
      refusedFor(file, sql, OWN);
    }
    const conflict = 'no OR REPLACE, OR IGNORE or other conflict clause';
    for (const file of [SAFETY, FLOW]) {
      const [table = ''] = OWN_TABLES[file] ?? [];
      flaggedFor(['INSERT OR REPLACE INTO', 'INSERT OR IGNORE INTO', 'REPLACE INTO'].map((how) => [file, `export const Q = '${how} ${table} (at) VALUES (?)';`, conflict] as const));
    }
  });

  it('CANARY: A18, a stored verdict is never read: safety_verdicts in no SQL but repo-safety.ts\'s INSERT and DELETE (s.22.8, C99)', () => {
    const rule = "A18: a stored verdict is never read: safety_verdicts stands in no SQL but schema-v4.ts's and repo-safety.ts's INSERT and DELETE";
    for (const sql of [
      'SELECT verdict FROM safety_verdicts',
      "SELECT count(*) AS n FROM safety_verdicts WHERE mint = ? AND verdict = 'pass'",
      'SELECT f.mint AS mint FROM flow_minutes f JOIN safety_verdicts v ON v.mint = f.mint',
      'SELECT f.mint AS mint FROM flow_minutes f, main.safety_verdicts v',
      'SELECT verdict FROM Safety_Verdicts',
      'SELECT verdict FROM "SAFETY_VERDICTS"',
      'SELECT verdict FROM [safety_verdicts]',
      'SELECT verdict FROM `safety_Verdicts`',
      "SELECT verdict FROM 'Safety_verdicts'", // SQLite takes a text for a table's name here
      'WITH v AS (SELECT mint FROM safety_verdicts) SELECT mint FROM v',
      'SELECT EXISTS (SELECT 1 FROM safety_verdicts) AS n',
      'DELETE FROM flow_minutes WHERE mint IN (SELECT mint FROM safety_verdicts)',
      'INSERT INTO safety_verdicts (mint) SELECT mint FROM safety_verdicts',
      'INSERT INTO safety_verdicts (mint) VALUES (?) RETURNING verdict',
      'INSERT INTO flow_minutes (mint) SELECT mint FROM safety_verdicts',
      'DELETE FROM safety_verdicts WHERE at < ? RETURNING verdict',
      "UPDATE safety_verdicts SET verdict = 'pass'",
    ]) {
      for (const file of [SAFETY, FLOW, 'storage/repo-explain.ts', 'storage/repo-orders.ts', 'storage/Repo-safety.ts']) {
        refusedFor(file, sql, rule);
      }
      // in any other file the name in a text is enough, whoever runs it
      flaggedFor(['storage/repo-explain.ts', 'app/x.ts', 'cli/x.ts', 'reports/x.ts', 'storage/Repo-safety.ts', 'storage/schema-v5.ts'].map((rel) => [rel, `export const Q = ${JSON.stringify(sql)};`, rule] as const));
    }
    // the two statements that may name it may do so in their own file only
    for (const sql of [VERDICT_DELETE, 'INSERT INTO safety_verdicts (at, mint) VALUES (?, ?)']) {
      assert.deepEqual(writeProblems(SAFETY, sql), []);
      refusedFor('storage/repo-explain.ts', sql, rule);
      refusedFor(FLOW, sql, rule);
    }
    flaggedFor([
      ['app/x.ts', 'export const q = (c: string): string => `SELECT ${c} FROM safety_verdicts`;', rule],
      ['app/x.ts', 'export const q = (c: string): string => `SELECT v FROM safety_verdicts WHERE ${c} = 1`;', rule],
      ['app/x.ts', 'export const q = (c: string): string => `SELECT ${c} FROM safety_verdicts WHERE ${c} = 1`;', rule],
      ['app/x.ts', "export const q = 'SELECT v FROM safety\\u005fverdicts';", rule],
    ]);
    allows([
      ['storage/schema-v4.ts', "export const S = 'CREATE TABLE safety_verdicts (id INTEGER) STRICT';"],
      [SAFETY, "export const Q = 'INSERT INTO safety_verdicts (at) VALUES (?)';"],
      ['app/x.ts', "// safety_verdicts is never read here\nexport const f = 'verdict-row';"],
    ]);
    for (const [rel, sql] of [['storage/repo-explain.ts', 'SELECT id FROM intents'], [FLOW, 'SELECT hour FROM flow_baselines'], [SAFETY, 'SELECT 1 AS x']] as const) {
      assert.deepEqual(writeProblems(rel, sql), [], sql);
    }
  });

  it('CANARY: A9 and A18 read what a call adds up to, and addHour alone runs the conflict clause (typed)', () => {
    const STUB = [
      'export type SqlParam = string | bigint | null;',
      'export interface Reader { get(sql: string, ...p: SqlParam[]): unknown; all(sql: string, ...p: SqlParam[]): readonly unknown[]; }',
      'export interface Tx extends Reader { run(sql: string, ...p: SqlParam[]): number; script(sql: string): void; }',
      'export interface Db extends Reader { transaction<T>(fn: (tx: Tx) => T): T; }',
    ].join('\n');
    const HEAD = "import type { Reader, Tx } from './sqlite.ts';\n";
    const rule = 'A18: a stored verdict is never read';
    const inHour = 'ON CONFLICT (hour) DO NOTHING runs only in addHour (A9)';
    const UPSERT = "const ADD = 'INSERT INTO flow_baselines (hour) VALUES (?) ON CONFLICT (hour) DO NOTHING';\n";
    const program = (files: Readonly<Record<string, string>>): TypedRuleResult => {
      const v = virtualProgram({ 'storage/sqlite.ts': STUB, ...files });
      return sqlProblems(v.program, v.srcRoot);
    };
    const bad: Record<string, readonly [string, ...string[]]> = {
      'storage/repo-explain.ts': [`${HEAD}const T = 'safety_' + 'verdicts';\nexport const f = (r: Reader): unknown => r.get(\`SELECT verdict FROM \${T}\`);`, rule], // no text holds the whole name
      'storage/repo-orders.ts': [`${HEAD}import { NAME } from './repo-safety.ts';\nexport const f = (r: Reader): unknown => r.all('SELECT mint FROM ' + NAME);`, rule],
      'storage/repo-safety.ts': [`${HEAD}export const NAME = 'safety_verdicts';\nexport const f = (tx: Tx): unknown => tx.get('SELECT verdict FROM ' + NAME);`, rule],
      'storage/repo-flow.ts': [
        `${HEAD}${UPSERT}const ALL = 'DELETE FROM flow_' + 'minutes';\nexport const f = (tx: Tx): number => tx.run(ADD, 1n) + tx.run(ALL);\nexport const g = (tx: Tx): unknown => tx.get('DELETE FROM flow_baselines WHERE hour < ? RETURNING hour', 1n);`,
        inHour,
        OWN,
      ],
    };
    typedFlaggedFor(program(Object.fromEntries(Object.entries(bad).map(([rel, [text]]) => [rel, text]))).problems, bad);
    const good = program({
      [SAFETY]: [
        HEAD,
        "const COLUMNS = 'at, mint';",
        'const ADD = `INSERT INTO safety_verdicts (${COLUMNS}) VALUES (?, ?)`;',
        `const PRUNE = '${VERDICT_DELETE}';`,
        'export function addVerdict(tx: Tx, at: bigint): void { tx.run(ADD, at, null); }',
        'export function pruneVerdicts(tx: Tx, at: bigint): number { return tx.run(PRUNE, at); }',
      ].join('\n'),
      [FLOW]: [
        HEAD,
        UPSERT,
        "const NEWEST = 'SELECT max(at) AS newest FROM flow_minutes';",
        "const ROW = 'INSERT INTO flow_minutes (at) VALUES (?)';",
        `const OLD_ROWS = '${FLOW_DELETE}';`,
        `const OLD_HOURS = '${HOUR_DELETE}';`,
        'export function addFlowSample(tx: Tx, at: bigint): boolean { return tx.get(NEWEST) === null && tx.run(ROW, at) === 1; }',
        'export function addHour(tx: Tx, at: bigint): boolean { return tx.run(ADD, at) === 1; }',
        'export function pruneFlow(tx: Tx, at: bigint): number { return tx.run(OLD_ROWS, at) + tx.run(OLD_HOURS, at); }',
      ].join('\n'),
    });
    assert.deepEqual(good.problems, []);
    assert.deepEqual(
      [...good.ownWrites].sort(),
      [`${FLOW} delete flow_baselines`, `${FLOW} delete flow_minutes`, `${FLOW} insert flow_baselines`, `${FLOW} insert flow_minutes`, `${SAFETY} delete safety_verdicts`, `${SAFETY} insert safety_verdicts`],
    );
  });

  it('CANARY: A4 (step 3i-2, s.22.8), the two record files only from app/records.ts, and that only from app/engine.ts, by a static import, handed on by none', () => {
    const recorder = 'may be imported at runtime only by app/records.ts (';
    const engine = 'app/records.ts may be imported at runtime only by app/engine.ts (';
    const cases = [
      { file: 'storage/repo-safety.ts', value: 'addVerdict', type: 'VerdictRecord', only: `storage/repo-safety.ts ${recorder}`, by: 'app/records.ts' },
      { file: 'storage/repo-flow.ts', value: 'addFlowSample', type: 'FlowSample', only: `storage/repo-flow.ts ${recorder}`, by: 'app/records.ts' },
      { file: 'app/records.ts', value: 'createRecords', type: 'Records', only: engine, by: 'app/engine.ts' },
    ] as const;
    for (const { file, value, type, only, by } of cases) {
      const at = file.startsWith('app/') ? `./${file.slice(4)}` : `../${file}`;
      const outside = `../${file}`;
      const make = `import { ${value} } from '${at}';\nexport const f = ${value};`;
      const others = ['app/data-plane.ts', 'app/approve-tx.ts', 'app/entry-step.ts', 'app/x.ts', by === 'app/records.ts' ? 'app/engine.ts' : 'app/storage-boot.ts'];
      flaggedFor([
        ...others.map((rel) => [rel, make, only] as const),
        ...['cli/x.ts', 'reports/x.ts'].map((rel) => [rel, `import { ${value} } from '${outside}';\nexport const f = ${value};`, only] as const),
        // the other forms, from a file that may not
        ['app/x.ts', `import * as m from '${at}';\nexport const f = m;`, only],
        ['app/x.ts', `import m from '${at}';\nexport const f = m;`, only],
        ['app/x.ts', `import '${at}';`, only],
        ['app/x.ts', `export const load = async (): Promise<unknown> => import('${at}');`, only],
        ['app/x.ts', `export { ${value} } from '${at}';`, only],
        ['app/x.ts', `export * from '${at}';`, only],
        ['app/x.ts', `import { type ${type}, ${value} } from '${at}';\nexport const f = ${value};\nexport type T = ${type};`, only],
        // look-alikes of the one importer, and a case variant of the target (named as written)
        [by.replace('app/', 'app/x-'), make, only],
        [by.replace('.ts', '2.ts'), make, only],
        [by.replace(/app\/./, (s) => s.toUpperCase().replace('APP', 'app')), make, only],
        ['app/x.ts', make.replace(/(repo-|records)/, (s) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`), only.replace(/(repo-|records)/, (s) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`)],
        // the one importer may not hand it on, nor load it whole
        [by, `export { ${value} } from '${at}';`, only],
        [by, `export * from '${at}';`, only],
        [by, `export const load = async (): Promise<unknown> => import('${at}');`, only],
      ]);
      allows([
        [by, make],
        ['app/x.ts', `import type { ${type} } from '${at}';\nexport type T = ${type};`],
        ['app/x.ts', `export type { ${type} } from '${at}';`],
      ]);
    }
    flaggedFor([['storage/repo-orders.ts', "import { addVerdict } from './repo-safety.ts';\nexport const f = addVerdict;", `storage/repo-safety.ts ${recorder}`]]); // nor another repository
  });
});

describe('architecture: step 3g-2 (PHASE3_DESIGN s.20.1 and s.20.19: the tagger, FOMO\'s addresses, the first-seen book)', () => {
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };
  const BOOK = "import { FirstSeenBook } from '../fomo/first-seen.ts';\nexport const f = FirstSeenBook;";

  it('CANARY: A1, fomo/first-seen.ts is pure: no clock of its own, no timer, no node: module, plain ECMAScript globals only (s.20.1\'s canary: Date.now())', () => {
    const rel = 'fomo/first-seen.ts';
    flaggedFor([
      [rel, 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
      [rel, 'export const d = new Date();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
      [rel, 'export const n = performance.now();', 'performance is not allowed in fomo/ (pure code)'],
      [rel, 'export const n = globalThis.performance.now();', 'globalThis.performance outside core/clock.ts'],
      [rel, 'export const n = process.hrtime.bigint();', 'process is not allowed in fomo/ (pure code)'],
      [rel, 'export const n = Math.random();', 'Math may only be Math.<member>, never random'],
      [rel, 'export const n = Temporal.Now.instant();', 'Temporal may only be Temporal.<type>, never Now'],
      [rel, 'const t = setTimeout(() => 1, 5);\nexport const u = t;', 'setTimeout is not allowed in fomo/ (pure code)'],
      [rel, 'const t = setInterval(() => 1, 5);\nexport const u = t;', 'setInterval is not allowed in fomo/ (pure code)'],
      [rel, 'queueMicrotask(() => undefined);', 'queueMicrotask is not allowed in fomo/ (pure code)'],
      [rel, "import { createHash } from 'node:crypto';\nexport const f = createHash;", 'node:crypto is not allowed in fomo/ (pure code)'],
      [rel, "import { performance as p } from 'node:perf_hooks';\nexport const f = p;", 'node:perf_hooks reads the clock outside core/clock.ts'],
      [rel, "import { systemMono } from '../core/clock.ts';\nexport const m = systemMono;", 'pure code may import core/clock.ts only as types'],
      [rel, "import { newBootKey } from '../core/rng.ts';\nexport const k = newBootKey;", 'pure code may import core/rng.ts only as types'],
      [rel, 'console.log(1);', 'console is not allowed in fomo/ (pure code)'],
      [rel, 'export const c = structuredClone({ a: 1 });', 'the global structuredClone is not allowed in fomo/'],
      [rel, 'export const r = new WeakRef({});', 'the global WeakRef is not allowed in fomo/'], // its answer depends on the collector's timing
      [rel, "export const load = async (): Promise<unknown> => import('./x.ts');", 'no dynamic import in fomo/ (pure code)'],
    ]);
    allows([
      [
        rel,
        [
          "import type { MonoClock } from '../core/clock.ts';",
          "import type { Address } from '../core/solana.ts';",
          'export const FIRST_SEEN_RULES = Object.freeze({ maxMints: 20_000 });',
          'export class FirstSeenBook {',
          '  readonly #seen = new Map<Address, number>();',
          '  readonly #mono: MonoClock;',
          '  constructor(mono: MonoClock) {',
          '    this.#mono = mono;',
          '  }',
          '  size(): number {',
          '    return this.#seen.size;',
          '  }',
          '  reading(): number {',
          '    return this.#mono.nowMs();',
          '  }',
          '  static isBook(x: unknown): x is FirstSeenBook {',
          "    return typeof x === 'object' && x !== null && #seen in x;",
          '  }',
          '}',
        ].join('\n'),
      ],
    ]);
  });

  it('CANARY: A4, fomo/first-seen.ts only from app/data-plane.ts and app/engine.ts at run time; A12, it imports nothing at run time (types only)', () => {
    const only = 'fomo/first-seen.ts may be imported at runtime only by app/data-plane.ts and app/engine.ts';
    flaggedFor([
      // s.20.1's canaries: the reader, the vet and an app/ file, each by name
      ['ingest/notes.ts', BOOK, only],
      ['safety/vet.ts', BOOK, only],
      ['app/x.ts', BOOK, only],
      // the rest of the code that has no business with the book: cli/ (the engine hands it on), fomo/ itself, the vet's cache
      ['cli/x.ts', "import { FirstSeenBook } from '../fomo/first-seen.ts';\nexport const f = FirstSeenBook;", only],
      ['fomo/flow.ts', "import { FirstSeenBook } from './first-seen.ts';\nexport const f = FirstSeenBook;", only],
      ['fomo/trades.ts', "import { FIRST_SEEN_RULES } from './first-seen.ts';\nexport const r = FIRST_SEEN_RULES;", only],
      ['safety/cache.ts', BOOK, only],
      // the other forms of import, from a disallowed file: a namespace, a default, a dynamic import, a re-export, and
      // `import { type X, Y }` (it survives type stripping)
      ['app/x.ts', "import * as seen from '../fomo/first-seen.ts';\nexport const f = seen;", only],
      ['ingest/notes.ts', "import seen from '../fomo/first-seen.ts';\nexport const f = seen;", only],
      ['app/x.ts', "export const load = async (): Promise<unknown> => import('../fomo/first-seen.ts');", only],
      ['ingest/notes.ts', "export { FirstSeenBook } from '../fomo/first-seen.ts';", only],
      ['fomo/flow.ts', "export * from './first-seen.ts';", only],
      ['ingest/notes.ts', "import { type FirstSeenBook, FIRST_SEEN_RULES } from '../fomo/first-seen.ts';\nexport const r = FIRST_SEEN_RULES;\nexport type B = FirstSeenBook;", only],
      // a look-alike importer and a case variant of the target
      ['app/Engine.ts', BOOK, only],
      ['app/data-plane2.ts', BOOK, only],
      ['app/Data-plane.ts', BOOK, only],
      ['app/x.ts', "import { FirstSeenBook } from '../fomo/First-seen.ts';\nexport const f = FirstSeenBook;", 'fomo/First-seen.ts may be imported at runtime only by app/data-plane.ts and app/engine.ts'], // the rule names the target as written
      // the allowed importers may not hand it on: no value re-export, no dynamic import
      ['app/data-plane.ts', "export { FirstSeenBook } from '../fomo/first-seen.ts';", only],
      ['app/engine.ts', "export * from '../fomo/first-seen.ts';", only],
      ['app/engine.ts', "export const load = async (): Promise<unknown> => import('../fomo/first-seen.ts');", 'with a static import'],
    ]);
    allows([
      ['app/engine.ts', BOOK],
      ['app/data-plane.ts', "import { FirstSeenBook, FIRST_SEEN_RULES } from '../fomo/first-seen.ts';\nexport const f = [FirstSeenBook, FIRST_SEEN_RULES];"],
      ['app/data-plane.ts', "import { FirstSeenBook } from '../fomo/first-seen.ts';\nexport type { FirstSeenBook } from '../fomo/first-seen.ts';\nexport const f = FirstSeenBook;"],
      // `import type` anywhere: the reader's Pick, the vet's wiring type, an app/ file, a type re-export
      ['ingest/notes.ts', "import type { FirstSeenBook } from '../fomo/first-seen.ts';\nexport type D = Pick<FirstSeenBook, 'see'>;"],
      ['app/x.ts', "import type { FirstSeenBook } from '../fomo/first-seen.ts';\nexport type B = FirstSeenBook;"],
      ['fomo/flow.ts', "import type { FirstSeenBook } from './first-seen.ts';\nexport type B = FirstSeenBook;"],
      ['app/x.ts', "export type { FirstSeenBook } from '../fomo/first-seen.ts';"],
      // the 3g-1 entry beside it is unchanged: the log parser still takes the labels
      ['ingest/logs.ts', "import { ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;"],
    ]);
    const runs = 'may import at runtime only types, nothing';
    flaggedFor([
      ['fomo/first-seen.ts', "import { address } from '../core/solana.ts';\nexport const f = address;", runs],
      ['fomo/first-seen.ts', "import { FOMO } from './addresses.ts';\nexport const f = FOMO;", runs],
      ['fomo/first-seen.ts', "import { type MonoClock, systemMono } from '../core/clock.ts';\nexport const f = systemMono;\nexport type M = MonoClock;", runs],
      ['fomo/first-seen.ts', "export { address } from '../core/solana.ts';", runs],
      ['fomo/first-seen.ts', "import './flow.ts';", runs], // a bare import runs the module too
      ['fomo/First-seen.ts', "import { address } from '../core/solana.ts';\nexport const f = address;", runs], // a look-alike name
    ]);
  });

  it('CANARY: app/tags.ts takes createHmac and nothing else from node:crypto (s.20.19\'s canary: randomBytes); A12, its run-time imports are node:crypto and core/rng.ts', () => {
    const rel = 'app/tags.ts';
    const hmacOnly = 'app/tags.ts imports only createHmac from node:crypto';
    flaggedFor([
      [rel, "import { randomBytes } from 'node:crypto';\nexport const f = randomBytes;", 'randomBytes from node:crypto is not allowed outside core/rng.ts'],
      [rel, "import { createHmac, randomBytes } from 'node:crypto';\nexport const f = [createHmac, randomBytes];", 'randomBytes from node:crypto is not allowed outside core/rng.ts'],
      [rel, "import { createHash } from 'node:crypto';\nexport const f = createHash;", `${hmacOnly} (not createHash)`],
      [rel, "import { timingSafeEqual } from 'node:crypto';\nexport const f = timingSafeEqual;", `${hmacOnly} (not timingSafeEqual)`],
      [rel, "import { createHmac, createHash as h } from 'node:crypto';\nexport const f = [createHmac, h];", `${hmacOnly} (not createHash)`],
      [rel, "import { randomUUID } from 'node:crypto';\nexport const f = randomUUID;", 'randomUUID from node:crypto is not allowed outside core/rng.ts'],
      [rel, "import { getRandomValues } from 'node:crypto';\nexport const f = getRandomValues;", 'getRandomValues from node:crypto is not allowed outside core/rng.ts'],
      [rel, "import * as c from 'node:crypto';\nexport const f = c.createHmac;", 'import named functions from node:crypto (no default or namespace import)'],
      [rel, "import c from 'node:crypto';\nexport const f = c;", 'import named functions from node:crypto (no default or namespace import)'],
      [rel, "export { createHmac } from 'node:crypto';", 'node:crypto may not be re-exported'],
      [rel, "export const load = async (): Promise<unknown> => import('node:crypto');", 'node:crypto may not be imported dynamically'],
      [rel, 'export const r = crypto.getRandomValues(new Uint8Array(32));', 'the global crypto (randomness) is never used'],
      ['app/Tags.ts', "import { createHash } from 'node:crypto';\nexport const f = createHash;", 'app/tags.ts imports only createHmac from node:crypto (not createHash)'], // a look-alike name
    ]);
    const runs = 'may import at runtime only node:crypto, core/rng.ts';
    flaggedFor([
      [rel, "import { base64UrlOf } from '../core/encode.ts';\nexport const f = base64UrlOf;", runs],
      [rel, "import { readFileSync } from 'node:fs';\nexport const f = readFileSync;", runs],
      [rel, "import { decisionLine } from './decisions.ts';\nexport const f = decisionLine;", runs],
      [rel, "import { type Tagger, type Tag } from '../core/tags.ts';\nexport type T = [Tagger, Tag];", runs], // `import { type X }` survives type stripping
      [rel, "export const load = async (): Promise<unknown> => import('../core/encode.ts');", runs],
      [rel, "export { hexOf } from '../core/encode.ts';", runs],
    ]);
    allows([
      [
        rel,
        [
          "import { createHmac } from 'node:crypto';",
          "import { newBootKey } from '../core/rng.ts';",
          "import type { Tag, TagDomain, Tagger } from '../core/tags.ts';",
          'export const f = [createHmac, newBootKey];',
          'export type T = [Tag, TagDomain, Tagger];',
        ].join('\n'),
      ],
      // other files keep CRYPTO_ALLOWED: the rule is the tagger's own
      ['app/x.ts', "import { createHash, createHmac, timingSafeEqual } from 'node:crypto';\nexport const f = [createHash, createHmac, timingSafeEqual];"],
      ['app/engine.ts', "import { createTagger, bootTagger } from './tags.ts';\nexport const f = [createTagger, bootTagger];"],
    ]);
  });

  it("CANARY: A12, fomo/addresses.ts imports core/solana.ts and nothing else at run time (FOMO's three literals, A8)", () => {
    const runs = 'may import at runtime only core/solana.ts';
    flaggedFor([
      ['fomo/addresses.ts', "import { base58Exact } from '../core/encode.ts';\nexport const f = base58Exact;", runs],
      ['fomo/addresses.ts', "import { PROGRAMS } from '../venues/programs.ts';\nexport const f = PROGRAMS;", runs],
      ['fomo/addresses.ts', "import { FirstSeenBook } from './first-seen.ts';\nexport const f = FirstSeenBook;", runs],
      ['fomo/addresses.ts', "export { PROGRAMS } from '../venues/programs.ts';", runs],
      ['fomo/Addresses.ts', "import { PROGRAMS } from '../venues/programs.ts';\nexport const f = PROGRAMS;", runs], // a look-alike name
    ]);
    allows([['fomo/addresses.ts', "import { address, type Address } from '../core/solana.ts';\nexport const f: (v: unknown) => Address = address;"]]);
  });
});

describe('architecture: step 3g-3 (PHASE3_DESIGN s.20.1 and s.20.19: the trade decoder)', () => {
  const rel = 'fomo/trades.ts';
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [file, text] of cases) {
      assert.deepEqual(checkSource(file, text), [], `should allow ${file}: ${text}`);
    }
  };
  /** The imports s.20.1 gives it, and the types it needs (types are free). */
  const TRADES = [
    "import { hexOf } from '../core/encode.ts';",
    "import type { Address, Slot } from '../core/solana.ts';",
    "import type { Tag, Tagger } from '../core/tags.ts';",
    "import type { Lamports, TokenAmount } from '../core/units.ts';",
    "import type { ParsedLogs } from '../ingest/logs.ts';",
    "import { classifyEvent } from '../venues/events.ts';",
    "import type { RouterLabel } from '../venues/labels.ts';",
    "import { isOnCurve } from '../venues/pda.ts';",
    "import { PROGRAMS } from '../venues/programs.ts';",
    'export const f = [hexOf, classifyEvent, isOnCurve, PROGRAMS];',
    'export type T = [Address, Slot, Tag, Tagger, Lamports, TokenAmount, ParsedLogs, RouterLabel];',
  ].join('\n');

  it("CANARY: A1, fomo/trades.ts is pure (s.20.1's canary: node:crypto): its tags come from the injected Tagger, its times from the note", () => {
    flaggedFor([
      [rel, "import { createHmac } from 'node:crypto';\nexport const f = createHmac;", 'node:crypto is not allowed in fomo/ (pure code)'],
      [rel, "import { createHash } from 'node:crypto';\nexport const f = createHash;", 'node:crypto is not allowed in fomo/ (pure code)'],
      [rel, "import * as c from 'node:crypto';\nexport const f = c;", 'node:crypto is not allowed in fomo/ (pure code)'],
      [rel, "import c from 'node:crypto';\nexport const f = c;", 'node:crypto is not allowed in fomo/ (pure code)'],
      [rel, "export { createHmac } from 'node:crypto';", 'node:crypto is not allowed in fomo/ (pure code)'],
      [rel, "export const load = async (): Promise<unknown> => import('node:crypto');", 'node:crypto is not allowed in fomo/ (pure code)'],
      ['fomo/Trades.ts', "import { createHmac } from 'node:crypto';\nexport const f = createHmac;", 'node:crypto is not allowed in fomo/ (pure code)'], // a look-alike name
      [rel, "import { Buffer } from 'node:buffer';\nexport const f = Buffer;", 'node:buffer is not allowed in fomo/ (pure code)'],
      [rel, "export const b = Buffer.from('00', 'hex');", 'the global Buffer is not allowed in fomo/ (pure code'],
      [rel, 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
      [rel, 'export const n = performance.now();', 'performance is not allowed in fomo/ (pure code)'],
      [rel, 'const t = setTimeout(() => 1, 5);\nexport const u = t;', 'setTimeout is not allowed in fomo/ (pure code)'],
      [rel, 'console.log(1);', 'console is not allowed in fomo/ (pure code)'],
      [rel, "import { bootTagger } from '../app/tags.ts';\nexport const f = bootTagger;", 'fomo/ may not import app/'],
    ]);
    allows([[rel, TRADES]]);
  });

  it('CANARY: A12, fomo/trades.ts imports venues/events.ts, venues/pda.ts, venues/programs.ts and core/encode.ts at run time and nothing else', () => {
    const runs = 'may import at runtime only venues/events.ts, venues/pda.ts, venues/programs.ts, core/encode.ts';
    flaggedFor([
      // what the decoder may be tempted by: the address check, the scan, the byte readers, a pool's quote, FOMO's
      // addresses, the parser, the labels, the clean-up of log text
      [rel, "import { address } from '../core/solana.ts';\nexport const f = address;", runs],
      [rel, "import { assertNoAddress } from '../core/redact.ts';\nexport const f = assertNoAddress;", runs],
      [rel, "import { lamports } from '../core/units.ts';\nexport const f = lamports;", runs],
      [rel, "import { u64 } from '../venues/bytes.ts';\nexport const f = u64;", runs],
      [rel, "import { decodePool } from '../venues/pumpswap.ts';\nexport const f = decodePool;", runs],
      [rel, "import { ROUTER_LABELS } from '../venues/labels.ts';\nexport const f = ROUTER_LABELS;", runs],
      [rel, "import { FOMO } from './addresses.ts';\nexport const f = FOMO;", runs],
      [rel, "import { FlowWindows } from './flow.ts';\nexport const f = FlowWindows;", runs],
      [rel, "import { parseLogs } from '../ingest/logs.ts';\nexport const f = parseLogs;", runs],
      [rel, "import { decodeLogsResult } from '../chain/decode.ts';\nexport const f = decodeLogsResult;", runs],
      // every form: a namespace, a default, a bare import, a dynamic one, a re-export, and `import { type X }`, which
      // survives type stripping
      [rel, "import * as solana from '../core/solana.ts';\nexport const f = solana;", runs],
      [rel, "import solana from '../core/solana.ts';\nexport const f = solana;", runs],
      [rel, "import '../ingest/logs.ts';", runs],
      [rel, "export const load = async (): Promise<unknown> => import('../ingest/logs.ts');", runs],
      [rel, "export { parseLogs } from '../ingest/logs.ts';", runs],
      [rel, "export * from '../venues/bytes.ts';", runs],
      [rel, "import { type ParsedLogs } from '../ingest/logs.ts';\nexport type P = ParsedLogs;", runs],
      ['fomo/Trades.ts', "import { address } from '../core/solana.ts';\nexport const f = address;", runs], // a look-alike name
    ]);
    // the entry is s.20.1's four files, no more
    assert.deepEqual(RUNTIME_IMPORTS_ONLY[rel]?.files, ['venues/events.ts', 'venues/pda.ts', 'venues/programs.ts', 'core/encode.ts']);
    allows([
      [rel, TRADES],
      // another fomo/ file has no such list
      ['fomo/x.ts', "import { u64 } from '../venues/bytes.ts';\nexport const f = u64;"],
    ]);
  });

  it('CANARY: A12, of venues/pda.ts fomo/trades.ts takes isOnCurve only, by a static named import, and hands none of it on', () => {
    const only = 'takes only isOnCurve from venues/pda.ts';
    flaggedFor([
      [rel, "import { findPda } from '../venues/pda.ts';\nexport const f = findPda;", only],
      [rel, "import { isOnCurve, curvePda } from '../venues/pda.ts';\nexport const f = [isOnCurve, curvePda];", only], // beside it
      [rel, "import { findPda as isOnCurve } from '../venues/pda.ts';\nexport const f = isOnCurve;", only], // under its name
      [rel, "import { default as isOnCurve } from '../venues/pda.ts';\nexport const f = isOnCurve;", only],
      [rel, "import * as pda from '../venues/pda.ts';\nexport const f = pda.isOnCurve;", only],
      [rel, "import pda from '../venues/pda.ts';\nexport const f = pda;", only],
      [rel, "import pda, { isOnCurve } from '../venues/pda.ts';\nexport const f = [pda, isOnCurve];", only],
      [rel, "import '../venues/pda.ts';", only],
      [rel, "import {} from '../venues/pda.ts';", only],
      [rel, "import { type FoundPda } from '../venues/pda.ts';\nexport type P = FoundPda;", only], // survives type stripping
      [rel, "export const load = async (): Promise<unknown> => import('../venues/pda.ts');", only],
      [rel, "export { isOnCurve } from '../venues/pda.ts';", only],
      [rel, "export * from '../venues/pda.ts';", only],
      [rel, "export * as pda from '../venues/pda.ts';", only],
      [rel, "import { findPda } from '../venues/PDA.ts';\nexport const f = findPda;", only], // case of the target
      ['fomo/Trades.ts', "import { findPda } from '../venues/pda.ts';\nexport const f = findPda;", only], // a look-alike importer
    ]);
    assert.deepEqual(
      NAMED_IMPORTS_ONLY,
      {
        'fomo/trades.ts': { 'venues/pda.ts': ['isOnCurve'] },
        'ingest/notes.ts': { 'venues/pda.ts': ['poolAuthorityPda'] },
        'app/data-jobs.ts': { 'chain/decode.ts': ['rentFormula'], 'fomo/audit.ts': ['AUDIT_RULES'] },
        'app/chain-health.ts': { 'chain/client.ts': ['classifyFailure'] },
        'app/health.ts': { 'core/time.ts': ['isMillis'], 'risk/blocks.ts': ['BREAKER_NAMES'], 'app/health-alerts.ts': ['ALERT_RULES', 'CHAIN_ALERTS'] },
        'app/owner.ts': { 'telegram/auth.ts': ['isOwnerUpdate', 'takeOwnerUpdate'], 'storage/repo-requests.ts': ['activeOrders', 'requestCovers'] },
        'storage/repo-owner-requests.ts': { 'storage/repo-telegram.ts': ['readOwnerId'] },
        'app/exit-loop.ts': { 'app/approve-tx.ts': ['alertSafely'] },
        'app/run-loop.ts': {
          'app/approve-tx.ts': ['alertSafely', 'persistKillTx', 'persistHaltTx'],
          'app/day-tx.ts': ['observeDayTx', 'createDayWatch'],
          'app/reconcile-tx.ts': ['reconcilePaperTx'],
          'app/faults.ts': ['classify'],
          'storage/repo-flags.ts': ['pruneBans'],
          'storage/repo-requests.ts': ['pruneRequests'],
        },
        'app/log-wiring.ts': { 'app/approve-tx.ts': ['alertSafely'] },
        'cli/terminal.ts': { 'app/storage-boot.ts': ['checkDataPath', 'BootError'] },
        'cli/pair.ts': { 'telegram/auth.ts': ['pairCodeFrom', 'pairCodeHash'] },
        'cli/start.ts': { 'app/paper-step.ts': ['createOverlaySource'] },
      },
      'thirteen files, twenty-two targets (the last ten: steps 3k-7a, 3k-7b, 3k-8a, 3k-8b and 3k-8c, their canaries at the end; the second: P148, the third: step 3h-4 and P150, the next two: steps 3h-2 and 3h-3, their canaries below; the two after them: steps 3j and 3k-2, their canaries with the Telegram files; the second of app/owner.ts and the last: steps 3k-5a and 3k-5b, their canaries at the end)',
    );
    allows([
      [rel, "import { isOnCurve } from '../venues/pda.ts';\nexport const f = isOnCurve;"],
      [rel, "import { isOnCurve as onCurve } from '../venues/pda.ts';\nexport const f = onCurve;"],
      [rel, "import { isOnCurve, type FoundPda } from '../venues/pda.ts';\nexport const f = isOnCurve;\nexport type P = FoundPda;"],
      [rel, "import type { FoundPda } from '../venues/pda.ts';\nexport type P = FoundPda;"],
      [rel, "export type { FoundPda } from '../venues/pda.ts';"],
      // other importers of venues/pda.ts keep what they had
      ['safety/probe-tx.ts', "import { curvePda, findPda } from '../venues/pda.ts';\nexport const f = [curvePda, findPda];"],
      ['fomo/x.ts', "import * as pda from '../venues/pda.ts';\nexport const f = pda;"],
    ]);
  });
});

describe('architecture: step 3g-5 (PHASE3_DESIGN s.20.1 and s.20.19: the stream audit, the flow book, no tag written)', () => {
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };

  it("CANARY: A1, fomo/flow.ts, audit.ts and anchors.ts have no clock, no timer and no node: module (s.20.1's canary: performance in flow.ts)", () => {
    for (const rel of ['fomo/flow.ts', 'fomo/audit.ts', 'fomo/anchors.ts']) {
      flaggedFor([
        [rel, 'export const n = performance.now();', 'performance is not allowed in fomo/ (pure code)'],
        [rel, 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
        [rel, 'const t = setInterval(() => 1, 5);\nexport const u = t;', 'setInterval is not allowed in fomo/ (pure code)'],
        [rel, "import { createHmac } from 'node:crypto';\nexport const f = createHmac;", 'node:crypto is not allowed in fomo/ (pure code)'],
        [rel, "import { now } from '../core/clock.ts';\nexport const f = now;", 'may import at runtime only'],
      ]);
    }
  });

  it('CANARY: A12, audit.ts imports core/encode.ts, flow.ts imports audit.ts and anchors.ts nothing at run time, in any form (types are free)', () => {
    const audit = 'may import at runtime only core/encode.ts';
    const flow = 'may import at runtime only fomo/audit.ts';
    const anchors = 'may import at runtime only types, nothing';
    flaggedFor([
      // the hard gaps are tempting: audit.ts keeps its own list
      ['fomo/audit.ts', "import { HARD_GAPS } from '../ingest/gaps.ts';\nexport const f = HARD_GAPS;", audit],
      ['fomo/audit.ts', "import * as gaps from '../ingest/gaps.ts';\nexport const f = gaps;", audit],
      ['fomo/audit.ts', "import gaps from '../ingest/gaps.ts';\nexport const f = gaps;", audit],
      ['fomo/audit.ts', "import '../ingest/gaps.ts';", audit],
      ['fomo/audit.ts', "export { HARD_GAPS } from '../ingest/gaps.ts';", audit],
      ['fomo/audit.ts', "import { type GapCode } from '../ingest/gaps.ts';\nexport type G = GapCode;", audit], // survives type stripping
      ['fomo/audit.ts', "import { createFlowBook } from './flow.ts';\nexport const f = createFlowBook;", audit],
      ['fomo/audit.ts', "import { bps } from '../core/units.ts';\nexport const f = bps;", audit],
      ['fomo/Audit.ts', "import { HARD_GAPS } from '../ingest/gaps.ts';\nexport const f = HARD_GAPS;", audit], // a look-alike name
      ['fomo/flow.ts', "import { lamports } from '../core/units.ts';\nexport const f = lamports;", flow],
      ['fomo/flow.ts', "import { createGapLedger } from '../ingest/gaps.ts';\nexport const f = createGapLedger;", flow],
      ['fomo/flow.ts', "import { FOMO_SIGNER } from './addresses.ts';\nexport const f = FOMO_SIGNER;", flow],
      ['fomo/flow.ts', "import * as trades from './trades.ts';\nexport const f = trades;", flow],
      ['fomo/flow.ts', "export { tradeOf } from './trades.ts';", flow],
      ['fomo/flow.ts', "export const load = async (): Promise<unknown> => import('./trades.ts');", flow],
      ['fomo/Flow.ts', "import { lamports } from '../core/units.ts';\nexport const f = lamports;", flow],
      ['fomo/anchors.ts', "import { AUDIT_RULES } from './audit.ts';\nexport const f = AUDIT_RULES;", anchors],
      ['fomo/anchors.ts', "import * as audit from './audit.ts';\nexport const f = audit;", anchors],
      ['fomo/anchors.ts', "import './audit.ts';", anchors],
      ['fomo/anchors.ts', "export * from './audit.ts';", anchors],
      ['fomo/anchors.ts', "export const load = async (): Promise<unknown> => import('./audit.ts');", anchors],
    ]);
    assert.deepEqual(
      ['fomo/audit.ts', 'fomo/flow.ts', 'fomo/anchors.ts'].map((rel: string) => RUNTIME_IMPORTS_ONLY[rel]?.files),
      [['core/encode.ts'], ['fomo/audit.ts'], []],
      "s.20.1's import table, no more",
    );
    allows([
      ['fomo/audit.ts', "import { base58Exact } from '../core/encode.ts';\nimport type { SigEntry } from '../chain/decode.ts';\nimport type { Tagger } from '../core/tags.ts';\nimport type { GapCode, GapEvent, SlotRing } from '../ingest/gaps.ts';\nexport const f = base58Exact;\nexport type T = [GapCode, GapEvent, SlotRing, SigEntry, Tagger];"],
      ['fomo/flow.ts', "import { touches, windowCompleteness } from './audit.ts';\nimport type { Lamports } from '../core/units.ts';\nimport type { GapEvent } from '../ingest/gaps.ts';\nexport const f = [touches, windowCompleteness];\nexport type T = [GapEvent, Lamports];"],
      ['fomo/anchors.ts', "import type { StreamAudit } from './audit.ts';\nexport type T = StreamAudit;"],
    ]);
  });

  it('CANARY: A15, storage/ never names core/tags.ts, fomo/ or ingest/, not even as types and in no form: a row type that holds a tag cannot be written down', () => {
    const rule = 'storage/ never names core/tags.ts, fomo/ or ingest/, types included';
    for (const rel of ['storage/x.ts', 'storage/repo-flow.ts', 'storage/repo-safety.ts']) {
      flaggedFor([
        // s.20.1's two canaries, then the other forms a type can be named in
        [rel, "import type { Tag } from '../core/tags.ts';\nexport type T = Tag;", rule],
        [rel, "import type { FlowWindow } from '../fomo/flow.ts';\nexport type T = FlowWindow;", rule],
        [rel, "import type { FlowMinuteRecord } from '../fomo/flow.ts';\nexport type T = FlowMinuteRecord;", rule], // 3i's own temptation
        [rel, "import type { GapEvent } from '../ingest/gaps.ts';\nexport type T = GapEvent;", rule],
        [rel, "import type * as tags from '../core/tags.ts';\nexport type T = tags.Tag;", rule],
        [rel, "import { type Tag } from '../core/tags.ts';\nexport type T = Tag;", rule],
        [rel, "export type { Tag } from '../core/tags.ts';", rule],
        [rel, "export type * from '../fomo/flow.ts';", rule],
        [rel, "export type T = import('../core/tags.ts').Tag;", rule],
        [rel, "export interface Row { readonly key: import('../core/tags.ts').Tag | null }", rule],
        [rel, "export type T = typeof import('../fomo/flow.ts');", rule],
        [rel, "import type { Tag } from '../core/Tags.ts';\nexport type T = Tag;", rule], // case
        [rel, "import type { FlowWindow } from '../FOMO/flow.ts';\nexport type T = FlowWindow;", rule],
        // and as values
        [rel, "import { createFlowBook } from '../fomo/flow.ts';\nexport const f = createFlowBook;", rule],
        [rel, "export const load = async (): Promise<unknown> => import('../core/tags.ts');", rule],
      ]);
    }
    allows([
      ['storage/x.ts', "import type { Lamports } from '../core/units.ts';\nexport type T = Lamports;"],
      ['storage/x.ts', "import type { Address } from '../core/solana.ts';\nexport type T = Address;"],
      ['fomo/flow.ts', "import type { Tag } from '../core/tags.ts';\nexport type T = Tag;"],
      ['app/x.ts', "import type { FlowWindow } from '../fomo/flow.ts';\nexport type T = FlowWindow;"],
    ]);
  });
});

describe('architecture: step 3h-4 (PHASE3_DESIGN s.21.2 and s.21.12: the read plans and the rent book)', () => {
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };
  const rel = 'app/data-jobs.ts';

  it('CANARY: A4, app/data-jobs.ts only from app/data-plane.ts at run time, by a static import, handed on by none', () => {
    const only = 'app/data-jobs.ts may be imported at runtime only by app/data-plane.ts';
    const PLAN = "import { createP0Plan } from './data-jobs.ts';\nexport const f = createP0Plan;";
    flaggedFor([
      // the engine takes the rents from the data plane; the process entry, the files beside it and a second loop never make a plan
      ['app/engine.ts', "import { createRentBook } from './data-jobs.ts';\nexport const f = createRentBook;", only],
      ['cli/x.ts', "import { createP3Plan } from '../app/data-jobs.ts';\nexport const f = createP3Plan;", only],
      ['app/loops.ts', PLAN, only],
      ['app/health.ts', PLAN, only],
      ['app/x.ts', PLAN, only],
      // the other forms, from a file that may not: a namespace, a default, a bare import, a dynamic one, a re-export, `type X, Y`
      ['app/x.ts', "import * as jobs from './data-jobs.ts';\nexport const f = jobs;", only],
      ['app/x.ts', "import jobs from './data-jobs.ts';\nexport const f = jobs;", only],
      ['app/x.ts', "import './data-jobs.ts';", only],
      ['app/x.ts', "export const load = async (): Promise<unknown> => import('./data-jobs.ts');", only],
      ['app/x.ts', "export { createP0Plan } from './data-jobs.ts';", only],
      ['app/x.ts', "import { type P0Plan, createP0Plan } from './data-jobs.ts';\nexport const f = createP0Plan;\nexport type P = P0Plan;", only],
      // a look-alike importer and a case variant of the target
      ['app/Data-plane.ts', PLAN, only],
      ['app/data-plane2.ts', PLAN, only],
      ['app/x.ts', "import { createP0Plan } from './Data-jobs.ts';\nexport const f = createP0Plan;", 'app/Data-jobs.ts may be imported at runtime only by app/data-plane.ts'], // the rule names the target as written
      // the one importer may not hand it on
      ['app/data-plane.ts', "export { createP0Plan } from './data-jobs.ts';", only],
      ['app/data-plane.ts', "export * from './data-jobs.ts';", only],
      ['app/data-plane.ts', "export const load = async (): Promise<unknown> => import('./data-jobs.ts');", 'with a static import'],
    ]);
    allows([
      ['app/data-plane.ts', "import { createP0Plan, createP3Plan, createRentBook } from './data-jobs.ts';\nexport const f = [createP0Plan, createP3Plan, createRentBook];"],
      ['app/engine.ts', "import type { RentBook } from './data-jobs.ts';\nexport type B = RentBook;"],
      ['app/x.ts', "export type { P0Job, P3Job } from './data-jobs.ts';"],
    ]);
  });

  it('CANARY: of venues/pda.ts ingest/notes.ts takes poolAuthorityPda only, by a static named import (s.21.20, P148)', () => {
    const only = 'takes only poolAuthorityPda from venues/pda.ts';
    const reader = 'ingest/notes.ts';
    flaggedFor([
      [reader, "import { isOnCurve } from '../venues/pda.ts';\nexport const f = isOnCurve;", only],
      [reader, "import { poolAuthorityPda, findPda } from '../venues/pda.ts';\nexport const f = [poolAuthorityPda, findPda];", only],
      [reader, "import { curvePda as poolAuthorityPda } from '../venues/pda.ts';\nexport const f = poolAuthorityPda;", only],
      [reader, "import * as pda from '../venues/pda.ts';\nexport const f = pda.poolAuthorityPda;", only],
      [reader, "export { poolAuthorityPda } from '../venues/pda.ts';", only],
      [reader, "export const load = async (): Promise<unknown> => import('../venues/pda.ts');", only],
      ['ingest/Notes.ts', "import { isOnCurve } from '../venues/pda.ts';\nexport const f = isOnCurve;", only], // a look-alike name
    ]);
    allows([[reader, "import { poolAuthorityPda } from '../venues/pda.ts';\nexport const f = poolAuthorityPda;"]]);
  });

  it('CANARY: A12, app/data-jobs.ts imports at run time AUDIT_RULES from fomo/audit.ts and rentFormula from chain/decode.ts, by name, and nothing else (types are free); no clock of its own', () => {
    const runs = 'may import at runtime only chain/decode.ts, fomo/audit.ts';
    const named = 'takes only AUDIT_RULES from fomo/audit.ts';
    const rent = 'takes only rentFormula from chain/decode.ts';
    flaggedFor([
      // what the plans may be tempted by: the client, the governor and its table, the clock, the audit's neighbours, app/
      [rel, "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", runs],
      [rel, "import { createBudgetGovernor } from '../chain/budget.ts';\nexport const f = createBudgetGovernor;", runs],
      [rel, "import { METHOD_TABLE } from '../chain/limits.ts';\nexport const f = METHOD_TABLE;", runs],
      [rel, "import { systemMono } from '../core/clock.ts';\nexport const f = systemMono;", runs],
      [rel, "import { lamports } from '../core/units.ts';\nexport const f = lamports;", runs],
      [rel, "import { createBaselines } from '../fomo/anchors.ts';\nexport const f = createBaselines;", runs],
      [rel, "import { createLoop } from './loops.ts';\nexport const f = createLoop;", runs],
      [rel, "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
      [rel, "import * as limits from '../chain/limits.ts';\nexport const f = limits;", runs],
      [rel, "import '../chain/limits.ts';", runs],
      [rel, "export { METHOD_TABLE } from '../chain/limits.ts';", runs],
      [rel, "export const load = async (): Promise<unknown> => import('../chain/client.ts');", runs],
      [rel, "import { type RentSource } from './approve-tx.ts';\nexport type R = RentSource;", runs], // survives type stripping
      ['app/Data-jobs.ts', "import { METHOD_TABLE } from '../chain/limits.ts';\nexport const f = METHOD_TABLE;", runs], // a look-alike name
      // of the allowed file: no other value, no whole module, nothing handed on
      [rel, "import { auditOf } from '../fomo/audit.ts';\nexport const f = auditOf;", named],
      [rel, "import { AUDIT_RULES, auditOf } from '../fomo/audit.ts';\nexport const f = [AUDIT_RULES, auditOf];", named],
      [rel, "import { COMPLETENESS_RULES as AUDIT_RULES } from '../fomo/audit.ts';\nexport const f = AUDIT_RULES;", named],
      [rel, "import * as audit from '../fomo/audit.ts';\nexport const f = audit.AUDIT_RULES;", named],
      [rel, "import audit from '../fomo/audit.ts';\nexport const f = audit;", named],
      [rel, "import '../fomo/audit.ts';", named],
      [rel, "export { AUDIT_RULES } from '../fomo/audit.ts';", named],
      [rel, "export const load = async (): Promise<unknown> => import('../fomo/audit.ts');", named],
      ['app/Data-jobs.ts', "import { auditOf } from '../fomo/audit.ts';\nexport const f = auditOf;", named],
      [rel, "import { decodeAccounts } from '../chain/decode.ts';\nexport const f = decodeAccounts;", rent],
      [rel, "import * as decode from '../chain/decode.ts';\nexport const f = decode.rentFormula;", rent],
      [rel, "export { rentFormula } from '../chain/decode.ts';", rent],
      // every call takes the time (s.21.2): the clocks are refused here as everywhere
      [rel, 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
      [rel, 'export const n = performance.now();', 'performance'],
    ]);
    assert.deepEqual(RUNTIME_IMPORTS_ONLY[rel]?.files, ['chain/decode.ts', 'fomo/audit.ts'], "s.21.12's list and s.21.20's one more");
    allows([
      [
        rel,
        [
          "import { rentFormula } from '../chain/decode.ts';",
          "import { AUDIT_RULES } from '../fomo/audit.ts';",
          "import type { MonoClock } from '../core/clock.ts';",
          "import type { Lamports } from '../core/units.ts';",
          "import type { RentSource } from './approve-tx.ts';",
          "import type { AccountRent } from './entry-step.ts';",
          'export const f = AUDIT_RULES.markerLimit + Number(rentFormula(165));',
          'export type T = [MonoClock, Lamports, RentSource, AccountRent];',
        ].join('\n'),
      ],
      [rel, 'export const f = 1_000;'], // the import is allowed, not demanded
    ]);
  });
});

describe('architecture: step 3i-3 (PHASE3_DESIGN s.22.8: the recorder)', () => {
  it('CANARY: A4, app/records.ts only from app/engine.ts at run time, by a static import, handed on by none', () => {
    const only = 'app/records.ts may be imported at runtime only by app/engine.ts (';
    const named = "import { createRecords } from './records.ts';\nexport const f = createRecords;";
    flaggedFor([
      ['app/data-plane.ts', named, only],
      ['app/approve-tx.ts', named, only],
      ['cli/x.ts', "import { createRecords } from '../app/records.ts';\nexport const f = createRecords;", only],
      // the other forms, and a re-export by the file that may have it
      ['app/x.ts', "import * as m from './records.ts';\nexport const f = m;", only],
      ['app/x.ts', "import './records.ts';", only],
      ['app/x.ts', "export const load = async (): Promise<unknown> => import('./records.ts');", only],
      ['app/x.ts', "import { type Records, createRecords } from './records.ts';\nexport const f = createRecords;\nexport type R = Records;", only],
      ['app/x.ts', "export { createRecords } from './records.ts';", only],
      ['app/engine.ts', "export { createRecords } from './records.ts';", only],
      ['app/engine.ts', "export * from './records.ts';", only],
      ['app/engine.ts', "export const load = async (): Promise<unknown> => import('./records.ts');", only],
      // look-alikes: of the importer, and of the file
      ['app/Engine.ts', named, only],
      ['app/engine2.ts', named, only],
      ['app/x.ts', "import { createRecords } from './Records.ts';\nexport const f = createRecords;", only.replace('records.ts', 'Records.ts')],
    ]);
    for (const [rel, text] of [
      ['app/engine.ts', "import { createRecords, type RecordCounts } from './records.ts';\nexport const f = createRecords;\nexport type C = RecordCounts;"],
      ['app/x.ts', "import type { RecordCounts } from './records.ts';\nexport type C = RecordCounts;"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], text);
    }
  });

  it('CANARY: A12, app/records.ts imports at run time the two repositories and the faults alone (types are free); no clock of its own', () => {
    const rel = 'app/records.ts';
    const runs = 'may import at runtime only storage/repo-safety.ts, storage/repo-flow.ts, app/faults.ts';
    flaggedFor([
      [rel, "import { insertBuyOrder } from '../storage/repo-orders.ts';\nexport const f = insertBuyOrder;", runs],
      [rel, "import { persistHaltTx } from './approve-tx.ts';\nexport const f = persistHaltTx;", runs],
      [rel, "import { systemTimers } from '../core/clock.ts';\nexport const f = systemTimers;", runs],
      [rel, "import { VET_CHECKS } from '../safety/vet.ts';\nexport const f = VET_CHECKS;", runs],
      [rel, "import { minuteRecordOf } from '../fomo/flow.ts';\nexport const f = minuteRecordOf;", runs],
      [rel, "import { openDb } from '../storage/sqlite.ts';\nexport const f = openDb;", runs],
      [rel, "import * as m from '../fomo/flow.ts';\nexport const f = m;", runs],
      [rel, "import '../safety/vet.ts';", runs],
      [rel, "export const load = async (): Promise<unknown> => import('../safety/vet.ts');", runs],
      ['app/Records.ts', "import { VET_CHECKS } from '../safety/vet.ts';\nexport const f = VET_CHECKS;", runs],
      [rel, 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
      [rel, 'export const n = performance.now();', 'performance'],
    ]);
    assert.deepEqual(RUNTIME_IMPORTS_ONLY[rel]?.files, ['storage/repo-safety.ts', 'storage/repo-flow.ts', 'app/faults.ts'], 's.22.8: no more');
    const text = [
      "import { addVerdict } from '../storage/repo-safety.ts';",
      "import { addHour } from '../storage/repo-flow.ts';",
      "import { classify } from './faults.ts';",
      "import type { MonoClock } from '../core/clock.ts';",
      "import type { FlowMinuteRecord } from '../fomo/flow.ts';",
      "import type { VetVerdict } from '../safety/vet.ts';",
      "import type { Db } from '../storage/sqlite.ts';",
      'export const f = [addVerdict, addHour, classify];',
      'export type T = [MonoClock, FlowMinuteRecord, VetVerdict, Db];',
    ].join('\n');
    assert.deepEqual(checkSource(rel, text), []);
  });
});

describe('architecture: step 3h-2 (PHASE3_DESIGN s.21.2 and s.21.12: the loops, the count of the reads and the breakers)', () => {
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };
  /** Every form of a run-time import of `./<file>.ts` that no file but its importers may have, and what those may not do either. */
  const refused = (file: string, value: string, type: string, only: string, importers: readonly string[]): readonly (readonly [string, string, string])[] => {
    const named = `import { ${value} } from './${file}.ts';\nexport const f = ${value};`;
    const target = `${file.charAt(0).toUpperCase()}${file.slice(1)}`;
    return [
      // the engine, a step of a trade, any other file of app/, the process entry
      ['app/engine.ts', named, only],
      ['app/entry-step.ts', named, only],
      ['app/x.ts', named, only],
      ['cli/x.ts', `import { ${value} } from '../app/${file}.ts';\nexport const f = ${value};`, only],
      // the other forms, from a file that may not: a namespace, a default, a bare import, a dynamic one, re-exports, `type X, Y`
      ['app/x.ts', `import * as m from './${file}.ts';\nexport const f = m;`, only],
      ['app/x.ts', `import m from './${file}.ts';\nexport const f = m;`, only],
      ['app/x.ts', `import './${file}.ts';`, only],
      ['app/x.ts', `export const load = async (): Promise<unknown> => import('./${file}.ts');`, only],
      ['app/x.ts', `export { ${value} } from './${file}.ts';`, only],
      ['app/x.ts', `export * from './${file}.ts';`, only],
      ['app/x.ts', `import { type ${type}, ${value} } from './${file}.ts';\nexport const f = ${value};\nexport type T = ${type};`, only],
      // look-alike importers, and a case variant of the target (the rule names the target as written)
      ['app/Data-plane.ts', named, only],
      ['app/data-plane2.ts', named, only],
      ['app/x.ts', `import { ${value} } from './${target}.ts';\nexport const f = ${value};`, only.replace(`app/${file}.ts`, `app/${target}.ts`)],
      // who may import it may not hand it on, nor load it whole
      ...importers.flatMap((rel): readonly (readonly [string, string, string])[] => [
        [rel, `export { ${value} } from './${file}.ts';`, only],
        [rel, `export * from './${file}.ts';`, only],
        [rel, `export const load = async (): Promise<unknown> => import('./${file}.ts');`, only],
      ]),
    ];
  };

  it('CANARY: A4, app/loops.ts only from app/data-plane.ts and, since step 3k-5a, the exit loop and the run loop at run time, by a static import, handed on by none', () => {
    const only = 'app/loops.ts may be imported at runtime only by app/data-plane.ts (';
    flaggedFor([
      ...refused('loops', 'createLoop', 'Loop', only, ['app/data-plane.ts', 'app/exit-loop.ts', 'app/run-loop.ts']),
      ['app/health.ts', "import { createLoop } from './loops.ts';\nexport const f = createLoop;", only],
      ['app/data-jobs.ts', "import { createLoop } from './loops.ts';\nexport const f = createLoop;", only],
    ]);
    allows([
      ['app/data-plane.ts', "import { createLoop, type LoopName } from './loops.ts';\nexport const f = createLoop;\nexport type N = LoopName;"],
      ['app/engine.ts', "import type { Loop } from './loops.ts';\nexport type L = Loop;"],
      ['app/health.ts', "import type { LoopName } from './loops.ts';\nexport type N = LoopName;"],
      ['app/x.ts', "export type { LoopName } from './loops.ts';"],
    ]);
  });

  it('CANARY: A4, app/health.ts only from app/data-plane.ts at run time, by a static import, handed on by none', () => {
    const only = 'app/health.ts may be imported at runtime only by app/data-plane.ts (';
    flaggedFor([
      ...refused('health', 'createHealth', 'Health', only, ['app/data-plane.ts']),
      // a second health would answer that nothing is wrong: not where a buy is judged, nor beside the first
      ['app/approve-tx.ts', "import { createHealth } from './health.ts';\nexport const f = createHealth;", only],
      ['app/chain-health.ts', "import { HEALTH_RULES } from './health.ts';\nexport const f = HEALTH_RULES;", only],
    ]);
    allows([
      ['app/data-plane.ts', "import { createHealth, type HealthSources } from './health.ts';\nexport const f = createHealth;\nexport type S = HealthSources;"],
      ['app/engine.ts', "import type { Health } from './health.ts';\nexport type H = Health;"],
      ['app/x.ts', "export type { HealthCounts } from './health.ts';"],
    ]);
  });

  it('CANARY: A4, app/chain-health.ts only from app/data-plane.ts and app/health.ts at run time, by a static import, handed on by none', () => {
    const only = 'app/chain-health.ts may be imported at runtime only by app/data-plane.ts and app/health.ts (';
    const MAKE = "import { createChainHealth } from './chain-health.ts';\nexport const f = createChainHealth;";
    flaggedFor([
      ...refused('chain-health', 'createChainHealth', 'ChainHealth', only, ['app/data-plane.ts', 'app/health.ts']),
      // look-alikes of its second importer, and the files beside it
      ['app/Health.ts', MAKE, only],
      ['app/health2.ts', MAKE, only],
      ['app/health-alerts.ts', MAKE, only],
      ['app/loops.ts', MAKE, only],
    ]);
    allows([
      ['app/health.ts', MAKE],
      ['app/engine.ts', "import type { ChainCounts } from './chain-health.ts';\nexport type C = ChainCounts;"],
      ['app/x.ts', "export type { ChainEvidence } from './chain-health.ts';"],
    ]);
    // this rule lets the data plane take it; its own list (s.21.21, P155) has today's files only, so that one alone refuses it
    const plane = checkSource('app/data-plane.ts', "import { CHAIN_HEALTH_RULES } from './chain-health.ts';\nexport const f = CHAIN_HEALTH_RULES;");
    assert.deepEqual(plane.map((p) => p.startsWith('app/data-plane.ts: may import at runtime only node:crypto, ')), [true], plane.join('\n'));
  });

  it('CANARY: A12, app/loops.ts imports nothing at run time (types are free); no clock of its own', () => {
    const rel = 'app/loops.ts';
    const runs = 'may import at runtime only types, nothing';
    flaggedFor([
      // what a loop may be tempted by: the real clocks and timers, a check of the time, the alerts, the breakers, node:
      [rel, "import { systemTimers } from '../core/clock.ts';\nexport const f = systemTimers;", runs],
      [rel, "import { isMillis } from '../core/time.ts';\nexport const f = isMillis;", runs],
      [rel, "import { classify } from './faults.ts';\nexport const f = classify;", runs],
      [rel, "import { createHealth } from './health.ts';\nexport const f = createHealth;", runs],
      [rel, "import { createP0Plan } from './data-jobs.ts';\nexport const f = createP0Plan;", runs],
      [rel, "import { setTimeout as sleep } from 'node:timers/promises';\nexport const f = sleep;", runs],
      [rel, "import * as time from '../core/time.ts';\nexport const f = time;", runs],
      [rel, "import time from '../core/time.ts';\nexport const f = time;", runs],
      [rel, "import '../core/time.ts';", runs],
      [rel, "export { isMillis } from '../core/time.ts';", runs],
      [rel, "export * from '../core/time.ts';", runs],
      [rel, "export const load = async (): Promise<unknown> => import('../core/time.ts');", runs],
      [rel, "import { type MonoClock } from '../core/clock.ts';\nexport type M = MonoClock;", runs], // survives type stripping
      ['app/Loops.ts', "import { isMillis } from '../core/time.ts';\nexport const f = isMillis;", runs], // a look-alike name
      [rel, 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
      [rel, 'export const n = performance.now();', 'performance'],
    ]);
    assert.deepEqual(RUNTIME_IMPORTS_ONLY[rel]?.files, [], 's.21.12: nothing');
    allows([
      [rel, "import type { MonoClock, Timers } from '../core/clock.ts';\nexport type T = [MonoClock, Timers];"],
      [rel, 'export const f = 5_000;'],
    ]);
  });

  it('CANARY: A12, app/chain-health.ts imports at run time classifyFailure from chain/client.ts, by name, and nothing else (types are free); no clock of its own', () => {
    const rel = 'app/chain-health.ts';
    const runs = 'may import at runtime only chain/client.ts';
    const named = 'takes only classifyFailure from chain/client.ts';
    flaggedFor([
      // what the count may be tempted by: the method table, the governor, the clock, the latch, the breakers
      [rel, "import { METHOD_TABLE } from '../chain/limits.ts';\nexport const f = METHOD_TABLE;", runs],
      [rel, "import { createBudgetGovernor } from '../chain/budget.ts';\nexport const f = createBudgetGovernor;", runs],
      [rel, "import { systemMono } from '../core/clock.ts';\nexport const f = systemMono;", runs],
      [rel, "import { isMillis } from '../core/time.ts';\nexport const f = isMillis;", runs],
      [rel, "import { createEntryLatch } from './faults.ts';\nexport const f = createEntryLatch;", runs],
      [rel, "import { HEALTH_RULES } from './health.ts';\nexport const f = HEALTH_RULES;", runs],
      [rel, "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
      [rel, "import * as limits from '../chain/limits.ts';\nexport const f = limits;", runs],
      [rel, "import limits from '../chain/limits.ts';\nexport const f = limits;", runs],
      [rel, "import '../chain/limits.ts';", runs],
      [rel, "export { METHOD_TABLE } from '../chain/limits.ts';", runs],
      [rel, "export const load = async (): Promise<unknown> => import('../chain/limits.ts');", runs],
      [rel, "import { type ReadMethod } from '../chain/limits.ts';\nexport type M = ReadMethod;", runs], // survives type stripping
      ['app/Chain-health.ts', "import { METHOD_TABLE } from '../chain/limits.ts';\nexport const f = METHOD_TABLE;", runs], // a look-alike name
      // of the allowed file: no client, no other value, no whole module, nothing handed on
      [rel, "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", named],
      [rel, "import { classifyFailure, FAILURE_RULES } from '../chain/client.ts';\nexport const f = [classifyFailure, FAILURE_RULES];", named],
      [rel, "import { createReadClient as classifyFailure } from '../chain/client.ts';\nexport const f = classifyFailure;", named],
      [rel, "import * as client from '../chain/client.ts';\nexport const f = client.classifyFailure;", named],
      [rel, "import client from '../chain/client.ts';\nexport const f = client;", named],
      [rel, "import '../chain/client.ts';", named],
      [rel, "export { classifyFailure } from '../chain/client.ts';", named],
      [rel, "export * from '../chain/client.ts';", named],
      [rel, "export const load = async (): Promise<unknown> => import('../chain/client.ts');", named],
      [rel, "import { createReadClient } from '../chain/Client.ts';\nexport const f = createReadClient;", named], // case of the target
      ['app/Chain-health.ts', "import { createReadClient } from '../chain/client.ts';\nexport const f = createReadClient;", named],
      [rel, 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
      [rel, 'export const n = performance.now();', 'performance'],
    ]);
    assert.deepEqual(RUNTIME_IMPORTS_ONLY[rel]?.files, ['chain/client.ts'], "s.21.12's list, no more");
    allows([
      [
        rel,
        [
          "import { classifyFailure, type OutcomeSink, type ReadOutcome } from '../chain/client.ts';",
          "import type { DenyReason } from '../chain/budget.ts';",
          "import type { ReadMethod } from '../chain/limits.ts';",
          "import type { MonoClock } from '../core/clock.ts';",
          'export const f = classifyFailure;',
          'export type T = [OutcomeSink, ReadOutcome, DenyReason, ReadMethod, MonoClock];',
        ].join('\n'),
      ],
      [rel, "import { classifyFailure as classOf } from '../chain/client.ts';\nexport const f = classOf;"],
      [rel, 'export const f = 120_000;'], // the import is allowed, not demanded
      // other importers of chain/client.ts keep what they had
      ['app/x.ts', "import { FAILURE_RULES } from '../chain/client.ts';\nexport const f = FAILURE_RULES;"],
    ]);
  });

  it('CANARY: A12, app/health.ts imports at run time isMillis from core/time.ts, BREAKER_NAMES from risk/blocks.ts and app/chain-health.ts, and nothing else (types are free); no clock of its own', () => {
    const rel = 'app/health.ts';
    const runs = 'may import at runtime only core/time.ts, risk/blocks.ts, app/chain-health.ts';
    const time = 'takes only isMillis from core/time.ts';
    const blocks = 'takes only BREAKER_NAMES from risk/blocks.ts';
    flaggedFor([
      // the time guard is the engine's (A4): health.ts is handed it and knows its one good verdict; both rules say so
      [rel, "import { VERDICT_ACTIONS } from './time-guard.ts';\nexport const f = VERDICT_ACTIONS;", runs],
      [rel, "import { VERDICT_ACTIONS } from './time-guard.ts';\nexport const f = VERDICT_ACTIONS;", 'app/time-guard.ts may be imported at runtime only by app/engine.ts'],
      // what else it may be tempted by: the client and its classes, the clock, the latch, the loops, what it is handed
      [rel, "import { classifyFailure } from '../chain/client.ts';\nexport const f = classifyFailure;", runs],
      [rel, "import { METHOD_TABLE } from '../chain/limits.ts';\nexport const f = METHOD_TABLE;", runs],
      [rel, "import { systemWall } from '../core/clock.ts';\nexport const f = systemWall;", runs],
      [rel, "import { bps } from '../core/units.ts';\nexport const f = bps;", runs],
      [rel, "import { createEntryLatch } from './faults.ts';\nexport const f = createEntryLatch;", runs],
      [rel, "import { createLoop } from './loops.ts';\nexport const f = createLoop;", runs],
      [rel, "import { createVetTally } from './vet-tally.ts';\nexport const f = createVetTally;", runs],
      [rel, "import { createFomoSignal } from '../fomo/anchors.ts';\nexport const f = createFomoSignal;", runs],
      [rel, "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
      [rel, "import * as faults from './faults.ts';\nexport const f = faults;", runs],
      [rel, "import faults from './faults.ts';\nexport const f = faults;", runs],
      [rel, "import './faults.ts';", runs],
      [rel, "export { createEntryLatch } from './faults.ts';", runs],
      [rel, "export const load = async (): Promise<unknown> => import('./faults.ts');", runs],
      [rel, "import { type EntryLatch } from './faults.ts';\nexport type L = EntryLatch;", runs], // survives type stripping
      ['app/Health.ts', "import { createEntryLatch } from './faults.ts';\nexport const f = createEntryLatch;", runs], // a look-alike name
      // of core/time.ts and risk/blocks.ts: no other value, no whole module, nothing handed on
      [rel, "import { MAX_TIMESTAMP_MS } from '../core/time.ts';\nexport const f = MAX_TIMESTAMP_MS;", time],
      [rel, "import { isMillis, isTimestamp } from '../core/time.ts';\nexport const f = [isMillis, isTimestamp];", time],
      [rel, "import { isTimestamp as isMillis } from '../core/time.ts';\nexport const f = isMillis;", time],
      [rel, "import * as t from '../core/time.ts';\nexport const f = t.isMillis;", time],
      [rel, "import t from '../core/time.ts';\nexport const f = t;", time],
      [rel, "import '../core/time.ts';", time],
      [rel, "export { isMillis } from '../core/time.ts';", time],
      [rel, "export const load = async (): Promise<unknown> => import('../core/time.ts');", time],
      [rel, "import { isTimestamp } from '../core/Time.ts';\nexport const f = isTimestamp;", time], // case of the target
      ['app/Health.ts', "import { isTimestamp } from '../core/time.ts';\nexport const f = isTimestamp;", time],
      // of app/health-alerts.ts the two tables only: a second limiter would let every message go twice (step 3h-3)
      [rel, "import { createAlertLimiter } from './health-alerts.ts';\nexport const f = createAlertLimiter;", 'takes only ALERT_RULES'],
      [rel, "import { ALERT_RULES, createAlertLimiter } from './health-alerts.ts';\nexport const f = [ALERT_RULES, createAlertLimiter];", 'takes only ALERT_RULES'],
      [rel, "import * as a from './health-alerts.ts';\nexport const f = a.ALERT_RULES;", 'takes only ALERT_RULES'],
      // entryBlocks is the gate that reads the breakers: health.ts never answers it itself
      [rel, "import { entryBlocks } from '../risk/blocks.ts';\nexport const f = entryBlocks;", blocks],
      [rel, "import { BREAKER_NAMES, entryBlocks } from '../risk/blocks.ts';\nexport const f = [BREAKER_NAMES, entryBlocks];", blocks],
      [rel, "import { entryBlocks as BREAKER_NAMES } from '../risk/blocks.ts';\nexport const f = BREAKER_NAMES;", blocks],
      [rel, "import * as b from '../risk/blocks.ts';\nexport const f = b.BREAKER_NAMES;", blocks],
      [rel, "import b from '../risk/blocks.ts';\nexport const f = b;", blocks],
      [rel, "import '../risk/blocks.ts';", blocks],
      [rel, "export { BREAKER_NAMES } from '../risk/blocks.ts';", blocks],
      [rel, "export const load = async (): Promise<unknown> => import('../risk/blocks.ts');", blocks],
      [rel, "import { type BreakerState } from '../risk/blocks.ts';\nexport type S = BreakerState;", blocks],
      [rel, "import { entryBlocks } from '../risk/Blocks.ts';\nexport const f = entryBlocks;", blocks],
      ['app/Health.ts', "import { entryBlocks } from '../risk/blocks.ts';\nexport const f = entryBlocks;", blocks],
      [rel, 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
      [rel, 'export const n = performance.now();', 'performance'],
    ]);
    assert.deepEqual(RUNTIME_IMPORTS_ONLY[rel]?.files, ['core/time.ts', 'risk/blocks.ts', 'app/chain-health.ts', 'app/health-alerts.ts'], 'four files, no more (the last: step 3h-3)');
    allows([
      [
        rel,
        [
          "import { isMillis } from '../core/time.ts';",
          "import { BREAKER_NAMES, type BreakerName, type BreakerState } from '../risk/blocks.ts';",
          "import { createChainHealth } from './chain-health.ts';",
          "import { ALERT_RULES, CHAIN_ALERTS, type AlertLimiter } from './health-alerts.ts';",
          "import type { OutcomeSink } from '../chain/client.ts';",
          "import type { ChainEvents } from '../chain/events.ts';",
          "import type { MonoClock } from '../core/clock.ts';",
          "import type { AlertSink, EntryLatch } from './faults.ts';",
          "import type { LoopName } from './loops.ts';",
          "import type { TimeVerdict, VerdictGuard } from './time-guard.ts';",
          'export const f = [isMillis, BREAKER_NAMES, createChainHealth, ALERT_RULES, CHAIN_ALERTS];',
          'export type T = [BreakerName, BreakerState, AlertLimiter, OutcomeSink, ChainEvents, MonoClock, AlertSink, EntryLatch, LoopName, TimeVerdict, VerdictGuard];',
        ].join('\n'),
      ],
      [rel, 'export const f = 300_000;'], // the imports are allowed, not demanded
      // other importers keep what they had
      ['app/x.ts', "import { isTimestamp } from '../core/time.ts';\nimport { entryBlocks } from '../risk/blocks.ts';\nexport const f = [isTimestamp, entryBlocks];"],
    ]);
  });

  it('CANARY: A4, app/health-alerts.ts only from app/data-plane.ts and app/health.ts at run time, by a static import, handed on by none (step 3h-3)', () => {
    const only = 'app/health-alerts.ts may be imported at runtime only by app/data-plane.ts and app/health.ts (';
    const MAKE = "import { createAlertLimiter } from './health-alerts.ts';\nexport const f = createAlertLimiter;";
    flaggedFor([
      ...refused('health-alerts', 'createAlertLimiter', 'AlertLimiter', only, ['app/data-plane.ts', 'app/health.ts']),
      // a second limiter would let each message through twice as often: not in the loops, the count or a look-alike
      ['app/Health.ts', MAKE, only],
      ['app/health2.ts', MAKE, only],
      ['app/chain-health.ts', MAKE, only],
      ['app/loops.ts', MAKE, only],
      ['app/vet-tally.ts', MAKE, only],
      ['app/faults.ts', MAKE, only],
    ]);
    allows([
      ['app/data-plane.ts', MAKE],
      ['app/health.ts', "import { ALERT_RULES, CHAIN_ALERTS } from './health-alerts.ts';\nexport const f = [ALERT_RULES, CHAIN_ALERTS];"],
      ['app/engine.ts', "import type { AlertLimiter } from './health-alerts.ts';\nexport type L = AlertLimiter;"],
      ['app/x.ts', "export type { AlertKey } from './health-alerts.ts';"],
    ]);
  });

  it('CANARY: A4, app/vet-tally.ts only from app/data-plane.ts at run time, by a static import, handed on by none (step 3h-3)', () => {
    const only = 'app/vet-tally.ts may be imported at runtime only by app/data-plane.ts (';
    flaggedFor([
      ...refused('vet-tally', 'createVetTally', 'VetTally', only, ['app/data-plane.ts']),
      ['app/health.ts', "import { TALLY_RULES } from './vet-tally.ts';\nexport const f = TALLY_RULES;", only],
      ['app/data-jobs.ts', "import { createVetTally } from './vet-tally.ts';\nexport const f = createVetTally;", only],
    ]);
    allows([
      ['app/data-plane.ts', "import { createVetTally, type VetCounts } from './vet-tally.ts';\nexport const f = createVetTally;\nexport type C = VetCounts;"],
      ['app/engine.ts', "import type { VetTally } from './vet-tally.ts';\nexport type T = VetTally;"],
      ['app/x.ts', "export type { VetCounts } from './vet-tally.ts';"],
    ]);
  });

  it('CANARY: A12, app/health-alerts.ts and app/vet-tally.ts import nothing at run time (types are free); no clock of their own (step 3h-3)', () => {
    const runs = 'may import at runtime only types, nothing';
    for (const [rel, like, own] of [['app/health-alerts.ts', 'app/Health-alerts.ts', './vet-tally.ts'], ['app/vet-tally.ts', 'app/Vet-tally.ts', './health-alerts.ts']] as const) {
      flaggedFor([
        // what each may be tempted by: a real clock, a check of the time, the latch, health, the codes of a refusal, node:
        [rel, "import { systemMono } from '../core/clock.ts';\nexport const f = systemMono;", runs],
        [rel, "import { isMillis } from '../core/time.ts';\nexport const f = isMillis;", runs],
        [rel, "import { createEntryLatch } from './faults.ts';\nexport const f = createEntryLatch;", runs],
        [rel, "import { HEALTH_RULES } from './health.ts';\nexport const f = HEALTH_RULES;", runs],
        [rel, "import { checkResult } from '../safety/policy.ts';\nexport const f = checkResult;", runs],
        [rel, `import * as m from '${own}';\nexport const f = m;`, runs],
        [rel, "import { createHash } from 'node:crypto';\nexport const f = createHash;", runs],
        [rel, "import t from '../core/time.ts';\nexport const f = t;", runs],
        [rel, "import '../core/time.ts';", runs],
        [rel, "export { isMillis } from '../core/time.ts';", runs],
        [rel, "export const load = async (): Promise<unknown> => import('../core/time.ts');", runs],
        [rel, "import { type MonoClock } from '../core/clock.ts';\nexport type M = MonoClock;", runs], // survives type stripping
        [like, "import { isMillis } from '../core/time.ts';\nexport const f = isMillis;", runs], // a look-alike name
        [rel, 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
        [rel, 'export const n = performance.now();', 'performance'],
      ]);
      assert.deepEqual(RUNTIME_IMPORTS_ONLY[rel]?.files, [], `${rel}: s.21.12, nothing`);
      allows([
        [rel, "import type { MonoClock } from '../core/clock.ts';\nimport type { SafetyService } from '../safety/cache.ts';\nexport type T = [MonoClock, SafetyService];"],
        [rel, 'export const f = 600_000;'],
      ]);
    }
  });
});

describe('architecture: step 3h-5 (PHASE3_DESIGN s.21.12 and s.24.39: one client and one budget per provider, one stream)', () => {
  /** How often `text` calls each of A16's makers. */
  const makersCalled = (text: string): Readonly<Record<string, number>> => {
    const out: Record<string, number> = {};
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && CHAIN_MAKERS.has(node.expression.text)) {
        out[node.expression.text] = (out[node.expression.text] ?? 0) + 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(CHAIN_MAKER_FILE, text, ts.ScriptTarget.Latest, true));
    return out;
  };

  it('A16: two providers, so two clients and two budgets, and one group of streams; CANARY: a third budget is counted', () => {
    const text = readFileSync(path.join(SRC, CHAIN_MAKER_FILE), 'utf8');
    const want = { createReadClient: 2, createBudgetGovernor: 2, createStreamGroup: 1 };
    assert.deepEqual(makersCalled(text), want);
    assert.deepEqual(makersCalled(`${text}\nexport const third = createBudgetGovernor({} as never);`), { ...want, createBudgetGovernor: 3 });
  });

  it('CANARY: A16, outside chain/ the makers of the read client, the stream and the budget are named only in app/data-plane.ts, imported by their own names and only called', () => {
    const rule = 'outside chain/ only app/data-plane.ts names it';
    const from: Readonly<Record<string, string>> = { createReadClient: 'client', createStreamGroup: 'ws-group', createStreamClient: 'ws', createBudgetGovernor: 'budget' };
    for (const [name, file] of Object.entries(from)) {
      const at = `../chain/${file}.ts`;
      for (const rel of ['app/engine.ts', 'app/health.ts', 'app/x.ts', 'cli/x.ts', 'ingest/x.ts', 'app/Data-plane.ts']) {
        flaggedFor([
          [rel, `import { ${name} } from '${at}';\nexport const f = (o: never) => ${name}(o);`, rule], // a call
          [rel, `import { ${name} as make } from '${at}';\nexport const f = make;`, rule], // an alias
          [rel, `import * as m from '${at}';\nexport const f = m.${name};`, rule], // a namespace import
          [rel, `import * as m from '${at}';\nexport const f = m['${name}'];`, rule],
          [rel, `export { ${name} } from '${at}';`, rule], // a re-export
        ]);
      }
      flaggedFor([
        // the one file that may: never under another name, never handed on
        ['app/data-plane.ts', `import { ${name} as make } from '${at}';\nexport const f = make;`, rule],
        ['app/data-plane.ts', `import { ${name} } from '${at}';\nexport const f = ${name};`, rule],
        ['app/data-plane.ts', `import { ${name} } from '${at}';\nexport { ${name} };`, rule],
        ['app/data-plane.ts', `import * as m from '${at}';\nexport const f = (o: never) => m.${name}(o);`, rule],
        ['app/data-plane.ts', `export { ${name} } from '${at}';`, rule],
      ]);
      const inData = ['app/data-plane.ts', `import { ${name} } from '${at}';\nexport const f = (o: never): unknown => ${name}(o);`] as const;
      const inside = (rel: string) => [rel, `import { ${name} } from './${file}.ts';\nexport const f = (o: never): unknown => ${name}(o);`] as const;
      const typed = (type: string) => ['app/x.ts', `import type { ${type} } from '${at}';\nexport type T = ${type};`] as const;
      const good = { client: [inData, inside('chain/x.ts'), typed('ReadClient')], 'ws-group': [inData], ws: [inside('chain/ws-group.ts'), typed('StreamClient')], budget: [inData, inside('chain/x.ts'), typed('BudgetGovernor')] }[file] ?? assert.fail(file);
      for (const [rel, text] of good) {
        assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
      }
    }
  });

  it('CANARY: a connection is made by chain/ws-group.ts alone, the group by app/data-plane.ts alone; the group imports chain/ws.ts and nothing else at run time (step 3k-10, s.24.32)', () => {
    const one = 'chain/ws.ts may be imported at runtime only by chain/ws-group.ts';
    const group = 'chain/ws-group.ts may be imported at runtime only by app/data-plane.ts';
    const runs = 'may import at runtime only chain/ws.ts';
    const client = (at: string): string => `import { createStreamClient } from '${at}';\nexport const f = (o: never): unknown => createStreamClient(o);`;
    const all = (at: string): string => `import { createStreamGroup } from '${at}';\nexport const f = (o: never): unknown => createStreamGroup(o);`;
    flaggedFor([
      // a connection beside the group's
      ['app/data-plane.ts', client('../chain/ws.ts'), one],
      ['app/data-plane.ts', client('../chain/ws.ts'), 'may import at runtime only node:crypto, chain/budget.ts, chain/client.ts, chain/ws-group.ts'],
      ['app/engine.ts', "import { STREAM_RULES } from '../chain/ws.ts';\nexport const f = STREAM_RULES;", one],
      ['cli/start.ts', client('../chain/ws.ts'), one],
      ['chain/client.ts', client('./ws.ts'), one],
      ['chain/Ws-group.ts', client('./ws.ts'), one], // a look-alike name
      ['chain/ws-group.ts', "export { createStreamClient } from './ws.ts';", one], // handed on
      ['chain/ws-group.ts', "export const load = async (): Promise<unknown> => import('./ws.ts');", one],
      // a second group
      ['app/engine.ts', all('../chain/ws-group.ts'), group],
      ['cli/start.ts', all('../chain/ws-group.ts'), group],
      ['chain/client.ts', all('./ws-group.ts'), group],
      ['app/health.ts', "import { GROUP_RULES } from '../chain/ws-group.ts';\nexport const f = GROUP_RULES;", group],
      ['app/data-plane.ts', "export * from '../chain/ws-group.ts';", group],
      // what the group may not reach
      ['chain/ws-group.ts', "import { createBudgetGovernor } from './budget.ts';\nexport const f = createBudgetGovernor;", runs],
      ['chain/ws-group.ts', "import { createReadClient } from './client.ts';\nexport const f = createReadClient;", runs],
      ['chain/ws-group.ts', "import { GAP_RULES } from '../ingest/gaps.ts';\nexport const f = GAP_RULES;", runs], // coverMs is its own number, a test holds the two equal
      ['chain/ws-group.ts', "import { createWebSocketFactory } from './ws-socket.ts';\nexport const f = createWebSocketFactory;", runs],
      ['chain/ws-group.ts', "import { parseLossless } from '../core/json.ts';\nexport const f = parseLossless;", runs],
      ['chain/Ws-group.ts', "import { parseLossless } from '../core/json.ts';\nexport const f = parseLossless;", runs],
      // pure like the rest of chain/: no timer, no clock and no socket of its own
      ['chain/ws-group.ts', 'export const t = (): void => { setTimeout(() => undefined, 1); };', 'setTimeout is not allowed in chain/ (pure code)'],
      ['chain/ws-group.ts', "export const w = (): unknown => new WebSocket('wss://x');", 'WebSocket is not allowed in chain/ (pure code)'],
      ['chain/ws-group.ts', 'export const n = Date.now();', 'Date may only be new Date(x), Date.UTC or Date.parse'],
    ]);
    assert.deepEqual(RUNTIME_IMPORTS_ONLY['chain/ws-group.ts']?.files, ['chain/ws.ts'], 's.24.32: chain/ws.ts only');
    for (const [rel, text] of [
      ['chain/ws-group.ts', "import { STREAM_RULES, createStreamClient, type StreamClient } from './ws.ts';\nimport type { ChainEvent } from './events.ts';\nexport const f = (o: never): [StreamClient, number, ChainEvent | null] => [createStreamClient(o), STREAM_RULES.logsQueueMax, null];"],
      ['app/data-plane.ts', "import { createStreamGroup } from '../chain/ws-group.ts';\nimport type { SocketFactory } from '../chain/ws.ts';\nexport const f = (o: never, s: SocketFactory): unknown => [createStreamGroup(o), s];"],
      ['app/health.ts', "import type { StreamClient } from '../chain/ws.ts';\nexport type S = StreamClient;"],
    ] as const) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  });
});

describe('architecture: a transaction\'s bytes (step 3k-15; PHASE3_DESIGN s.24.39)', () => {
  it('CANARY: chain/tx-wire.ts is used by chain/decode.ts alone and imports core/encode.ts and core/solana.ts only', () => {
    const one = 'chain/tx-wire.ts may be imported at runtime only by chain/decode.ts';
    const runs = 'may import at runtime only core/encode.ts, core/solana.ts';
    flaggedFor([
      ['chain/ws.ts', "import { readWire } from './tx-wire.ts';\nexport const f = readWire;", one],
      ['ingest/notes.ts', "import { readWire } from '../chain/tx-wire.ts';\nexport const f = readWire;", one],
      ['app/data-plane.ts', "export * from '../chain/tx-wire.ts';", one],
      ['chain/tx-wire.ts', "import { calls } from './rpc.ts';\nexport const f = calls;", runs],
      ['chain/tx-wire.ts', "import { parseLossless } from '../core/json.ts';\nexport const f = parseLossless;", runs],
      ['chain/tx-wire.ts', "export const f = (b: Uint8Array): unknown => Buffer.from(b);", 'Buffer'],
    ]);
    assert.deepEqual(checkSource('chain/decode.ts', "import { readWire } from './tx-wire.ts';\nexport const f = (b: Uint8Array): unknown => readWire(b, 1, b);"), []);
  });
});

describe('architecture: the data plane\'s own imports (review R4 part 2; PHASE3_DESIGN s.21.21, P155)', () => {
  const rel = 'app/data-plane.ts';
  const allows = (text: string): void => {
    assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
  };

  it('the list is exactly the files it imports at run time today, no fewer and no more', () => {
    const files = RUNTIME_IMPORTS_ONLY[rel]?.files ?? [];
    assert.deepEqual(files, [
      'node:crypto',
      'chain/budget.ts',
      'chain/client.ts',
      'chain/ws-group.ts',
      'config/caps.ts',
      'core/encode.ts',
      'core/units.ts',
      'execution/paper-model.ts',
      'fomo/addresses.ts',
      'fomo/anchors.ts',
      'fomo/audit.ts',
      'fomo/first-seen.ts',
      'fomo/flow.ts',
      'ingest/notes.ts',
      'risk/reserve.ts',
      'safety/cache.ts',
      'safety/cost.ts',
      'safety/deploy.ts',
      'safety/held.ts',
      'safety/holders.ts',
      'safety/mint.ts',
      'safety/policy.ts',
      'safety/probe.ts',
      'safety/vet.ts',
      'venues/events.ts',
      'venues/fees.ts',
      'venues/metaplex.ts',
      'venues/program-data.ts',
      'app/data-jobs.ts',
      'app/feed-counts.ts',
      'app/health-alerts.ts',
      'app/health.ts',
      'app/loops.ts',
      'app/pool-reader.ts',
      'app/vet-tally.ts',
    ]);
    assert.deepEqual(files.filter((f) => /^(?:storage|portfolio|signer|telegram|ops|cli)\//.test(f)), []);
    const source = ts.createSourceFile(rel, readFileSync(path.join(SRC, rel), 'utf8'), ts.ScriptTarget.Latest, true);
    const real = source.statements.flatMap((s) => {
      if (!ts.isImportDeclaration(s) || s.importClause?.isTypeOnly === true || !ts.isStringLiteral(s.moduleSpecifier)) {
        return [];
      }
      const spec = s.moduleSpecifier.text;
      return [spec.startsWith('.') ? path.relative(SRC, path.resolve(SRC, path.dirname(rel), spec)).split(path.sep).join('/') : spec];
    });
    assert.deepEqual([...real].sort(), [...files].sort());
  });

  it('CANARY: any other import at run time is refused, storage, the authority and the run files first; types are free', () => {
    const runs = 'may import at runtime only node:crypto, chain/budget.ts, chain/client.ts';
    flaggedFor([
      // the shadow would reach a file or an order through it
      [rel, "import { bootStorage } from './storage-boot.ts';\nexport const f = bootStorage;", runs],
      [rel, "import { createEngineAuthority } from './authority.ts';\nexport const f = createEngineAuthority;", runs],
      [rel, "import { createAnchorFile } from './run-files.ts';\nexport const f = createAnchorFile;", runs],
      [rel, "import { createKillSentinel } from './run-files.ts';\nexport const f = createKillSentinel;", runs],
      [rel, "import { persistHaltTx } from './approve-tx.ts';\nexport const f = persistHaltTx;", runs],
      [rel, "import { readActiveConfig } from './snapshot.ts';\nexport const f = readActiveConfig;", runs],
      [rel, "import { createExitWatch } from './exit-watch.ts';\nexport const f = createExitWatch;", runs],
      [rel, "import { createTagger } from './tags.ts';\nexport const f = createTagger;", runs],
      // 3i's two repositories are handed in as an option, never imported here
      [rel, "import { writeVerdict } from '../storage/repo-safety.ts';\nexport const f = writeVerdict;", runs],
      [rel, "import { writeMinute } from '../storage/repo-flow.ts';\nexport const f = writeMinute;", runs],
      [rel, "import { readActivePositions } from '../storage/repo-book.ts';\nexport const f = readActivePositions;", runs],
      [rel, "import { openDb } from '../storage/sqlite.ts';\nexport const f = openDb;", runs],
      [rel, "import { createPaperExecutor } from '../execution/paper-exec.ts';\nexport const f = createPaperExecutor;", runs],
      [rel, "import { createApprovals } from '../risk/approval.ts';\nexport const f = createApprovals;", runs],
      [rel, "import { unitInterval } from '../core/rng.ts';\nexport const f = unitInterval;", runs],
      [rel, "import { writeFileSync } from 'node:fs';\nexport const f = writeFileSync;", runs],
      [rel, "import path from 'node:path';\nexport const f = path;", runs],
      // in every form
      [rel, "import * as boot from './storage-boot.ts';\nexport const f = boot;", runs],
      [rel, "import boot from './storage-boot.ts';\nexport const f = boot;", runs],
      [rel, "import './storage-boot.ts';", runs],
      [rel, "export { bootStorage } from './storage-boot.ts';", runs],
      [rel, "export * from './storage-boot.ts';", runs],
      [rel, "export const load = async (): Promise<unknown> => import('./storage-boot.ts');", runs],
      [rel, "import { type BootReport } from './storage-boot.ts';\nexport type R = BootReport;", runs], // survives type stripping
      ['app/Data-plane.ts', "import { bootStorage } from './storage-boot.ts';\nexport const f = bootStorage;", runs], // a look-alike name
    ]);
    allows("import type { BootReport } from './storage-boot.ts';\nimport type { BreakerSource } from './approve-tx.ts';\nexport type T = [BootReport, BreakerSource];");
    allows("import { createHash } from 'node:crypto';\nimport { HARD_CAPS } from '../config/caps.ts';\nimport { createFlowBook } from '../fomo/flow.ts';\nimport { createLoop } from './loops.ts';\nexport const f = [createHash, HARD_CAPS, createFlowBook, createLoop];");
    // the engine keeps what it had
    assert.deepEqual(checkSource('app/engine.ts', "import { bootStorage } from './storage-boot.ts';\nexport const f = bootStorage;"), []);
  });
});

describe('step 3k-3: the exit pool and the owner\'s orders (PHASE3_DESIGN s.24.20)', () => {
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };

  it('CANARY: app/exit-pool.ts only from T1, the exit step and the exit loop at run time; its type is free', () => {
    const only = 'app/exit-pool.ts may be imported at runtime only by app/approve-tx.ts (T1), app/exit-step.ts and app/exit-loop.ts';
    const use = "import { exitPoolAllowed } from './exit-pool.ts';\nexport const f = (): unknown => exitPoolAllowed;";
    flaggedFor([
      ...['app/engine.ts', 'app/entry-step.ts', 'app/exit-watch.ts', 'app/owner.ts', 'app/run-loop.ts', 'app/exit-step2.ts', 'app/Exit-step.ts'].map((rel) => [rel, use, only] as const),
      ['cli/x.ts', "import { exitPoolRecord } from '../app/exit-pool.ts';\nexport const f = (): unknown => exitPoolRecord;", only],
      ['app/engine.ts', "import * as p from './exit-pool.ts';\nexport const f = (): unknown => p;", only],
      ['app/engine.ts', "export { exitPoolAllowed } from './exit-pool.ts';", only],
      ['app/engine.ts', "import './exit-pool.ts';", only],
    ]);
    allows([
      ...['app/approve-tx.ts', 'app/exit-step.ts', 'app/exit-loop.ts'].map((rel) => [rel, use] as const),
      ['app/engine.ts', "import type { ExitPoolRecord } from './exit-pool.ts';\nexport type R = ExitPoolRecord;"],
    ]);
  });

  it('CANARY: storage/repo-requests.ts only from T1, the exit loop and the run loop at run time: the exit step and the steps of a trade cannot end an order', () => {
    const only = 'storage/repo-requests.ts may be imported at runtime only by app/approve-tx.ts, app/exit-loop.ts and app/run-loop.ts';
    const use = "import { finishRequest } from '../storage/repo-requests.ts';\nexport const f = (): unknown => finishRequest;";
    flaggedFor([
      ...['app/exit-step.ts', 'app/exit-pool.ts', 'app/entry-step.ts', 'app/paper-step.ts', 'app/engine.ts', 'app/owner-tx.ts', 'cli/x.ts'].map((rel) => [rel, use, only] as const),
      ['app/engine.ts', "export { finishRequest } from '../storage/repo-requests.ts';", only],
    ]);
    allows([['app/exit-step.ts', "import type { OwnerOrder } from '../storage/repo-requests.ts';\nexport type O = OwnerOrder;"]]);
  });
});

describe('step 3k-4: the exit rules and the marks (PHASE3_DESIGN s.24.22)', () => {
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };

  it('CANARY: exits/universal.ts only from the exit loop and the marks at run time; its types are free', () => {
    const only = 'exits/universal.ts may be imported at runtime only by app/exit-loop.ts and app/marks.ts';
    const use = "import { liquidityDropped } from '../exits/universal.ts';\nexport const f = (): unknown => liquidityDropped;";
    flaggedFor([
      ...['app/engine.ts', 'app/exit-step.ts', 'app/approve-tx.ts', 'cli/setup.ts', 'cli/start.ts', 'app/Exit-loop.ts', 'app/Marks.ts', 'app/marks2.ts', 'research/x.ts'].map((rel) => [rel, use, only] as const),
      ['app/engine.ts', "import * as u from '../exits/universal.ts';\nexport const f = (): unknown => u;", only],
      ['app/engine.ts', "import '../exits/universal.ts';", only],
      ['app/engine.ts', "export { exitCall } from '../exits/universal.ts';", only],
      // nor may an allowed importer hand it on
      ['app/exit-loop.ts', "export { exitCall } from '../exits/universal.ts';", only],
      ['app/marks.ts', "export * from '../exits/universal.ts';", only],
      ['app/exit-loop.ts', "export const load = async (): Promise<unknown> => import('../exits/universal.ts');", only],
    ]);
    allows([
      ...['app/exit-loop.ts', 'app/marks.ts'].map((rel) => [rel, use] as const),
      ['app/engine.ts', "import type { ExitCall } from '../exits/universal.ts';\nexport type C = ExitCall;"],
    ]);
  });

  it('CANARY: app/marks.ts only from the exit loop and cli/start.ts at run time; its types are free', () => {
    const only = 'app/marks.ts may be imported at runtime only by app/exit-loop.ts and cli/start.ts';
    const app = "import { createMarkBook } from './marks.ts';\nexport const f = (): unknown => createMarkBook;";
    const cli = "import { createMarkBook } from '../app/marks.ts';\nexport const f = (): unknown => createMarkBook;";
    flaggedFor([
      ...['app/engine.ts', 'app/exit-step.ts', 'app/run-loop.ts', 'app/Exit-loop.ts', 'app/start.ts'].map((rel) => [rel, app, only] as const),
      ...['cli/setup.ts', 'cli/Start.ts', 'cli/x.ts'].map((rel) => [rel, cli, only] as const),
      ['app/engine.ts', "import * as m from './marks.ts';\nexport const f = (): unknown => m;", only],
      ['app/exit-loop.ts', "export { markOf } from './marks.ts';", only],
      ['cli/start.ts', "export { createMarkBook } from '../app/marks.ts';", only],
      ['cli/start.ts', "export const load = async (): Promise<unknown> => import('../app/marks.ts');", only],
    ]);
    allows([
      ['app/exit-loop.ts', app],
      ['cli/start.ts', cli],
      ['app/engine.ts', "import type { MarkBook } from './marks.ts';\nexport type B = MarkBook;"],
    ]);
  });

  it('CANARY: app/marks.ts reaches the quote, the drop, the caps, the time check and the units at run time, and no storage, reader, clock or step', () => {
    const list = ['execution/paper-model.ts', 'exits/universal.ts', 'config/caps.ts', 'core/time.ts', 'core/units.ts', 'app/caps.ts'];
    assert.deepEqual(RUNTIME_IMPORTS_ONLY['app/marks.ts']?.files, list, "s.24.22's list, no more");
    const runs = `may import at runtime only ${list.join(', ')}`;
    flaggedFor([
      ['app/marks.ts', "import { readPosition } from '../storage/repo-book.ts';\nexport const f = (): unknown => readPosition;", runs],
      ['app/marks.ts', "import { createPoolReader } from './pool-reader.ts';\nexport const f = (): unknown => createPoolReader;", runs],
      ['app/marks.ts', "import { exitStep } from './exit-step.ts';\nexport const f = (): unknown => exitStep;", runs],
      ['app/marks.ts', "import { systemMono } from '../core/clock.ts';\nexport const f = (): unknown => systemMono;", runs],
      ['app/marks.ts', "import '../storage/repo-book.ts';", runs],
      ['app/marks.ts', "import { type StoredPosition } from '../storage/repo-book.ts';\nexport type P = StoredPosition;", runs], // survives type stripping
    ]);
    allows([
      [
        'app/marks.ts',
        [
          "import type { StoredPosition } from '../storage/repo-book.ts';",
          "import type { PoolReadWhy } from './pool-reader.ts';",
          "import type { OverlaySource } from './exit-step.ts';",
          "import type { MonoClock } from '../core/clock.ts';",
          'export type T = [StoredPosition, PoolReadWhy, OverlaySource, MonoClock];',
        ].join('\n'),
      ],
      [
        'app/marks.ts',
        [
          "import { checkedRead, exactOut } from '../execution/paper-model.ts';",
          "import { liquidityDropped } from '../exits/universal.ts';",
          "import { HARD_CAPS } from '../config/caps.ts';",
          "import { isTimestamp } from '../core/time.ts';",
          "import { lamports } from '../core/units.ts';",
          "import { EXIT_ATTEMPT } from './caps.ts';",
          'export const f = (): unknown => [checkedRead, exactOut, liquidityDropped, HARD_CAPS, isTimestamp, lamports, EXIT_ATTEMPT];',
        ].join('\n'),
      ],
    ]);
  });

  it('CANARY: exits/universal.ts reaches the hard caps and the time check only at run time; the urgency and the settings are types', () => {
    assert.deepEqual(RUNTIME_IMPORTS_ONLY['exits/universal.ts']?.files, ['config/caps.ts', 'core/time.ts'], "s.24.22's list, no more");
    const runs = 'may import at runtime only config/caps.ts, core/time.ts';
    flaggedFor([
      ['exits/universal.ts', "import { EXIT_ATTEMPT } from '../app/caps.ts';\nexport const f = EXIT_ATTEMPT;", runs],
      ['exits/universal.ts', "import { PLAN_URGENCIES } from '../risk/plan.ts';\nexport const f = PLAN_URGENCIES;", runs],
      ['exits/universal.ts', "import { systemWall } from '../core/clock.ts';\nexport const f = (): unknown => systemWall;", runs],
    ]);
    allows([
      [
        'exits/universal.ts',
        "import { HARD_CAPS } from '../config/caps.ts';\nimport type { PlanUrgency } from '../risk/plan.ts';\nimport type { Tunables } from '../config/tunables.ts';\nexport type T = [PlanUrgency, Tunables];\nexport const f = HARD_CAPS;",
      ],
    ]);
  });
});

describe('step 3k-5a: what /status reads of the orders, and who may have a loop (PHASE3_DESIGN s.24.23)', () => {
  // Reading R607: "by name" of app/loops.ts means that its importers are listed by their exact names, not that they may take
  // one value alone: the file has only createLoop.
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };

  it('CANARY: app/owner.ts takes activeOrders and requestCovers alone from storage/repo-requests.ts, by a static named import, and hands them on to no one: it can end no order', () => {
    const file = '../storage/repo-requests.ts';
    const two = 'takes only activeOrders, requestCovers from storage/repo-requests.ts';
    const only = 'storage/repo-requests.ts may be imported at runtime only by app/approve-tx.ts, app/exit-loop.ts and app/run-loop.ts';
    const read = `import { activeOrders, requestCovers } from '${file}';\nexport const f = (): unknown => [activeOrders, requestCovers];`;
    flaggedFor([
      ...['finishRequest', 'pruneRequests', 'requestOver', 'REQUEST_RULES'].map((name) => ['app/owner.ts', `import { ${name} } from '${file}';\nexport const f = (): unknown => ${name};`, two] as const),
      ['app/owner.ts', `import { activeOrders, finishRequest } from '${file}';\nexport const f = (): unknown => [activeOrders, finishRequest];`, two], // beside one of the two
      ['app/owner.ts', `import { finishRequest as activeOrders } from '${file}';\nexport const f = (): unknown => activeOrders;`, two], // under its name
      ['app/owner.ts', `import * as r from '${file}';\nexport const f = (): unknown => r.activeOrders;`, two],
      ['app/owner.ts', `import r from '${file}';\nexport const f = (): unknown => r;`, two],
      ['app/owner.ts', `import '${file}';`, two],
      ['app/owner.ts', `import { type OwnerOrder } from '${file}';\nexport type O = OwnerOrder;`, two], // survives type stripping
      ['app/owner.ts', `export const load = async (): Promise<unknown> => import('${file}');`, only],
      ['app/owner.ts', `export { activeOrders } from '${file}';`, only],
      ['app/owner.ts', `export * from '${file}';`, only],
      // no other file of the owner's side, no look-alike, for these two names neither
      ...['app/Owner.ts', 'app/owner2.ts', 'app/owner-stop.ts', 'app/owner-tx.ts', 'app/telegram-loop.ts', 'app/engine.ts', 'app/exit-step.ts'].map((rel) => [rel, read, only] as const),
    ]);
    allows([
      ['app/owner.ts', read],
      ['app/owner.ts', `import { activeOrders as running } from '${file}';\nexport const f = (): unknown => running;`],
      ['app/owner.ts', `import type { OwnerOrder } from '${file}';\nexport type O = OwnerOrder;`],
      ['app/exit-loop.ts', `import { activeOrders, finishRequest, requestCovers } from '${file}';\nexport const f = (): unknown => [activeOrders, finishRequest, requestCovers];`], // the loop keeps all of it
    ]);
  });

  it('CANARY: app/loops.ts from the exit loop and the run loop too, by their exact names; what feeds or runs a trade has no loop of its own', () => {
    const only = 'app/loops.ts may be imported at runtime only by app/data-plane.ts (';
    const make = "import { createLoop } from './loops.ts';\nexport const f = (): unknown => createLoop;";
    flaggedFor(['app/Exit-loop.ts', 'app/exit-loop2.ts', 'app/Run-loop.ts', 'app/exit-step.ts', 'app/paper-step.ts', 'app/telegram-loop.ts', 'app/marks.ts', 'app/owner.ts'].map((rel) => [rel, make, only] as const));
    allows([
      ['app/data-plane.ts', make],
      ['app/exit-loop.ts', make],
      ['app/run-loop.ts', make],
      ['app/exit-loop.ts', "import { createLoop, type LoopOptions } from './loops.ts';\nexport const f = (o: LoopOptions<'exits'>): unknown => createLoop(o);"],
    ]);
  });
});

describe('step 3k-6a: one asker of getSlot for each provider (PHASE3_DESIGN s.24.24 and s.24.39, P241)', () => {
  const ASKER = 'app/data-plane.ts';
  /** The calls of a member named `slot` or `chainTime`, and each `feature: 'slot'`; chain/ has its own. */
  const slotAsks = (rel: string, text: string): string[] => {
    const out: string[] = [];
    const nameOf = (n: ts.Node): string => (ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : '');
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const f = node.expression;
        const called = ts.isPropertyAccessExpression(f) ? f.name.text : ts.isElementAccessExpression(f) ? nameOf(f.argumentExpression) : '';
        if (called === 'slot' || called === 'chainTime') {
          out.push(`.${called}(`);
        }
      } else if (ts.isPropertyAssignment(node) && nameOf(node.name) === 'feature' && nameOf(node.initializer) === 'slot') {
        out.push("feature: 'slot'");
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true));
    return out;
  };
  const elsewhere = (rel: string, text: string): string[] => (rel.startsWith('chain/') || rel === ASKER ? [] : slotAsks(rel, text).map((x) => `${rel}: ${x} stands in ${ASKER} only`));

  it("outside chain/ a call of `slot` or `chainTime` and `feature: 'slot'` stand in app/data-plane.ts only; there one place asks for the poll of each of the two providers", () => {
    const files = sourceFiles().map((rel) => [rel, readFileSync(path.join(SRC, rel), 'utf8')] as const);
    assert.ok(files.some(([rel]) => rel === ASKER));
    assert.deepEqual(files.flatMap(([rel, text]) => elsewhere(rel, text)), []);
    const asks = slotAsks(ASKER, readFileSync(path.join(SRC, ASKER), 'utf8'));
    assert.equal(asks.filter((x) => x === "feature: 'slot'").length, 2);
    assert.ok(asks.includes('.slot(') && asks.includes('.chainTime('));
  });

  it('CANARY: another file that asks is found, however it is written; a field of that name is free', () => {
    for (const rel of ['app/run-loop.ts', 'app/engine.ts', 'app/Data-plane.ts', 'cli/start.ts']) {
      for (const bad of [
        "client.slot({ priority: 'P0', feature: 'clock' });",
        'client?.slot(o);',
        "client['slot'](o);",
        'reads.chainTime(o);',
        "const o = { priority: 'P2', feature: 'slot' };",
        "const o = { 'feature': `slot` };",
      ]) {
        assert.equal(elsewhere(rel, bad).length, 1, `${rel}: ${bad}`);
      }
      assert.deepEqual(elsewhere(rel, "// client.slot(o)\nconst a = read.slot; slot(5n); say('slot'); const o = { feature: 'rent', slot: 1n };"), [], rel);
    }
    assert.deepEqual([elsewhere('chain/client.ts', 'calls.slot(sent);'), elsewhere(ASKER, 'client.slot(o);')], [[], []]);
  });
});

describe('step 3k-5b: the exit loop, who makes it, what it takes and what it can reach (PHASE3_DESIGN s.24.23)', () => {
  // Readings: R633: "meets no file" counts the start's own imports too, by the names in lower case (Windows and macOS ignore
  // the case). R634: a "member name" is one read, declared, written in an object, or taken apart by a pattern; the plain word
  // in a comment, a string that is no member name, or a longer name is free.
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };
  const LOOP = 'app/exit-loop.ts';
  const runs = `${LOOP}: may import at runtime only app/loops.ts`;

  /** The files of src/ a text imports at run time: static, bare, re-exported, and dynamic with a literal. */
  const runTimeFiles = (rel: string, text: string): string[] => {
    const out: string[] = [];
    const add = (spec: ts.Expression | undefined): void => {
      if (spec !== undefined && ts.isStringLiteralLike(spec) && spec.text.startsWith('.')) {
        out.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec.text)));
      }
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly !== true) {
        add(node.moduleSpecifier);
      } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
        add(node.moduleSpecifier);
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        add(node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true));
    return out;
  };
  /** Every file met from `start`, with the way to it. */
  const reach = (start: string, read: (rel: string) => string): ReadonlyMap<string, string> => {
    const met = new Map<string, string>();
    const todo: (readonly [string, string])[] = [[start, start]];
    for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
      const [rel, way] = next;
      if (!met.has(rel)) {
        met.set(rel, way);
        runTimeFiles(rel, read(rel)).forEach((to) => todo.push([to, `${way} > ${to}`]));
      }
    }
    return met;
  };
  const NEVER = new Set(['app/telegram-loop.ts', 'app/owner.ts', 'app/owner-stop.ts', 'app/shadow-step.ts']);
  const forbidden = (met: ReadonlyMap<string, string>): string[] =>
    [...met].filter(([rel]) => rel.toLowerCase().startsWith('telegram/') || NEVER.has(rel.toLowerCase())).map(([, way]) => way);

  /** The members named `idle` or `pending`: a counter of an executor that a loop must not wait on. */
  const heldWords = (text: string): string[] => {
    const out: string[] = [];
    const word = (n: ts.Node | undefined): void => {
      if (n !== undefined && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && (n.text === 'idle' || n.text === 'pending')) {
        out.push(n.text);
      }
    };
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node)) {
        word(node.name);
      } else if (ts.isElementAccessExpression(node)) {
        word(node.argumentExpression);
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        word(node.propertyName ?? node.name);
      } else if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isPropertySignature(node) || ts.isMethodSignature(node) || ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isAccessor(node)) {
        word(ts.isComputedPropertyName(node.name) ? node.name.expression : node.name);
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true));
    return out;
  };

  it('CANARY: only cli/start.ts makes the loop, and nobody hands it on', () => {
    const only = `${LOOP} may be imported at runtime only by cli/start.ts`;
    const make = "import { createExitLoop } from '../app/exit-loop.ts';\nexport const f = (): unknown => createExitLoop;";
    flaggedFor([
      ...['app/engine.ts', 'app/run-loop.ts', 'app/Exit-loop.ts', 'app/telegram-loop.ts', 'app/owner.ts', 'cli/setup.ts', 'cli/Start.ts'].map((rel) => [rel, make, only] as const),
      ['cli/start.ts', "export { createExitLoop } from '../app/exit-loop.ts';", only],
      ['cli/start.ts', "export * from '../app/exit-loop.ts';", only],
      ['cli/start.ts', "export const load = async (): Promise<unknown> => import('../app/exit-loop.ts');", only],
    ]);
    allows([
      ['cli/start.ts', make],
      ['app/run-loop.ts', "import type { ExitLoop } from './exit-loop.ts';\nexport type L = ExitLoop;"],
    ]);
  });

  it('CANARY: what the loop takes: alertSafely alone of T1, no settling, no real clock, nothing of Telegram; the owner ends no order', () => {
    const one = 'takes only alertSafely from app/approve-tx.ts';
    flaggedFor([
      [LOOP, "import { approveExitTx } from './approve-tx.ts';\nexport const f = (): unknown => approveExitTx;", one],
      [LOOP, "import { alertSafely, approveExitTx } from './approve-tx.ts';\nexport const f = (): unknown => [alertSafely, approveExitTx];", one],
      [LOOP, "import { approveExitTx as alertSafely } from './approve-tx.ts';\nexport const f = (): unknown => alertSafely;", one],
      [LOOP, "import * as t1 from './approve-tx.ts';\nexport const f = (): unknown => t1.alertSafely;", one],
      [LOOP, "import { settleTx } from './settle-tx.ts';\nexport const f = (): unknown => settleTx;", runs],
      [LOOP, "import { createTelegramLoop } from './telegram-loop.ts';\nexport const f = (): unknown => createTelegramLoop;", runs],
      [LOOP, "import { systemWall } from '../core/clock.ts';\nexport const f = (): unknown => systemWall;", runs],
      [LOOP, "import { createShadowRunner } from './shadow-step.ts';\nexport const f = (): unknown => createShadowRunner;", runs],
      ['app/owner.ts', "import { finishRequest } from '../storage/repo-requests.ts';\nexport const f = (): unknown => finishRequest;", 'takes only activeOrders, requestCovers'],
    ]);
    allows([
      [LOOP, "import { alertSafely } from './approve-tx.ts';\nexport const f = (): unknown => alertSafely;"],
      [LOOP, "import { exitStep } from './exit-step.ts';\nimport { paperStep } from './paper-step.ts';\nexport const f = (): unknown => [exitStep, paperStep];"],
      [LOOP, "import type { MonoClock, Timers } from '../core/clock.ts';\nexport type C = [MonoClock, Timers];"],
    ]);
  });

  it('from the loop no way leads to Telegram, to the owner\'s commands or to the shadow', () => {
    const met = reach(LOOP, (rel) => readFileSync(path.join(SRC, rel), 'utf8'));
    assert.deepEqual(forbidden(met), []);
    for (const rel of ['app/exit-step.ts', 'app/paper-step.ts', 'app/settle-tx.ts', 'storage/sqlite.ts']) {
      assert.ok(met.has(rel), `the walk goes through ${rel}`);
    }
  });

  it('CANARY: a chain of two files that ends at the Telegram loop is found, by an import, a re-export or a dynamic one; a type is no way', () => {
    const made = (middle: string): string[] => {
      const texts: Readonly<Record<string, string>> = { [LOOP]: "import { a } from './a.ts';\nexport const f = a;", 'app/a.ts': "export * from '../storage/b.ts';", 'storage/b.ts': middle };
      return forbidden(reach(LOOP, (rel) => texts[rel] ?? ''));
    };
    const way = (end: string): string[] => [`${LOOP} > app/a.ts > storage/b.ts > ${end}`];
    assert.deepEqual(made("import { x } from '../app/telegram-loop.ts';\nexport const a = x;"), way('app/telegram-loop.ts'));
    assert.deepEqual(made("export { a } from '../app/Owner.ts';"), way('app/Owner.ts'));
    assert.deepEqual(made("export const a = async (): Promise<unknown> => import('../telegram/transport.ts');"), way('telegram/transport.ts'));
    assert.deepEqual(made("import '../app/shadow-step.ts';\nimport { a as c } from '../app/a.ts';\nexport const a = c;"), way('app/shadow-step.ts')); // and a circle ends
    assert.deepEqual(made("import type { X } from '../app/telegram-loop.ts';\nexport type A = X;\nexport const a = 1;"), []);
  });

  it('the loop and its two steps name no member `idle` or `pending`; CANARY: each way to name one is seen', () => {
    for (const rel of [LOOP, 'app/exit-step.ts', 'app/paper-step.ts']) {
      assert.deepEqual(heldWords(readFileSync(path.join(SRC, rel), 'utf8')), [], rel);
    }
    for (const bad of ['x.idle();', 'x?.pending;', "x['idle'];", 'const { pending } = x;', 'const { idle: i } = x;', 'const o = { pending: 1 };', 'interface I { idle(): void }', 'type T = { readonly pending: number };', "const o = { ['idle']: 1 };"]) {
      assert.equal(heldWords(bad).length, 1, bad);
    }
    assert.deepEqual(heldWords("// idle\nconst a = x.idleMs; say('pending'); x.running;"), []);
  });
});

describe('review R7: one seller in the code (PHASE3_DESIGN s.24.25, P285)', () => {
  // Reading R671: a file that may take an approver may only call it: handed on under another name it would be anyone's; and
  // the whole of app/approve-tx.ts as a value is refused to the two step files as well, for each would hold the other's.
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };

  it('CANARY: the exit step and the paper step are run by app/exit-loop.ts alone, statically, and handed on by none; their types are free', () => {
    for (const [file, name] of [['exit-step', 'exitStep'], ['paper-step', 'paperStep']] as const) {
      const only = 'may be imported at runtime only by app/exit-loop.ts (one seller, s.24.25';
      const use = `import { ${name} } from '../app/${file}.ts';\nexport const f = (): unknown => ${name};`;
      const others = ['app/engine.ts', 'app/run-loop.ts', 'app/entry-step.ts', 'app/owner.ts', 'app/telegram-loop.ts', 'app/reconcile-tx.ts', 'app/Exit-loop.ts', 'app/exit-loop2.ts', 'cli/start.ts', 'cli/exit-loop.ts'];
      flaggedFor([
        ...others.map((rel) => [rel, use, rel === 'cli/start.ts' && file === 'paper-step' ? 'takes only createOverlaySource' : only] as const),
        ['app/engine.ts', `import * as s from './${file}.ts';\nexport const f = (): unknown => s.${name};`, only],
        ['app/engine.ts', `import './${file}.ts';`, only],
        ['app/engine.ts', use.replace(`${file}.ts`, `${file.toUpperCase()}.ts`), only], // the same file on Windows and macOS
        ['app/exit-loop.ts', `export { ${name} } from './${file}.ts';`, only],
        ['app/exit-loop.ts', `export * from './${file}.ts';`, only],
        ['app/exit-loop.ts', `export const load = async (): Promise<unknown> => import('./${file}.ts');`, only],
      ]);
      allows([
        ['app/exit-loop.ts', use],
        ['app/run-loop.ts', `import type { ${name} } from './${file}.ts';\nexport type S = typeof ${name};`],
      ]);
    }
    // step 3k-8c (s.24.27): the start gets the overlay source of the paper step's file, and that by name only
    const from = "from '../app/paper-step.ts'";
    const mine = 'takes only createOverlaySource';
    flaggedFor([
      ['cli/start.ts', `import { createOverlaySource, paperStep } ${from};\nexport const f = (): unknown => [createOverlaySource, paperStep];`, mine],
      ['cli/start.ts', `import { paperStep as createOverlaySource } ${from};\nexport const f = (): unknown => createOverlaySource;`, mine],
      ['cli/start.ts', `import * as s ${from};\nexport const f = (): unknown => s.createOverlaySource;`, mine],
      ...['cli/Start.ts', 'cli/setup.ts', 'cli/terminal.ts', 'app/run-loop.ts'].map(
        (rel) => [rel, `import { createOverlaySource } ${from};\nexport const f = (): unknown => createOverlaySource;`, 'may be imported at runtime only by app/exit-loop.ts'] as const,
      ),
    ]);
    allows([['cli/start.ts', `import { createOverlaySource } ${from};\nexport const f = (): unknown => createOverlaySource;`]]);
  });

  it("CANARY: approveExitTx is the exit step's and approveBuyTx the entry step's, in every form of import and re-export; the rest of T1's file and the types are free", () => {
    const file = './approve-tx.ts';
    for (const [name, home, other] of [['approveExitTx', 'app/exit-step.ts', 'app/entry-step.ts'], ['approveBuyTx', 'app/entry-step.ts', 'app/exit-step.ts']] as const) {
      const why = `${name} is taken from app/approve-tx.ts only by ${home}`;
      const use = `import { ${name} } from '${file}';\nexport const f = (): unknown => ${name}();`;
      flaggedFor([
        ...[other, 'app/engine.ts', 'app/paper-step.ts', 'app/run-loop.ts', 'app/owner.ts', home.replace('app/e', 'app/E'), home.replace('.ts', '2.ts')].map((rel) => [rel, use, why] as const),
        ['cli/start.ts', use.replace(file, '../app/approve-tx.ts'), why],
        ['app/engine.ts', `import { persistHaltTx, ${name} as g } from '${file}';\nexport const f = (): unknown => [persistHaltTx, g()];`, why], // beside another, under another name
        ['app/engine.ts', use.replace('approve-tx', 'Approve-TX'), why],
        ['app/engine.ts', `export { ${name} } from '${file}';`, why],
        ['app/engine.ts', `export { ${name} as persistHaltTx } from '${file}';`, why],
        [home, `export { ${name} } from '${file}';`, why],
        // it may call it, and hand it to nobody
        [home, `import { ${name} } from '${file}';\nexport { ${name} };`, why],
        [home, `import { ${name} as g } from '${file}';\nexport const sell = g;`, why],
        [home, `import { ${name} } from '${file}';\nexport const f = (take: (x: unknown) => void): void => take(${name});`, why],
        [home, `import { ${name} } from '${file}';\nexport const o = { ${name} };`, why],
      ]);
      allows([
        [home, use],
        [home, `import { ${name} as g, alertSafely } from '${file}';\nexport const f = (): unknown => [g(), alertSafely];`],
        ['app/engine.ts', `import type { ${name} } from '${file}';\nexport type F = typeof ${name};`],
        ['app/engine.ts', `import { persistHaltTx, type ${name} } from '${file}';\nexport type F = typeof ${name};\nexport const f = (): unknown => persistHaltTx;`],
        ['app/engine.ts', `export type { ${name} } from '${file}';`],
        ['app/engine.ts', `export type F = import('${file}').EntryOutcome;`],
        ['app/engine.ts', `import { alertSafely, persistHaltTx } from '${file}';\nexport const f = (): unknown => [alertSafely, persistHaltTx];`],
      ]);
    }
  });

  it("CANARY: T1's file is taken whole by nobody, the two step files included", () => {
    const why = 'app/approve-tx.ts is taken whole by no file';
    for (const rel of ['app/exit-step.ts', 'app/entry-step.ts', 'app/engine.ts', 'app/exit-loop.ts', 'app/day-tx.ts', 'cli/start.ts']) {
      const file = '../app/approve-tx.ts';
      flaggedFor([
        [rel, `import * as t1 from '${file}';\nexport const f = (): unknown => t1.alertSafely;`, why],
        [rel, `import t1 from '${file}';\nexport const f = (): unknown => t1;`, why],
        [rel, `import { default as t1 } from '${file}';\nexport const f = (): unknown => t1;`, why],
        [rel, `export * from '${file}';`, why],
        [rel, `export * as t1 from '${file}';`, why],
        [rel, `export const load = async (): Promise<unknown> => import('${file}');`, why],
        [rel, `export const load = async (): Promise<unknown> => (await import('${file}')).alertSafely;`, why],
      ]);
      allows([[rel, `import type * as t1 from '${file}';\nexport type E = t1.EntryOutcome;`]]);
    }
  });
});

describe('step 3k-7a: the run loop and the own breakers, who makes them and what they take (PHASE3_DESIGN s.24.26, 3.6)', () => {
  const RUN = 'app/run-loop.ts';
  const allows = (cases: readonly (readonly [string, string])[]): void => {
    for (const [rel, text] of cases) {
      assert.deepEqual(checkSource(rel, text), [], `should allow ${rel}: ${text}`);
    }
  };
  /** A named import of `name`, and a use that only calls it. */
  const take = (name: string, file: string): string => `import { ${name} } from '${file}';\nexport const f = (): unknown => ${name}();`;

  it('CANARY: both are made by cli/start.ts alone; their types are free', () => {
    for (const [file, name] of [['run-loop', 'createRunLoop'], ['own-breakers', 'createOwnBreakers']] as const) {
      const use = take(name, `../app/${file}.ts`);
      const only = `app/${file}.ts may be imported at runtime only by cli/start.ts`;
      flaggedFor([
        ...['app/engine.ts', 'app/exit-loop.ts', 'app/telegram-loop.ts', 'cli/setup.ts', 'cli/Start.ts', ...(file === 'run-loop' ? [] : [RUN])].map((rel) => [rel, use, only] as const),
        ['cli/start.ts', `export * from '../app/${file}.ts';`, only],
      ]);
      allows([['cli/start.ts', use], ['app/engine.ts', `import type * as m from './${file}.ts';\nexport type M = typeof m;`]]);
    }
  });

  it('CANARY: the run loop takes ten values by name, and nothing that lifts, sells or buys; the own breakers take none', () => {
    const named = (names: string, file: string): string => `takes only ${names} from ${file}`;
    const runs = `${RUN}: may import at runtime only`;
    flaggedFor([
      [RUN, take('finishRequest', '../storage/repo-requests.ts'), named('pruneRequests', 'storage/repo-requests.ts')],
      [RUN, take('recoverAtBoot', './reconcile-tx.ts'), named('reconcilePaperTx', 'app/reconcile-tx.ts')],
      [RUN, take('demote', '../storage/repo-flags.ts'), named('pruneBans', 'storage/repo-flags.ts')],
      [RUN, take('createEntryLatch', './faults.ts'), named('classify', 'app/faults.ts')],
      [RUN, "import * as day from './day-tx.ts';\nexport const f = (): unknown => day.observeDayTx();", named('observeDayTx, createDayWatch', 'app/day-tx.ts')],
      [RUN, take('markRefusal', './approve-tx.ts'), named('alertSafely, persistKillTx, persistHaltTx', 'app/approve-tx.ts')],
      [RUN, take('createExitLoop', './exit-loop.ts'), runs],
      [RUN, take('applyDueTx', './config-tx.ts'), runs],
      [RUN, take('confirmJumpTx', './jump-tx.ts'), runs],
      ['app/own-breakers.ts', take('alertSafely', './approve-tx.ts'), 'app/own-breakers.ts: may import at runtime only'],
    ]);
    allows([
      [RUN, "import { alertSafely, persistHaltTx, persistKillTx, type EngineDeps } from './approve-tx.ts';\nexport const f = (e: EngineDeps): unknown => [alertSafely(e), persistHaltTx(e), persistKillTx(e)];"],
      [RUN, take('pruneBans', '../storage/repo-flags.ts')],
      [RUN, "import type { OwnBreakers } from './own-breakers.ts';\nexport type B = OwnBreakers;"],
      ['app/own-breakers.ts', "import type { HealthLog } from './health.ts';\nexport type L = HealthLog;"],
    ]);
  });

  it('CANARY (3k-7b, 4.5): the log wiring, the late sinks and the facts of /status only from cli/start.ts; what each takes', () => {
    const at = 'may be imported at runtime only by cli/start.ts';
    for (const [file, name] of [['log-wiring', 'openLog'], ['late', 'lateAlerts'], ['status-facts', 'statusFacts']] as const) {
      const use = take(name, `../app/${file}.ts`);
      flaggedFor(['app/engine.ts', RUN, 'app/telegram-loop.ts', 'cli/Start.ts'].map((rel) => [rel, use, `app/${file}.ts ${at}`] as const));
      allows([['cli/start.ts', use]]);
    }
    const WIRING = 'app/log-wiring.ts';
    const log = take('createDecisionLog', '../ops/decision-log.ts');
    flaggedFor([
      ['app/late.ts', take('alertSafely', './approve-tx.ts'), 'app/late.ts: may import at runtime only'],
      ['app/status-facts.ts', take('statusText', '../telegram/format.ts'), 'app/status-facts.ts: may import at runtime only'],
      [WIRING, take('persistHaltTx', './approve-tx.ts'), 'takes only alertSafely from app/approve-tx.ts'],
      [WIRING, take('setHalt', '../storage/repo-flags.ts'), `${WIRING}: may import at runtime only`],
      ['app/late.ts', log, 'ops/decision-log.ts may be imported at runtime only by app/decisions.ts'],
    ]);
    allows([[WIRING, log], [WIRING, take('alertSafely', './approve-tx.ts')], ['app/status-facts.ts', "import type { StatusFacts } from '../telegram/format.ts';\nexport type F = StatusFacts;"]]);
  });

  it("CANARY (3k-8a, s.24.27): the run lock, who takes it and who names its parts; of the boot cli/terminal.ts takes the folder check only", () => {
    const LOCK = 'storage/run-lock.ts';
    const lock = take('takeRunLock', '../storage/run-lock.ts');
    const held = `${LOCK} may be imported at runtime only by cli/start.ts, cli/setup.ts and cli/reset-halt.ts`;
    const alone = `takeExclusive is named by ${LOCK} alone`;
    const name = `the name of the lock's file stands in ${LOCK} alone`;
    const two = 'takes only checkDataPath, BootError from app/storage-boot.ts';
    flaggedFor([
      ...['cli/pair.ts', 'cli/kill.ts', 'cli/terminal.ts', 'cli/Start.ts', 'app/engine.ts'].map((rel) => [rel, lock, held] as const),
      ['cli/start.ts', take('takeExclusive', '../storage/sqlite.ts'), alone],
      ['storage/repo-x.ts', "import * as db from './sqlite.ts';\nexport const f = (): unknown => db['takeExclusive'];", alone],
      ['cli/start.ts', "export const f = 'run/lock.sqlite';", name],
      ['app/run-files.ts', 'export const f = (d: string): string => `${d}/lock.sqlite-journal`;', name],
      ['cli/terminal.ts', take('bootStorage', '../app/storage-boot.ts'), two],
      ['cli/terminal.ts', "import * as boot from '../app/storage-boot.ts';\nexport const f = (): unknown => boot.checkDataPath();", two],
      ['cli/start.ts', take('checkDataPath', '../app/storage-boot.ts'), 'app/storage-boot.ts may be imported at runtime only by app/engine.ts'],
    ]);
    allows([
      ...['cli/start.ts', 'cli/setup.ts', 'cli/reset-halt.ts'].map((rel) => [rel, lock] as const),
      [LOCK, "import { takeExclusive } from './sqlite.ts';\nexport const f = (): unknown => takeExclusive('lock.sqlite', 1);"],
      ['cli/terminal.ts', "import { BootError, checkDataPath, type BootOptions } from '../app/storage-boot.ts';\nexport const f = (o: BootOptions, e: unknown): boolean => {\n  checkDataPath(o);\n  return e instanceof BootError;\n};"],
      ['cli/kill.ts', "import type { RunLock } from '../storage/run-lock.ts';\nexport type L = RunLock; // never lock.sqlite"],
    ]);
  });

  it('CANARY (3k-8b, s.24.27): the server\'s writers, a new pairing code and its two functions, each only from the program that needs it', () => {
    const at = 'may be imported at runtime only by';
    const server = take('clearKill', '../storage/repo-server.ts');
    const code = take('newPairingCode', '../storage/repo-pairing.ts');
    const auth = take('pairCodeFrom', '../telegram/auth.ts');
    const two = 'takes only pairCodeFrom, pairCodeHash from telegram/auth.ts';
    flaggedFor([
      ...['cli/start.ts', 'cli/terminal.ts', 'cli/kill.ts'].flatMap((rel) => [
        [rel, server, `storage/repo-server.ts ${at} cli/setup.ts and cli/reset-halt.ts`] as const,
        [rel, code, `storage/repo-pairing.ts ${at} cli/pair.ts`] as const,
        [rel, auth, `telegram/auth.ts ${at} app/telegram-loop.ts`] as const,
      ]),
      ['cli/pair.ts', server, `storage/repo-server.ts ${at}`],
      ['cli/setup.ts', code, `storage/repo-pairing.ts ${at}`],
      ['cli/Pair.ts', code, `storage/repo-pairing.ts ${at}`], // a look-alike importer
      ['cli/pair.ts', take('pairClaimOf', '../telegram/auth.ts'), two],
      ['cli/pair.ts', "import * as auth from '../telegram/auth.ts';\nexport const f = (): unknown => auth.pairCodeFrom();", two],
    ]);
    allows([
      ['cli/setup.ts', server],
      ['cli/reset-halt.ts', server],
      ['cli/pair.ts', code],
      ['cli/pair.ts', "import { pairCodeFrom, pairCodeHash } from '../telegram/auth.ts';\nexport const f = (b: Uint8Array): unknown => pairCodeHash(pairCodeFrom(b));"],
    ]);
  });

  it('CANARY (3k-8c, s.24.27): the network, the token, the engine and the loops only from cli/start.ts; the owner\'s writers never from it', () => {
    const at = 'may be imported at runtime only by';
    const parts = [
      ['chain/http.ts', 'createHttpTransport'], ['chain/ws-socket.ts', 'createWebSocketFactory'], ['telegram/transport.ts', 'createBotTransport'],
      ['app/telegram-loop.ts', 'createTelegramLoop'], ['app/engine.ts', 'startPaperEngine'], ['app/shadow-step.ts', 'createShadowRunner'],
    ] as const;
    const writers = [['storage/repo-owner.ts', 'unpause'], ['app/owner-tx.ts', 'setTx'], ['app/jump-tx.ts', 'confirmJumpTx']] as const;
    flaggedFor([
      ...parts.flatMap(([file, name]) => ['cli/setup.ts', 'cli/Start.ts', 'cli/terminal.ts'].map((rel) => [rel, take(name, `../${file}`), `${file} ${at} cli/start.ts`] as const)),
      ...writers.flatMap(([file, name]) => ['cli/start.ts', 'cli/Start.ts'].map((rel) => [rel, take(name, `../${file}`), `${file} ${at}`] as const)),
    ]);
    allows([
      ...parts.map(([file, name]) => ['cli/start.ts', take(name, `../${file}`)] as const),
      ...writers.map(([file, name]) => ['cli/reset-halt.ts', take(name, `../${file}`)] as const),
      ['cli/start.ts', "import type { OwnerActor } from '../storage/repo-owner.ts';\nexport type A = OwnerActor;"],
    ]);
  });

  it('CANARY (P287, s.24.28): a program of src/cli/ is imported by nobody at run time, in any form or case; the shared terminal.ts and types are free', () => {
    const rule = 'is a program: of src/cli/ only cli/terminal.ts';
    for (const [name, run] of [['start', 'runStart'], ['setup', 'runSetup'], ['pair', 'runPair'], ['kill', 'runKill'], ['reset-halt', 'runResetHalt']] as const) {
      const forms = (file: string): string[] => [
        take(run, file),
        `import * as m from '${file}';\nexport const f = (): unknown => m;`,
        `import '${file}';`,
        `export { ${run} } from '${file}';`,
        `export * from '${file}';`,
        `export const f = async (): Promise<unknown> => import('${file}');`,
      ];
      flaggedFor([
        ...forms(`./${name}.ts`).map((text) => ['cli/other.ts', text, `cli/other.ts: cli/${name}.ts ${rule}`] as const),
        ...forms(`../cli/${name}.ts`).map((text) => ['app/engine.ts', text, `app/engine.ts: cli/${name}.ts ${rule}`] as const),
        ['cli/terminal.ts', take(run, `./${name}.ts`), rule],
        ['cli/other.ts', take(run, `./${name.toUpperCase()}.ts`), rule],
        ['app/engine.ts', take(run, `../CLI/${name}.ts`), rule],
      ]);
      allows([
        ['cli/other.ts', `import type * as m from './${name}.ts';\nexport type M = typeof m;`],
        ['app/engine.ts', `import type * as m from '../cli/${name}.ts';\nexport type M = typeof m;`],
      ]);
    }
    flaggedFor([['cli/other.ts', take('begin', './Terminal.ts'), rule], ['cli/other.ts', take('begin', './sub/terminal.ts'), rule]]);
    allows([['cli/other.ts', take('begin', './terminal.ts')]]);
  });
});
