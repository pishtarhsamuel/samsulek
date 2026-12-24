// fomo.cmd as text, and every text that tells the owner what to type (docs/PHASE3_DESIGN.md s.24.27, P263 and part 4; step 3k-8b,
// test 11; written before fomo.cmd). Nothing is run: a .cmd runs on Windows only. Readings:
// - R716: the names in fomo.cmd equal the files in src/cli/ without terminal.ts and with the ones still to come (NOT_YET): that
//   list must be emptied in 3k-8c, and the test says so as soon as start.ts exists.
// - R717: a text "tells the owner to type fomo" when `fomo` stands before a program's name; comments and names of files do not.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { ALLOWED_EXEC_ARGV } from '../../../src/core/runtime-check.ts';

const ROOT = path.resolve(import.meta.dirname, '../../..');
/** 3k-8c adds src/cli/start.ts: empty this list then. */
const NOT_YET: readonly string[] = ['start'];

describe('fomo.cmd', () => {
  const text = readFileSync(path.join(ROOT, 'fomo.cmd'), 'latin1');
  const lines = text.split('\r\n');
  const names = (/^for %%C in \(([a-z -]+)\) do if "%~1"=="%%C" goto run$/m.exec(lines.join('\n'))?.[1] ?? '').split(' ');

  it('11: CRLF on every line, printable ASCII', () => {
    assert.equal(lines.at(-1), '');
    assert.ok(lines.length > 5 && lines.every((l) => /^[\x20-\x7e]*$/.test(l)));
  });

  it('11: the node line: exactly the flags the bot allows (P), the program of that name, the data folder, two more words', () => {
    const node = lines.filter((l) => /\bnode\b/i.test(l));
    assert.deepEqual(node, [`node ${ALLOWED_EXEC_ARGV.join(' ')} "%~dp0src\\cli\\%~1.ts" --data "%LOCALAPPDATA%\\fomo-bot\\data" %2 %3`]);
    const at = lines.indexOf(node[0] ?? '');
    assert.deepEqual([lines[at - 1], lines.slice(at + 1)], [':run', ['exit /b %ERRORLEVEL%', '']], 'its exit code is handed on');
  });

  it('11: the names are the programs in src/cli/ (P)', () => {
    const files = readdirSync(path.join(ROOT, 'src/cli')).map((f) => path.basename(f, '.ts')).filter((n) => n !== 'terminal');
    assert.deepEqual(files.filter((n) => NOT_YET.includes(n)), [], 'it is there now: empty NOT_YET');
    assert.deepEqual([...names].sort(), [...files, ...NOT_YET].sort());
    assert.equal(names.length, 5);
  });

  it('11: another word, or no LOCALAPPDATA: said, exit 2, before the node line', () => {
    const before = lines.slice(0, lines.indexOf(':run'));
    assert.deepEqual(before.filter((l) => l.trim() === 'exit /b 2').length, 2);
    assert.equal(before.at(-1), 'exit /b 2');
    assert.ok(before.includes('if "%LOCALAPPDATA%"=="" ('));
    const use = before.find((l) => l.startsWith('echo Use:')) ?? '';
    assert.ok(names.every((n) => new RegExp(`\\b${n}\\b`).test(use)), use);
    assert.equal(lines[0], '@echo off');
  });
});

describe('what the owner is told to type (P263)', () => {
  const files = [...readdirSync(path.join(ROOT, 'src/cli')).map((f) => `src/cli/${f}`), ...readdirSync(path.join(ROOT, 'src/telegram')).map((f) => `src/telegram/${f}`)];
  /** Every text in a source file: strings, and the fixed parts of templates. */
  const textsOf = (rel: string): string[] => {
    const found: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) {
        found.push(n.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(ts.createSourceFile(rel, readFileSync(path.join(ROOT, rel), 'utf8'), ts.ScriptTarget.Latest, true));
    return found;
  };
  const BARE = /(?<!\.\\)\bfomo (?:setup|start|pair|kill|reset-halt|and one of)\b/i;

  it('11: no text says `fomo` without .\\ in front (P); the eight of the Telegram texts say .\\fomo kill', () => {
    assert.ok(BARE.test('type fomo kill') && !BARE.test('type .\\fomo kill'));
    for (const rel of files) {
      assert.deepEqual(textsOf(rel).filter((t) => BARE.test(t)), [], rel);
    }
    const format = textsOf('src/telegram/format.ts').join('\n');
    assert.equal(format.split('ype .\\fomo kill at the PC.').length - 1, 8);
  });

  it('11: every text of the programs is printable ASCII, on one line', () => {
    for (const rel of files.filter((f) => f.startsWith('src/cli/'))) {
      const odd = textsOf(rel).filter((t) => !/^[\x20-\x7e]*$/.test(t));
      // what the terminal itself writes or reads: line ends and the backspace
      assert.deepEqual(odd.filter((t) => rel !== 'src/cli/terminal.ts' || !/^[\r\n\b\x7f ]+$/.test(t)), [], rel);
    }
  });
});
