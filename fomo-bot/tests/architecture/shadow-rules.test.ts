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
// All the way since C125 (s.21.23): what those files import in turn, and so on, is judged too (reachProblems below).
// Readings:
// - R410: a chain ends at the refused file: what that file loads itself is not told. Each import of a refused file is told, from
//   every file reached, by the shortest way to it.
// - R411: `require` is refused by its name, called or not; `import type x = require()` is refused too, though Node drops it. The
//   type `import('./x.ts').A` loads nothing and is allowed.
// - R412: a path must name a .ts file of src/ letter by letter: another case, no ending, a `?` or a `%` is no such file, although
//   Node or Windows may find one. A path that leaves src/ and comes back has left it.
// - R413: a listed app/ file that only a whole `import type` or a refused file leads to is not reached.
// - R375: isDataParts calls two more helpers of the file, isText and hasFns: they stand on the list too, and are judged the same.
// - R376: "an import or a top-level name" holds for types as well: they take a name in the same file.
// - R377: a name is the shadow's own only where its declaration can be seen, so a global hidden in another scope is refused too
//   (`const f = (process) => process; process.exit();`), which the text does not ask for.
// A tripwire, like the other rules: review is the guard against a name hidden in a computed key.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import fc from 'fast-check';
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

// What the files it starts from may load, all the way (C125): there is no exception.
const STARTS: readonly string[] = Object.freeze([...new Set(Object.values(FROM_FILES))]);
const NO_FOLDER: readonly string[] = Object.freeze(['storage', 'signer', 'telegram', 'ops', 'cli', 'strategies', 'exits', 'research', 'reports', 'ai-review']);
/** Of app/, these and no other; each must be reached. */
const APP_MAY: readonly string[] = Object.freeze(
  ['chain-health', 'data-jobs', 'data-plane', 'faults', 'feed-counts', 'health-alerts', 'health', 'loops', 'pool-reader', 'slots', 'tags', 'time-guard', 'vet-tally'].map((n) => `app/${n}.ts`),
);
const NODE_MAY: readonly string[] = Object.freeze(['node:crypto', 'crypto']);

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

/** The file under src/ (or the package) that `spec` names in the file `from`; it starts with `..` when it leaves src/. */
const targetOf = (from: string, spec: string): string => (spec.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)) : spec);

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
      const at = targetOf(ENGINE, s.moduleSpecifier.text);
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

/** What a file names to load when the bot runs (a whole `import type` is dropped, `import { type A }` is not), and the forms refused whatever they name. */
function loadsOf(text: string): { readonly specs: readonly string[]; readonly forms: readonly string[] } {
  const file = parse(text);
  const specs = file.statements.flatMap((s) => {
    const loads = (ts.isImportDeclaration(s) && s.importClause?.isTypeOnly !== true) || (ts.isExportDeclaration(s) && !s.isTypeOnly);
    return loads && s.moduleSpecifier !== undefined && ts.isStringLiteral(s.moduleSpecifier) ? [s.moduleSpecifier.text] : [];
  });
  const forms = valuesIn(file).some((id) => id.text === 'require') ? ['require'] : [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      forms.push('import()');
    } else if (ts.isImportEqualsDeclaration(n)) {
      forms.push('import x = require()');
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return { specs, forms };
}

/** What the shadow's files reach, over a src/ given as text, that C125 refuses: each by the chain of files that leads to it. */
export function reachProblems(src: ReadonlyMap<string, string>, starts: readonly string[] = STARTS): readonly string[] {
  const bad = new Set<string>();
  const reached = new Map<string, string>(); // each file, by the shortest chain to it
  const reach = (rel: string, chain: string): void => {
    if (rel.startsWith('..')) {
      bad.add(`${chain} (outside src/)`);
    } else if (!src.has(rel)) {
      bad.add(`${chain} (no such file)`);
    } else if (NO_FOLDER.some((f) => rel.startsWith(`${f}/`)) || (rel.startsWith('app/') && !APP_MAY.includes(rel)) || rel === 'risk/approval.ts') {
      bad.add(chain);
    } else if (!reached.has(rel)) {
      reached.set(rel, chain);
    }
  };
  for (const rel of starts) {
    reach(rel, rel);
  }
  for (const [rel, chain] of reached) { // a Map also gives what is added on the way, so this goes level by level to the end
    const { specs, forms } = loadsOf(src.get(rel) ?? '');
    for (const form of forms) {
      bad.add(`${chain} > ${form}`);
    }
    for (const spec of specs) {
      const to = targetOf(rel, spec);
      if (spec.startsWith('.')) {
        reach(to, `${chain} > ${to}`);
      } else if (!NODE_MAY.includes(spec)) {
        bad.add(`${chain} > ${spec}`);
      }
    }
  }
  return [...bad, ...APP_MAY.filter((f) => !reached.has(f)).map((f) => `${f} (on the list, not reached)`)].sort();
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

  it("CANARY: the shadow makes no recorder: `createRecords` in its body, and the real file with its `records: null` replaced by a call, are refused (step 3i-4, s.22.7, s.22.8)", () => {
    const head = "import { createRecords } from './records.ts';\n";
    assert.deepEqual(shadowProblems(head + body('const records = createRecords({} as never); void records;')), ['createRecords']);
    const text = read(ENGINE);
    const from = text.indexOf(`function ${SHADOW}(`);
    const own = text.slice(from);
    assert.equal(own.split(/\brecords: null,/).length, 2, 'the shadow says it once: no recorder');
    const other = text.slice(0, from) + own.replace(/\brecords: null,/, 'records: createRecords({} as never),');
    assert.deepEqual(shadowProblems(other), ['createRecords']);
  });

  it('it is named in app/engine.ts and cli/ only', () => {
    assert.deepEqual(naming(SHADOW).filter((f) => !f.startsWith('cli/')), [ENGINE]);
  });
});

describe('architecture: what the read-only shadow loads, all the way (s.21.23, C125)', () => {
  const base = path.posix.basename;
  /** A small src/ that keeps to the rule: data-plane.ts loads the listed app/ files that are no start. `more` is added to its files. */
  const world = (more: Readonly<Record<string, string>> = {}): Map<string, string> => {
    const src = new Map([...STARTS, ...APP_MAY].map((f) => [f, '']));
    src.set('app/data-plane.ts', APP_MAY.filter((f) => !STARTS.includes(f)).map((f) => `import './${base(f)}';\n`).join(''));
    for (const [rel, text] of Object.entries(more)) {
      src.set(rel, (src.get(rel) ?? '') + text);
    }
    return src;
  };
  const refused = (more: Readonly<Record<string, string>>, ...problems: readonly string[]): void => {
    assert.deepEqual(reachProblems(world(more)), [...problems].sort(), JSON.stringify(more));
  };

  it('CANARY: a storage file one, two and three levels deep is refused, from whichever file it starts, by its chain', () => {
    const db = { 'storage/db.ts': '' };
    refused({ ...db, 'app/tags.ts': "import '../storage/db.ts';" }, 'app/tags.ts > storage/db.ts');
    refused({ ...db, 'app/tags.ts': "import '../core/a.ts';", 'core/a.ts': "import '../storage/db.ts';" }, 'app/tags.ts > core/a.ts > storage/db.ts');
    refused({ ...db, 'app/tags.ts': "import '../core/a.ts';", 'core/a.ts': "import './b.ts';", 'core/b.ts': "import '../storage/db.ts';" }, 'app/tags.ts > core/a.ts > core/b.ts > storage/db.ts');
    for (const start of ['app/data-plane.ts', 'app/time-guard.ts', 'app/slots.ts', 'app/faults.ts', 'app/tags.ts', 'core/rng.ts', 'venues/pda.ts', 'venues/programs.ts']) {
      refused({ ...db, [start]: "import '../storage/db.ts';" }, `${start} > storage/db.ts`);
    }
    // each import of it is told, by the shortest way, and nothing of what the refused file loads (R410)
    refused(
      { 'storage/db.ts': "import 'node:fs';", 'core/rng.ts': "import './a.ts';", 'venues/pda.ts': "import '../core/b.ts';", 'core/b.ts': "import './a.ts'; import '../storage/db.ts';", 'core/a.ts': "import './b.ts'; import '../storage/db.ts';" },
      'core/rng.ts > core/a.ts > storage/db.ts',
      'venues/pda.ts > core/b.ts > storage/db.ts',
    );
  });

  it('CANARY: each refused folder, each other file of app/ and risk/approval.ts is refused; a start is judged like the rest', () => {
    for (const folder of ['storage', 'signer', 'telegram', 'ops', 'cli', 'strategies', 'exits', 'research', 'reports', 'ai-review']) {
      refused({ 'core/rng.ts': `import '../${folder}/x.ts';`, [`${folder}/x.ts`]: '' }, `core/rng.ts > ${folder}/x.ts`);
    }
    const named = ['engine', 'run-files', 'authority', 'storage-boot', 'approve-tx'].map((n) => `app/${n}.ts`);
    for (const rel of new Set([...named, ...files.filter((f) => f.startsWith('app/') && !APP_MAY.includes(f)), 'app/new.ts', 'app/Tags.ts', 'app/sub/tags.ts', 'risk/approval.ts'])) {
      refused({ 'app/slots.ts': `import '../${rel}';`, [rel]: '' }, `app/slots.ts > ${rel}`);
    }
    assert.deepEqual(reachProblems(world({ 'storage/db.ts': '', 'app/engine.ts': '' }), [...STARTS, 'storage/db.ts', 'app/engine.ts', 'core/gone.ts']), ['app/engine.ts', 'core/gone.ts (no such file)', 'storage/db.ts']);
    refused({ 'app/slots.ts': "import '../risk/reserve.ts'; import '../core/storage-error.ts'; import '../core/approval.ts';", 'risk/reserve.ts': '', 'core/storage-error.ts': '', 'core/approval.ts': '' }); // allowed
  });

  it('CANARY: of Node only node:crypto, and no package', () => {
    refused({ 'core/rng.ts': "import { randomBytes } from 'node:crypto'; import { createHash } from 'crypto';" }); // allowed
    for (const spec of ['node:sqlite', 'node:fs', 'fs', 'node:fs/promises', 'node:module', 'node:crypto/x', 'left-pad', 'app/slots.ts', '#slots', '/app/slots.ts', 'file:///app/slots.ts']) {
      refused({ 'core/rng.ts': `import '${spec}';` }, `core/rng.ts > ${spec}`);
      refused({ 'core/rng.ts': `import type { A } from '${spec}';` });
    }
  });

  it('CANARY: each form of import that Node loads is followed; a whole `import type` is not', () => {
    const db = { 'storage/db.ts': '' };
    for (const form of ['import', 'import a from', 'import { a } from', 'import { a as b } from', 'import * as a from', 'import a, { type B } from', 'import { type A } from', 'import { type A, type B } from', 'import {} from', 'import type from', 'export * from', 'export * as a from', 'export { a } from', 'export { default } from', 'export { type A } from', 'export {} from']) {
      refused({ ...db, 'app/tags.ts': `const x = 1;\n${form} '../storage/db.ts';` }, 'app/tags.ts > storage/db.ts');
    }
    for (const text of ["import type { A } from '../storage/db.ts';", "import type A from '../storage/db.ts';", "import type * as A from '../storage/db.ts';", "export type { A } from '../storage/db.ts';", "export type * from '../storage/db.ts';", "type A = import('../storage/db.ts').A; let b: typeof import('../storage/db.ts');", "// import '../storage/db.ts';\nconst a = \"import '../storage/db.ts'\"; const b = { require: 1 }.require; export { a };"]) {
      refused({ ...db, 'app/tags.ts': text });
    }
  });

  it('CANARY: import(), require and import x = require() are refused wherever they stand and whatever they name (R411)', () => {
    for (const [text, form] of [
      ["void import('./slots.ts');", 'import()'],
      ["const f = async (): Promise<unknown> => { if (f) { return await import('node:crypto'); } return 1; };", 'import()'],
      ['class A { load(name: string): unknown { return import(name); } }', 'import()'],
      ["const a = require('./slots.ts');", 'require'],
      ["const f = (): unknown => require('node:crypto');", 'require'],
      ['const load = require;', 'require'],
      ["import a = require('./slots.ts');", 'import x = require()'],
      ["import type a = require('./slots.ts');", 'import x = require()'],
    ] as const) {
      refused({ 'app/tags.ts': text }, `app/tags.ts > ${form}`);
      refused({ 'app/tags.ts': "import '../core/a.ts';", 'core/a.ts': text }, `app/tags.ts > core/a.ts > ${form}`);
    }
  });

  it('CANARY: a path out of src/, or one that names no file there, is refused, never skipped (R412)', () => {
    for (const [spec, end] of [
      ['../../x.ts', '../x.ts (outside src/)'],
      ['../../../x.ts', '../../x.ts (outside src/)'],
      ['../../src/app/slots.ts', '../src/app/slots.ts (outside src/)'], // out and back
      ['./gone.ts', 'app/gone.ts (no such file)'],
      ['./slots', 'app/slots (no such file)'],
      ['./slots.js', 'app/slots.js (no such file)'],
      ['./Slots.ts', 'app/Slots.ts (no such file)'],
      ['./slots.ts?again', 'app/slots.ts?again (no such file)'],
      ['./s%6cots.ts', 'app/s%6cots.ts (no such file)'],
      ['.', 'app (no such file)'],
    ] as const) {
      refused({ 'app/tags.ts': `import '${spec}';` }, `app/tags.ts > ${end}`);
    }
  });

  it('CANARY: a listed app/ file that is no longer reached is told (R413)', () => {
    const drop = (rel: string, to: string): readonly string[] => {
      const src = world();
      const plane = src.get('app/data-plane.ts') ?? '';
      const line = `import './${base(rel)}';\n`;
      assert.equal(plane.split(line).length, 2, rel);
      return reachProblems(src.set('app/data-plane.ts', plane.replace(line, to)));
    };
    for (const to of ['', "import type { A } from './health.ts';"]) {
      assert.deepEqual(drop('app/health.ts', to), ['app/health.ts (on the list, not reached)'], to);
    }
  });

  it('a loop of imports ends, and what lies behind it is still seen; any graph is judged as a plain search would', () => {
    const loop = { 'app/tags.ts': "import './tags.ts'; import '../core/a.ts';", 'core/a.ts': "import './b.ts';", 'core/b.ts': "import './a.ts'; import '../app/tags.ts';" };
    refused(loop);
    refused({ ...loop, 'core/c.ts': "import '../storage/db.ts';", 'storage/db.ts': '', 'core/b.ts': `${loop['core/b.ts']} import './c.ts';` }, 'app/tags.ts > core/a.ts > core/b.ts > core/c.ts > storage/db.ts');
    const node = fc.integer({ min: 0, max: 6 });
    fc.assert(
      fc.property(fc.uniqueArray(fc.tuple(node, node), { selector: String, maxLength: 14 }), fc.uniqueArray(node), (edges, toDb) => {
        const more: Record<string, string> = { 'storage/db.ts': '', 'app/tags.ts': "import '../core/n0.ts';" };
        for (let n = 0; n <= 6; n += 1) {
          more[`core/n${n}.ts`] = edges.filter(([from]) => from === n).map(([, to]) => `import './n${to}.ts';`).join('') + (toDb.includes(n) ? "export * from '../storage/db.ts';" : '');
        }
        let seen = new Set([0]);
        for (let i = 0; i < 7; i += 1) {
          seen = new Set([...seen, ...edges.filter(([from]) => seen.has(from)).map(([, to]) => to)]);
        }
        const chains = reachProblems(world(more)).map((c) => c.split(' > '));
        assert.deepEqual(chains.map((c) => c.at(-2)).sort(), toDb.filter((n) => seen.has(n)).map((n) => `core/n${n}.ts`).sort());
        for (const chain of chains) { // and each step of a chain is an import that is there
          assert.equal(chain[0], 'app/tags.ts');
          chain.slice(1).forEach((to, i) => {
            assert.ok(more[chain[i] ?? '']?.includes(`/${base(to)}'`), chain.join(' > '));
          });
        }
      }),
    );
  });

  const real = new Map(files.map((f) => [f, read(f)]));
  it('the real src/ keeps to it', () => {
    assert.deepEqual(reachProblems(real), []);
  });

  it('CANARY: the real src/ with app/faults.ts taking the class from storage/sqlite.ts again is refused', () => {
    const faults = read('app/faults.ts').replace(/^(import \{ StorageError, .*) from '.*';$/m, "$1 from '../storage/sqlite.ts';");
    assert.match(faults, /^import \{ StorageError, .* from '\.\.\/storage\/sqlite\.ts';$/m);
    assert.deepEqual(reachProblems(new Map(real).set('app/faults.ts', faults)), ['app/faults.ts > storage/sqlite.ts']);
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
