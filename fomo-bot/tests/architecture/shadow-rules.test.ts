// Architecture rule A17 of step 3h-6 (PHASE3_DESIGN s.21.9, s.21.19, C115, P138), on the compiler's parse tree:
// - app/engine.ts imports storage, the authority and the run files for the paper engine. startReadOnlyShadow, in the same file,
//   must reach none of them, so everything its body names from outside itself is on a list (SHADOW_MAY). A name that is not on it is
//   refused, whatever it is: a new import, a helper of the file, a global with a way out.
// - createDataPlane is called in app/engine.ts only, once by the engine and once by the shadow: one plane, one budget (P138).
// - startReadOnlyShadow is named in app/engine.ts and cli/ only.
// A tripwire, like the other rules: review is the guard against a name hidden in a computed key.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SRC = path.resolve(import.meta.dirname, '../../src');
const ENGINE = 'app/engine.ts';
const SHADOW = 'startReadOnlyShadow';

/** All the shadow may name that is not its own: the makers of a run that only reads, two constants, and plain JavaScript. */
const SHADOW_MAY: ReadonlySet<string> = new Set([
  ...['createDataPlane', 'createTimeGuard', 'createSlotFeed', 'createEntryLatch', 'bootTagger', 'unitInterval', 'curvePda', 'canonicalPoolPda', 'WSOL'],
  ...['isDataParts', 'SHADOW'], // of app/engine.ts
  ...['Object', 'Number', 'Map', 'Set', 'Promise', 'TypeError', 'undefined'],
]);

const parse = (text: string): ts.SourceFile => ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
const functionOf = (file: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined =>
  file.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);

/** Every identifier used as a value under `node`: not a type, a property's name, a key or a label. */
function valuesIn(node: ts.Node): readonly ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n)) {
      return;
    }
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      const isName =
        (ts.isPropertyAccessExpression(p) && p.name === n) ||
        (ts.isPropertyAssignment(p) && p.name === n) ||
        (ts.isBindingElement(p) && p.propertyName === n) ||
        (ts.isMethodDeclaration(p) && p.name === n);
      if (!isName) {
        out.push(n);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

/** The names a function declares anywhere inside it: parameters, constants, inner functions. */
function declaredIn(node: ts.Node): ReadonlySet<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node): void => {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n) || ts.isFunctionDeclaration(n)) && n.name !== undefined && ts.isIdentifier(n.name)) {
      out.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

/** What the shadow's body names beyond the list; an answer that says so when there is no such function. */
export function shadowProblems(text: string): readonly string[] {
  const f = functionOf(parse(text), SHADOW);
  if (f?.body === undefined) {
    return [`no function ${SHADOW}`];
  }
  const own = declaredIn(f);
  const bad = new Set<string>();
  for (const id of [...f.parameters.flatMap((p) => valuesIn(p)), ...valuesIn(f.body)]) {
    if (id.text !== SHADOW && !own.has(id.text) && !SHADOW_MAY.has(id.text)) {
      bad.add(id.text);
    }
  }
  for (const name of own) {
    if (SHADOW_MAY.has(name)) {
      bad.add(`${name} (declared again inside)`);
    }
  }
  const dynamic = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      bad.add('import()');
    }
    ts.forEachChild(n, dynamic);
  };
  dynamic(f.body);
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
    ] as const) {
      assert.deepEqual(shadowProblems(body(line)), [name], line);
    }
    assert.deepEqual(shadowProblems('export const x = 1;'), [`no function ${SHADOW}`]);
  });

  it('allowed: the list, its own names, properties of any name, and types', () => {
    assert.deepEqual(shadowProblems(body('const plane = createDataPlane({ bootStorage: 1, timers } as never); plane.bootStorage; const t: BootOptions | null = null; void t;')), []);
  });

  it('the real one keeps to its list, and names each maker on it', () => {
    const text = read(ENGINE);
    assert.deepEqual(shadowProblems(text), []);
    const used = new Set(valuesIn(functionOf(parse(text), SHADOW)?.body as ts.Node).map((id) => id.text));
    assert.deepEqual([...SHADOW_MAY].filter((n) => !used.has(n)), [], 'nothing on the list that it does not need');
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
