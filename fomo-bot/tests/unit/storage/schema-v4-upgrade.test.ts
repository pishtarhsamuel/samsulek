// The upgrade to migration 4 (docs/PHASE3_DESIGN.md s.22.2, "The upgrade"; step 3i-1): from versions 1, 2 and 3 with a
// row in every table, after one checked copy, with every old row and object as it was; killed at any write, it goes on
// from the last whole version; an unsound copy stops it; a newer or edited file is refused, by this code and by the old.
// A fault at each write is in tests/property/storage/schema-v4-upgrade.property.test.ts; the boot's side is in
// tests/unit/app/storage-boot.test.ts. Written before src/storage/schema-v4.ts.
// Since migration 5 (s.24.19) these run the list of the version 4 build (OLD_LISTS[4]); the upgrade to 5 has its own file.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrateWith, type MigrateOptions, type MigrateResult, type Migration } from '../../../src/storage/migrations.ts';
import { SCHEMA_V4 } from '../../../src/storage/schema-v4.ts';
import { openDb, type Db } from '../../../src/storage/sqlite.ts';
import { count, dump, fileDb, removeDir, storageError, tamper, tempDir } from './helpers.ts';
import { OLD_LISTS, OLD_NOW, dumpOf, hookedDb, oldFile, oldPart, tablesOf, upgradeOptions, versionOf, type OldVersion } from './old-rows.ts';

const NEW_TABLES = ['flow_baselines', 'flow_minutes', 'safety_verdicts'];
const OLD: readonly OldVersion[] = [1, 2, 3];
/** What the build of version 4 did at its start. */
const migrate = (db: Db, options: MigrateOptions): MigrateResult => migrateWith(db, OLD_LISTS[4], options);

const copiesIn = (dir: string): string[] => readdirSync(dir).filter((f) => f.startsWith('pre-migration')).sort();
/** The name of the copy an upgrade makes `s` seconds after the old file's time (2026-12-01 12:00:00 UTC). */
const copyName = (from: number, s = 0): string => `pre-migration-v${from}-v4-20261201T1200${String(s).padStart(2, '0')}Z.sqlite`;

async function inDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = tempDir();
  try {
    await fn(dir);
  } finally {
    removeDir(dir);
  }
}

function onFile<T>(file: string, fn: (db: Db) => T): T {
  const db = fileDb(file, false);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** The whole file at version 4: the version rows, the new tables empty, all healthy, and the old part untouched. */
function checkUpgraded(db: Db, before: string): void {
  assert.deepEqual(db.all('SELECT version, name FROM schema_migrations ORDER BY version').map((r) => [r['version'], r['name']]), OLD_LISTS[4].map((m) => [BigInt(m.version), m.name]));
  assert.equal(tablesOf(db).length, 28);
  for (const t of NEW_TABLES) {
    assert.equal(count(db, t), 0n, t);
  }
  assert.deepEqual([...db.quickCheck(), ...db.foreignKeyCheck()], []);
  assert.equal(oldPart(before, dump(db)), before, 'every old row and object is as it was');
}

describe('the upgrade to version 4', () => {
  for (const from of OLD) {
    it(`from version ${from} with a row in every table: one copy of exactly that file, then each missing migration in order; a second start does nothing`, () =>
      inDir((dir) => {
        const file = oldFile(dir, from);
        const before = dumpOf(file);
        onFile(file, (db) => {
          const r = migrate(db, upgradeOptions(dir));
          assert.deepEqual(r, { from, to: 4, backup: path.join(dir, copyName(from)) });
          checkUpgraded(db, before);
          const after = dump(db);
          assert.deepEqual(migrate(db, upgradeOptions(dir, 5_000)), { from: 4, to: 4, backup: null });
          assert.equal(dump(db), after);
        });
        assert.deepEqual(copiesIn(dir), [copyName(from)], 'one copy');
        const copy = openDb(path.join(dir, copyName(from)), { busyTimeoutMs: 100, create: false, readOnly: true, copy: true });
        try {
          assert.equal(versionOf(copy), BigInt(from));
          assert.equal(dump(copy), before);
          assert.deepEqual([...copy.quickCheck(), ...copy.foreignKeyCheck()], []);
        } finally {
          copy.close();
        }
      }));
  }

  it('the way back: the old build refuses a version 4 file and writes nothing; the copy, put back by hand, opens with it', () =>
    inDir((dir) => {
      const file = oldFile(dir, 3);
      const before = dumpOf(file);
      onFile(file, (db) => migrate(db, upgradeOptions(dir)));
      const upgraded = dumpOf(file);
      for (const old of OLD) {
        const e = onFile(file, (db) => storageError(() => migrateWith(db, OLD_LISTS[old], upgradeOptions(dir, 1_000)), 'schema-newer'));
        assert.match(e.detail, /version 4 but this code knows only/);
      }
      assert.equal(dumpOf(file), upgraded);
      assert.deepEqual(copiesIn(dir), [copyName(3)], 'no copy more');
      const back = path.join(dir, 'back.sqlite');
      copyFileSync(path.join(dir, copyName(3)), back);
      onFile(back, (db) => {
        assert.deepEqual(migrateWith(db, OLD_LISTS[3], upgradeOptions(dir, 2_000)), { from: 3, to: 3, backup: null });
        assert.equal(dump(db), before);
      });
    }));

  it('version 5 is refused (schema-newer), a changed migration 4 too (schema-edited), in the file or in the code: nothing is written, no copy is made', () =>
    inDir((dir) => {
      const file = oldFile(dir, 3);
      onFile(file, (db) => migrate(db, upgradeOptions(dir)));
      const made = copiesIn(dir);
      const refuse = (list: readonly Migration[], code: 'schema-newer' | 'schema-edited', on = file): void => {
        const before = dumpOf(on);
        onFile(on, (db) => storageError(() => migrateWith(db, list, upgradeOptions(dir, 1_000)), code));
        assert.equal(dumpOf(on), before);
        assert.deepEqual(copiesIn(dir), made);
      };
      const next: Migration = { version: 5, name: 'schema-v5', sql: 'CREATE TABLE later (x TEXT) STRICT;' };
      for (const v4 of [{ ...SCHEMA_V4, sql: `${SCHEMA_V4.sql}\n` }, { ...SCHEMA_V4, name: 'schema-v4b' }]) {
        refuse([...OLD_LISTS[3], v4], 'schema-edited');
        refuse([...OLD_LISTS[3], v4, next], 'schema-edited');
      }
      const newer = path.join(dir, 'newer.sqlite');
      onFile(file, (db) => db.vacuumInto(newer));
      tamper(newer, `INSERT INTO schema_migrations (version, name, sha256, applied_at, node_version, sqlite_version) VALUES (5, 'schema-v5', '${'ab'.repeat(32)}', ${OLD_NOW}, 'v26.13.0', '3.54.0')`);
      refuse(OLD_LISTS[4], 'schema-newer', newer);
      const edited = path.join(dir, 'edited.sqlite');
      onFile(file, (db) => db.vacuumInto(edited));
      tamper(edited, `DROP TRIGGER schema_migrations_no_update; UPDATE schema_migrations SET sha256 = '${'cd'.repeat(32)}' WHERE version = 4`);
      refuse(OLD_LISTS[4], 'schema-edited', edited);
    }));

  it('a copy that is not sound (no database, or a database at another version) stops it: no migration runs, the copy is kept as .unsound.sqlite; the next start makes a good one', () =>
    inDir((dir) => {
      const file = oldFile(dir, 3);
      const before = dumpOf(file);
      const otherDir = path.join(dir, 'other');
      mkdirSync(otherDir);
      const other = oldFile(otherDir, 3);
      onFile(other, (db) => migrate(db, upgradeOptions(otherDir)));
      // the wrapper's methods use private fields: every method but vacuumInto is called on the real handle
      const copyingWith = (db: Db, vacuumInto: (to: string) => void): Db =>
        new Proxy(db, {
          get: (target, k) => {
            const v = k === 'vacuumInto' ? vacuumInto : (Reflect.get(target, k, target) as unknown);
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        });
      const garbage = (to: string): void => writeFileSync(to, 'not a database');
      const ahead = (to: string): void => onFile(other, (db) => db.vacuumInto(to));
      const names: string[] = [];
      for (const [i, bad] of [garbage, ahead].entries()) {
        const e = onFile(file, (db) => storageError(() => migrate(copyingWith(db, bad), upgradeOptions(dir, i * 1_000)), 'corrupt'));
        assert.match(e.detail, /pre-migration copy is not sound/);
        names.push(copyName(3, i).replace('.sqlite', '.unsound.sqlite'));
        assert.deepEqual(copiesIn(dir), names, 'kept, but never under a name a restore would pick');
        assert.equal(dumpOf(file), before);
      }
      assert.equal(readFileSync(path.join(dir, names[0] as string), 'utf8'), 'not a database');
      onFile(file, (db) => {
        assert.equal(migrate(db, upgradeOptions(dir, 9_000)).backup, path.join(dir, copyName(3, 9)));
        checkUpgraded(db, before);
      });
    }));
});

// ---------------------------------------------------------------- killed in the middle

const url = (rel: string): string => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, rel)).href);
const FLAGS = ['--frozen-intrinsics', '--disallow-code-generation-from-strings', '--no-warnings', '--import', pathToFileURL(path.resolve(import.meta.dirname, '../../setup/no-secrets.ts')).href];

/** Another process runs the real upgrade on the file and is killed just before its `k`-th write (no clean-up of any kind). */
function killedAt(dir: string, file: string, k: number): Promise<string> {
  const script = path.join(dir, 'killed.mjs');
  writeFileSync(
    script,
    [
      `import { migrateWith } from ${url('../../../src/storage/migrations.ts')};`,
      `import { OLD_LISTS, hookedDb, upgradeOptions } from ${url('./old-rows.ts')};`,
      "import { writeSync } from 'node:fs';",
      `const db = hookedDb(${JSON.stringify(file)}, (n, what) => {`,
      `  if (n === ${k}) { writeSync(1, 'killed before ' + what); process.kill(process.pid, 'SIGKILL'); }`,
      '});',
      `migrateWith(db, OLD_LISTS[4], upgradeOptions(${JSON.stringify(dir)}));`,
      "writeSync(1, 'finished');",
    ].join('\n'),
  );
  return new Promise((resolve, reject) => {
    let output = '';
    const child = spawn(process.execPath, [...FLAGS, script], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (b: Buffer) => (output += b.toString('utf8')));
    child.stderr.on('data', (b: Buffer) => (output += b.toString('utf8')));
    child.on('error', reject);
    child.on('close', () => resolve(output));
  });
}

/** What each write of an upgrade from `from` is, in order, and the version the file is at before it. */
async function writesOf(from: OldVersion): Promise<{ readonly what: string; readonly at: number }[]> {
  const out: { what: string; at: number }[] = [];
  await inDir((dir) => {
    let at: number = from;
    const db = hookedDb(oldFile(dir, from), (_n, what) => {
      out.push({ what, at });
      at += what === 'COMMIT' ? 1 : 0;
    });
    try {
      assert.equal(migrate(db, upgradeOptions(dir)).to, 4);
    } finally {
      db.close();
    }
  });
  return out;
}

describe('killed in the middle of the upgrade', () => {
  it('the writes of migration 4 are its BEGIN, six statements, the version row and the COMMIT', async () => {
    assert.deepEqual((await writesOf(3)).map((w) => w.what), [
      'BEGIN IMMEDIATE', 'CREATE TABLE safety_verdicts', 'CREATE TRIGGER safety_verdicts_no_update', 'CREATE TABLE flow_minutes', 'CREATE TRIGGER flow_minutes_no_update',
      'CREATE TABLE flow_baselines', 'CREATE TRIGGER flow_baselines_no_update', 'the version row', 'COMMIT',
    ]);
  });

  for (const from of OLD) {
    it(`from version ${from}, before ${from === 3 ? 'each write' : 'each BEGIN and each COMMIT'}: the file is whole at the last finished version, the old build of it opens it, and the next start goes on from there with a copy of its own`, async () => {
      const writes = (await writesOf(from)).map((w, i) => ({ ...w, k: i + 1 })).filter((w) => from === 3 || /BEGIN|COMMIT/.test(w.what));
      assert.equal(writes.length, from === 3 ? 9 : 2 * (4 - from));
      await Promise.all(
        writes.map(({ what, at, k }) =>
          inDir(async (dir) => {
            const file = oldFile(dir, from);
            const before = dumpOf(file);
            assert.equal(await killedAt(dir, file, k), `killed before ${what}`);
            const left = dumpOf(file);
            onFile(file, (db) => {
              assert.equal(versionOf(db), BigInt(at), what);
              assert.ok(NEW_TABLES.every((t) => !tablesOf(db).includes(t)), 'nothing of migration 4');
              assert.equal(oldPart(before, left), before);
              assert.deepEqual(migrateWith(db, OLD_LISTS[at as OldVersion], upgradeOptions(dir, 1_000)), { from: at, to: at, backup: null });
              assert.deepEqual(migrate(db, upgradeOptions(dir, 2_000)), { from: at, to: 4, backup: path.join(dir, copyName(at, 2)) });
              checkUpgraded(db, left);
            });
            assert.deepEqual(copiesIn(dir), [copyName(from), copyName(at, 2)].sort());
          }),
        ),
      );
    });
  }
});
