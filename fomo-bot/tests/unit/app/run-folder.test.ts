// The run folder's starts, the free space and the KILL file as the programs use them (docs/PHASE3_DESIGN.md s.24.27, P267, P272
// and part 3; step 3k-8a, tests 3 to 5; written before those functions of src/app/run-files.ts). Temp folders only. Readings:
// - R697: "a read-only folder" is shown twice: by its mode where the user is bound by modes (not root, not Windows), and by a
//   folder where the temporary file goes, which stops everybody.
// - R698: which 20 starts are kept is free; the new one is among them, and the file is readable again the next time.
// - R699: `freeBytes(dir)` has no second argument, so the fake answer is put into node:fs itself for the length of the test.
// - R700: a file that a delete cannot remove (a folder named KILL) is `failed` and stays.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import nodeFs, { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { KILL_FILE, STARTS_FILE, START_RULES, askKill, clearKillFile, countStart, createKillSentinel, freeBytes, lookKill } from '../../../src/app/run-files.ts';
import { removeDir, tempDir } from '../storage/helpers.ts';
import { T } from './world.ts';

const HALF_HOUR = 1_800_000;
const POSIX = process.platform !== 'win32';
const ROOT = process.getuid?.() === 0;

function withDir(fn: (dir: string) => void): void {
  const dir = tempDir('fomo-run-');
  try {
    fn(dir);
  } finally {
    chmodSync(dir, 0o700);
    removeDir(dir);
  }
}

describe('app/run-files.ts: countStart (P267)', () => {
  const put = (dir: string, v: unknown): void => {
    writeFileSync(path.join(dir, STARTS_FILE), typeof v === 'string' ? v : JSON.stringify(v));
  };
  const stored = (dir: string): number[] => JSON.parse(readFileSync(path.join(dir, STARTS_FILE), 'utf8')) as number[];
  const after = (list: unknown, now = T): number | null => {
    let n: number | null = null;
    withDir((dir) => {
      put(dir, list);
      n = countStart(dir, now);
    });
    return n;
  };

  it('3: none, then the others: this start is not in the number (P), and is in the file', () => {
    assert.deepEqual([STARTS_FILE, { ...START_RULES }], ['starts.json', { windowMs: HALF_HOUR, keep: 20 }]);
    withDir((dir) => {
      assert.equal(countStart(dir, T), 0);
      assert.deepEqual(stored(dir), [T]);
      assert.equal(countStart(dir, T + 1_000), 1);
      assert.equal(countStart(dir, T + 2_000), 2);
      assert.equal(countStart(dir, T + 3_000), 3);
      assert.equal(countStart(dir, T + 3_000), 4, 'one at the very same time is another start');
      assert.deepEqual(readdirSync(dir), [STARTS_FILE], 'no temporary file is left');
    });
  });

  it('3: at 1,800,000 ms it counts, one more does not (P); by nearness: 10 minutes ahead counts, a day ahead does not (P)', () => {
    assert.equal(after([T - HALF_HOUR]), 1);
    assert.equal(after([T - HALF_HOUR - 1]), 0);
    assert.equal(after([T + 600_000]), 1);
    assert.equal(after([T + HALF_HOUR]), 1);
    assert.equal(after([T + HALF_HOUR + 1]), 0);
    assert.equal(after([T + 86_400_000]), 0);
    assert.equal(after([T + 86_400_000, T - 1, T - 86_400_000, T + 5]), 2);
    assert.equal(after([]), 0);
  });

  it('3: 20 are read and 20 are kept, this one among them; 21 are malformed', () => {
    const list = (n: number): number[] => Array.from({ length: n }, (_v, i) => T - (n - i) * 1_000);
    withDir((dir) => {
      put(dir, list(20));
      assert.equal(countStart(dir, T), 20);
      assert.equal(stored(dir).length, 20);
      assert.ok(stored(dir).includes(T));
      assert.equal(countStart(dir, T + 1), 20, 'and readable the next time');
    });
    assert.equal(after(list(21)), null);
  });

  it('3: malformed: null, and replaced by this start alone, so that the next can count again', () => {
    for (const bad of ['', 'not json', '[1,', '{}', 'null', '5', '["1700000000000"]', '[1.5]', '[-1]', '[null]', '[[1]]', '[1e999]', `[${T},"x"]`]) {
      withDir((dir) => {
        put(dir, bad);
        assert.equal(countStart(dir, T), null, bad);
        assert.deepEqual(stored(dir), [T], bad);
        assert.equal(countStart(dir, T + 1), 1, bad);
      });
    }
  });

  it('3: a folder in its place, nowhere to write, no folder, or no usable time: null, never a throw', () => {
    withDir((dir) => {
      mkdirSync(path.join(dir, STARTS_FILE));
      assert.equal(countStart(dir, T), null);
    });
    withDir((dir) => {
      put(dir, [T - 1]);
      mkdirSync(path.join(dir, `${STARTS_FILE}.tmp`));
      assert.equal(countStart(dir, T), null, 'not written is not counted (R697)');
      assert.deepEqual(stored(dir), [T - 1]);
      assert.equal(countStart(path.join(dir, 'nowhere'), T), null);
    });
    withDir((dir) => {
      put(dir, [T - 1]);
      for (const now of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1]) {
        assert.equal(countStart(dir, now), null, String(now));
      }
      assert.deepEqual(stored(dir), [T - 1], 'a time that is none is not stored');
    });
  });

  it('3: a read-only folder: null', { skip: !POSIX || ROOT }, () => {
    withDir((dir) => {
      chmodSync(dir, 0o500);
      assert.equal(countStart(dir, T), null);
    });
  });
});

describe('app/run-files.ts: freeBytes (P255)', () => {
  it('4: a real folder gives a whole number; a missing one null', () => {
    withDir((dir) => {
      const n = freeBytes(dir);
      assert.ok(n !== null && Number.isInteger(n) && n > 0, String(n));
      assert.equal(freeBytes(path.join(dir, 'nowhere')), null);
    });
  });

  it('4: the blocks this user may take, times their size; an answer that makes no sense: null (R699)', () => {
    const real = nodeFs.statfsSync;
    const answer = { type: 1, bsize: 4_096, blocks: 1_000, bfree: 500, bavail: 10, files: 9, ffree: 8 };
    const asked = (more: Partial<typeof answer>): number | null => {
      nodeFs.statfsSync = (() => ({ ...answer, ...more })) as unknown as typeof real;
      syncBuiltinESMExports();
      try {
        return freeBytes('/anywhere');
      } finally {
        nodeFs.statfsSync = real;
        syncBuiltinESMExports();
      }
    };
    assert.equal(asked({}), 40_960, 'bavail, not bfree or blocks');
    assert.equal(asked({ bavail: 0 }), 0, 'a full disk is known');
    for (const bad of [{ bsize: 0 }, { bsize: -4_096 }, { bsize: Number.NaN }, { bsize: Number.POSITIVE_INFINITY }, { bavail: -1 }, { bavail: Number.NaN }, { bavail: Number.POSITIVE_INFINITY }]) {
      assert.equal(asked(bad), null, JSON.stringify(Object.entries(bad).map(([k, v]) => `${k} ${v}`)));
    }
  });
});

describe('app/run-files.ts: the KILL file (P272)', () => {
  const fileIn = (dir: string): string => path.join(dir, KILL_FILE);
  const markOf = (dir: string): string => {
    const k = lookKill(dir);
    assert.ok(k.there && k.mark !== null);
    return k.mark;
  };

  it('5: made; made twice: its mark changes (P); the engine sees it', () => {
    withDir((dir) => {
      assert.deepEqual(lookKill(dir), { there: false });
      assert.equal(askKill(dir), 'done');
      assert.equal(createKillSentinel(dir).present(), true);
      if (POSIX) {
        assert.equal(statSync(fileIn(dir)).mode & 0o777, 0o600);
      }
      const first = markOf(dir);
      assert.equal(markOf(dir), first, 'looking changes nothing');
      assert.equal(askKill(dir), 'done');
      assert.notEqual(markOf(dir), first);
      assert.equal(askKill(path.join(dir, 'nowhere')), 'no-folder');
      assert.deepEqual(readdirSync(dir), [KILL_FILE]);
    });
  });

  it('5: deleted only with its mark; asked for again, touched or replaced after the look: newer, and still there (P)', () => {
    const changes: readonly (readonly [string, (dir: string) => void])[] = [
      ['asked again', (dir) => assert.equal(askKill(dir), 'done')],
      ['touched', (dir) => utimesSync(fileIn(dir), 1_700_000_000, 1_700_000_000)],
      [
        'replaced',
        (dir) => {
          writeFileSync(`${fileIn(dir)}.new`, readFileSync(fileIn(dir)));
          renameSync(`${fileIn(dir)}.new`, fileIn(dir)); // another file, with the same text
        },
      ],
    ];
    for (const [name, change] of changes) {
      withDir((dir) => {
        askKill(dir);
        const mark = markOf(dir);
        change(dir);
        assert.equal(clearKillFile(dir, mark), 'newer', name);
        assert.ok(existsSync(fileIn(dir)), name);
        assert.equal(clearKillFile(dir, markOf(dir)), 'gone', name);
        assert.deepEqual(lookKill(dir), { there: false }, name);
      });
    }
  });

  it('5: a folder named KILL counts as there, and is not deleted; one nobody can look at is there without a mark', () => {
    withDir((dir) => {
      mkdirSync(fileIn(dir));
      assert.equal(askKill(dir), 'kept', 'there, but not marked as new (s.24.28, P290)');
      const mark = markOf(dir);
      assert.equal(clearKillFile(dir, mark), 'failed');
      assert.equal(lookKill(dir).there, true);
    });
    withDir((dir) => {
      const file = path.join(dir, 'a-file');
      writeFileSync(file, '');
      assert.deepEqual(lookKill(file), { there: true, mark: null });
      assert.equal(askKill(file), 'failed');
      assert.notEqual(clearKillFile(file, 'some:mark'), 'gone');
    });
  });

  it('5: only a mark can be handed in', () => {
    withDir((dir) => {
      askKill(dir);
      for (const bad of [null, undefined, 5]) {
        assert.throws(() => clearKillFile(dir, bad as unknown as string));
      }
      assert.ok(existsSync(fileIn(dir)));
    });
  });
});
