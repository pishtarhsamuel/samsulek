// A fault at each write of the upgrade to migration 4 (docs/PHASE3_DESIGN.md s.22.2 and s.22.11, step 3i-1): whatever
// SQLite answers at whichever write, the file stays whole at the last finished version, every old row and object as it
// was, nothing of the failed migration in it, and the same handle or a new start finishes the upgrade. Every write of
// migration 4 with every kind of fault, then random files, starting versions, writes and full disks. Real files, so
// fewer runs than the pure properties. Written before src/storage/schema-v4.ts. Since migration 5 it runs the list of the
// version 4 build (OLD_LISTS[4]).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { U64_MAX } from '../../../src/core/units.ts';
import { migrateWith } from '../../../src/storage/migrations.ts';
import { StorageError, type Db, type Tx } from '../../../src/storage/sqlite.ts';
import { dump, fileDb, removeDir, tempDir } from '../../unit/storage/helpers.ts';
import { OLD_LISTS, OLD_NOW, dumpOf, hookedDb, oldFile, oldPart, sqliteFault, tablesOf, upgradeOptions, versionOf, type OldVersion } from '../../unit/storage/old-rows.ts';

/** SQLite's codes for a full disk, a failed write, a held lock, no memory and a damaged page, as the wrapper names them. */
const FAULTS: readonly (readonly [number, string])[] = [[13, 'full'], [10, 'io'], [5, 'busy'], [7, 'other'], [11, 'corrupt']];
const NEW_TABLES = ['safety_verdicts', 'flow_minutes', 'flow_baselines'];

interface Case {
  readonly from: OldVersion;
  readonly more?: (tx: Tx) => void;
  /** The write that fails (from 1) and its fault, or how many pages more the disk takes. */
  readonly fault: { readonly at: number; readonly code: number; readonly name: string } | { readonly pages: number };
}

/** Runs one upgrade with its fault and checks what is left; true when the fault struck. */
function upgradeWithFault(c: Case): boolean {
  const dir = tempDir();
  try {
    const file = oldFile(dir, c.from, c.more);
    const before = dumpOf(file);
    let whole: number = c.from;
    let commits = 0;
    const db: Db = hookedDb(
      file,
      (n, what) => {
        whole = c.from + commits; // the version if this write fails
        if ('at' in c.fault && n === c.fault.at) {
          throw sqliteFault(c.fault.code);
        }
        commits += what === 'COMMIT' ? 1 : 0;
      },
      'pages' in c.fault ? c.fault.pages : null,
    );
    let error: unknown = null;
    try {
      migrateWith(db, OLD_LISTS[4], upgradeOptions(dir));
    } catch (e) {
      error = e;
    } finally {
      db.close();
    }
    if (error === null) {
      const done = fileDb(file, false);
      try {
        assert.equal(versionOf(done), 4n);
        assert.equal(oldPart(before, dump(done)), before);
      } finally {
        done.close();
      }
      return false;
    }
    assert.ok(error instanceof StorageError, String(error));
    // on a full disk SQLite may end the transaction itself, inside the script: the wrapper calls that poisoned (as built in 6b)
    assert.ok(('at' in c.fault ? [c.fault.name] : ['full', 'poisoned']).includes(error.code), `${error.code}: ${error.detail}`);
    const left = dumpOf(file);
    assert.equal(oldPart(before, left), before, 'the old rows and objects are as they were');
    const again = fileDb(file, false);
    try {
      assert.equal(versionOf(again), BigInt(whole));
      assert.deepEqual(tablesOf(again).filter((t) => NEW_TABLES.includes(t)), [], 'nothing of migration 4');
      assert.deepEqual([...again.quickCheck(), ...again.foreignKeyCheck()], []);
      assert.deepEqual(migrateWith(again, OLD_LISTS[whole as OldVersion], upgradeOptions(dir, 1_000)), { from: whole, to: whole, backup: null }, 'the old build opens it');
      assert.equal(migrateWith(again, OLD_LISTS[4], upgradeOptions(dir, 2_000)).from, whole);
      assert.equal(versionOf(again), 4n);
      assert.equal(oldPart(left, dump(again)), left);
    } finally {
      again.close();
    }
    return true;
  } finally {
    removeDir(dir);
  }
}

describe('a fault at each write of the upgrade to version 4', () => {
  it('every write of migration 4 (BEGIN, each of its six statements, the version row, COMMIT) with every kind of fault: version 3 and its rows stay whole', () => {
    for (let at = 1; at <= 9; at += 1) {
      for (const [code, name] of FAULTS) {
        assert.ok(upgradeWithFault({ from: 3, fault: { at, code, name } }), `write ${at}, ${name}`);
      }
    }
    assert.ok(!upgradeWithFault({ from: 3, fault: { at: 10, code: 13, name: 'full' } }), 'there is no tenth write');
  });

  it('a disk that is really full, at each page the migration needs, until it fits', () => {
    const struck = Array.from({ length: 12 }, (_v, pages) => upgradeWithFault({ from: 3, fault: { pages } }));
    assert.equal(struck[0], true);
    assert.equal(struck.at(-1), false);
    assert.deepEqual(struck, [...struck].sort().reverse(), 'once it fits, it fits');
  });

  it('any old file from version 1, 2 or 3, any write, any fault or a full disk: the last finished version stays whole and the next start finishes', () => {
    const amount = fc.bigInt({ min: 0n, max: U64_MAX }).map((v) => v.toString());
    const more = fc.array(fc.tuple(amount, fc.option(amount)), { maxLength: 60 }).map((rows) => (tx: Tx): void => {
      rows.forEach(([equity, stop], i) => {
        tx.run("INSERT INTO equity_snapshots (mode, at, equity, stop_equity) VALUES ('live', ?, ?, ?)", BigInt(OLD_NOW + i), equity, stop);
      });
    });
    const from = fc.constantFrom<OldVersion>(1, 2, 3);
    const fault = fc.oneof(
      { weight: 4, arbitrary: fc.tuple(fc.integer({ min: 1, max: 9 }), fc.integer({ min: 0, max: 40 }), fc.constantFrom(...FAULTS)).map(([a, b, [code, name]]) => ({ at: a + b, code, name })) },
      { weight: 1, arbitrary: fc.integer({ min: 0, max: 40 }).map((pages) => ({ pages })) },
    );
    const seen = { struck: 0, passed: 0 };
    fc.assert(
      fc.property(from, more, fault, (v, rows, f) => {
        seen[upgradeWithFault({ from: v, more: rows, fault: f }) ? 'struck' : 'passed'] += 1;
      }),
      { numRuns: 120 },
    );
    assert.ok(seen.struck >= 30 && seen.passed >= 5, JSON.stringify(seen));
  });
});
