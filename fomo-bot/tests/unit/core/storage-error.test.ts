// The error of storage/ in a file of its own (PHASE3_DESIGN s.21.23, C125), so that app/faults.ts can know the class without loading
// the database: core/storage-error.ts holds it unchanged and imports nothing; storage/sqlite.ts hands the same class on.
// Reading R414: "imports nothing" holds for types as well.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import fc from 'fast-check';
import ts from 'typescript';
import { StorageError, cleanDetail, type StorageErrorCode } from '../../../src/core/storage-error.ts';
import * as sqlite from '../../../src/storage/sqlite.ts';
import { storageError } from '../storage/helpers.ts';

describe('core/storage-error.ts (C125)', () => {
  it('the class of both files is the same one, and instanceof holds both ways', () => {
    assert.equal(sqlite.StorageError, StorageError);
    const code: StorageErrorCode = 'busy' satisfies sqlite.StorageErrorCode;
    const back: sqlite.StorageErrorCode = code;
    assert.ok(new StorageError(code, 'x') instanceof sqlite.StorageError);
    assert.ok(new sqlite.StorageError(back, 'x') instanceof StorageError);
    assert.ok(storageError(() => sqlite.openDb('', {} as never), 'bad-option') instanceof StorageError, 'one that storage/sqlite.ts throws itself');
  });

  it('name, code, detail, message and SQLite\'s own code are as before', () => {
    const e = new StorageError('constraint', 'UNIQUE constraint failed', 2067);
    assert.equal(e instanceof Error, true);
    assert.deepEqual([e.name, e.code, e.detail, e.message, e.sqliteCode], ['StorageError', 'constraint', 'UNIQUE constraint failed', 'storage constraint: UNIQUE constraint failed', 2067]);
    assert.equal(new StorageError('io', 'x').sqliteCode, null);
  });

  it('the text is cleaned and cut as before: printable ASCII, 200 characters at most', () => {
    for (const [text, clean] of [
      ['', ''],
      [' ~', ' ~'],
      ['a\nb\tc\rd\u0000e\u007ff\u001b[0m', 'a b c?d?e?f?[0m'],
      ['\u00e9 \u{1f600} \ud800', '? ? ?'], // one mark for a character of two halves
      ['x'.repeat(200), 'x'.repeat(200)],
      ['x'.repeat(201), `${'x'.repeat(197)}...`],
      ['\n'.repeat(5000), `${' '.repeat(197)}...`],
    ] as const) {
      assert.equal(cleanDetail(text), clean, JSON.stringify(text.slice(0, 20)));
      const e = new StorageError('other', text);
      assert.deepEqual([e.detail, e.message], [clean, `storage other: ${clean}`]);
    }
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 300, size: 'max' }), (text) => {
        const all = [...text].map((c) => (/^[ -~]$/.test(c) ? c : /^[\n\t]$/.test(c) ? ' ' : '?')).join('');
        assert.equal(cleanDetail(text), all.length <= 200 ? all : `${all.slice(0, 197)}...`);
      }),
    );
  });

  it('it imports nothing, types included (R414)', () => {
    const named = (text: string): readonly string[] => ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName);
    assert.deepEqual(named("import type { A } from './a.ts';\nexport * from './b.ts';\nvoid import('./c.ts');\nrequire('./d.ts');\nimport 'node:fs';"), ['./a.ts', './b.ts', './c.ts', './d.ts', 'node:fs']); // canary
    assert.deepEqual(named(readFileSync(path.resolve(import.meta.dirname, '../../../src/core/storage-error.ts'), 'utf8')), []);
  });
});
