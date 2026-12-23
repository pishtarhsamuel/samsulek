// The upgrade to migration 5 (docs/PHASE3_DESIGN.md s.24.19, step 3k-2): from versions 1 to 4 with a row in every table,
// after one checked copy, with every old row and object as it was, and the new table empty; stopped at any write by any
// fault, the file stays whole at version 4, the old build opens it and the next start finishes. The confirmations and the
// outbox of version 4 go on working beside the new table. Written before src/storage/schema-v5.ts. Reading:
// - R518: a process killed in the middle is not tried again here: the runner and its transactions are unchanged, and
//   schema-v4-upgrade.test.ts holds them; a fault at each write of migration 5 is.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { MIGRATIONS, migrate, migrateWith } from '../../../src/storage/migrations.ts';
import { openDb, type Db } from '../../../src/storage/sqlite.ts';
import { StorageError } from '../../../src/core/storage-error.ts';
import { queueReply, useConfirmation } from '../../../src/storage/repo-telegram.ts';
import { checkOwner } from '../../../src/telegram/auth.ts';
import { count, dump, fileDb, removeDir, storageError, tempDir } from './helpers.ts';
import { OLD_LISTS, OLD_NOW, dumpOf, hookedDb, oldFile, oldPart, sqliteFault, tablesOf, upgradeOptions, versionOf, type OldVersion } from './old-rows.ts';

const OLD: readonly OldVersion[] = [1, 2, 3, 4];
/** BEGIN, the table, its two indexes and four triggers, the version row, COMMIT. */
const WRITES = 10;
const copyName = (from: number, s = 0): string => `pre-migration-v${from}-v5-20261201T1200${String(s).padStart(2, '0')}Z.sqlite`;
const copiesIn = (dir: string): string[] => readdirSync(dir).filter((f) => f.startsWith('pre-migration')).sort();

function inDir(fn: (dir: string) => void): void {
  const dir = tempDir();
  try {
    fn(dir);
  } finally {
    removeDir(dir);
  }
}

function onFile<R>(file: string, fn: (db: Db) => R): R {
  const db = fileDb(file, false);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** At version 5, whole, the new table empty, and everything old exactly as it was. */
function checkUpgraded(db: Db, before: string): void {
  assert.deepEqual(db.all('SELECT version, name FROM schema_migrations ORDER BY version').map((r) => [r['version'], r['name']]), MIGRATIONS.map((m) => [BigInt(m.version), m.name]));
  assert.equal(versionOf(db), 5n);
  assert.equal(tablesOf(db).length, 29);
  assert.equal(count(db, 'owner_requests'), 0n);
  assert.deepEqual([...db.quickCheck(), ...db.foreignKeyCheck()], []);
  assert.equal(oldPart(before, dump(db)), before, 'every old row and object is as it was');
}

describe('the upgrade to version 5', () => {
  for (const from of OLD) {
    it(`from version ${from} with a row in every table: one copy of exactly that file, nothing old changed; a second start does nothing`, () =>
      inDir((dir) => {
        const file = oldFile(dir, from);
        const before = dumpOf(file);
        onFile(file, (db) => {
          assert.deepEqual(migrate(db, upgradeOptions(dir)), { from, to: 5, backup: path.join(dir, copyName(from)) });
          checkUpgraded(db, before);
          const after = dump(db);
          assert.deepEqual(migrate(db, upgradeOptions(dir, 5_000)), { from: 5, to: 5, backup: null });
          assert.equal(dump(db), after);
        });
        assert.deepEqual(copiesIn(dir), [copyName(from)]);
        const copy = openDb(path.join(dir, copyName(from)), { busyTimeoutMs: 100, create: false, readOnly: true, copy: true });
        try {
          assert.equal(versionOf(copy), BigInt(from));
          assert.equal(dump(copy), before);
        } finally {
          copy.close();
        }
      }));
  }

  it('the build of version 4 refuses the upgraded file and writes nothing', () =>
    inDir((dir) => {
      const file = oldFile(dir, 4);
      onFile(file, (db) => migrate(db, upgradeOptions(dir)));
      const upgraded = dumpOf(file);
      onFile(file, (db) => storageError(() => migrateWith(db, OLD_LISTS[4], upgradeOptions(dir, 1_000)), 'schema-newer'));
      assert.equal(dumpOf(file), upgraded);
      assert.deepEqual(copiesIn(dir), [copyName(4)], 'no copy more');
    }));

  it('a confirmation that was open at the upgrade still takes its reply and its tap', () =>
    inDir((dir) => {
      const file = oldFile(dir, 4);
      onFile(file, (db) => {
        migrate(db, upgradeOptions(dir));
        const nonce = String(db.get('SELECT nonce FROM confirmations WHERE closed_at IS NULL')?.['nonce']);
        db.transaction((tx) => queueReply(tx, OLD_NOW + 1_000, { code: 'rollback', text: 'Roll back?', confirmNonce: nonce }));
        const c = checkOwner({ kind: 'callback', updateId: 9, queryId: 'q-1', from: { id: 4_242n, isBot: false }, chatId: 4_242n, data: `c:${nonce}` }, 4_242n);
        assert.ok(c.ok && c.update.kind === 'tap');
        const tap = c.update;
        assert.deepEqual(db.transaction((tx) => useConfirmation(tx, OLD_NOW + 2_000, 4_242n, tap)), { kind: 'confirmed', action: { kind: 'rollback' } });
      });
    }));
});

describe('a fault at each write of migration 5', () => {
  /** SQLite's codes for a full disk, a failed write and a held lock, as the wrapper names them. */
  const FAULTS: readonly (readonly [number, string])[] = [[13, 'full'], [10, 'io'], [5, 'busy']];

  it('its writes are BEGIN, the table, two indexes, four triggers, the version row and COMMIT', () =>
    inDir((dir) => {
      const writes: string[] = [];
      const db = hookedDb(oldFile(dir, 4), (_n, what) => void writes.push(what));
      try {
        migrate(db, upgradeOptions(dir));
      } finally {
        db.close();
      }
      assert.equal(writes.length, WRITES);
      assert.deepEqual([writes[0], writes.at(-2), writes.at(-1)], ['BEGIN IMMEDIATE', 'the version row', 'COMMIT']);
      assert.deepEqual(writes.slice(1, -2).map((w) => w.split(' ').slice(0, 2).join(' ')).sort(), ['CREATE TABLE', 'CREATE TRIGGER', 'CREATE TRIGGER', 'CREATE TRIGGER', 'CREATE TRIGGER', 'CREATE UNIQUE', 'CREATE UNIQUE']);
    }));

  it('version 4 and its rows stay whole, nothing of migration 5 is there, the old build opens it, and the next start finishes', () => {
    for (let at = 1; at <= WRITES; at += 1) {
      for (const [code, name] of FAULTS) {
        inDir((dir) => {
          const what = `write ${at}, ${name}`;
          const file = oldFile(dir, 4);
          const before = dumpOf(file);
          const db = hookedDb(file, (n) => {
            if (n === at) {
              throw sqliteFault(code);
            }
          });
          try {
            assert.throws(() => migrate(db, upgradeOptions(dir)), (e: unknown) => e instanceof StorageError && e.code === name, what);
          } finally {
            db.close();
          }
          assert.equal(dumpOf(file), before, what);
          onFile(file, (again) => {
            assert.deepEqual(migrateWith(again, OLD_LISTS[4], upgradeOptions(dir, 1_000)), { from: 4, to: 4, backup: null }, what);
            assert.equal(migrate(again, upgradeOptions(dir, 2_000)).to, 5, what);
            checkUpgraded(again, before);
          });
        });
      }
    }
  });
});
