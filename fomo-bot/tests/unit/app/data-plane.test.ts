// Step 3e-3 (PHASE3_DESIGN s.18.1, s.18.8, s.18.9; P50, P52, P53, C93, C98): app/data-plane.ts. ruleVersionOf (its
// shape, each listed input changes it and nothing else does), entryVerdictOf (each of its seven conditions removed in
// turn, its fields, 3,380,000 at today's caps, wsolHelper on a curve), entryCostOf (costAt with the tunables in force
// and today's null kept rent: null), and createSafety (NEVER_SEEN and NOT_BUILT wired, so every vet over the fixtures
// rejects; a deploy change of pump-fees voids both venues; the version in force). Tests import app/data-plane.ts
// directly (A4 scans src/ only). Written from the design text before the file exists (D14). Every key is synthetic.
//
// Step 3f-4 (PHASE3_DESIGN s.19.13, s.19.1's data-plane block, s.19.12's C60 note; C95, C106, C108, P74, P79): createSafety
// builds the real probe, createProbe({client: the wiring's probeClient, rent, pricer: PAPER_PRICER, random, mono,
// notes}), and hands it to the service in place of NOT_BUILT, which the file no longer imports; the vet and the deploy
// watch keep the narrow client; NEVER_SEEN and COST_KEPT_RENT stay, so every production vet still rejects before stage G
// and the probe client gets no call (P74); ruleVersionOf's input gains PROBE_RULES (its judging table inside) and
// EVENT_RULES (C108). Written from the design text before the change (D14).
//
// Readings (vet-reads.test.ts's R1 to R9 apply); this file adds:
// - R21 app/data-plane.ts exports at run time createSafety, entryCostOf, entryVerdictOf, ruleVersionOf and NEVER_SEEN
//   (s.18.13 names it among the file's contents), and since step 3h-5 createDataPlane and PLANE_RULES (s.21.2).
// - R22 what createSafety fixes inside and ruleVersionOf hashes cannot all be seen by behaviour (every vet stops at
//   'age' first; the constants are frozen), so the file's source is parsed (the TypeScript parser, identifiers only,
//   comments ignored): NOT_BUILT, exactQuote, COST_RULES and keptRentLamports appear, and each of the 12 constants of
//   s.18.9 appears at least twice (imported and used). The exact JSON layout of the hash input is not pinned.
//   (3f-4: createProbe in place of NOT_BUILT, which must be absent, and 14 constants: R26, R30.)
// - R23 newPositionP95ExitCost is pinned by value (positionExitBudget(reserve), computed here): the import-graph rule
//   C2 (review L) refuses positionExitBudget by name outside risk/, so the file cannot call it (a conflict reported).
// - R24 entryVerdictOf reads each field of the verdict at most once (s.18.8 "each read once") and never throws.
// (R25 is safety-entry.test.ts's, from the same 3e-3 series; 3f-4's readings go on from R26 here and R34 there.)
// - R26 (3f-4) createSafety's wiring is pinned from the parsed source, not by text: createProbe is imported by name from
//   ../safety/probe.ts and called exactly once, inside createSafety; its deps are exactly {client, rent, pricer,
//   random, mono, notes}: client the wiring's probeClient, pricer PAPER_PRICER, the other four the wiring's members of
//   the same name; createSafetyService's `probe` is that call's result (inline, or a local const, shorthand or not);
//   createSafetyService's and createDeployWatch's `client` are the wiring's narrow client; and inside createSafety
//   probeClient is used once, as createProbe's client. A wiring member is recognised as `w.x` (w the parameter), as a
//   name destructured from w (or from the parameter itself), or as a local const copied from either: both styles pass.
// - R27 (3f-4) SafetyWiring's member types are pinned as parsed text (union and intersection members in any order):
//   client Pick<ReadClient, 'accounts' | 'programAccounts'> (unchanged, no simulate), probeClient Pick<ReadClient,
//   'accounts' | 'simulate'>, random UnitInterval and notes VenueNotes & DeployNotes & ProbeNotes, the two new types
//   imported from ../safety/probe.ts. The planted-bug runner does not typecheck, and import-graph.test.ts's C60 rule
//   judges where a simulate-holding value flows, not this declaration.
// - R28 (3f-4) the tests build the wiring as an object with no type annotation and hand it to createSafety: today's
//   SafetyWiring takes it (members beyond the interface are allowed for a value that is not a fresh literal) and the
//   new one requires them, so this file typechecks before and after the change with no cast.
// - R29 (3f-4) createSafety reads each wiring member but `tunables` exactly once, when it runs (the file's "each read
//   once"; probeClient and random included), no vet reads one again, and it reads no member SafetyWiring does not
//   declare (no test seam such as `probe` or `firstSeen` can be picked up). `tunables` is a method: not pinned.
// - R30 (3f-4) ruleVersionOf's 14 constants each appear at least twice and at least once whole (not only as `X.y`), and
//   PROBE_RULES and EVENT_RULES are value imports of ../safety/probe.ts and ../venues/events.ts.
// - R31 (3f-4, C108) that the judging table is hashed, and not only the name PROBE_RULES, is shown by behaviour: a
//   second copy of data-plane.ts is loaded in this process under a URL outside src/ (a module hook, removed after each
//   load; the copies are outside the coverage include) with one source change in safety/probe.ts, venues/events.ts or
//   safety/cache.ts. An unchanged copy keeps the version; a changed CACHE_RULES value, PROBE_RULES number, judging
//   code, judging class or EVENT_RULES value each moves it; a probe.ts constant outside PROBE_RULES does not. Each
//   changed file must be one the copy loads, so PROBE_RULES and EVENT_RULES come from their own files at run time.
//   The texts changed are today's lines of those files: if one is reformatted the test names the text it misses.
// - R32 (3f-4, P74) by behaviour, over the fixtures (both venues and token programs, cashback flag 0 and 1), every
//   vet through createSafety rejects 'too-young' before stage G (no 'sell-probe' check, NOT_BUILT's summary shape) and
//   the probe client gets no call of any kind while the narrow client gets the vet's reads; random draws nothing and
//   no probe note is made. The probe client is a recording fake separate from the narrow one, so a swap of the two is
//   seen at run time; the narrow client handed to the probe is seen by R26 and R29 only (no production vet reaches
//   the probe).
// - R33 (3f-4) import-graph.test.ts already runs the C60 rule over every file of src/ ("nothing in src/ calls the read
//   client's simulate but safety/probe.ts (A3)": problems none): data-plane.ts's probeClient flowing into createProbe's
//   client passes it as built, so no architecture test is added.
// - R37 (review R3's fix round, risk 2; P61) "pinned over random caps" is a fast-check property: over random ReserveCaps
//   that reserveCapsInEffect accepts, entryVerdictOf's newPositionP95ExitCost equals positionExitBudget(caps) computed
//   here, and when positionExitBudget throws (its sums leave the u64 range) entryVerdictOf is null (it never throws).
//   Accepted caps only, by construction: every amount a bigint in [0, 2^64 - 1] passed through lamports() or
//   microLamportsPerCu() (their u64 check), every count a safe integer from 1 up (reserveCapsInEffect's count check);
//   each case also asserts reserveCapsInEffect does not throw on it. Half the cases are near and below the hard values
//   (so the raise to them is exercised and the budget fits), half span the whole ranges (most of those overflow).
//
// Step 3g-7 (PHASE3_DESIGN s.20.1's data-plane block, s.20.11 "Wiring", s.20.19; P74, P91, P92): the wiring gains
// `firstSeen`, the stream's FirstSeenBook, which replaces NEVER_SEEN in the service's deps; createSafety refuses, with a
// TypeError at construction, anything that is not a real book; NEVER_SEEN stays exported and is wired nowhere. A coin the
// stream has seen for max(risk.tokenAgeMs, 180,000 ms) now passes 'age' and is rejected at 'cost-rule'
// (`kept-rent-unknown`, C93), still before the probe (P74). Written before the change (D14). Every test above that found
// NEVER_SEEN wired now hands in an empty real book, which answers the same (null): its assertions stand as they were.
// Planted bugs: NEVER_SEEN still wired; a look-alike, a proxy or a subclass accepted; NEVER_SEEN removed; the probe
// reached; the age limit off by one.
// - R150 (3g-7) the refusal comes before anything is built or called. That nothing is called is seen by behaviour (no
//   member of the wiring gets a call of any kind); that nothing is built is pinned from the parsed source, since the
//   service's parts are built with no effect a test could see: createSafety itself asks FirstSeenBook.isBook of the
//   wiring's `firstSeen`, before its first `create...` call. The message names the member (`firstSeen`), so that a
//   TypeError thrown for any other reason does not pass for the refusal.
// - R151 (3g-7) SafetyWiring.firstSeen's type is FirstSeenBook as written, never the vet's own FirstSeen (which any
//   literal fits): the type check is the first of the two locks, isBook the second.
//
// Step 3h-1 (PHASE3_DESIGN s.21.2, s.21.8, s.21.12): what createSafety returns gains `selfTest`, the wired probe's own, for
// the VENUE_CHANGED breaker (3h-2). Written before the change (D14). No existing assertion changed; the module-copy
// helper of R31 moved out of its describe block as copyWith, unchanged, and versionWith uses it.
// Planted bugs: selfTest missing; a constant 'not-green'; a second probe's; the venue not handed on; the probe's `run`
// handed out with it.
// - R171 no vet reaches the probe today (C93), so through createSafety selfTest can only say 'not-green'. That the answer
//   is the wired probe's is shown over a copy of data-plane.ts whose safety/probe.ts answers 'green' for one venue
//   (R31's method). The returned object has exactly four members, vet, voidVenue, voidAll and selfTest, and is frozen
//   (s.21.2: "Every returned object is frozen"): the probe's `run` would be a way to the probe client past the vet.
//
// Step 3k-6b (PHASE3_DESIGN s.24.24, P238, P239): what createSafety returns gains `held`, the trial sale of a coin we hold,
// made of the narrow client, the one probe, the settings' bound, C93's value and the wiring's clock. Written before the
// change (D14). R171's four members are five now, and R150's makers have createHeldProbe among them; no other assertion
// changed. Planted bugs: enabled without C93's value, or by a value of its own; the other venue's value; the probe client
// handed to it; a second probe; the bound read once for good.
// - R662 no value stands in COST_RULES today, so that `held` works at all is shown over a copy of data-plane.ts whose
//   safety/cost.ts has 0 for one venue (R31's method): that venue asks, the other does not (C161).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import fc from 'fast-check';
import ts from 'typescript';
import { buyCapsOf } from '../../../src/app/caps.ts';
import * as planeFile from '../../../src/app/data-plane.ts';
import { createSafety, entryCostOf, entryVerdictOf, ruleVersionOf } from '../../../src/app/data-plane.ts';
import type { SafetyVerdict } from '../../../src/app/entry-step.ts';
import type { CallOpts, ReadClient } from '../../../src/chain/client.ts';
import type { Account, KeyedAccount, SimResult } from '../../../src/chain/decode.ts';
import type { ChainResult, ProgramQuery } from '../../../src/chain/rpc.ts';
import { DEFAULT_TUNABLES, type Tunables } from '../../../src/config/tunables.ts';
import type { Address } from '../../../src/core/solana.ts';
import { lamports, microLamportsPerCu, type Lamports } from '../../../src/core/units.ts';
import { positionExitBudget, reserveCapsInEffect, type ReserveCaps } from '../../../src/risk/reserve.ts';
import { FirstSeenBook } from '../../../src/fomo/first-seen.ts';
import { COST_RULES } from '../../../src/safety/cost.ts';
import { DEPLOY_SLOTS } from '../../../src/safety/deploy.ts';
import type { VetVerdict } from '../../../src/safety/vet.ts';
import { checkResult } from '../../../src/safety/policy.ts';
import { c95World, requestOf } from '../safety/held-fixtures.ts';
import { NONE_SUMMARY, failure } from '../safety/probe-fixtures.ts';
import {
  PROGRAM_DATA_KEYS,
  RENT_165,
  RENT_170,
  TAG,
  VERSION,
  WALL_NOW,
  passChecks,
  programDataAccount,
  readOf,
  recorder,
  show,
  testTagger,
  tunablesWith,
  verdictOf,
  world,
  type World,
} from '../safety/vet-fixtures.ts';

const SOURCE = path.resolve(import.meta.dirname, '../../../src/app/data-plane.ts');
const WSOL = 'So11111111111111111111111111111111111111112';
const RESERVE: ReserveCaps = buyCapsOf(DEFAULT_TUNABLES, RENT_165).reserve;

/** Every identifier in the file's code (comments and strings left out), with its count. */
function identifiers(): Map<string, number> {
  const text = readFileSync(SOURCE, 'utf8');
  const source = ts.createSourceFile('data-plane.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = new Map<string, number>();
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      out.set(n.text, (out.get(n.text) ?? 0) + 1);
    }
    ts.forEachChild(n, walk);
  };
  walk(source);
  return out;
}

// ---------------------------------------------------------------- the parsed source (R26, R27, R30)

/** The file, parsed (comments are trivia: no comment's words are nodes). */
function parsedSource(): ts.SourceFile {
  return ts.createSourceFile('data-plane.ts', readFileSync(SOURCE, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** Every node under `root`, depth first, `root` included. */
function nodesOf(root: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  const walk = (n: ts.Node): void => {
    out.push(n);
    ts.forEachChild(n, walk);
  };
  walk(root);
  return out;
}

/** The calls `name(...)` under `root` (a plain identifier callee). */
const callsOf = (root: ts.Node, name: string): ts.CallExpression[] =>
  nodesOf(root).filter((n): n is ts.CallExpression => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name);

/** The names a module gives this file as values (not `import type`, not `type X` specifiers). */
function valueImports(sf: ts.SourceFile, from: string): Set<string> {
  const out = new Set<string>();
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) || s.moduleSpecifier.text !== from) {
      continue;
    }
    const clause = s.importClause;
    const named = clause?.namedBindings;
    if (clause === undefined || clause.isTypeOnly || named === undefined || !ts.isNamedImports(named)) {
      continue;
    }
    for (const e of named.elements) {
      if (!e.isTypeOnly && e.propertyName === undefined) {
        out.add(e.name.text);
      }
    }
  }
  return out;
}

/** Every name a module gives this file, types included. */
function allImports(sf: ts.SourceFile, from: string): Set<string> {
  const out = new Set<string>();
  for (const s of sf.statements) {
    const named = ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === from ? s.importClause?.namedBindings : undefined;
    if (named !== undefined && ts.isNamedImports(named)) {
      for (const e of named.elements) {
        out.add(e.name.text);
      }
    }
  }
  return out;
}

/** createSafety: its body, its parameter's name and the local names bound to a wiring member (R26). */
interface SafetyFn {
  readonly body: ts.Node;
  readonly param: string | null;
  readonly bound: ReadonlyMap<string, string>;
}

function createSafetyOf(sf: ts.SourceFile): SafetyFn {
  let fn: ts.FunctionLikeDeclaration | undefined;
  for (const n of nodesOf(sf)) {
    if (ts.isFunctionDeclaration(n) && n.name?.text === 'createSafety') {
      fn = n;
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'createSafety' && n.initializer !== undefined && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
      fn = n.initializer;
    }
  }
  const body = fn?.body;
  const first = fn?.parameters[0];
  assert.ok(fn !== undefined && body !== undefined && first !== undefined, 'createSafety is a function of the wiring, with a body');
  const param = ts.isIdentifier(first.name) ? first.name.text : null;
  const bound = new Map<string, string>();
  const bind = (pattern: ts.ObjectBindingPattern): void => {
    for (const e of pattern.elements) {
      const key = e.propertyName ?? e.name;
      if (e.dotDotDotToken === undefined && ts.isIdentifier(e.name) && ts.isIdentifier(key)) {
        bound.set(e.name.text, key.text);
      }
    }
  };
  if (ts.isObjectBindingPattern(first.name)) {
    bind(first.name);
  }
  const s: SafetyFn = { body, param, bound };
  for (const n of nodesOf(body)) {
    if (ts.isVariableDeclaration(n) && n.initializer !== undefined) {
      if (ts.isObjectBindingPattern(n.name) && param !== null && ts.isIdentifier(n.initializer) && n.initializer.text === param) {
        bind(n.name);
      } else if (ts.isIdentifier(n.name)) {
        const f = fieldOf(s, n.initializer);
        if (f !== null) {
          bound.set(n.name.text, f);
        }
      }
    }
  }
  return s;
}

/** The wiring member an expression is (`w.x`, a name bound to it), else null. */
function fieldOf(s: SafetyFn, e: ts.Node | undefined): string | null {
  if (e === undefined) {
    return null;
  }
  if (ts.isParenthesizedExpression(e)) {
    return fieldOf(s, e.expression);
  }
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && s.param !== null && e.expression.text === s.param) {
    return e.name.text;
  }
  return ts.isIdentifier(e) ? (s.bound.get(e.text) ?? null) : null;
}

/** An object literal's properties: name to value (a shorthand's value is its name). Anything else fails. */
function propsOf(e: ts.Node | undefined): Map<string, ts.Node> {
  let x = e;
  if (x !== undefined && ts.isCallExpression(x) && x.expression.getText() === 'Object.freeze') {
    x = x.arguments[0];
  }
  assert.ok(x !== undefined && ts.isObjectLiteralExpression(x), `the deps are an object literal: ${x?.getText() ?? 'none'}`);
  const out = new Map<string, ts.Node>();
  for (const p of x.properties) {
    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      out.set(p.name.text, p.initializer);
    } else if (ts.isShorthandPropertyAssignment(p)) {
      out.set(p.name.text, p.name);
    } else {
      assert.fail(`a property that is no plain name (a spread, a method, a computed key): ${p.getText()}`);
    }
  }
  return out;
}

/** The value a local name holds in createSafety (its const's initializer), else the node itself. */
function valueOf(s: SafetyFn, e: ts.Node | undefined): ts.Node | undefined {
  if (e === undefined || !ts.isIdentifier(e)) {
    return e;
  }
  const d = nodesOf(s.body).find((n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === e.text);
  return d?.initializer ?? e;
}

/** The first argument of the one call `name(...)` inside createSafety, as properties. */
function depsOfCall(s: SafetyFn, name: string): Map<string, ts.Node> {
  const calls = callsOf(s.body, name);
  assert.equal(calls.length, 1, `createSafety calls ${name} once`);
  return propsOf(valueOf(s, (calls[0] as ts.CallExpression).arguments[0]));
}

/** An identifier used as a value (not a declared name, a property name or a member name). */
function isValueUse(id: ts.Identifier): boolean {
  const p = id.parent;
  if ((ts.isPropertyAccessExpression(p) && p.name === id) || (ts.isPropertyAssignment(p) && p.name === id) || (ts.isVariableDeclaration(p) && p.name === id) || ts.isParameter(p)) {
    return false;
  }
  return !(ts.isBindingElement(p) && (p.name === id || p.propertyName === id));
}

/** A type as text with whitespace dropped and union and intersection members sorted (R27). */
function typeText(t: ts.TypeNode): string {
  if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) {
    return t.types
      .map(typeText)
      .sort()
      .join(ts.isUnionTypeNode(t) ? '|' : '&');
  }
  if (ts.isTypeReferenceNode(t)) {
    const args = t.typeArguments === undefined ? '' : `<${t.typeArguments.map(typeText).join(',')}>`;
    return `${t.typeName.getText()}${args}`;
  }
  if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) {
    return `'${t.literal.text}'`;
  }
  return t.getText().replace(/\s+/g, '');
}

/** SafetyWiring's members: name to type text (a method's to "method"). */
function wiringMembers(sf: ts.SourceFile): Map<string, string> {
  const decl = sf.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === 'SafetyWiring');
  assert.ok(decl !== undefined, 'SafetyWiring is an interface of this file');
  const out = new Map<string, string>();
  for (const m of decl.members) {
    const name = m.name !== undefined && ts.isIdentifier(m.name) ? m.name.text : '?';
    out.set(name, ts.isPropertySignature(m) && m.type !== undefined ? typeText(m.type) : ts.isMethodSignature(m) ? 'method' : '?');
  }
  return out;
}

describe('app/data-plane.ts: the file (R21, R22)', () => {
  // (3g-7, s.20.1: NEVER_SEEN "stays exported": required now, where it was only allowed)
  // (3h-5, s.21.2: createDataPlane and PLANE_RULES; its tests are data-plane-loops.test.ts and data-plane-report.test.ts)
  // (3i-4, s.22.5: recorded, the wrap that makes a pass usable only when it is stored; data-plane-records.test.ts)
  it('exports createSafety, entryCostOf, entryVerdictOf, ruleVersionOf, recorded, NEVER_SEEN, createDataPlane and PLANE_RULES, nothing else (P: a stub probe exported; NEVER_SEEN removed)', () => {
    const names = Object.keys(planeFile).sort();
    const core = ['createDataPlane', 'createSafety', 'entryCostOf', 'entryVerdictOf', 'recorded', 'ruleVersionOf'];
    assert.ok(core.every((n) => names.includes(n)), show(names));
    assert.deepEqual(names, ['NEVER_SEEN', 'PLANE_RULES', ...core]);
    assert.ok(Object.isFrozen(planeFile.NEVER_SEEN));
    assert.equal(planeFile.NEVER_SEEN.firstSeenMono(world().mint), null, 'it has seen no coin, ever');
  });

  // (3f-4, s.19.13: NOT_BUILT's two uses become createProbe's; NOT_BUILT itself must now be absent)
  it('createSafety fixes createProbe (no longer NOT_BUILT), the pricer (paper-model\'s exactQuote) and COST_RULES\' kept rent inside (P50, C93, C98, P74; P: a stub wired, NOT_BUILT kept)', () => {
    const ids = identifiers();
    // imported and used: a name only imported (the use replaced by a stub) is not enough
    for (const n of ['createProbe', 'exactQuote', 'COST_RULES']) {
      assert.ok((ids.get(n) ?? 0) >= 2, `${n}: ${ids.get(n) ?? 0}`);
    }
    assert.ok((ids.get('keptRentLamports') ?? 0) >= 1);
    assert.equal(ids.get('NOT_BUILT'), undefined, 'NOT_BUILT is neither imported nor used (s.19.13)');
    // and no probe or first-seen of a test's making: nothing named like the stubs
    for (const n of ids.keys()) {
      assert.ok(!/stub|fake|pass(?:ing)?Probe/i.test(n), n);
    }
  });

  // (main session, after the planted-bug run: every vet through createSafety stops at 'age' today, so a kept rent of
  // 0 wired in place of COST_RULES' could not be seen by behaviour; the wiring itself is pinned here)
  // (3f-4: `probe` is now createProbe's result, R26; shorthand properties are read too)
  // (3g-7: `firstSeen` is now the wiring's book, s.20.11, and NEVER_SEEN appears nowhere in createSafety)
  it('createSafety\'s service gets firstSeen the wiring\'s book, probe the createProbe result, the paper pricer and COST_RULES\' kept rent, the last two constants of this file (P: NEVER_SEEN still wired, or kept as a fallback; a stub kept rent, NOT_BUILT kept, a stub probe)', () => {
    const sf = parsedSource();
    const consts = new Map<string, string>();
    for (const n of nodesOf(sf)) {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
        consts.set(n.name.text, n.initializer.getText(sf).replace(/\s+/g, ''));
      }
    }
    const services = callsOf(sf, 'createSafetyService');
    assert.equal(services.length, 1, 'one service is built');
    const first = (services[0] as ts.CallExpression).arguments[0];
    assert.ok(first !== undefined && ts.isObjectLiteralExpression(first), 'the deps are an object literal');
    const s = createSafetyOf(sf);
    const w = depsOfCall(s, 'createSafetyService');
    // (3f-4) exactly VetDeps less voidVenues (the service adds it): no wiring member beyond them reaches the vet
    assert.deepEqual([...w.keys()].sort(), ['client', 'deploy', 'firstSeen', 'keptRent', 'mono', 'notes', 'pricer', 'probe', 'rent', 'tagger', 'wall']);
    assert.deepEqual(
      [fieldOf(s, w.get('firstSeen')), w.get('pricer')?.getText(sf), w.get('keptRent')?.getText(sf)],
      ['firstSeen', 'PAPER_PRICER', 'COST_KEPT_RENT'],
      show([...w.keys()]),
    );
    assert.ok(!nodesOf(s.body).some((n) => ts.isIdentifier(n) && n.text === 'NEVER_SEEN'), 'createSafety does not name NEVER_SEEN');
    const probes = callsOf(sf, 'createProbe');
    assert.equal(probes.length, 1, 'one probe is built in the file');
    assert.equal(valueOf(s, w.get('probe')), probes[0], `probe: ${w.get('probe')?.getText(sf) ?? 'absent'}`);
    assert.match(consts.get('COST_KEPT_RENT') ?? '', /keptRentFor:\(venue[^)]*\)=>COST_RULES\.keptRentLamports\[venue\]/);
    assert.match(consts.get('PAPER_PRICER') ?? '', /^Object\.freeze\(\{exactQuote\}\)|^\{exactQuote\}/);
    assert.match(consts.get('NEVER_SEEN') ?? '', /firstSeenMono:\(\)(?::null)?=>null/);
  });

  // (3f-4: 12 constants become 14, C108; each also used whole, R30)
  it('ruleVersionOf\'s 14 constants each appear (imported and used, at least once whole); PROBE_RULES from safety/probe.ts, EVENT_RULES from venues/events.ts (C108, P79; P: one left out, a part of one hashed)', () => {
    const ids = identifiers();
    const constants = [
      'HOLDER_RULES',
      'MINT_RULES',
      'EXTENSION_POLICY',
      'PUMP_SUPPLY',
      'METAPLEX_RULES',
      'PROGRAM_DATA_RULES',
      'DEPLOY_SLOTS',
      'DEPLOY_RULES',
      'COST_RULES',
      'CACHE_RULES',
      'VET_CHECKS',
      'FEE_RULES',
      'PROBE_RULES',
      'EVENT_RULES',
    ];
    for (const n of constants) {
      assert.ok((ids.get(n) ?? 0) >= 2, `${n}: ${ids.get(n) ?? 0}`);
    }
    const sf = parsedSource();
    for (const n of constants) {
      // a value use that is the whole constant: not the import, not `n.x`, not a property's name (`{ n: n.x }`)
      const whole = nodesOf(sf).filter((x) => ts.isIdentifier(x) && x.text === n && !ts.isImportSpecifier(x.parent) && isValueUse(x) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.expression === x));
      assert.ok(whole.length >= 1, `${n} is used whole somewhere, not only as ${n}.x`);
    }
    assert.ok(valueImports(sf, '../safety/probe.ts').has('PROBE_RULES'), 'PROBE_RULES is imported from ../safety/probe.ts');
    assert.ok(valueImports(sf, '../venues/events.ts').has('EVENT_RULES'), 'EVENT_RULES is imported from ../venues/events.ts');
  });

  it('createProbe is imported by name from safety/probe.ts and called once, inside createSafety, with exactly {client: the wiring\'s probeClient, rent, pricer: PAPER_PRICER, random, mono, notes} (R26, s.19.1; P: the narrow client handed to the probe, a stub pricer or random)', () => {
    const sf = parsedSource();
    assert.ok(valueImports(sf, '../safety/probe.ts').has('createProbe'), 'a value import of createProbe from ../safety/probe.ts');
    const s = createSafetyOf(sf);
    const all = callsOf(sf, 'createProbe');
    assert.equal(all.length, 1, 'one probe is built in the file');
    assert.ok(nodesOf(s.body).includes(all[0] as ts.Node), 'inside createSafety');
    const d = depsOfCall(s, 'createProbe');
    assert.deepEqual([...d.keys()].sort(), ['client', 'mono', 'notes', 'pricer', 'random', 'rent']);
    assert.equal(fieldOf(s, d.get('client')), 'probeClient', `client: ${d.get('client')?.getText(sf) ?? ''}`);
    assert.equal(d.get('pricer')?.getText(sf), 'PAPER_PRICER');
    for (const f of ['rent', 'random', 'mono', 'notes']) {
      assert.equal(fieldOf(s, d.get(f)), f, `${f}: ${d.get(f)?.getText(sf) ?? ''}`);
    }
  });

  it('the vet and the deploy watch get the narrow client, and probeClient goes nowhere but createProbe\'s client (C106, R26; P: probeClient handed to createSafetyService or createDeployWatch)', () => {
    const sf = parsedSource();
    const s = createSafetyOf(sf);
    for (const name of ['createSafetyService', 'createDeployWatch']) {
      const d = depsOfCall(s, name);
      assert.equal(fieldOf(s, d.get('client')), 'client', `${name}'s client: ${d.get('client')?.getText(sf) ?? 'absent'}`);
    }
    // every use of probeClient in createSafety (a copy into a local const is followed to its own uses)
    const copies = (n: ts.Node): boolean => ts.isVariableDeclaration(n.parent) && n.parent.initializer === n && ts.isIdentifier(n.parent.name);
    const uses = nodesOf(s.body).filter((n) => {
      if (ts.isPropertyAccessExpression(n)) {
        return fieldOf(s, n) === 'probeClient' && !copies(n);
      }
      return ts.isIdentifier(n) && isValueUse(n) && fieldOf(s, n) === 'probeClient' && !copies(n);
    });
    assert.equal(uses.length, 1, `probeClient used ${uses.length} times: ${uses.map((u) => u.parent.getText(sf)).join(' | ')}`);
    assert.equal(uses[0], depsOfCall(s, 'createProbe').get('client'));
  });

  // (3g-7: one member more, `firstSeen`, R151)
  it('SafetyWiring: the narrow client unchanged, probeClient with simulate, random, ProbeNotes added to the notes, and firstSeen the FirstSeenBook of fomo/first-seen.ts (R27, R151, s.19.1, s.20.1; P: simulate in the narrow client, probeClient without it; firstSeen typed as the vet\'s FirstSeen, which a literal fits)', () => {
    const sf = parsedSource();
    const m = wiringMembers(sf);
    assert.equal(m.get('client'), "Pick<ReadClient,'accounts'|'programAccounts'>");
    assert.equal(m.get('probeClient'), "Pick<ReadClient,'accounts'|'simulate'>");
    assert.equal(m.get('random'), 'UnitInterval');
    assert.equal(m.get('notes'), 'DeployNotes&ProbeNotes&VenueNotes');
    assert.equal(m.get('tunables'), 'method');
    assert.equal(m.get('firstSeen'), 'FirstSeenBook');
    assert.ok(valueImports(sf, '../fomo/first-seen.ts').has('FirstSeenBook'), 'the class itself, imported by name (isBook is asked at run time)');
    assert.deepEqual([...m.keys()].sort(), ['client', 'firstSeen', 'mono', 'notes', 'probeClient', 'random', 'rent', 'tagger', 'tunables', 'wall']);
    const fromProbe = allImports(sf, '../safety/probe.ts');
    assert.ok(fromProbe.has('UnitInterval') && fromProbe.has('ProbeNotes'), show([...fromProbe]));
  });

  it('createSafety asks FirstSeenBook.isBook of the wiring\'s firstSeen before its first create... call (R150, s.20.11; P: the check after the service is built, or asked of another member)', () => {
    const sf = parsedSource();
    const s = createSafetyOf(sf);
    const calls = nodesOf(s.body).filter((n): n is ts.CallExpression => ts.isCallExpression(n));
    const asked = calls.filter((c) => c.expression.getText(sf) === 'FirstSeenBook.isBook');
    assert.equal(asked.length, 1, 'asked once');
    const ask = asked[0] as ts.CallExpression;
    assert.equal(ask.arguments.length, 1);
    assert.equal(fieldOf(s, ask.arguments[0]), 'firstSeen');
    const makers = calls.filter((c) => ts.isIdentifier(c.expression) && c.expression.text.startsWith('create'));
    assert.deepEqual([...new Set(makers.map((c) => c.expression.getText(sf)))].sort(), ['createDeployWatch', 'createHeldProbe', 'createProbe', 'createSafetyService', 'createVerdictCache']);
    for (const c of makers) {
      assert.ok(ask.pos < c.pos, `isBook is asked before ${c.expression.getText(sf)}`);
    }
  });
});

// ---------------------------------------------------------------- a copy of data-plane.ts over one changed file (R31, R171)

const SRC_URL = new URL('../../../src/', import.meta.url).href;
/** No such folder exists: the copies live only in this process's module map, outside src/ (and the coverage include). */
const COPY_ROOT = new URL('./c108-copies-not-on-disk/', import.meta.url).href;

/**
 * A copy of app/data-plane.ts whose import of src/`file` is a copy with `from` replaced by `to` (the text must appear
 * once), and whether the copy loaded that file at all. Every other import is the real module. The hook is removed after
 * the load.
 */
async function copyWith(tag: string, file: string, from: string, to: string): Promise<{ readonly copy: typeof planeFile; readonly loaded: boolean }> {
  const root = `${COPY_ROOT}${tag}/`;
  let loaded = false;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(root)) {
        return { url: specifier, shortCircuit: true };
      }
      const parent = context.parentURL;
      if (parent === undefined || !parent.startsWith(root)) {
        return nextResolve(specifier, context);
      }
      const real = nextResolve(specifier, { ...context, parentURL: `${SRC_URL}${parent.slice(root.length)}` });
      return real.url === `${SRC_URL}${file}` ? { url: `${root}${file}`, shortCircuit: true } : real;
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(root)) {
        return nextLoad(url, context);
      }
      const rel = url.slice(root.length);
      const real = nextLoad(`${SRC_URL}${rel}`, context);
      let source = String(real.source);
      if (rel === file) {
        const parts = source.split(from);
        assert.equal(parts.length, 2, `"${from}" appears exactly once in src/${file}`);
        source = parts.join(to);
        loaded = true;
      }
      return { format: real.format, source, shortCircuit: true };
    },
  });
  try {
    const copy = (await import(`${root}app/data-plane.ts`)) as typeof planeFile;
    return { copy, loaded };
  } finally {
    hook.deregister();
  }
}

describe('ruleVersionOf (s.18.9)', () => {
  /** Every tunable path with a value changed in a way the type allows (a number + 1, a bigint + 1). */
  function paths(): { path: string; changed: Tunables }[] {
    const out: { path: string; changed: Tunables }[] = [];
    for (const [group, values] of Object.entries(DEFAULT_TUNABLES)) {
      for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
        const next = typeof value === 'number' ? value + 1 : typeof value === 'bigint' ? value + 1n : null;
        assert.ok(next !== null, `${group}.${key}: a number or a bigint`);
        out.push({ path: `${group}.${key}`, changed: tunablesWith({ [group]: { [key]: next } } as Parameters<typeof tunablesWith>[0]) });
      }
    }
    return out;
  }
  const LISTED = new Set(['safety.maxTop10ShareBps', 'safety.maxCreatorShareBps', 'safety.minLiquidityLamports', 'safety.maxProbeLossBps', 'risk.tokenAgeMs', 'risk.curveProgressBps', 'risk.costRuleBps', 'paper.pFailBps']);

  it('"r1-" and 16 lower-case hex characters, the same for equal tunables', () => {
    const v = ruleVersionOf(DEFAULT_TUNABLES);
    assert.match(v, /^r1-[0-9a-f]{16}$/);
    assert.equal(ruleVersionOf(tunablesWith({})), v);
    assert.equal(ruleVersionOf(DEFAULT_TUNABLES), v);
  });

  it('changes with each listed tunable: safety.*, risk.tokenAgeMs, curveProgressBps, costRuleBps, paper.pFailBps (P: one left out)', () => {
    const base = ruleVersionOf(DEFAULT_TUNABLES);
    const listed = paths().filter((p) => LISTED.has(p.path));
    assert.equal(listed.length, LISTED.size);
    const seen = new Set<string>([base]);
    for (const p of listed) {
      const v = ruleVersionOf(p.changed);
      assert.notEqual(v, base, p.path);
      seen.add(v);
    }
    assert.equal(seen.size, listed.length + 1, 'each change its own version');
  });

  it('does not change with any other tunable (P: the whole tunables hashed)', () => {
    const base = ruleVersionOf(DEFAULT_TUNABLES);
    for (const p of paths().filter((x) => !LISTED.has(x.path))) {
      assert.equal(ruleVersionOf(p.changed), base, p.path);
    }
  });

  // ---- C108 by behaviour (R31): a second copy of data-plane.ts over one changed rules file (copyWith, above)
  /** ruleVersionOf(DEFAULT_TUNABLES) of such a copy, and whether it loaded the changed file at all. */
  async function versionWith(tag: string, file: string, from: string, to: string): Promise<{ readonly version: string; readonly loaded: boolean }> {
    const { copy, loaded } = await copyWith(tag, file, from, to);
    return { version: copy.ruleVersionOf(DEFAULT_TUNABLES), loaded };
  }

  it('C108\'s method: a copy with nothing changed keeps the version, and a CACHE_RULES value (listed since 3e-3) moves it (R31)', async () => {
    const base = ruleVersionOf(DEFAULT_TUNABLES);
    const same = await versionWith('same', 'safety/cache.ts', 'passMs: 60_000', 'passMs: 60_000');
    assert.deepEqual(same, { version: base, loaded: true });
    const cache = await versionWith('cache', 'safety/cache.ts', 'passMs: 60_000', 'passMs: 60_001');
    assert.ok(cache.loaded);
    assert.notEqual(cache.version, base);
  });

  it('C108: a PROBE_RULES number, a code of its judging table and a class of it each change the version, each its own (P79; P: PROBE_RULES left out, its table not hashed)', async () => {
    const base = ruleVersionOf(DEFAULT_TUNABLES);
    const changes = [
      { tag: 'probe-number', from: 'maxPreReads: 3,', to: 'maxPreReads: 4,' },
      { tag: 'judge-code', from: "row([6005], 'curve-complete')", to: "row([6006], 'curve-complete')" },
      { tag: 'judge-class', from: "row([6063], 'liquidity')", to: "row([6063], 'probe-wrong')" },
    ];
    const seen = new Set<string>([base]);
    for (const c of changes) {
      const r = await versionWith(c.tag, 'safety/probe.ts', c.from, c.to);
      assert.ok(r.loaded, `${c.tag}: data-plane.ts loads safety/probe.ts`);
      assert.notEqual(r.version, base, c.tag);
      seen.add(r.version);
    }
    assert.equal(seen.size, changes.length + 1);
  });

  it('C108: an EVENT_RULES value changes the version (P: EVENT_RULES left out)', async () => {
    const r = await versionWith('event-number', 'venues/events.ts', 'maxStringBytes: 64,', 'maxStringBytes: 65,');
    assert.ok(r.loaded, 'data-plane.ts loads venues/events.ts');
    assert.notEqual(r.version, ruleVersionOf(DEFAULT_TUNABLES));
  });

  it('C108: a probe.ts constant outside PROBE_RULES does not change it (the rules are hashed, not the file)', async () => {
    const r = await versionWith('probe-other', 'safety/probe.ts', 'const U64_MAX = (1n << 64n) - 1n;', 'const U64_MAX = (1n << 63n) - 1n;');
    assert.deepEqual(r, { version: ruleVersionOf(DEFAULT_TUNABLES), loaded: true });
  });
});

describe('entryVerdictOf (s.18.8, P53)', () => {
  const NOW = WALL_NOW + 1;
  const ok = (v: VetVerdict, now = NOW, version = VERSION, reserve = RESERVE): SafetyVerdict | null => entryVerdictOf(v, now, version, reserve);

  it('a fresh pass: {pool: {id, venue, quoteMint: wSOL}, poolMinTrade, newPositionP95ExitCost 3,380,000, wsolHelper true, tokenAccountBytes}, frozen', () => {
    const v = verdictOf();
    const s = ok(v);
    assert.deepEqual(s, {
      pool: { id: v.pool, venue: 'pumpswap', quoteMint: WSOL },
      poolMinTrade: 13_604_020n,
      newPositionP95ExitCost: 3_380_000n,
      wsolHelper: true,
      tokenAccountBytes: 170,
    });
    assert.ok(s !== null && Object.isFrozen(s) && Object.isFrozen(s.pool));
    assert.equal(positionExitBudget(RESERVE), 3_380_000n, '27 x 125,000 + 5,000');
  });

  it('a curve coin on SPL: wsolHelper true too (P52), 165 B', () => {
    const v = verdictOf({ venue: 'pump-curve', tokenProgram: 'spl', tokenAccountBytes: 165, extensionTypes: [] });
    assert.deepEqual(ok(v)?.pool.venue, 'pump-curve');
    assert.deepEqual([ok(v)?.wsolHelper, ok(v)?.tokenAccountBytes], [true, 165]);
  });

  it('newPositionP95ExitCost is positionExitBudget of the reserve given: a raised config raises it (R23; P: a constant)', () => {
    const raised: ReserveCaps = { ...RESERVE, exitSignatures: 2, retryWindows: 10, landedTipMax: lamports(9_000n) };
    assert.equal(ok(verdictOf(), NOW, VERSION, raised)?.newPositionP95ExitCost, positionExitBudget(raised));
    assert.notEqual(positionExitBudget(raised), 3_380_000n);
  });

  it('newPositionP95ExitCost is positionExitBudget(caps) over random accepted caps, or null when that budget leaves the u64 range (R37; P61, review R3 risk 2)', () => {
    const U64 = (1n << 64n) - 1n;
    const amount = (max: bigint): fc.Arbitrary<bigint> => fc.bigInt({ min: 0n, max });
    const count = (max: number): fc.Arbitrary<number> => fc.integer({ min: 1, max });
    const capsOf = (a: { base: bigint; sigs: number; cuPrice: bigint; cuLimit: number; windows: number; attempts: number; tip: bigint; floor: bigint; mult: number; rent: bigint }): ReserveCaps => ({
      baseFeePerSignature: lamports(a.base),
      exitSignatures: a.sigs,
      exitCuPriceMax: microLamportsPerCu(a.cuPrice),
      cuLimitMax: a.cuLimit,
      retryWindows: a.windows,
      attemptsPerWindow: a.attempts,
      landedTipMax: lamports(a.tip),
      reserveFloor: lamports(a.floor),
      p95Multiplier: a.mult,
      wsolHelperRent: lamports(a.rent),
    });
    // near and below the hard values (5,000 / 400,000 uL/CU / 300,000 CU / 9 x 3 / tip 5,000): the budget always fits
    const near = fc.record({
      base: amount(20_000n),
      sigs: count(4),
      cuPrice: amount(2_000_000n),
      cuLimit: count(1_400_000),
      windows: count(30),
      attempts: count(10),
      tip: amount(100_000n),
      floor: amount(100_000_000_000n),
      mult: count(10),
      rent: amount(10_000_000n),
    });
    // the whole accepted ranges
    const wide = fc.record({
      base: amount(U64),
      sigs: count(Number.MAX_SAFE_INTEGER),
      cuPrice: amount(U64),
      cuLimit: count(Number.MAX_SAFE_INTEGER),
      windows: count(Number.MAX_SAFE_INTEGER),
      attempts: count(Number.MAX_SAFE_INTEGER),
      tip: amount(U64),
      floor: amount(U64),
      mult: count(Number.MAX_SAFE_INTEGER),
      rent: amount(U64),
    });
    const seen = { fits: 0, overflows: 0, raised: 0, above: 0 };
    fc.assert(
      fc.property(fc.oneof(near, wide), (a) => {
        const caps = capsOf(a);
        assert.doesNotThrow(() => reserveCapsInEffect(caps), 'only caps reserveCapsInEffect accepts');
        let want: bigint | null = null;
        try {
          want = positionExitBudget(caps);
        } catch {
          want = null;
        }
        const got = entryVerdictOf(verdictOf(), NOW, VERSION, caps);
        if (want === null) {
          seen.overflows += 1;
          assert.equal(got, null, 'a budget outside the u64 range: no verdict');
          return;
        }
        seen.fits += 1;
        assert.ok(got !== null, 'a fresh pass with a budget that fits: a verdict');
        assert.equal(got.newPositionP95ExitCost, want);
        assert.ok(want >= 3_380_000n, 'a config can only raise the budget');
        if (a.windows < 9 || a.attempts < 3 || a.cuLimit < 300_000 || a.cuPrice < 400_000n || a.base < 5_000n || a.tip < 5_000n) {
          seen.raised += 1;
        }
        if (want > 3_380_000n) {
          seen.above += 1;
        }
      }),
      { numRuns: 600 },
    );
    assert.ok(seen.fits > 50 && seen.overflows > 50 && seen.raised > 50 && seen.above > 50, JSON.stringify(seen));
  });

  it('condition 1: verdict, reason, busy and passed(checks) each break it (P each)', () => {
    const missing = passChecks().filter((c) => c.name !== 'mayhem');
    const rejected = passChecks().map((c) => (c.name === 'holders' ? checkResult('holders', 'reject', 'top10-high', {}) : c));
    for (const patch of [{ verdict: 'reject' }, { reason: 'internal' }, { busy: 'voided' }, { busy: 'queue-full' }, { checks: missing }, { checks: rejected }, { checks: [...passChecks(), passChecks()[0]] }]) {
      assert.equal(ok(verdictOf(patch)), null, show(patch));
    }
  });

  it('condition 2: checkedAt <= now < expiresAt, and a life of at most 60,000 (P: a clock stepped back, <= expiresAt, a 300 s pass)', () => {
    const v = verdictOf();
    assert.ok(ok(v, WALL_NOW) !== null, 'at checkedAt');
    assert.ok(ok(v, WALL_NOW + 59_999) !== null);
    assert.equal(ok(v, WALL_NOW + 60_000), null, 'at expiresAt');
    assert.equal(ok(v, WALL_NOW - 1), null, 'before checkedAt');
    assert.equal(ok(verdictOf({ expiresAt: WALL_NOW + 60_001 })), null, 'a life over 60 s');
    assert.ok(ok(verdictOf({ expiresAt: WALL_NOW + 30_000 })) !== null, 'a shorter life is fine');
  });

  it('condition 3: the version in force (P: the verdict\'s own version trusted)', () => {
    assert.equal(ok(verdictOf(), NOW, 'r1-ffffffffffffffff'), null);
    assert.equal(ok(verdictOf({ ruleVersion: 'r1-ffffffffffffffff' })), null);
  });

  it('condition 4: venue pump-curve or pumpswap, mint and pool canonical (P each)', () => {
    for (const patch of [{ venue: 'raydium-cpmm' }, { venue: 'pump' }, { mint: 'MintA' }, { pool: 'PoolA' }, { pool: `${verdictOf().pool}x` }]) {
      assert.equal(ok(verdictOf(patch)), null, show(patch));
    }
  });

  it('condition 5: poolMinTrade set, within [HARD floor 10,000,000, HARD cap 60,000,000] (P: an edge off by one)', () => {
    assert.ok(ok(verdictOf({ poolMinTrade: lamports(10_000_000n) })) !== null);
    assert.ok(ok(verdictOf({ poolMinTrade: lamports(60_000_000n) })) !== null);
    for (const poolMinTrade of [null, 9_999_999n, 60_000_001n, 0n, 20_000_000]) {
      assert.equal(ok(verdictOf({ poolMinTrade })), null, show(poolMinTrade));
    }
  });

  it('condition 6: 165 with spl, 170 with token-2022, nothing else (C39; P: 165 on Token-2022)', () => {
    for (const patch of [
      { tokenAccountBytes: 165, tokenProgram: 'token-2022' },
      { tokenAccountBytes: 170, tokenProgram: 'spl' },
      { tokenAccountBytes: null },
      { tokenAccountBytes: 182 },
      { tokenProgram: null },
    ]) {
      assert.equal(ok(verdictOf(patch)), null, show(patch));
    }
  });

  it('condition 7: a creatorKey and a probe that passed (P: a null creator, NOT_BUILT\'s summary taken)', () => {
    assert.equal(ok(verdictOf({ creatorKey: null })), null);
    for (const outcome of ['inconclusive', 'honeypot', 'loss-high']) {
      assert.equal(ok(verdictOf({ probe: { method: 'holder-sim', instruction: 'sell-v3', outcome, attempts: 1, lossBps: 12, simSlot: 1_003n } })), null, outcome);
    }
    assert.ok(ok(verdictOf({ creatorKey: TAG })) !== null);
  });

  it('each field read at most once; hostile verdicts are null, never a throw (R24)', () => {
    const counts = new Map<string | symbol, number>();
    const v = new Proxy(verdictOf(), {
      get: (t, k, r) => {
        counts.set(k, (counts.get(k) ?? 0) + 1);
        return Reflect.get(t, k, r) as unknown;
      },
    });
    assert.ok(ok(v) !== null);
    for (const [k, n] of counts) {
      assert.ok(n <= 1, `${String(k)} read ${n} times`);
    }
    const throwing = new Proxy(verdictOf(), {
      get: () => {
        throw new Error('hostile');
      },
    });
    for (const bad of [throwing, null, undefined, 'pass', {}]) {
      assert.equal(entryVerdictOf(bad as unknown as VetVerdict, NOW, VERSION, RESERVE), null);
    }
    assert.equal(entryVerdictOf(verdictOf(), Number.NaN, VERSION, RESERVE), null);
  });
});

describe('entryCostOf (s.18.7, 3e-4; C93)', () => {
  it('null on both venues at every size and rent today: COST_RULES\' kept rent is null (P: kept rent read as 0)', () => {
    let reads = 0;
    const cost = entryCostOf(() => {
      reads += 1;
      return DEFAULT_TUNABLES;
    });
    let calls = 0;
    for (const w of [world({ venue: 'pump-curve' }), world({ venue: 'pumpswap' })]) {
      for (const size of [10_000_000n, 13_604_020n, 30_000_000n, 60_000_000n]) {
        for (const rent of [RENT_165, RENT_170]) {
          assert.equal(cost.costBpsAt(readOf(w), lamports(size), rent), null, `${w.venue} ${size}`);
          calls += 1;
        }
      }
    }
    assert.equal(reads, calls, 'the tunables in force, read on each call');
  });

  it('never a throw on a hostile read, size, rent or tunables', () => {
    const cost = entryCostOf(() => {
      throw new Error('settings');
    });
    const r = readOf(world({ venue: 'pumpswap' }));
    assert.equal(cost.costBpsAt(r, lamports(20_000_000n), RENT_170), null);
    const fine = entryCostOf(() => DEFAULT_TUNABLES);
    for (const [read, size, rent] of [
      [null, 1n, 1n],
      [{ ...r, quoteReserve: -1n }, 20_000_000n, RENT_170],
      [r, -5n, RENT_170],
      [r, 20_000_000n, 'x'],
    ] as const) {
      assert.equal(fine.costBpsAt(read as never, size as Lamports, rent as Lamports), null);
    }
    // (main session, for coverage) a venue the cost rule has no kept rent for is null before any pricing
    assert.equal(fine.costBpsAt({ ...r, venue: 'raydium-cpmm' } as never, lamports(20_000_000n), RENT_165), null);
  });
});

// ---------------------------------------------------------------- createSafety

/** The wiring's probe client (3f-4, R32): a recording fake, separate from the vet's; every call answers a transport failure. */
interface ProbeClientRec {
  readonly client: Pick<ReadClient, 'accounts' | 'simulate'>;
  /** Every method called, in order (programAccounts too, should the fake be handed to the vet). */
  readonly calls: string[];
}

function probeClientRec(): ProbeClientRec {
  const calls: string[] = [];
  const fail = <T>(method: string): Promise<ChainResult<T>> => {
    calls.push(method);
    return Promise.resolve(failure({ kind: 'transport' }));
  };
  const client = {
    accounts: (_keys: readonly Address[], _o: CallOpts): Promise<ChainResult<readonly (Account | null)[]>> => fail('accounts'),
    simulate: (_tx: Uint8Array, _o: CallOpts): Promise<ChainResult<SimResult>> => fail('simulate'),
    programAccounts: (_q: ProgramQuery, _o: CallOpts): Promise<ChainResult<readonly KeyedAccount[]>> => fail('programAccounts'),
  };
  return { client, calls };
}

interface Plane {
  readonly service: ReturnType<typeof createSafety>;
  readonly rec: ReturnType<typeof recorder>;
  readonly clocks: { mono: number; wall: number };
  readonly notes: unknown[][];
  readonly tunables: { value: Tunables };
  readonly worlds: World[];
  /** 3f-4: the probe client, the random source's draws and every read of a wiring member (R29, R32). */
  readonly probe: ProbeClientRec;
  readonly draws: { n: number };
  readonly reads: Map<string | symbol, number>;
  readonly readsAtBuild: ReadonlyMap<string | symbol, number>;
  /** 3g-7: the wiring's real first-seen book, on the vet's own hand clock (`clocks.mono`); empty at first. */
  readonly book: FirstSeenBook;
}

/**
 * createSafety over worlds (one recording client), today's rents, a test tagger; clocks the test moves. 3f-4: a
 * separate recording probe client, a random source and ProbeNotes; the wiring is an unannotated object (R28) seen
 * through a Proxy that counts each member read (R29). 3g-7: a real first-seen book.
 */
function plane(worlds: World[]): Plane {
  const { wiring, ...parts } = wiringOf(worlds);
  const reads = new Map<string | symbol, number>();
  const counted = new Proxy(wiring, {
    get: (t, k, r) => {
      reads.set(k, (reads.get(k) ?? 0) + 1);
      return Reflect.get(t, k, r) as unknown;
    },
  });
  const service = createSafety(counted);
  return { ...parts, service, worlds, reads, readsAtBuild: new Map(reads) };
}

/** plane's wiring and its recorders, before createSafety gets it (3g-7: the refused wirings are made of the same parts). */
function wiringOf(worlds: World[]) {
  const merged = new Map(worlds.flatMap((w) => [...w.chain]));
  const rec = recorder({ ...(worlds[0] as World), chain: merged });
  const clocks = { mono: 50_000_000, wall: WALL_NOW };
  const book = new FirstSeenBook({ nowMs: (): number => clocks.mono });
  const notes: unknown[][] = [];
  const tunables = { value: DEFAULT_TUNABLES };
  const probe = probeClientRec();
  const draws = { n: 0 };
  const wiring = {
    client: rec.client,
    probeClient: probe.client,
    random: {
      unitInterval: (): number => {
        draws.n += 1;
        return 0;
      },
    },
    mono: { nowMs: (): number => clocks.mono },
    wall: { now: (): number => clocks.wall },
    firstSeen: book,
    rent: { rentFor: (bytes: number): Lamports | null => (bytes === 0 ? lamports(329_600n) : bytes === 165 ? RENT_165 : bytes === 170 ? RENT_170 : null) },
    tagger: testTagger(),
    tunables: (): Tunables => tunables.value,
    notes: {
      layoutNewer: (venue: unknown): void => void notes.push(['layoutNewer', venue]),
      deployChanged: (venue: unknown, program: unknown): void => void notes.push(['deployChanged', venue, program]),
      builderSuspect: (venue: unknown): void => void notes.push(['builderSuspect', venue]),
      sellDisabled: (venue: unknown): void => void notes.push(['sellDisabled', venue]),
    },
  };
  return { wiring, rec, clocks, notes, tunables, probe, draws, book };
}

describe('createSafety (s.18.1, s.18.9; P44, P57)', () => {
  // (3g-7: NEVER_SEEN is wired no more; an empty book, as after a restart, answers the same: no assertion changed)
  it('an empty first-seen book is wired: every default fixture, which passes with a stub, rejects too-young {why: unseen}, with no holder read (P: a stub first-seen wired)', async () => {
    const worlds = [world({ venue: 'pump-curve', program: 'spl', index: 0 }), world({ venue: 'pump-curve', program: 'token-2022', index: 1 }), world({ venue: 'pumpswap', program: 'spl', index: 2 }), world({ venue: 'pumpswap', program: 'token-2022', index: 3 })];
    const p = plane(worlds);
    for (const w of worlds) {
      const v = await p.service.vet(w.request);
      assert.ok(typeof v === 'object', show(v));
      assert.deepEqual([v.verdict, v.reason], ['reject', 'too-young'], show(v.checks));
      assert.deepEqual(v.checks.find((c) => c.name === 'age')?.numbers, { why: 'unseen', limitMs: 180_000 });
      assert.equal(v.ruleVersion, ruleVersionOf(DEFAULT_TUNABLES), 'the version of the tunables in force');
      assert.ok(!v.checks.some((c) => c.name === 'sell-probe'));
    }
    assert.ok(!p.rec.calls.some((c) => c.method === 'programAccounts'));
    assert.equal(p.rec.maxInFlight(), 1);
  });

  it('the real deploy watch reads through the wiring\'s client first, once per 10 minutes', async () => {
    const w = world({ venue: 'pumpswap' });
    const p = plane([w]);
    await p.service.vet(w.request);
    assert.deepEqual(
      p.rec.calls.map((c) => c.kind),
      ['deploy', 'pool', 'batch'],
    );
    assert.deepEqual(p.rec.calls[0]?.keys, PROGRAM_DATA_KEYS);
    // (3f-4) and none through the probe client (C106; P: probeClient handed to createDeployWatch)
    assert.deepEqual(p.probe.calls, []);
  });

  it('a settings change: the next vet runs under the new version and misses the cached verdict', async () => {
    const w = world();
    const p = plane([w]);
    const a = await p.service.vet(w.request);
    p.tunables.value = tunablesWith({ risk: { tokenAgeMs: 600_000 } });
    const b = await p.service.vet(w.request);
    assert.ok(typeof a === 'object' && typeof b === 'object');
    assert.notEqual(a, b);
    assert.equal(b.ruleVersion, ruleVersionOf(p.tunables.value));
    assert.deepEqual(b.checks.find((c) => c.name === 'age')?.numbers, { why: 'unseen', limitMs: 600_000 });
  });

  it('a pump-fees redeploy voids both venues\' cached verdicts, notes both, and latches (P: one venue voided, voids not wired to the cache)', async () => {
    const curve = world({ venue: 'pump-curve', index: 0 });
    const pool = world({ venue: 'pumpswap', index: 1 });
    const third = world({ venue: 'pump-curve', index: 2 });
    const p = plane([curve, pool, third]);
    const a = await p.service.vet(curve.request);
    const b = await p.service.vet(pool.request);
    assert.ok(typeof a === 'object' && typeof b === 'object');
    assert.equal(await p.service.vet(curve.request), a, 'cached (300 s)');
    p.clocks.mono += 600_000; // the deploy check is due; the wall clock has not moved, so the cached rejects are live
    p.rec.w.chain.set(PROGRAM_DATA_KEYS[2] as string, programDataAccount('pump-fees', DEPLOY_SLOTS['pump-fees'] + 1n));
    const c = await p.service.vet(third.request);
    assert.ok(typeof c === 'object');
    assert.deepEqual(c.checks[0], checkResult('deploy', 'reject', 'venue-changed', { program: 'pump-fees', why: 'slot', known: '471854409', read: '471854410' }));
    assert.equal(c.busy, 'voided', 'its own run saw the void');
    const notes = p.notes.filter((n) => n[0] === 'deployChanged');
    assert.deepEqual(
      notes.map((n) => n.slice(1)).sort(),
      [
        ['pump-curve', 'pump-fees'],
        ['pumpswap', 'pump-fees'],
      ],
    );
    for (const [w, before] of [
      [curve, a],
      [pool, b],
    ] as const) {
      const v = await p.service.vet(w.request);
      assert.ok(typeof v === 'object');
      assert.notEqual(v, before, `${w.venue}: voided`);
      assert.deepEqual([v.reason, v.checks[0]?.code], ['venue-changed', 'venue-changed']);
    }
  });

  it('a newer layout reaches the wiring\'s notes (venue names only)', async () => {
    const w = world({ venue: 'pump-curve', curveLen: 207 });
    const p = plane([w]);
    await p.service.vet(w.request);
    assert.deepEqual(
      p.notes.filter((n) => n[0] === 'layoutNewer'),
      [['layoutNewer', 'pump-curve']],
    );
  });
});

/** Both venues and token programs, the cashback flag 0 and 1: each passes every stage before G with a stub probe. */
const fixtures = (): World[] => {
  const out: World[] = [];
  let index = 0;
  for (const venue of ['pump-curve', 'pumpswap'] as const) {
    for (const program of ['spl', 'token-2022'] as const) {
      for (const cashback of [0, 1]) {
        out.push(world({ venue, program, index, curve: { cashback }, pool: { cashback } }));
        index += 1;
      }
    }
  }
  return out;
};

describe('createSafety with the probe wired (3f-4: s.19.13, P74, C106)', () => {
  // (3g-7: with an empty book; the same with every coin seen is "P74 extended" below)
  it('P74: over the fixtures every vet rejects too-young before stage G, the probe client gets no call of any kind and random no draw, while the narrow client gets the vet\'s reads (R32; P: the probe moved before stage A, the clients swapped)', async () => {
    const worlds = fixtures();
    const p = plane(worlds);
    for (const w of worlds) {
      const v = await p.service.vet(w.request);
      assert.ok(typeof v === 'object', show(v));
      assert.deepEqual([v.verdict, v.reason], ['reject', 'too-young'], `${w.venue} ${w.program}: ${show(v.checks)}`);
      assert.ok(!v.checks.some((c) => c.name === 'sell-probe'), show(v.checks));
      assert.deepEqual({ ...v.probe }, { ...NONE_SUMMARY }, 'NOT_BUILT\'s summary shape: the probe never ran');
    }
    assert.deepEqual(p.probe.calls, [], 'no accounts, no simulate, nothing through the probe client');
    assert.equal(p.draws.n, 0);
    assert.deepEqual(
      p.notes.filter((n) => n[0] === 'builderSuspect' || n[0] === 'sellDisabled'),
      [],
    );
    // the narrow client: the deploy read once, then each world's venue reads (a PumpSwap pool first, then the batch)
    assert.equal(p.rec.calls[0]?.kind, 'deploy');
    assert.equal(p.rec.calls.filter((c) => c.kind === 'deploy').length, 1);
    assert.equal(p.rec.calls.filter((c) => c.kind === 'batch').length, worlds.length);
    assert.equal(p.rec.calls.filter((c) => c.kind === 'pool').length, worlds.filter((w) => w.venue === 'pumpswap').length);
  });

  // (3g-7: firstSeen among them: read twice, a getter could show isBook a real book and hand the vet another)
  it('createSafety reads each wiring member but tunables exactly once, when it runs (probeClient, random and firstSeen included), no vet reads one again, and no member SafetyWiring does not declare (R29; P: probeClient never read, a member read twice, a test seam picked up)', async () => {
    const worlds = fixtures().slice(0, 4);
    const p = plane(worlds);
    const once = ['client', 'probeClient', 'random', 'mono', 'wall', 'rent', 'tagger', 'notes', 'firstSeen'];
    for (const k of once) {
      assert.equal(p.readsAtBuild.get(k), 1, `${k} read ${p.readsAtBuild.get(k) ?? 0} times by createSafety`);
    }
    for (const w of worlds) {
      await p.service.vet(w.request);
    }
    p.clocks.mono += 600_000; // the deploy check is due again
    await p.service.vet((worlds[0] as World).request);
    for (const k of once) {
      assert.equal(p.reads.get(k), 1, `${k} read ${p.reads.get(k) ?? 0} times in all`);
    }
    const declared = new Set([...once, 'tunables']);
    assert.deepEqual(
      [...p.reads.keys()].filter((k) => typeof k !== 'string' || !declared.has(k)).map(String),
      [],
    );
  });
});

describe('createSafety with the stream\'s first-seen book (3g-7: s.20.11, P44, P74, P91, P92)', () => {
  const LIMIT = 180_000;
  /** The checks of a vet that stops at the cost rule, in order (s.18.4): nothing after it ran. */
  const UP_TO_COST = ['deploy', 'venue', 'token-program', 'extensions', 'authorities', 'metadata', 'mayhem', 'age', 'liquidity', 'cost-rule'];

  /** A plane whose book saw each of `seen`'s coins exactly `agoMs` before the clock stands where the vets run. */
  function seenAgo(worlds: World[], agoMs: number, seen: readonly World[] = worlds): Plane {
    const p = plane(worlds);
    for (const w of seen) {
      p.book.see(w.mint);
    }
    p.clocks.mono += agoMs;
    return p;
  }
  async function vetOf(p: Plane, w: World): Promise<VetVerdict> {
    const v = await p.service.vet(w.request);
    assert.ok(typeof v === 'object', show(v));
    return v;
  }
  const numbersOf = (v: VetVerdict, name: string): unknown => v.checks.find((c) => c.name === name)?.numbers;

  /** Every check passed but the last, the cost rule, for the kept rent nobody knows yet (C93); no holder read, no probe. */
  function stopsAtCost(v: VetVerdict, ageMs: number, limitMs: number, what: string): void {
    assert.deepEqual([v.verdict, v.reason], ['reject', 'cost-rule'], `${what}: ${show(v.checks)}`);
    assert.deepEqual(v.checks.map((c) => c.name), UP_TO_COST, what);
    assert.ok(v.checks.slice(0, -1).every((c) => c.result === 'pass'), `${what}: ${show(v.checks)}`);
    assert.deepEqual(v.checks.at(-1), checkResult('cost-rule', 'reject', 'cost-rule', { why: 'kept-rent-unknown' }), what);
    assert.deepEqual(numbersOf(v, 'age'), { ageMs, limitMs }, what);
    assert.deepEqual({ ...v.probe }, { ...NONE_SUMMARY }, `${what}: the probe never ran`);
  }
  function stopsAtAge(v: VetVerdict, numbers: object, what: string): void {
    assert.deepEqual([v.verdict, v.reason], ['reject', 'too-young'], `${what}: ${show(v.checks)}`);
    assert.deepEqual(numbersOf(v, 'age'), numbers, what);
    assert.ok(!v.checks.some((c) => c.name === 'cost-rule' || c.name === 'sell-probe'), `${what}: ${show(v.checks)}`);
    assert.deepEqual({ ...v.probe }, { ...NONE_SUMMARY }, `${what}: the probe never ran`);
  }
  /** The probe client got no call of any kind, the holder draw was not used, and no holder was read. */
  function probeUntouched(p: Plane): void {
    assert.deepEqual(p.probe.calls, [], 'no accounts, no simulate: nothing through the probe client');
    assert.equal(p.draws.n, 0);
    assert.ok(!p.rec.calls.some((c) => c.method === 'programAccounts'), 'no holder read');
    assert.deepEqual(p.notes.filter((n) => n[0] === 'builderSuspect' || n[0] === 'sellDisabled'), []);
  }

  it('the vet asks the wiring\'s own book for the coin it vets: the coin the stream has seen passes \'age\', the one it has not is too-young {why: unseen} (P: NEVER_SEEN still wired; every coin answered alike)', async () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const known = world({ venue, index: 0 });
      const unknown = world({ venue, index: 1 });
      const p = seenAgo([known, unknown], LIMIT, [known]);
      stopsAtCost(await vetOf(p, known), LIMIT, LIMIT, `${venue}, seen`);
      stopsAtAge(await vetOf(p, unknown), { why: 'unseen', limitMs: LIMIT }, `${venue}, unseen`);
    }
  });

  it('the book is the stream\'s, live: a coin first seen after createSafety ran ages from that moment, and a later look keeps its first time (P: a copy of the book taken at construction; the last look taken)', async () => {
    const worlds = [world({ index: 0 }), world({ index: 1 }), world({ index: 2 })] as const;
    const p = plane([...worlds]);
    p.clocks.mono += 1_000_000;
    p.book.see(worlds[0].mint);
    p.book.see(worlds[1].mint);
    p.clocks.mono += LIMIT - 1;
    p.book.see(worlds[0].mint); // traded again
    p.book.see(worlds[2].mint);
    stopsAtAge(await vetOf(p, worlds[1]), { why: 'young', ageMs: LIMIT - 1, limitMs: LIMIT }, '1 ms short');
    p.clocks.mono += 1;
    stopsAtCost(await vetOf(p, worlds[0]), LIMIT, LIMIT, 'aged from the first look');
    stopsAtAge(await vetOf(p, worlds[2]), { why: 'young', ageMs: 1, limitMs: LIMIT }, 'seen 1 ms ago');
  });

  it('P74 extended: every fixture coin seen exactly 180,000 ms ago, every vet passes \'age\' and rejects at the cost rule (kept-rent-unknown, C93); the probe client gets no call (P: the probe reached; the limit off by one)', async () => {
    const worlds = fixtures();
    const p = seenAgo(worlds, LIMIT);
    for (const w of worlds) {
      stopsAtCost(await vetOf(p, w), LIMIT, LIMIT, `${w.venue} ${w.program}`);
    }
    probeUntouched(p);
  });

  it('P74 extended: seen 179,999 ms ago every vet rejects at \'age\' (young), and with an empty book too (unseen); the probe client gets no call (P: the limit off by one)', async () => {
    const worlds = fixtures();
    const young = seenAgo(worlds, LIMIT - 1);
    const empty = seenAgo(worlds, LIMIT, []);
    for (const w of worlds) {
      const what = `${w.venue} ${w.program}`;
      stopsAtAge(await vetOf(young, w), { why: 'young', ageMs: LIMIT - 1, limitMs: LIMIT }, what);
      stopsAtAge(await vetOf(empty, w), { why: 'unseen', limitMs: LIMIT }, what);
    }
    probeUntouched(young);
    probeUntouched(empty);
  });

  it('a risk.tokenAgeMs above 180,000 ms moves the edge to it, to the millisecond; one below moves nothing (s.20.11: max(risk.tokenAgeMs, 180,000 ms))', async () => {
    for (const w of [world({ venue: 'pump-curve' }), world({ venue: 'pumpswap' })]) {
      for (const [tokenAgeMs, limitMs] of [
        [180_001, 180_001],
        [600_000, 600_000],
        [60_000, LIMIT],
        [0, LIMIT],
      ] as const) {
        const what = `${w.venue}, ${String(tokenAgeMs)} ms`;
        const old = seenAgo([w], limitMs);
        const young = seenAgo([w], limitMs - 1);
        for (const p of [old, young]) {
          p.tunables.value = tunablesWith({ risk: { tokenAgeMs } });
        }
        stopsAtCost(await vetOf(old, w), limitMs, limitMs, what);
        stopsAtAge(await vetOf(young, w), { why: 'young', ageMs: limitMs - 1, limitMs }, what);
        probeUntouched(old);
      }
    }
  });

  it('anything but a real book is a TypeError at construction, naming firstSeen, before anything is called (P92, R150; P: a look-alike, a proxy or a subclass accepted; the refusal left to the first vet)', async () => {
    const w = world();
    /** A book that would call every coin old: what a forged one is for. */
    const old = (_mint: Address): number | null => 0;
    const lookalike = { see: (_mint: Address): void => undefined, firstSeenMono: old, size: (): number => 1 };
    class Older extends FirstSeenBook {
      override firstSeenMono(mint: Address): number | null {
        return old(mint);
      }
    }
    class Plain extends FirstSeenBook {}
    const clock = { nowMs: (): number => 0 };
    const hostile = new Proxy(new FirstSeenBook(clock), {
      get: () => {
        throw new Error('hostile get');
      },
      has: () => {
        throw new Error('hostile has');
      },
      getPrototypeOf: () => {
        throw new Error('hostile prototype');
      },
    });
    const forged: readonly (readonly [string, unknown])[] = [
      ['a literal with the same members', lookalike],
      ['the same, frozen, on the class\'s prototype', Object.freeze(Object.assign(Object.create(FirstSeenBook.prototype) as object, lookalike))],
      ['NEVER_SEEN itself', planeFile.NEVER_SEEN],
      ['a proxy of a real book', new Proxy(new FirstSeenBook(clock), {})],
      ['a proxy that throws', hostile],
      ['a subclass that answers an earlier time', new Older(clock)],
      ['a subclass that changes nothing', new Plain(clock)],
      ['the class itself', FirstSeenBook],
      ['null', null],
      ['undefined', undefined],
      ['a number', 0],
      ['a function', old],
    ];
    for (const [what, firstSeen] of forged) {
      const parts = wiringOf([w]);
      const called: string[] = [];
      const watched = <T extends object>(name: string, target: T): T =>
        new Proxy(target, {
          get: (t, k, r) => {
            called.push(`${name}.${String(k)}`);
            return Reflect.get(t, k, r) as unknown;
          },
        });
      const { wiring } = parts;
      const bad = {
        ...wiring,
        client: watched('client', wiring.client),
        probeClient: watched('probeClient', wiring.probeClient),
        random: watched('random', wiring.random),
        mono: watched('mono', wiring.mono),
        wall: watched('wall', wiring.wall),
        rent: watched('rent', wiring.rent),
        tagger: watched('tagger', wiring.tagger),
        notes: watched('notes', wiring.notes),
        tunables: (): Tunables => {
          called.push('tunables');
          return DEFAULT_TUNABLES;
        },
        firstSeen: firstSeen as FirstSeenBook,
      };
      assert.throws(
        () => createSafety(bad),
        (e: unknown) => e instanceof TypeError && /firstSeen/i.test(e.message),
        what,
      );
      assert.deepEqual(called, [], `${what}: nothing of the wiring was reached into`);
      assert.deepEqual([parts.rec.calls, parts.probe.calls, parts.notes, parts.draws.n], [[], [], [], 0], what);
    }
    // the control: the same wiring with a real book is taken (a const, not a fresh literal: R28)
    const { wiring } = wiringOf([w]);
    const real = { ...wiring, firstSeen: new FirstSeenBook(clock) };
    assert.equal(typeof createSafety(real).vet, 'function');
  });
});

describe('createSafety\'s selfTest (3h-1: s.21.2, s.21.8, C91, C104; R171)', () => {
  const VENUES = ['pump-curve', 'pumpswap'] as const;

  // (3k-6b: and held, held.ts's function: never the probe's own entrance, which takes any context)
  it('it returns vet, voidVenue, voidAll, selfTest and held, frozen, and nothing else of the probe (P: selfTest missing; the probe\'s run handed out)', () => {
    const { service } = plane([world()]);
    assert.deepEqual(Reflect.ownKeys(service).map(String).sort(), ['held', 'selfTest', 'vet', 'voidAll', 'voidVenue']);
    assert.ok(Object.isFrozen(service));
    assert.ok(Object.values(service).every((f) => typeof f === 'function'));
  });

  it('with no probe run it is \'not-green\' for both venues: at the start, after vets of both, and 30 minutes on; asking calls nothing', async () => {
    const worlds = [world({ venue: 'pump-curve', index: 0 }), world({ venue: 'pumpswap', index: 1 })];
    const p = plane(worlds);
    const answers = (): readonly string[] => VENUES.map((v) => p.service.selfTest(v));
    assert.deepEqual(answers(), ['not-green', 'not-green']);
    assert.deepEqual([p.rec.calls, p.probe.calls, p.draws.n], [[], [], 0], 'it reads what the probe knows, it asks nothing');
    for (const w of worlds) {
      p.book.see(w.mint);
    }
    p.clocks.mono += 180_000;
    for (const w of worlds) {
      const v = await p.service.vet(w.request);
      assert.deepEqual(typeof v === 'object' ? [v.reason, v.probe.method] : v, ['cost-rule', 'none']);
    }
    assert.deepEqual(answers(), ['not-green', 'not-green'], 'a vet that never reached the probe turns nothing green');
    p.clocks.mono += 1_800_000;
    assert.deepEqual(answers(), ['not-green', 'not-green']);
    const { selfTest } = p.service;
    assert.equal(selfTest('pumpswap'), 'not-green', 'it stands alone, as app/health.ts gets it');
    assert.equal(p.service.selfTest('raydium' as unknown as (typeof VENUES)[number]), 'not-green', 'an unknown venue: never a throw');
    p.clocks.mono = Number.NaN;
    assert.deepEqual(answers(), ['not-green', 'not-green'], 'nor for a clock that gives no number');
  });

  it('its voidVenue drops the cached verdicts of that venue only and its voidAll those of both: the next vet reads again (C91; main session, after the planted bugs; P: a void that never reaches the cache)', async () => {
    const curve = world({ venue: 'pump-curve', index: 0 });
    const pool = world({ venue: 'pumpswap', index: 1 });
    const p = plane([curve, pool]);
    const a = await p.service.vet(curve.request);
    const b = await p.service.vet(pool.request);
    assert.equal(await p.service.vet(curve.request), a, 'cached');
    assert.equal(await p.service.vet(pool.request), b, 'cached');
    p.service.voidVenue('pumpswap');
    assert.equal(await p.service.vet(curve.request), a, 'the other venue keeps its verdict');
    const c = await p.service.vet(pool.request);
    assert.notEqual(c, b, 'voided');
    p.service.voidAll();
    assert.notEqual(await p.service.vet(curve.request), a);
    assert.notEqual(await p.service.vet(pool.request), c);
  });

  it('its answer is the wired probe\'s own, for the venue asked, on the wiring\'s clock (R171; P: a constant \'not-green\'; a second probe; the venue not handed on)', async () => {
    const rule = "return lastPass !== null && now !== null && now >= lastPass && now - lastPass < PROBE_RULES.selfTest.windowMs ? 'green' : 'not-green';";
    const { copy, loaded } = await copyWith('self-test', 'safety/probe.ts', rule, "return venue === 'pumpswap' && lastPass === null && now === 50000000 ? 'green' : 'not-green';");
    assert.ok(loaded, 'data-plane.ts loads safety/probe.ts');
    const parts = wiringOf([world()]);
    const service = copy.createSafety(parts.wiring);
    assert.deepEqual(VENUES.map((v) => service.selfTest(v)), ['not-green', 'green']);
    parts.clocks.mono += 1;
    assert.deepEqual(VENUES.map((v) => service.selfTest(v)), ['not-green', 'not-green'], 'asked again each time');
    const sf = parsedSource();
    assert.equal(callsOf(sf, 'createProbe').length, 1, 'the one probe is the service\'s own');
  });
});

describe('createSafety\'s held (3k-6b: s.24.24, P239, P74, C93, C106; R662)', () => {
  it('COST_RULES has no kept rent for either venue, so over every fixture it answers not-enabled, and neither client gets a call, whatever the coin and however long it runs (P: enabled for good)', async () => {
    assert.deepEqual(COST_RULES.keptRentLamports, { 'pump-curve': null, pumpswap: null });
    const worlds = fixtures();
    const p = plane(worlds);
    for (const wait of [0, 1_800_000]) {
      p.clocks.mono += wait;
      for (const w of worlds) {
        p.book.see(w.mint);
        assert.deepEqual(await p.service.held(requestOf(w)), { kind: 'unclear', code: 'not-enabled' }, `${w.venue} ${w.program}`);
      }
    }
    assert.deepEqual([p.rec.calls, p.probe.calls, p.draws.n, p.notes], [[], [], 0, []]);
    assert.equal((await p.service.held(requestOf(worlds[0] as World, { tokens: 0n }))).code, 'bad-request');
  });

  it('with C93\'s value for one venue that venue asks and the other does not: the vet\'s client for the lists, the probe\'s client for the sale, the bound as the settings have it now (P: the other venue\'s value; a second probe; the clients swapped)', async () => {
    const coins = [c95World('pump-curve', 'token-2022', 0).w, c95World('pumpswap', 'token-2022', 1).w] as const;
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const none = "Object.freeze({ 'pump-curve': null, pumpswap: null })";
      const { copy, loaded } = await copyWith(`held-${venue}`, 'safety/cost.ts', none, none.replace(venue === 'pumpswap' ? 'pumpswap: null' : "'pump-curve': null", venue === 'pumpswap' ? 'pumpswap: 0n' : "'pump-curve': 0n"));
      assert.ok(loaded, 'data-plane.ts loads safety/cost.ts');
      const [on, off] = venue === 'pump-curve' ? [coins[0], coins[1]] : [coins[1], coins[0]];
      const parts = wiringOf([on]);
      const service = copy.createSafety(parts.wiring);
      assert.equal((await service.held(requestOf(off))).code, 'not-enabled');
      assert.deepEqual([parts.rec.calls, parts.probe.calls], [[], []]);
      const kinds = [...(venue === 'pumpswap' ? ['pool'] : []), 'batch', 'holders-1', 'holders-2'];
      assert.deepEqual(await service.held(requestOf(on)), { kind: 'unclear', code: 'read-failed' }, 'the probe client of this test fails every read');
      assert.deepEqual([parts.rec.calls.map((c) => c.kind), parts.probe.calls, parts.draws.n], [kinds, ['accounts'], 1]);
      parts.tunables.value = tunablesWith({ safety: { maxProbeLossBps: 501 } }); // over the hard bound: the probe takes no such context
      assert.equal((await service.held(requestOf(on))).code, 'inconclusive');
      assert.deepEqual(parts.probe.calls, ['accounts']);
      parts.clocks.mono = Number.NaN;
      assert.equal((await service.held(requestOf(on))).code, 'clock', 'the wiring\'s clock');
    }
  });

  it('createHeldProbe is called once, inside createSafety, with exactly {client: the narrow one, probe: the one createProbe made, maxLossBps, enabled, mono}, and enabled asks COST_KEPT_RENT (P: probeClient or a stub handed in; a setting beside C93\'s value)', () => {
    const sf = parsedSource();
    assert.ok(valueImports(sf, '../safety/held.ts').has('createHeldProbe'));
    const s = createSafetyOf(sf);
    assert.equal(callsOf(sf, 'createHeldProbe').length, 1);
    const d = depsOfCall(s, 'createHeldProbe');
    assert.deepEqual([...d.keys()].sort(), ['client', 'enabled', 'maxLossBps', 'mono', 'probe']);
    assert.deepEqual([fieldOf(s, d.get('client')), fieldOf(s, d.get('mono'))], ['client', 'mono']);
    assert.equal(valueOf(s, d.get('probe')), callsOf(sf, 'createProbe')[0]);
    assert.match(d.get('enabled')?.getText(sf).replace(/\s+/g, '') ?? '', /^\((\w+)(?::ProbeVenue)?\)(?::boolean)?=>COST_KEPT_RENT\.keptRentFor\(\1\)!==null$/);
  });
});
