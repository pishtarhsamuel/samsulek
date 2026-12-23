// Architecture rule A17 of step 3h-6 (PHASE3_DESIGN s.21.9, s.21.19, C115, P138), on the compiler's parse tree:
// - app/engine.ts imports storage, the authority and the run files for the paper engine. startReadOnlyShadow, in the same file,
//   must reach none of them, so everything its body names from outside itself is on a list. A name that is not on it is refused,
//   whatever it is: a new import, a helper of the file, a global with a way out.
// - createDataPlane is called in app/engine.ts only, once by the engine and once by the shadow: one plane, one budget (P138).
// - startReadOnlyShadow is named in app/engine.ts and cli/ only.
// Tighter since review R4 part 2 (s.21.21, P155); what app/data-plane.ts itself may import is held in import-graph.test.ts:
// - an inner name of the shadow that equals an import or a top-level name of app/engine.ts is refused, so no scope can hide one;
// - a name on the list that comes from another file is bound to that file and to its own name there, and that file declares it;
// - what is on the list from app/engine.ts itself is judged like the shadow's own body.
// Readings:
// - R375: isDataParts calls two more helpers of the file, isText and hasFns: they stand on the list too, and are judged the same.
// - R376: "an import or a top-level name" holds for types as well: they take a name in the same file.
// - R377: a name is the shadow's own only where its declaration can be seen, so a global hidden in another scope is refused too
//   (`const f = (process) => process; process.exit();`), which the text does not ask for.
// A tripwire, like the other rules: review is the guard against a name hidden in a computed key.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SRC = path.resolve(import.meta.dirname, '../../src');
const ENGINE = 'app/engine.ts';
const SHADOW = 'startReadOnlyShadow';

// All the shadow may name that is not its own: the makers of a run that only reads, two constants, and plain JavaScript.
/** Of other files: each by its own name, from the file that declares it. */
const FROM_FILES: Readonly<Record<string, string>> = Object.freeze({
  createDataPlane: 'app/data-plane.ts',
  createTimeGuard: 'app/time-guard.ts',
  createSlotFeed: 'app/slots.ts',
  createEntryLatch: 'app/faults.ts',
  bootTagger: 'app/tags.ts',
  unitInterval: 'core/rng.ts',
  curvePda: 'venues/pda.ts',
  canonicalPoolPda: 'venues/pda.ts',
  WSOL: 'venues/programs.ts',
});
/** Of app/engine.ts itself. */
const OF_ENGINE: readonly string[] = Object.freeze(['isDataParts', 'SHADOW', 'isText', 'hasFns']);
const PLAIN: readonly string[] = Object.freeze(['Object', 'Number', 'Map', 'Set', 'Promise', 'TypeError', 'undefined']);
const SHADOW_MAY: ReadonlySet<string> = new Set([...Object.keys(FROM_FILES), ...OF_ENGINE, ...PLAIN]);

const parse = (text: string): ts.SourceFile => ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
const functionOf = (file: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined =>
  file.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);

/** Every child but the types; a generic value (`make<string>`, `extends Base<string>`) is a value. */
function eachValue(n: ts.Node, visit: (c: ts.Node) => void): void {
  ts.forEachChild(n, (c) => {
    if (ts.isExpressionWithTypeArguments(c)) {
      visit(c.expression);
    } else if (!ts.isTypeNode(c)) {
      visit(c);
    }
  });
}

/** Every identifier used as a value under `node`: not a type, a property's name or a key. */
function valuesIn(node: ts.Node): readonly ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      const isName =
        (ts.isPropertyAccessExpression(p) && p.name === n) ||
        (ts.isPropertyAssignment(p) && p.name === n) ||
        (ts.isBindingElement(p) && p.propertyName === n) ||
        ((ts.isMethodDeclaration(p) || ts.isAccessor(p) || ts.isPropertyDeclaration(p)) && p.name === n);
      if (!isName) {
        out.push(n);
      }
    }
    eachValue(n, visit);
  };
  visit(node);
  return out;
}

const namesOf = (name: ts.BindingName | undefined): readonly string[] =>
  name === undefined ? [] : ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((e) => (ts.isBindingElement(e) ? namesOf(e.name) : []));

/** Is this node a scope that a declaration directly under it belongs to? */
const isScope = (n: ts.Node): boolean =>
  ts.isBlock(n) || ts.isSourceFile(n) || ts.isCaseBlock(n) || ts.isModuleBlock(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) || ts.isCatchClause(n) || ts.isFunctionLike(n);

/** The names declared under `root`, by the scope each can be seen in (`var` too: the project has none, and this is stricter). */
function scopesIn(root: ts.Node): ReadonlyMap<ts.Node, ReadonlySet<string>> {
  const out = new Map<ts.Node, Set<string>>();
  const add = (names: readonly string[], from: ts.Node): void => {
    let scope = from;
    while (!isScope(scope) && scope !== root) {
      scope = scope.parent;
    }
    out.set(scope, new Set([...(out.get(scope) ?? []), ...names]));
  };
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) {
      add(namesOf(n.name), n.parent);
    } else if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isEnumDeclaration(n)) && n !== root && n.name !== undefined) {
      add([n.name.text], n.parent);
    } else if ((ts.isFunctionExpression(n) || ts.isClassExpression(n)) && n.name !== undefined) {
      out.set(n, new Set([...(out.get(n) ?? []), n.name.text]));
    }
    eachValue(n, visit);
  };
  visit(root);
  return out;
}

interface TopLevel {
  /** An import: its file under src/ (or the package), and its name there. */
  readonly from: { readonly file: string; readonly name: string } | null;
  /** The body of the file's own constant or function; null for a type, a class, a `let`. */
  readonly body: ts.Node | null;
}
/** Every name the file has at its top level, types and type imports included; twice when it is declared twice. */
function topLevelOf(file: ts.SourceFile): ReadonlyMap<string, readonly TopLevel[]> {
  const out = new Map<string, TopLevel[]>();
  const add = (name: string | undefined, t: TopLevel): void => {
    if (name !== undefined) {
      out.set(name, [...(out.get(name) ?? []), t]);
    }
  };
  for (const s of file.statements) {
    if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier)) {
      const spec = s.moduleSpecifier.text;
      const at = spec.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(ENGINE), spec)) : spec;
      const c = s.importClause;
      add(c?.name?.text, { from: { file: at, name: 'default' }, body: null });
      if (c?.namedBindings !== undefined && ts.isNamespaceImport(c.namedBindings)) {
        add(c.namedBindings.name.text, { from: { file: at, name: '*' }, body: null });
      } else {
        for (const e of c?.namedBindings !== undefined && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : []) {
          add(e.name.text, { from: { file: at, name: c?.isTypeOnly === true || e.isTypeOnly ? 'a type' : (e.propertyName ?? e.name).text }, body: null });
        }
      }
    } else if (ts.isVariableStatement(s)) {
      const isConst = (s.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const d of s.declarationList.declarations) {
        for (const name of namesOf(d.name)) {
          add(name, { from: null, body: isConst && ts.isIdentifier(d.name) ? (d.initializer ?? null) : null });
        }
      }
    } else if (ts.isFunctionDeclaration(s)) {
      add(s.name?.text, { from: null, body: s });
    } else if (ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isEnumDeclaration(s) || ts.isModuleDeclaration(s) || ts.isImportEqualsDeclaration(s)) {
      add(s.name?.text, { from: null, body: null });
    }
  }
  return out;
}

/** What the shadow, or what it uses of its own file, names beyond the list; an answer that says so when there is no such function. */
export function shadowProblems(text: string): readonly string[] {
  const file = parse(text);
  const shadow = functionOf(file, SHADOW);
  if (shadow?.body === undefined) {
    return [`no function ${SHADOW}`];
  }
  const top = topLevelOf(file);
  const bad = new Set<string>();
  const judged = new Set<string>();
  const judge = (root: ts.Node, who: string): void => {
    const scopes = scopesIn(root);
    const isOwn = (id: ts.Identifier): boolean => {
      for (let n: ts.Node = id; ; n = n.parent) {
        if (scopes.get(n)?.has(id.text) === true) {
          return true;
        }
        if (n === root) {
          return false;
        }
      }
    };
    for (const name of new Set([...scopes.values()].flatMap((s) => [...s]))) {
      if (SHADOW_MAY.has(name) || top.has(name)) {
        bad.add(`${who}${name} (declared again inside)`);
      }
    }
    for (const id of valuesIn(root)) {
      const name = id.text;
      if (id.parent === root && ts.isFunctionDeclaration(root) && root.name === id) {
        continue; // its own name
      }
      if (isOwn(id)) {
        continue;
      }
      if (name === SHADOW) {
        continue;
      }
      if (!SHADOW_MAY.has(name)) {
        bad.add(`${who}${name}`);
        continue;
      }
      const [is, ...more] = top.get(name) ?? [];
      const at = Object.hasOwn(FROM_FILES, name) ? (FROM_FILES[name] ?? null) : null;
      if (at !== null) {
        if (is?.from?.file !== at || is.from.name !== name || more.length > 0) {
          bad.add(`${name} (not ${at}'s own)`);
        }
      } else if (OF_ENGINE.includes(name)) {
        if (is?.body === undefined || is.body === null || more.length > 0) {
          bad.add(`${name} (not one constant or function of the file)`);
        } else if (!judged.has(name)) {
          judged.add(name);
          judge(is.body, `${name}: `);
        }
      } else if (is !== undefined) {
        bad.add(`${name} (not JavaScript's own)`);
      }
    }
    const dynamic = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        bad.add(`${who}import()`);
      }
      ts.forEachChild(n, dynamic);
    };
    dynamic(root);
  };
  judge(shadow, '');
  return [...bad].sort();
}

/** The functions of a file that call `name`, each call once; `top` for a call outside every function declaration. */
function callersOf(text: string, name: string): readonly string[] {
  const out: string[] = [];
  const visit = (n: ts.Node, inside: string): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) {
      out.push(inside);
    }
    const next = ts.isFunctionDeclaration(n) && n.name !== undefined ? n.name.text : inside;
    ts.forEachChild(n, (c) => {
      visit(c, next);
    });
  };
  visit(parse(text), 'top');
  return out.sort();
}

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .map((f) => f.split(path.sep).join('/'))
  .filter((f) => f.endsWith('.ts'));
const read = (rel: string): string => readFileSync(path.join(SRC, rel), 'utf8');
const naming = (name: string): readonly string[] => files.filter((f) => valuesIn(parse(read(f))).some((id) => id.text === name)).sort();

describe('architecture: the read-only shadow (s.21.9, C115)', () => {
  const body = (line: string): string => `export function ${SHADOW}(o: { readonly timers: unknown }): unknown {\n  const { timers } = o;\n  ${line}\n  return timers;\n}\n`;

  it('CANARY: a name that is not on the list is refused, whatever it is and however it is used', () => {
    for (const [line, name] of [
      ["bootStorage({ dir: 'x' });", 'bootStorage'],
      ['const a = createEngineAuthority;', 'createEngineAuthority'],
      ['const make = { createAnchorFile };', 'createAnchorFile'],
      ['const k = [createKillSentinel];', 'createKillSentinel'],
      ['startPaperEngine(o as never);', 'startPaperEngine'],
      ['helper();', 'helper'],
      ['globalThis.fetch;', 'globalThis'],
      ['process.exit(1);', 'process'],
      ['const inner = (): void => { deep(); };', 'deep'],
      ["void import('./storage-boot.ts');", 'import()'],
      ['const isDataParts = 1;', 'isDataParts (declared again inside)'],
      // a generic value is no type
      ['const a = bootStorage<never>;', 'bootStorage'],
      ['class A extends Base<string> {}', 'Base'],
      ['const a = { [key]: 1 };', 'key'],
      ['const a = (x = fallback): unknown => x;', 'fallback'],
      ['void import.meta.url;', 'meta'],
      ['void arguments;', 'arguments'],
    ] as const) {
      assert.deepEqual(shadowProblems(body(line)), [name], line);
    }
    assert.deepEqual(shadowProblems('export const x = 1;'), [`no function ${SHADOW}`]);
    const parameter = `export function ${SHADOW}(o = readActiveConfig()): unknown {\n  return o;\n}\n`;
    assert.deepEqual(shadowProblems(parameter), ['readActiveConfig'], 'a default of its own parameter');
  });

  it('CANARY: a name declared in another scope hides none outside it (P155; the reviewer\'s case)', () => {
    const helpers = "import path from 'node:path';\nimport { bootStorage, type BootReport } from './storage-boot.ts';\nimport * as files from './run-files.ts';\nimport type { Alert } from './faults.ts';\nconst helper = (): unknown => bootStorage({} as never);\nfunction other(): void {}\ninterface Options { readonly x: number }\ntype Short = number;\nlet count = 0;\nconst { a: one, b: [two] } = { a: 1, b: [2] };\n";
    const again = (n: string): string => `${n} (declared again inside)`;
    for (const [line, problems] of [
      ['const f = (helper: () => void) => helper; helper();', ['helper', again('helper')]],
      ['const f = (helper: () => void) => helper; f(timers as never);', [again('helper')]], // refused though nothing is reached yet
      ['{ const bootStorage = 1; void bootStorage; } bootStorage({} as never);', ['bootStorage', again('bootStorage')]],
      ['const { x: other } = o as never; void other;', [again('other')]],
      ['const [path] = [1]; void path;', [again('path')]],
      ['function files(): void {} files();', [again('files')]],
      ['for (const helper of [1]) { void helper; }', [again('helper')]],
      ['try { void 0; } catch (helper) { void helper; }', [again('helper')]],
      ['const f = function helper(): void {}; f();', [again('helper')]],
      ['const f = class helper {}; void f;', [again('helper')]],
      ['const count = 1; void count;', [again('count')]],
      ['const one = 1; const two = one; void two;', [again('one'), again('two')]],
      // types take their names too (R376)
      ['const Options = 1; const Short = Options; void Short;', [again('Options'), again('Short')]],
      ['const Alert = 1; const BootReport = Alert; void BootReport;', [again('Alert'), again('BootReport')]],
      // no name of the file, and still not reached from outside its scope (R377)
      ['const f = (process: { exit(): void }) => process; process.exit();', ['process']],
      ['{ const deep = 1; void deep; } deep();', ['deep']],
      ['for (const x of [1]) { void x; } x();', ['x']],
      ['try { void 0; } catch (e) { void e; } e();', ['e']],
      ['const f = function g(): void {}; g();', ['g']],
    ] as const) {
      assert.deepEqual(shadowProblems(helpers + body(line)), [...problems].sort(), line);
    }
    assert.deepEqual(shadowProblems(helpers + body('const f = (x: number): number => { const y = x + 1; const g = (): number => y; return g(); }; { const x = 2; f(x); }')), [], 'its own names, where they can be seen');
  });

  it('CANARY: a name on the list is the one of its file, imported by its own name (P155; the reviewer\'s case)', () => {
    const use = body('createSlotFeed(timers as never);');
    const refused = ["createSlotFeed (not app/slots.ts's own)"];
    for (const [head, problems] of [
      ["import { createSlotFeed } from './slots.ts';\n", []],
      ["import { createSlotFeed, type SlotFeed } from './slots.ts';\n", []],
      ["import { bootStorage as createSlotFeed } from './storage-boot.ts';\n", refused],
      ["import { createSlotFeed } from './storage-boot.ts';\n", refused], // another file
      ["import { createSlotFeed } from '../slots.ts';\n", refused],
      ["import { createSlotFeed } from './Slots.ts';\n", refused], // a look-alike
      ["import { createSlotFeed } from 'slots.ts';\n", refused],
      ["import { SLOT_FEED_DEFAULTS as createSlotFeed } from './slots.ts';\n", refused], // another name of the same file
      ["import createSlotFeed from './slots.ts';\n", refused],
      ["import * as createSlotFeed from './slots.ts';\n", refused],
      ["import type { createSlotFeed } from './slots.ts';\n", refused],
      ["import { type createSlotFeed } from './slots.ts';\n", refused],
      ["import { bootStorage } from './storage-boot.ts';\nconst createSlotFeed = bootStorage;\n", refused], // of the file itself
      ["import { bootStorage } from './storage-boot.ts';\nfunction createSlotFeed(): unknown {\n  return bootStorage;\n}\n", refused],
      ['', refused],
    ] as const) {
      assert.deepEqual(shadowProblems(head + use), problems, head);
    }
    assert.deepEqual(shadowProblems(`import { bootStorage as Map } from './storage-boot.ts';\n${body('void new Map();')}`), ["Map (not JavaScript's own)"], 'a global is the global');
  });

  it('CANARY: what it uses of app/engine.ts is judged as itself: a body of isDataParts or a value of SHADOW that names storage is refused (P155)', () => {
    const use = body('void [isDataParts(o), SHADOW.maxVets];');
    const good = "const isText = (v: unknown): boolean => typeof v === 'string';\nconst isDataParts = (v: unknown): boolean => isText(v);\nconst SHADOW = Object.freeze({ maxVets: 40 });\n";
    const imports = "import { bootStorage } from './storage-boot.ts';\nimport { createAnchorFile } from './run-files.ts';\n";
    const edit = (from: string, to: string): string => {
      assert.equal(good.split(from).length, 2, from);
      return imports + good.replace(from, to) + use;
    };
    assert.deepEqual(shadowProblems(imports + good + use), []);
    for (const [from, to, problems] of [
      ['=> isText(v);', "=> isText(v) && bootStorage({ dir: 'x' } as never) !== null;", ['isDataParts: bootStorage']],
      ['maxVets: 40', 'maxVets: createAnchorFile as never', ['SHADOW: createAnchorFile']],
      ["typeof v === 'string'", 'bootStorage(v as never) !== null', ['isText: bootStorage']], // one step further
      ['=> isText(v);', "=> { void import('./storage-boot.ts'); return isText(v); };", ['isDataParts: import()']],
      ['=> isText(v);', '=> { const f = (bootStorage: unknown): unknown => bootStorage; return f(v) === v; };', ['isDataParts: bootStorage (declared again inside)']],
      ['=> isText(v);', '=> notOnIt(v);', ['isDataParts: notOnIt']],
      ['const isDataParts = (v: unknown): boolean => isText(v);', 'const isDataParts = bootStorage;', ['isDataParts: bootStorage']],
      ['const isDataParts =', 'let isDataParts =', ['isDataParts (not one constant or function of the file)']],
      ['const isDataParts = (v: unknown): boolean => isText(v);', "import { bootStorage as isDataParts } from './storage-boot.ts';", ['isDataParts (not one constant or function of the file)']],
      ['const isDataParts = (v: unknown): boolean => isText(v);', '', ['isDataParts (not one constant or function of the file)']],
      ['const isDataParts = (v: unknown): boolean => isText(v);', 'function isDataParts(v: unknown): boolean {\n  return isText(v) || bootStorage(v as never) !== null;\n}', ['isDataParts: bootStorage']],
    ] as const) {
      assert.deepEqual(shadowProblems(edit(from, to)), problems, to);
    }
    // what the shadow does not use is no matter of this rule
    assert.deepEqual(shadowProblems(imports + good + 'const hasFns = bootStorage;\n' + use), []);
  });

  it('allowed: the list, its own names, properties of any name, and types', () => {
    const head = "import { createDataPlane } from './data-plane.ts';\nimport type { BootOptions } from './storage-boot.ts';\n";
    assert.deepEqual(shadowProblems(head + body('const plane = createDataPlane({ bootStorage: 1, timers } as never); plane.bootStorage; const t: BootOptions | null = null; void t;')), []);
  });

  it('the real one keeps to its list, and names each maker on it', () => {
    const text = read(ENGINE);
    assert.deepEqual(shadowProblems(text), []);
    const file = parse(text);
    const top = topLevelOf(file);
    const used = new Set([functionOf(file, SHADOW) as ts.Node, ...OF_ENGINE.map((n) => top.get(n)?.[0]?.body as ts.Node)].flatMap((n) => valuesIn(n)).map((id) => id.text));
    assert.deepEqual([...SHADOW_MAY].filter((n) => !used.has(n)), [], 'nothing on the list that it does not need');
  });

  it('each file on the list declares its name itself, so no other value comes through it (P155)', () => {
    for (const [name, rel] of Object.entries(FROM_FILES)) {
      const own = topLevelOf(parse(read(rel))).get(name) ?? [];
      assert.deepEqual([own.length, own[0]?.from, own[0]?.body == null], [1, null, false], `${rel}: ${name}`);
      const again = parse(read(rel)).statements.filter((s) => ts.isExportDeclaration(s) && s.exportClause !== undefined && ts.isNamedExports(s.exportClause) && s.exportClause.elements.some((e) => e.name.text === name));
      assert.equal(again.length, 0, `${rel} hands on another ${name}`);
    }
  });

  it('CANARY: the real file with one of the reviewer\'s changes is refused (P155)', () => {
    const text = read(ENGINE);
    const changed = (from: RegExp, to: string): readonly string[] => {
      const other = text.replace(from, to);
      assert.notEqual(other, text, String(from));
      return shadowProblems(other);
    };
    assert.deepEqual(changed(/import \{ createSlotFeed,/, "import { bootStorage as createSlotFeed } from './storage-boot.ts';\nimport {"), ["createSlotFeed (not app/slots.ts's own)"]);
    assert.deepEqual(changed(/import \{ bootTagger \} from '\.\/tags\.ts'/, "import { bootTagger } from './snapshot.ts'"), ["bootTagger (not app/tags.ts's own)"]);
    assert.deepEqual(changed(/const isText = \(v: unknown\): boolean => /, 'const isText = (v: unknown): boolean => bootStorage !== null && '), ['isText: bootStorage']);
    assert.deepEqual(changed(/let isOver = false;/, 'let isOver = false;\n  const f = (createAnchorFile: () => void): unknown => createAnchorFile;\n  createAnchorFile();'), ['createAnchorFile', 'createAnchorFile (declared again inside)']);
  });

  it('it is named in app/engine.ts and cli/ only', () => {
    assert.deepEqual(naming(SHADOW).filter((f) => !f.startsWith('cli/')), [ENGINE]);
  });
});

describe('architecture: one data plane (P138)', () => {
  it('CANARY: a second call, in any function or outside them, is seen', () => {
    assert.deepEqual(callersOf('const a = createDataPlane(x);\nfunction f() { const g = () => createDataPlane(y); return g; }', 'createDataPlane'), ['f', 'top']);
  });

  it('createDataPlane is named in its own file and app/engine.ts only, and called there once by the engine and once by the shadow', () => {
    assert.deepEqual(naming('createDataPlane'), ['app/data-plane.ts', ENGINE]);
    assert.deepEqual(callersOf(read(ENGINE), 'createDataPlane'), ['startPaperEngine', SHADOW].sort());
    assert.deepEqual(callersOf(read('app/data-plane.ts'), 'createDataPlane'), []);
  });
});
