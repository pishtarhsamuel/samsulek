// Step 3g-1 (PHASE3_DESIGN s.20.1, s.20.19): 3g adds the flow decoders to src/venues/events.ts beside 3f's two
// sell-probe decoders, and 3f's code must not move by one byte: the probe's TradeEvent and SellEvent readings
// (VERIFIED_FACTS s.18, U38) are judged by 3f's tests and its planted bugs, and a shared helper "tidied" for the
// flow decoders would change what the probe accepts. This file parses src/venues/events.ts with the TypeScript
// parser and compares the exact source text of each of 3f's top-level declarations with the text at HEAD ac158dd
// (written out below). It passes today and must keep passing after 3g.
//
// Reading:
// - R10 the pin covers decodeCurveTradeEvent, decodeSwapSellEvent and EVENT_RULES, plus every in-file declaration
//   they use (TRADE_EVENT, SELL_EVENT, FIELDS, IX_NAME, CASHBACK, VIRTUAL_QUOTE, open, refuse, Refusal) and the types
//   they return (CurveSellEvent, SwapSellEvent, EventParse). The text compared is the declaration's own text (the
//   parser's getText(): leading comments and blank lines are not part of it, so a comment above a declaration may
//   change; one inside it may not). Order and position in the file are free; 3g may add declarations anywhere. The
//   helpers from ./bytes.ts are pinned by name only (imported under their own names, no alias): bytes.ts has its own
//   tests. A new export named like one of these is a compile error, so the pinned declaration is the exported one.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = path.join(ROOT, 'src', 'venues', 'events.ts');

/** Each pinned declaration's text at HEAD ac158dd, one array entry per line (LF). */
const PINNED: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["EVENT_RULES", [
    "export const EVENT_RULES = Object.freeze({",
    "  tradeEvent: 'bddb7fd34ee661ee',",
    "  sellEvent: '3e2f370aa503dc2a',",
    "  /** The longest `ix_name` the TradeEvent decoder walks past (live: 4, \"sell\"). */",
    "  maxStringBytes: 64,",
    "});",
  ]],
  ["TRADE_EVENT", [
    "const TRADE_EVENT = discriminatorOf(EVENT_RULES.tradeEvent);",
  ]],
  ["SELL_EVENT", [
    "const SELL_EVENT = discriminatorOf(EVENT_RULES.sellEvent);",
  ]],
  ["FIELDS", [
    "const FIELDS = 8;",
  ]],
  ["CurveSellEvent", [
    "export interface CurveSellEvent {",
    "  readonly mint: Address;",
    "  readonly user: Address;",
    "  readonly isBuy: boolean;",
    "  readonly tokenAmount: TokenUnits;",
    "  readonly solAmount: Lamports;",
    "  readonly virtualSolAfter: Lamports;",
    "  readonly virtualTokenAfter: TokenUnits;",
    "  /** sol_amount - fee - creator_fee - cashback: what reaches the seller's wallet (U38; the event has no such field). */",
    "  readonly netOut: Lamports;",
    "  /** The payload's length, discriminator included. */",
    "  readonly bytes: number;",
    "}",
  ]],
  ["SwapSellEvent", [
    "export interface SwapSellEvent {",
    "  readonly pool: Address;",
    "  readonly user: Address;",
    "  readonly baseAmountIn: TokenUnits;",
    "  readonly userQuoteOut: Lamports;",
    "  readonly poolBaseBefore: TokenUnits;",
    "  readonly poolQuoteBefore: Lamports;",
    "  /** The pool's own virtual_quote_reserves in the simulation: a signed i128. */",
    "  readonly virtualQuote: bigint;",
    "  /** The payload's length, discriminator included. */",
    "  readonly bytes: number;",
    "}",
  ]],
  ["EventParse", [
    "export type EventParse<T> =",
    "  | { readonly ok: true; readonly event: T }",
    "  | { readonly ok: false; readonly why: 'discriminator' | 'short' | 'malformed' };",
  ]],
  ["Refusal", [
    "type Refusal = Extract<EventParse<never>, { ok: false }>;",
  ]],
  ["refuse", [
    "const refuse = (why: Refusal['why']): Refusal => Object.freeze({ ok: false, why });",
  ]],
  ["open", [
    "function open(payload: unknown, disc: Uint8Array): Uint8Array | Refusal {",
    "  const d = accountBytes(payload);",
    "  if (d === null) {",
    "    return refuse('malformed');",
    "  }",
    "  if (d.length < disc.length) {",
    "    return refuse('short');",
    "  }",
    "  return startsWith(d, disc) ? d : refuse('discriminator');",
    "}",
  ]],
  ["IX_NAME", [
    "const IX_NAME = 250;",
  ]],
  ["CASHBACK", [
    "const CASHBACK = 263;",
  ]],
  ["decodeCurveTradeEvent", [
    "export function decodeCurveTradeEvent(payload: Uint8Array): EventParse<CurveSellEvent> {",
    "  const d = open(payload, TRADE_EVENT);",
    "  if (!(d instanceof Uint8Array)) {",
    "    return d;",
    "  }",
    "  if (d.length < FIELDS + IX_NAME + 4) {",
    "    return refuse('short');",
    "  }",
    "  const n = u32(d, FIELDS + IX_NAME);",
    "  if (n > EVENT_RULES.maxStringBytes) {",
    "    return refuse('malformed');",
    "  }",
    "  if (d.length < FIELDS + CASHBACK + n + 8) {",
    "    return refuse('short');",
    "  }",
    "  const isBuy = bool(d, FIELDS + 48);",
    "  if (isBuy === null) {",
    "    return refuse('malformed');",
    "  }",
    "  const solAmount = u64(d, FIELDS + 32);",
    "  const netOut = solAmount - u64(d, FIELDS + 161) - u64(d, FIELDS + 209) - u64(d, FIELDS + CASHBACK + n);",
    "  if (netOut < 0n) {",
    "    return refuse('malformed');",
    "  }",
    "  const event: CurveSellEvent = Object.freeze({",
    "    mint: key(d, FIELDS),",
    "    user: key(d, FIELDS + 49),",
    "    isBuy,",
    "    tokenAmount: u64(d, FIELDS + 40) as TokenUnits,",
    "    solAmount: solAmount as Lamports,",
    "    virtualSolAfter: u64(d, FIELDS + 89) as Lamports,",
    "    virtualTokenAfter: u64(d, FIELDS + 97) as TokenUnits,",
    "    netOut: netOut as Lamports,",
    "    bytes: d.length,",
    "  });",
    "  return Object.freeze({ ok: true, event });",
    "}",
  ]],
  ["VIRTUAL_QUOTE", [
    "const VIRTUAL_QUOTE = 384;",
  ]],
  ["decodeSwapSellEvent", [
    "export function decodeSwapSellEvent(payload: Uint8Array): EventParse<SwapSellEvent> {",
    "  const d = open(payload, SELL_EVENT);",
    "  if (!(d instanceof Uint8Array)) {",
    "    return d;",
    "  }",
    "  if (d.length < FIELDS + VIRTUAL_QUOTE + 16) {",
    "    return refuse('short');",
    "  }",
    "  const event: SwapSellEvent = Object.freeze({",
    "    pool: key(d, FIELDS + 112),",
    "    user: key(d, FIELDS + 144),",
    "    baseAmountIn: u64(d, FIELDS + 8) as TokenUnits,",
    "    userQuoteOut: u64(d, FIELDS + 104) as Lamports,",
    "    poolBaseBefore: u64(d, FIELDS + 40) as TokenUnits,",
    "    poolQuoteBefore: u64(d, FIELDS + 48) as Lamports,",
    "    virtualQuote: i128(d, FIELDS + VIRTUAL_QUOTE),",
    "    bytes: d.length,",
    "  });",
    "  return Object.freeze({ ok: true, event });",
    "}",
  ]],
];

/** The bytes.ts helpers 3f's declarations call, each imported under its own name. */
const BYTES_HELPERS = ['accountBytes', 'bool', 'discriminatorOf', 'i128', 'key', 'startsWith', 'u32', 'u64'] as const;

interface Parsed {
  /** Every top-level declaration's name with its text (a name may repeat: overloads, declaration merging). */
  readonly decls: ReadonlyArray<readonly [string, string]>;
  /** For each named import from ./bytes.ts: [imported name, local name]. */
  readonly bytesImports: ReadonlyArray<readonly [string, string]>;
  /** Every local name bound by an import, any module. */
  readonly importedLocals: readonly string[];
}

function parse(text: string): Parsed {
  const sf = ts.createSourceFile('events.ts', text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const decls: Array<readonly [string, string]> = [];
  const bytesImports: Array<readonly [string, string]> = [];
  const importedLocals: string[] = [];
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const spec = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : '';
      const clause = st.importClause;
      if (clause?.name !== undefined) {
        importedLocals.push(clause.name.text);
      }
      const nb = clause?.namedBindings;
      if (nb !== undefined && ts.isNamespaceImport(nb)) {
        importedLocals.push(nb.name.text);
      }
      if (nb !== undefined && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          importedLocals.push(el.name.text);
          if (spec === './bytes.ts') {
            bytesImports.push([(el.propertyName ?? el.name).text, el.name.text]);
          }
        }
      }
      continue;
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          decls.push([d.name.text, st.getText(sf)]);
        }
      }
      continue;
    }
    if (
      (ts.isFunctionDeclaration(st) ||
        ts.isInterfaceDeclaration(st) ||
        ts.isTypeAliasDeclaration(st) ||
        ts.isClassDeclaration(st) ||
        ts.isEnumDeclaration(st)) &&
      st.name !== undefined
    ) {
      decls.push([st.name.text, st.getText(sf)]);
    }
  }
  return { decls, bytesImports, importedLocals };
}

const SOURCE = readFileSync(FILE, 'utf8');
const PARSED = parse(SOURCE);

describe("3f's sell-probe decoders are byte-identical to HEAD ac158dd (step 3g-1, PHASE3_DESIGN s.20.1; R10)", () => {
  it('the pinned list is the one this file means: 15 distinct declarations, the three named in s.20.19 among them', () => {
    const names = PINNED.map(([n]) => n);
    assert.equal(new Set(names).size, names.length);
    assert.equal(names.length, 15);
    for (const n of ['decodeCurveTradeEvent', 'decodeSwapSellEvent', 'EVENT_RULES']) {
      assert.ok(names.includes(n), n);
    }
  });

  for (const [name, lines] of PINNED) {
    it(`${name}: declared once at the top level, its text exactly as at HEAD`, () => {
      const found = PARSED.decls.filter(([n]) => n === name);
      assert.equal(found.length, 1, `${name} must be declared exactly once at the top level of src/venues/events.ts`);
      assert.equal(found[0]?.[1], lines.join('\n'), `${name} changed: 3f's sell-probe code is pinned (R10)`);
      assert.ok(!PARSED.importedLocals.includes(name), `${name} must not also be an imported name`);
    });
  }

  it("the bytes.ts helpers 3f's code calls are imported under their own names (no alias, no stand-in)", () => {
    for (const h of BYTES_HELPERS) {
      const imp = PARSED.bytesImports.filter(([, local]) => local === h);
      assert.deepEqual(imp, [[h, h]], `${h} must be imported from ./bytes.ts as itself`);
      assert.ok(!PARSED.decls.some(([n]) => n === h), `${h} must not be redeclared in events.ts`);
    }
  });

  it('the parser view is sound: a changed byte, a renamed helper or a second declaration is caught (canaries)', () => {
    const curve = PINNED.find(([n]) => n === 'decodeCurveTradeEvent');
    assert.ok(curve !== undefined);
    const pinned = curve[1].join('\n');
    // the real file, as parsed, holds the pinned text
    assert.equal(PARSED.decls.find(([n]) => n === 'decodeCurveTradeEvent')?.[1], pinned);
    // one offset changed
    const shifted = parse(SOURCE.replace('user: key(d, FIELDS + 49),', 'user: key(d, FIELDS + 48),'));
    assert.notEqual(shifted.decls.find(([n]) => n === 'decodeCurveTradeEvent')?.[1], pinned);
    // the shared bound loosened for the flow decoders
    const loosened = parse(SOURCE.replace('maxStringBytes: 64,', 'maxStringBytes: 128,'));
    assert.notEqual(
      loosened.decls.find(([n]) => n === 'EVENT_RULES')?.[1],
      PINNED.find(([n]) => n === 'EVENT_RULES')?.[1].join('\n'),
    );
    // a comment above a declaration is free; whitespace inside it is not
    const commented = parse(SOURCE.replace('const FIELDS = 8;', '// note\nconst FIELDS = 8;'));
    assert.equal(commented.decls.find(([n]) => n === 'FIELDS')?.[1], 'const FIELDS = 8;');
    const spaced = parse(SOURCE.replace('const FIELDS = 8;', 'const FIELDS  = 8;'));
    assert.notEqual(spaced.decls.find(([n]) => n === 'FIELDS')?.[1], 'const FIELDS = 8;');
    // an aliased helper
    const aliased = parse(SOURCE.replace('import { accountBytes,', 'import { accountBytes as accountBytes2, accountBytes3 as accountBytes,'));
    assert.notDeepEqual(aliased.bytesImports.filter(([, l]) => l === 'accountBytes'), [['accountBytes', 'accountBytes']]);
    // a second top-level declaration of the same name (an overload) counts twice
    const twice = parse(`${SOURCE}\nexport function decodeSwapSellEvent(payload: string): never;\n`);
    assert.equal(twice.decls.filter(([n]) => n === 'decodeSwapSellEvent').length, 2);
  });
});
