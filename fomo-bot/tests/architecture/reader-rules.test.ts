// Architecture rules of the note reader (step 3g-4; PHASE3_DESIGN s.20.1), written from the design before any code (D14):
// - A12: what ingest/gaps.ts (nothing) and ingest/notes.ts (seven files; of venues/pda.ts poolAuthorityPda only, which
//   import-graph.test.ts holds in NAMED_IMPORTS_ONLY; s.21.20, P148) may import at run time. import-graph.test.ts holds
//   A12's list for every other file (RUNTIME_IMPORTS_ONLY, not exported); these two files are held here on their own, on
//   the compiler's parse tree as there. The ready entries for that list are in the report of this step.
// - A14, the first-seen writer: FirstSeenBook's `see` is called in ingest/notes.ts only, as `x.see(mint)`. The age the vet
//   trusts comes from this book, so any other caller could make a coin look older to the bot than its stream says. The rule
//   is A3's (`simulate`) with C60's erasure shapes, on the type checker: a value whose type holds `see` goes only where its
//   type keeps it, or, in app/data-plane.ts, to the vet's own `firstSeen` (which can only read), or into
//   FirstSeenBook.isBook (which only answers yes or no).
// A tripwire like the other typed rules: a book inside an object that goes to `unknown` whole, Reflect with a computed key
// or a Proxy could still reach it; review is the guard there (and a book's private field makes a look-alike useless).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const SRC = path.resolve(import.meta.dirname, '../../src');

// ---------------------------------------------------------------- A12: the two files' run-time imports

const LOADS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'ingest/gaps.ts': Object.freeze([]),
  'ingest/notes.ts': Object.freeze(['ingest/logs.ts', 'ingest/gaps.ts', 'fomo/trades.ts', 'venues/pumpswap.ts', 'venues/programs.ts', 'venues/pda.ts', 'core/encode.ts']),
});

/** What the file loads at run time beyond its list: `import type` and `export type` are erased, everything else runs. */
export function loadProblems(rel: string, text: string): string[] {
  const list = LOADS[rel.toLowerCase()];
  if (list === undefined) {
    return [];
  }
  const problems: string[] = [];
  const may = `${rel}: may load at run time only ${list.length === 0 ? 'nothing' : list.join(', ')} (s.20.1, A12)`;
  const load = (specifier: ts.Expression | undefined): void => {
    if (specifier === undefined || !ts.isStringLiteralLike(specifier)) {
      problems.push(`${may}: a specifier that is no plain text`);
      return;
    }
    const to = specifier.text;
    const target = to.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(rel), to)) : to;
    if (!list.includes(target)) {
      problems.push(`${may}: ${to}`);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      // `import { type X } from` keeps its statement when the types are stripped, so the module still runs
      if (node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
        load(node.moduleSpecifier);
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier !== undefined && !node.isTypeOnly) {
        load(node.moduleSpecifier);
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      problems.push(`${may}: import x = ...`);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      problems.push(`${may}: a dynamic import`);
    } else if (ts.isIdentifier(node) && (node.text === 'require' || node.text === 'createRequire')) {
      problems.push(`${may}: ${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  return problems;
}

// ---------------------------------------------------------------- A14: the first-seen writer

const BOOK_FILE = 'fomo/first-seen.ts';
const WRITER = 'ingest/notes.ts';
const A14 = `FirstSeenBook's see is called only in ${WRITER}, as x.see(mint) (PHASE3_DESIGN s.20.1, A14)`;
const KEEP = `a value holding FirstSeenBook's see goes only where its type keeps it (FirstSeenBook or a Pick with see), or in app/data-plane.ts to the vet's firstSeen (PHASE3_DESIGN s.20.1, A14; C60's shapes)`;
const TAKERS: ReadonlySet<string> = new Set(['values', 'entries', 'assign', 'keys']);
const TESTS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

export interface SeeResult {
  readonly problems: string[];
  /** Direct calls of FirstSeenBook's see in ingest/notes.ts. */
  readonly calls: number;
  /** Values holding it whose destination was checked. */
  readonly books: number;
}

/** Inside a type: erased, never run. */
function inType(node: ts.Node): boolean {
  for (let p = node.parent; p !== undefined; p = p.parent) {
    if (ts.isExpressionWithTypeArguments(p)) {
      continue;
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

/** The literal is (part of) the left side of a destructuring assignment, not a value. */
function isPattern(literal: ts.Node): boolean {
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

export function seeProblems(program: ts.Program, srcRoot: string): SeeResult {
  const checker = program.getTypeChecker();
  const relOf = (sf: ts.SourceFile): string => path.relative(srcRoot, sf.fileName).split(path.sep).join('/');
  const problems: string[] = [];
  let calls = 0;
  let books = 0;
  const file = program.getSourceFiles().find((sf) => relOf(sf) === BOOK_FILE);
  const cls = file?.statements.find((s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === 'FirstSeenBook');
  const member = (name: string): ts.ClassElement | undefined => cls?.members.find((m) => m.name !== undefined && ts.isIdentifier(m.name) && m.name.text === name);
  const [see, isBook] = [member('see'), member('isBook')];
  if (see === undefined || isBook === undefined) {
    return { problems: [`${BOOK_FILE}: declares class FirstSeenBook with see and isBook (the rule has nothing to check against)`], calls, books };
  }
  const isSee = (s: ts.Symbol | undefined): boolean => (s?.declarations ?? []).includes(see);
  const holds = (t: ts.Type): boolean => (t.isUnionOrIntersection() ? t.types.some(holds) : isSee(t.getProperty('see')));
  const lookAlike = (t: ts.Type): boolean => {
    if (t.isUnionOrIntersection()) {
      return t.types.some(lookAlike);
    }
    const p = t.getProperty('see');
    return p !== undefined && !isSee(p);
  };
  const isDirectCallee = (e: ts.Node): boolean => ts.isCallExpression(e.parent) && e.parent.expression === e;
  const taken = (pattern: ts.ObjectBindingPattern): ts.Type | undefined => {
    const owner = pattern.parent;
    if (ts.isVariableDeclaration(owner)) {
      return owner.initializer === undefined ? undefined : checker.getTypeAtLocation(owner.initializer);
    }
    return ts.isParameter(owner) || ts.isBindingElement(owner) ? checker.getTypeAtLocation(owner) : undefined;
  };
  const mentionsTypeParameter = (typeNode: ts.TypeNode): boolean => {
    let found = false;
    const walk = (n: ts.Node): void => {
      found ||= ts.isTypeReferenceNode(n) && (checker.getTypeAtLocation(n).flags & ts.TypeFlags.TypeParameter) !== 0;
      if (!found) {
        ts.forEachChild(n, walk);
      }
    };
    walk(typeNode);
    return found;
  };
  /** The call a value is an argument of, through literals, spreads and parentheses. */
  const slotOf = (node: ts.Expression): { readonly call: ts.CallExpression | ts.NewExpression; readonly index: number } | null => {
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
  /** A generic slot (a Map, a Set, an array's push, Object.freeze) whose result no longer shows see. */
  const intoGeneric = (node: ts.Expression): string | null => {
    const slot = slotOf(node);
    const decl = slot === null ? undefined : (checker.getResolvedSignature(slot.call)?.getDeclaration() as ts.SignatureDeclaration | ts.JSDocSignature | undefined);
    if (slot === null || decl === undefined || ts.isJSDocSignature(decl)) {
      return null;
    }
    const last = decl.parameters.at(-1);
    const param = decl.parameters[slot.index] ?? (last?.dotDotDotToken !== undefined ? last : undefined);
    if (param?.type === undefined || !mentionsTypeParameter(param.type)) {
      return null;
    }
    const result = checker.getTypeAtLocation(slot.call);
    return holds(result) ? null : `a first-seen book put into a generic whose result no longer shows its see (${checker.typeToString(result)})`;
  };
  /** The unannotated variable that takes the book's own type, or a test of it: nothing is handed on. */
  const handsNothingOn = (node: ts.Expression): boolean => {
    const p = node.parent;
    if (ts.isVariableDeclaration(p)) {
      return p.initializer === node && p.type === undefined && ts.isIdentifier(p.name);
    }
    if (ts.isBinaryExpression(p)) {
      return TESTS.has(p.operatorToken.kind) || (p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && p.left === node);
    }
    return ts.isTypeOfExpression(p) || ts.isExpressionStatement(p) || (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken);
  };
  /** app/data-plane.ts handing the book on as the vet's `firstSeen`: safety/vet.ts's FirstSeen, which can only read. */
  const toTheVet = (rel: string, node: ts.Expression, contextual: ts.Type | undefined): boolean => {
    const p = node.parent;
    const named = (ts.isPropertyAssignment(p) && p.initializer === node && ts.isIdentifier(p.name) && p.name.text === 'firstSeen') || (ts.isShorthandPropertyAssignment(p) && p.name.text === 'firstSeen');
    const own = contextual?.getSymbol()?.declarations ?? [];
    return rel === 'app/data-plane.ts' && named && own.length > 0 && own.every((d) => ts.isInterfaceDeclaration(d) && d.name.text === 'FirstSeen' && relOf(d.getSourceFile()) === 'safety/vet.ts');
  };
  /** `FirstSeenBook.isBook(book)`: a yes or no comes out. */
  const intoIsBook = (node: ts.Expression): boolean => {
    const p = node.parent;
    return ts.isCallExpression(p) && p.arguments[0] === node && ts.isPropertyAccessExpression(p.expression) && (checker.getSymbolAtLocation(p.expression.name)?.declarations ?? []).includes(isBook);
  };
  const erasure = (rel: string, node: ts.Expression, contextual: ts.Type | undefined): string | null => {
    const p = node.parent;
    if (ts.isParenthesizedExpression(p) || ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === node)) {
      return null; // judged as the whole, or a member taken off it (the rules on the name)
    }
    if (!ts.isShorthandPropertyAssignment(p) && (p as { readonly name?: ts.Node }).name === node) {
      return null; // a declaration's own name
    }
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && (p.left === node || ts.isObjectLiteralExpression(p.left) || ts.isArrayLiteralExpression(p.left))) {
      return null; // what is assigned to, or a value taken apart (the destructuring rule)
    }
    if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.initializer === node && ts.isObjectBindingPattern(p.name)) {
      return null;
    }
    if (ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) {
      return 'a first-seen book spread';
    }
    if (ts.isCallExpression(p) && p.arguments.some((a) => a === node) && ts.isPropertyAccessExpression(p.expression) && ts.isIdentifier(p.expression.expression)) {
      const [owner, name] = [p.expression.expression.text, p.expression.name.text];
      if ((owner === 'Object' && TAKERS.has(name)) || owner === 'Reflect') {
        return `a first-seen book handed to ${owner}.${name}`;
      }
    }
    if (intoIsBook(node) || toTheVet(rel, node, contextual)) {
      return null;
    }
    if (contextual === undefined) {
      return handsNothingOn(node) ? null : 'a first-seen book put where no type keeps it (an untyped object, array, closure, function return or class field)';
    }
    return holds(contextual) ? intoGeneric(node) : `a first-seen book erased to a type without its see (${checker.typeToString(contextual)})`;
  };
  for (const sf of program.getSourceFiles()) {
    const rel = relOf(sf);
    if (rel.startsWith('..') || path.isAbsolute(rel) || sf.isDeclarationFile || rel === BOOK_FILE) {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'see') {
        const ours = isSee(checker.getSymbolAtLocation(node.name));
        if (ours && rel === WRITER && isDirectCallee(node)) {
          calls += 1;
        } else {
          problems.push(`${rel}: ${ours ? "FirstSeenBook's see called or taken here" : "a member named see that is not FirstSeenBook's (a look-alike)"}: ${A14}`);
        }
      } else if (ts.isElementAccessExpression(node)) {
        const key = node.argumentExpression;
        const text = ts.isStringLiteralLike(key) ? key.text : null;
        if (text === 'see' || (text === null && !ts.isNumericLiteral(key) && holds(checker.getTypeAtLocation(node.expression)))) {
          problems.push(`${rel}: see reached by []: ${A14}`);
        }
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const key = node.propertyName ?? node.name;
        const plain = ts.isIdentifier(key) || ts.isStringLiteralLike(key);
        const type = taken(node.parent);
        if ((plain && key.text === 'see') || (type !== undefined && holds(type) && (!plain || node.dotDotDotToken !== undefined))) {
          problems.push(`${rel}: see taken off a value by destructuring, a computed key or a rest: ${A14}`);
        }
      } else if (ts.isStringLiteralLike(node) && node.text === 'see' && !ts.isElementAccessExpression(node.parent) && !inType(node)) {
        problems.push(`${rel}: the name see written as text (Reflect.get and the like): ${A14}`);
      } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'see') {
        problems.push(`${rel}: a member named see taken or made by shorthand: ${A14}`);
      } else if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === 'see' && isPattern(node.parent)) {
        problems.push(`${rel}: see taken off a value by a destructuring assignment: ${A14}`);
      }
      if (ts.isExpression(node) && !inType(node) && holds(checker.getTypeAtLocation(node))) {
        books += 1;
        const contextual = checker.getContextualType(node);
        if (contextual !== undefined && lookAlike(contextual)) {
          problems.push(`${rel}: a first-seen book handed to a type whose see is another: ${KEEP}`);
        }
        const erased = erasure(rel, node, contextual);
        if (erased !== null) {
          problems.push(`${rel}: ${erased}: ${KEEP}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { problems, calls, books };
}

// ---------------------------------------------------------------- programs

function compilerOptions(): ts.CompilerOptions {
  const parsed = ts.getParsedCommandLineOfConfigFile(path.resolve(SRC, '../tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
  assert.ok(parsed !== undefined, 'tsconfig.json parses');
  return parsed.options;
}

/** A program over virtual files; every file but those in `wrong` is held to no diagnostics (review AK, security 5). */
function virtual(files: Readonly<Record<string, string>>, wrong: readonly string[] = []): { readonly program: ts.Program; readonly srcRoot: string } {
  const srcRoot = path.join(tmpdir(), 'fomo-reader-canary', 'src');
  const options = { ...compilerOptions(), types: [] };
  const host = ts.createCompilerHost(options);
  const contents = new Map(Object.entries(files).map(([rel, text]) => [path.join(srcRoot, rel), text]));
  const served = new Map([...contents, [path.join(srcRoot, '..', 'package.json'), '{ "type": "module" }']]);
  const [realGet, realExists, realRead, realDirectory] = [host.getSourceFile.bind(host), host.fileExists.bind(host), host.readFile.bind(host), host.directoryExists?.bind(host)];
  host.getSourceFile = (name, version, onError, create) => {
    const text = contents.get(path.resolve(name));
    return text === undefined ? realGet(name, version, onError, create) : ts.createSourceFile(name, text, version, true, ts.ScriptKind.TS);
  };
  host.fileExists = (name) => served.has(path.resolve(name)) || realExists(name);
  host.readFile = (name) => served.get(path.resolve(name)) ?? realRead(name);
  host.directoryExists = (dir) => [...contents.keys()].some((f) => f.startsWith(path.resolve(dir) + path.sep)) || (realDirectory?.(dir) ?? false);
  const program = ts.createProgram([...contents.keys()], options, host);
  const text = (d: ts.Diagnostic): string => `${String(d.code)} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  for (const rel of Object.keys(files)) {
    const sf = program.getSourceFile(path.join(srcRoot, rel));
    assert.ok(sf !== undefined, `${rel} is in the program`);
    const found = ts.getPreEmitDiagnostics(program, sf);
    assert.deepEqual(found.filter((d) => d.code === 2307).map(text), [], `${rel}: every import between the virtual files resolves`);
    if (!wrong.includes(rel)) {
      assert.deepEqual(found.map(text), [], `${rel} has no diagnostics`);
    }
  }
  return { program, srcRoot };
}

// ---------------------------------------------------------------- the canaries

describe('A12: what the gap ledger and the note reader load at run time (s.20.1)', () => {
  const must = (rel: string, text: string): void => assert.notDeepEqual(loadProblems(rel, text), [], `should flag ${rel}: ${text}`);

  it('CANARY: ingest/gaps.ts loads nothing, in any form', () => {
    for (const text of [
      "import { slot } from '../core/solana.ts';\nexport const f = slot;",
      "import { parseLogs } from './logs.ts';\nexport const f = parseLogs;",
      "import { type Slot } from '../core/solana.ts';\nexport type S = Slot;", // the statement survives type stripping
      "import {} from '../core/solana.ts';",
      "import '../core/solana.ts';",
      "import solana from '../core/solana.ts';\nexport const f = solana;",
      "import * as solana from '../core/solana.ts';\nexport const f = solana;",
      "export { slot } from '../core/solana.ts';",
      "export * from '../core/solana.ts';",
      "export const load = async (): Promise<unknown> => import('../core/solana.ts');",
      "import solana = require('../core/solana.ts');",
      "import { performance } from 'node:perf_hooks';\nexport const f = performance;",
      "import ws from 'ws';\nexport const f = ws;",
    ]) {
      must('ingest/gaps.ts', text);
      must('ingest/Gaps.ts', text); // one file on Windows and macOS
    }
  });

  it('CANARY: ingest/notes.ts loads its seven files and nothing else, in any form', () => {
    for (const target of [
      '../fomo/first-seen.ts', '../fomo/flow.ts', '../fomo/audit.ts', '../fomo/addresses.ts', '../venues/events.ts', '../venues/labels.ts', '../venues/bytes.ts',
      '../core/solana.ts', '../core/clock.ts', '../core/rng.ts', '../core/tags.ts', '../core/redact.ts', '../chain/ws.ts', '../chain/decode.ts', '../app/tags.ts', '../storage/sqlite.ts', './pools.ts',
      './Logs.ts', '../fomo/Trades.ts', '../../src/ingest/x/../pools.ts', 'node:crypto', 'ws',
    ]) {
      for (const text of [
        `import { x } from '${target}';\nexport const f = x;`,
        `import { type X } from '${target}';\nexport type Y = X;`,
        `import * as x from '${target}';\nexport const f = x;`,
        `import x from '${target}';\nexport const f = x;`,
        `import '${target}';`,
        `export { x } from '${target}';`,
        `export * from '${target}';`,
        `export const load = async (): Promise<unknown> => import('${target}');`,
      ]) {
        must('ingest/notes.ts', text);
        must('ingest/Notes.ts', text);
      }
    }
    must('ingest/notes.ts', "export const load = async (): Promise<unknown> => import('./logs.ts');"); // a listed file, but not statically
    must('ingest/notes.ts', 'export const load = async (name: string): Promise<unknown> => import(name);');
    must('ingest/notes.ts', "import { createRequire } from './logs.ts';\nexport const f = createRequire;");
  });

  it('allowed: the listed files by name, and any type', () => {
    const text = [
      "import type { LogsNote, StreamStats } from '../chain/ws.ts';",
      "import type { Address, Slot } from '../core/solana.ts';",
      "import type { Tag, Tagger } from '../core/tags.ts';",
      "import type { FirstSeenBook } from '../fomo/first-seen.ts';",
      "import type { FlowSink } from '../fomo/flow.ts';",
      "export type { GapEvent } from './gaps.ts';",
      "import { base58Exact } from '../core/encode.ts';",
      "import { tradeOf } from '../fomo/trades.ts';",
      "import { poolAuthorityPda } from '../venues/pda.ts';",
      "import { WSOL } from '../venues/programs.ts';",
      "import { decodeSwapPool } from '../venues/pumpswap.ts';",
      "import { createGapLedger, type GapEvent } from './gaps.ts';",
      "import { parseLogs } from './logs.ts';",
      'export const f = [base58Exact, tradeOf, poolAuthorityPda, WSOL, decodeSwapPool, createGapLedger, parseLogs];',
    ].join('\n');
    assert.deepEqual(loadProblems('ingest/notes.ts', text), []);
    assert.deepEqual(loadProblems('ingest/gaps.ts', "import type { StreamStats } from '../chain/ws.ts';\nimport type { Slot } from '../core/solana.ts';\nexport type T = [StreamStats, Slot];"), []);
    assert.deepEqual(loadProblems('ingest/pools.ts', "import { slot } from '../core/solana.ts';\nexport const f = slot;"), [], 'no other file is judged here');
  });

  for (const rel of Object.keys(LOADS)) {
    it(`src/${rel} keeps to its list`, () => {
      assert.deepEqual(loadProblems(rel, readFileSync(path.join(SRC, rel), 'utf8')), []);
    });
  }
});

/** The real book, over stand-ins for the two types it imports; the vet's reader; a reader that calls see through a Pick. */
const BASE_FILES = {
  'core/solana.ts': "export type Address = string & { readonly brand: 'address' };\n",
  'core/clock.ts': 'export interface MonoClock { nowMs(): number }\n',
  [BOOK_FILE]: readFileSync(path.join(SRC, BOOK_FILE), 'utf8'),
  'safety/vet.ts': "import type { Address } from '../core/solana.ts';\nexport interface FirstSeen { firstSeenMono(mint: Address): number | null }\nexport interface VetDeps { readonly firstSeen: FirstSeen }\nexport const createSafetyService = (d: VetDeps): FirstSeen => d.firstSeen;\n",
  'app/wiring.ts': "import type { FirstSeenBook } from '../fomo/first-seen.ts';\nexport interface SafetyWiring { readonly firstSeen: FirstSeenBook }\n",
  [WRITER]: [
    "import type { Address } from '../core/solana.ts';",
    "import type { FirstSeenBook } from '../fomo/first-seen.ts';",
    "export interface IngestDeps { readonly firstSeen: Pick<FirstSeenBook, 'see'> }",
    'export function createIngest(d: IngestDeps): (mint: Address) => void {',
    '  const { firstSeen } = d;',
    '  return (mint) => {',
    '    firstSeen.see(mint);',
    '    d.firstSeen.see(mint);',
    '  };',
    '}',
    '',
  ].join('\n'),
} as const;
const HEAD = "import type { Address } from '../core/solana.ts';\nimport type { MonoClock } from '../core/clock.ts';\nimport { FirstSeenBook } from '../fomo/first-seen.ts';\n";

describe('A14: only the note reader writes the first-seen book (s.20.1)', () => {
  it('allowed: the reader\'s call through a Pick; the wiring that hands one book to both; the vet\'s deps in app/data-plane.ts; isBook; reading', () => {
    const files = {
      ...BASE_FILES,
      'app/data-plane.ts': [
        "import { FirstSeenBook } from '../fomo/first-seen.ts';",
        "import { createSafetyService, type FirstSeen } from '../safety/vet.ts';",
        "import type { SafetyWiring } from './wiring.ts';",
        'export function createSafety(w: SafetyWiring): FirstSeen {',
        '  const { firstSeen } = w;',
        '  if (!FirstSeenBook.isBook(firstSeen) || !FirstSeenBook.isBook(w.firstSeen)) {',
        "    throw new TypeError('no book');",
        '  }',
        '  createSafetyService({ firstSeen: w.firstSeen });',
        '  return createSafetyService({ firstSeen });',
        '}',
        '',
      ].join('\n'),
      'app/engine.ts': `${HEAD}${[
        "import { createIngest } from '../ingest/notes.ts';",
        "import { createSafety } from './data-plane.ts';",
        'export function start(mono: MonoClock, mint: Address): number | null {',
        '  const book = new FirstSeenBook(mono);',
        '  createIngest({ firstSeen: book });',
        '  createSafety({ firstSeen: book });',
        '  return book.size() > 0 ? book.firstSeenMono(mint) : null;',
        '}',
        '',
      ].join('\n')}`,
    };
    const { program, srcRoot } = virtual(files);
    const r = seeProblems(program, srcRoot);
    assert.deepEqual(r.problems, []);
    assert.equal(r.calls, 2);
    assert.ok(r.books >= 10, `the books' destinations were looked at (${String(r.books)})`);
  });

  const BAD: Readonly<Record<string, readonly [string, ...string[]]>> = {
    'app/call.ts': ['export const f = (book: FirstSeenBook, mint: Address): void => book.see(mint);', 'called or taken here'],
    'app/call-pick.ts': ["export const f = (d: { readonly s: Pick<FirstSeenBook, 'see'> }, mint: Address): void => d.s.see(mint);", 'called or taken here'],
    'app/call-optional.ts': ['export const f = (book: FirstSeenBook | null, mint: Address): void => book?.see(mint);', 'called or taken here'],
    'fomo/flow.ts': ['export const f = (book: FirstSeenBook, mint: Address): void => { book.see(mint); };', 'called or taken here'],
    'ingest/pools.ts': ['export const f = (book: FirstSeenBook, mint: Address): void => { book.see(mint); };', 'called or taken here'],
    'ingest/Notes.ts': ['export const f = (book: FirstSeenBook, mint: Address): void => { book.see(mint); };', 'called or taken here'],
    'app/subclass.ts': ['class Mine extends FirstSeenBook { again(mint: Address): void { super.see(mint); } }\nexport const f = Mine;', 'called or taken here'],
    'app/prototype.ts': ['export const f = (book: FirstSeenBook, mint: Address): void => { FirstSeenBook.prototype.see.call(book, mint); };', 'called or taken here'],
    'app/value.ts': ['export const f = (book: FirstSeenBook): ((mint: Address) => void) => book.see;', 'called or taken here'],
    'app/bound.ts': ['export const f = (book: FirstSeenBook): ((mint: Address) => void) => book.see.bind(book);', 'called or taken here'],
    'app/key.ts': ["export const f = (book: FirstSeenBook, mint: Address): void => book['see'](mint);", 'reached by []'],
    'app/computed.ts': ["export const f = (book: FirstSeenBook, k: 'see' | 'size', mint: Address): unknown => (book[k] as (m: Address) => unknown)(mint);", 'reached by []'],
    'app/taken.ts': ['export const f = (book: FirstSeenBook): unknown => { const { see } = book; return see; };', 'by destructuring'],
    'app/renamed.ts': ['export const f = (book: FirstSeenBook): unknown => { const { see: write } = book; return write; };', 'by destructuring'],
    'app/param.ts': ['export const f = ({ see }: FirstSeenBook): unknown => see;', 'by destructuring'],
    'app/rest.ts': ['export const f = (book: FirstSeenBook): unknown => { const { ...all } = book; return all; };', 'by destructuring'],
    'app/assigned.ts': ['export const f = (book: FirstSeenBook): unknown => { let w: unknown; ({ see: w } = book); return w; };', 'by a destructuring assignment'],
    'app/reflect.ts': ["export const f = (book: FirstSeenBook): unknown => Reflect.get(book, 'see');", 'handed to Reflect.get', 'written as text'],
    'app/values.ts': ['export const f = (book: FirstSeenBook): unknown[] => Object.values(book);', 'handed to Object.values'],
    'app/assign.ts': ['export const f = (book: FirstSeenBook): object => Object.assign({}, book);', 'handed to Object.assign'],
    'app/spread.ts': ['export const f = (book: FirstSeenBook): object => ({ ...book });', 'book spread'],
    'app/cast.ts': ['export const f = (book: FirstSeenBook): unknown => book as unknown;', 'erased to a type without its see (unknown)'],
    'app/cast-look.ts': ['interface W { see(m: string): void }\nexport const f = (book: FirstSeenBook, m: string): void => (book as unknown as W).see(m);', 'erased to a type without its see', 'a look-alike'],
    'app/look-alike.ts': ['interface W { see(m: Address): void }\nconst g = (w: W): W => w;\nexport const f = (book: FirstSeenBook): W => g(book);', 'whose see is another'],
    'app/wider.ts': ['export const f = (book: FirstSeenBook): object => book;', 'erased to a type without its see (object)'],
    'app/any.ts': ['export const f = (book: FirstSeenBook, g: (x: any) => void): void => g(book);', 'erased to a type without its see (any)'],
    'app/untyped.ts': ['export const f = (book: FirstSeenBook): number => { const box = { book }; return box.book.size(); };', 'put where no type keeps it'],
    'app/closure.ts': ['export const f = (book: FirstSeenBook) => () => book;', 'put where no type keeps it'],
    'app/set.ts': ['export const f = (book: FirstSeenBook): number => new Set([book]).size;', 'into a generic whose result'],
    'app/vet.ts': ["import type { FirstSeen } from '../safety/vet.ts';\nexport const f = (book: FirstSeenBook): { readonly firstSeen: FirstSeen } => ({ firstSeen: book });", 'erased to a type without its see (FirstSeen)'], // the vet's slot, but not in app/data-plane.ts
    'app/named.ts': ['export const see = 1;\nexport const f = { see };', 'by shorthand'],
  };

  it('CANARY: a call elsewhere, see taken as a value, by [], by destructuring, through Reflect, Object.values, a spread, a cast, a wider or a look-alike type, a container', () => {
    const cases = Object.fromEntries(Object.entries(BAD).map(([rel, [text]]) => [rel, HEAD + text]));
    // a name that differs from ingest/notes.ts only in case is one file with it on Windows: a program of its own
    const twin = 'ingest/Notes.ts';
    const { [twin]: notes, ...others } = cases;
    const first = virtual({ ...BASE_FILES, ...others }, Object.keys(others));
    const { [WRITER]: _reader, ...rest } = BASE_FILES;
    const second = virtual({ ...rest, [twin]: notes ?? '' }, [twin]);
    const problems = [first, second].flatMap((p) => seeProblems(p.program, p.srcRoot).problems);
    for (const [rel, [text, ...whys]] of Object.entries(BAD)) {
      const own = problems.filter((p) => p.startsWith(`${rel}: `));
      for (const why of whys) {
        assert.ok(own.some((p) => p.includes(why)), `should flag ${rel} because "${why}": ${text}\n  got: ${own.join('\n  got: ')}`);
      }
    }
    assert.deepEqual(problems.filter((p) => Object.keys(BASE_FILES).some((rel) => p.startsWith(`${rel}: `))), [], 'and none of the files beside them');
  });

  it('CANARY: in the reader itself see is only called, never taken; in app/data-plane.ts the book goes to the vet\'s firstSeen and to no other slot', () => {
    const cases: Readonly<Record<string, readonly [string, string]>> = {
      [WRITER]: ["export const f = (d: { readonly firstSeen: Pick<FirstSeenBook, 'see'> }, mint: Address): void => { const { see } = d.firstSeen; see(mint); };", 'by destructuring'],
      'app/data-plane.ts': ["import type { FirstSeen } from '../safety/vet.ts';\nexport const f = (book: FirstSeenBook): { readonly other: FirstSeen } => ({ other: book });", 'erased to a type without its see (FirstSeen)'],
    };
    const files = Object.fromEntries(Object.entries(cases).map(([rel, [text]]) => [rel, HEAD + text]));
    const { program, srcRoot } = virtual({ ...BASE_FILES, ...files }, Object.keys(files));
    const { problems, calls } = seeProblems(program, srcRoot);
    for (const [rel, [text, why]] of Object.entries(cases)) {
      assert.ok(problems.some((p) => p.startsWith(`${rel}: `) && p.includes(why)), `should flag ${rel}: ${text}\n  got: ${problems.join('\n  got: ')}`);
    }
    assert.equal(calls, 0);
    // a firstSeen slot of another interface of that name is not the vet's
    const other = { 'app/data-plane.ts': `${HEAD}interface FirstSeen { firstSeenMono(mint: Address): number | null }\nexport const f = (book: FirstSeenBook): { readonly firstSeen: FirstSeen } => ({ firstSeen: book });` };
    const p = virtual({ ...BASE_FILES, ...other });
    assert.ok(seeProblems(p.program, p.srcRoot).problems.some((x) => x.includes('erased to a type without its see (FirstSeen)')));
  });

  it('without the class the rule says so instead of passing', () => {
    const { program, srcRoot } = virtual({ 'app/x.ts': 'export const x = 1;' });
    assert.match(seeProblems(program, srcRoot).problems.join(), /nothing to check against/);
  });

  it('over the real src/: no problem, and the reader calls see', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => path.join(SRC, f));
    const { problems, calls } = seeProblems(ts.createProgram(files, compilerOptions()), SRC);
    assert.deepEqual(problems, []);
    assert.ok(calls >= 1, `ingest/notes.ts calls see (${String(calls)} calls found)`);
  });
});
