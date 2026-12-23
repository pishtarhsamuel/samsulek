// app/records.ts when something goes wrong (PHASE3_DESIGN s.22.4, "One write, the same for all three kinds"; s.22.9; P166,
// C64): the slow rule, the pause and its alert, and which faults go to the real fault sink with its latch and its disk halt.
// Written from the text before the code exists (D14); the planted bugs stand in the titles ("P:").
//
// Readings of the text:
// - R467 every failed write starts a pause; the alert `records-paused` is for `busy` and slowness alone (the other faults
//   have their own from the sink).
// - R468 one alert an hour for both words together: the first of the two speaks.
// - R469 a clock that cannot be read is one that throws or gives no finite number.
// - R470 with a clock that could not be read, the 300 seconds run from the first call that can read it again.
// - R471 only the guard's exact `true` is trust; a wall clock or a guard that throws counts as `noClock`.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { AddressError } from '../../../src/core/redact.ts';
import { StorageError, type StorageErrorCode } from '../../../src/storage/sqlite.ts';
import { readHalts } from '../../../src/storage/repo-flags.ts';
import { rejectOf, verdictOf } from '../safety/vet-fixtures.ts';
import { count, rawDb, removeDir, tempDir } from '../storage/helpers.ts';
import { HOUR, PAUSE, hourOf, minuteOf, recordsWorld, type RecordsWorld } from './records-world.ts';
import { T, setUpDb } from './world.ts';

let made = 0;
/** One write of a new verdict: was it stored? */
const write = (w: RecordsWorld): boolean => w.r.verdict(verdictOf({}, (made += 1) % 40));
const halts = (w: RecordsWorld): readonly string[] => readHalts(w.db).map((h) => h.reason);
const KINDS: readonly (readonly [string, (w: RecordsWorld) => void])[] = [
  ['verdict', (w) => void w.r.verdict(rejectOf())],
  ['sample', (w) => w.r.sample([minuteOf(1)])],
  ['hours', (w) => w.r.hours([hourOf(T, 1)])],
];

describe('the slow rule and the pause', () => {
  it('250 ms is not slow, 250.1 ms is; the slow write is stored and gives true (P: from 250 on; a slow write told as false)', () => {
    for (const [ms, slow] of [
      [250, 0],
      [250.1, 1],
    ] as const) {
      const w = recordsWorld({ mono: 0, flushMs: ms });
      assert.equal(write(w), true);
      assert.deepEqual([w.r.counts().slow, w.r.counts().verdicts, w.r.counts().failed, w.r.counts().longestMs], [slow, 1, 0, ms]);
      assert.equal(write(w), slow === 0);
      assert.equal(w.alertsOf('records-paused').length, slow);
    }
  });

  it("the lock's wait counts (P: the clock read inside the transaction)", () => {
    const w = recordsWorld({ mono: 0, waitMs: 200, flushMs: 51 });
    write(w);
    assert.deepEqual([w.r.counts().slow, w.r.counts().longestMs], [1, 251]);
  });

  it('299,999 ms after the end of the write still a pause, 300,000 ms no more; it ends by the monotonic clock (P: from the start of the write; by the wall clock; each refused call extends it)', () => {
    const w = recordsWorld({ flushMs: 5_000 });
    write(w);
    w.k.flushMs = 0;
    const m1 = w.m();
    w.tx.clock.advance(PAUSE * 10); // the wall clock alone ends nothing
    assert.equal(write(w), false);
    w.k.mono = m1 + PAUSE - 1;
    assert.equal(write(w), false);
    w.k.mono = m1 + PAUSE;
    assert.equal(write(w), true);
    assert.deepEqual([w.r.counts().paused, w.begun()], [2, 2]);
  });

  it('one pause for all three kinds, whichever began it, and in it the clock is not trusted nor asked (P: a pause of its own for each kind)', () => {
    for (const [, begin] of KINDS) {
      const w = recordsWorld({ flushMs: 300 });
      begin(w);
      assert.equal(w.r.counts().slow, 1);
      const asked = w.asked.length;
      w.r.verdict(verdictOf({}, 9));
      w.r.sample([minuteOf(2)]);
      w.r.hours([hourOf(T, 2)]);
      assert.deepEqual([w.r.counts().paused, w.begun(), w.asked.length], [3, 1, asked]);
    }
  });

  it('a failed write pauses too, whatever the fault, and only busy and slowness are said as `records-paused` (R467; P: no pause for a bug, and a broken record tried every 10 seconds)', () => {
    for (const code of ['busy', 'constraint', 'bad-param', 'full', 'corrupt'] as const) {
      const w = recordsWorld({ fail: { at: 1, code } });
      assert.equal(write(w), false);
      w.k.fail = null;
      assert.equal(write(w), false, code);
      assert.deepEqual([w.r.counts().failed, w.r.counts().paused, w.r.counts().slow], [1, 1, 0]);
      assert.equal(w.alertsOf('records-paused').length, code === 'busy' ? 1 : 0, code);
      w.pass(PAUSE);
      assert.equal(write(w), true, code);
    }
  });

  it('a monotonic clock that cannot be read: the write counts as slow and is stored; the pause holds until the clock is back and 300 s have passed (P: no pause; a pause that ends when the clock is back)', () => {
    for (const mono of ['throws', Number.NaN, undefined, '7', Number.POSITIVE_INFINITY] as const) {
      const w = recordsWorld({ mono });
      assert.equal(write(w), true, String(mono));
      assert.equal(w.r.counts().slow, 1);
      assert.equal(write(w), false, 'the clock is still away');
      assert.ok(Number.isFinite(w.r.counts().longestMs));
      w.k.mono = 5_000_000;
      assert.equal(write(w), false);
      w.k.mono = 5_000_000 + PAUSE - 1;
      assert.equal(write(w), false);
      w.k.mono = 5_000_000 + PAUSE;
      assert.equal(write(w), true);
      assert.equal(w.alertsOf('records-paused').length, 1);
    }
  });
});

describe('the alert `records-paused`', () => {
  const paused = (w: RecordsWorld, word: 'busy' | 'slow'): void => {
    w.k.fail = word === 'busy' ? { at: 'begin', code: 'busy' } : null;
    w.k.flushMs = word === 'slow' ? 251 : 0;
    write(w);
    w.k.fail = null;
    w.k.flushMs = 0;
  };

  it('a warning with its word, exactly this (P: the word of the other)', () => {
    for (const word of ['busy', 'slow'] as const) {
      const w = recordsWorld();
      paused(w, word);
      assert.deepEqual(w.tx.alerts.seen, [{ code: 'records-paused', severity: 'warn', codes: [word] }]);
    }
  });

  it('at most once an hour, both words together: 3,599,999 ms after it none, at 3,600,000 one more (R468; P: one a pause; one a word)', () => {
    const w = recordsWorld();
    const start = w.m();
    paused(w, 'busy');
    w.pass(PAUSE);
    paused(w, 'slow');
    w.k.mono = start + HOUR - 1;
    paused(w, 'busy');
    assert.equal(w.r.counts().failed, 2, 'it was tried');
    assert.equal(w.alertsOf('records-paused').length, 1);
    w.k.mono = start + HOUR + PAUSE;
    paused(w, 'slow');
    assert.deepEqual(w.alertsOf('records-paused').map((a) => (a as { codes: unknown }).codes), [['busy'], ['slow']]);
  });
});

describe('which faults go to the sink (C64)', () => {
  it('`busy` three times in ten minutes: not told to the sink, no latch, no halt (P: reported, and the owner must lift a halt for a note that waited)', () => {
    const w = recordsWorld({ fail: { at: 'begin', code: 'busy' } });
    for (let i = 0; i < 4; i += 1) {
      write(w);
      w.pass(PAUSE / 2);
      write(w);
      w.pass(PAUSE / 2);
    }
    w.r.readHours();
    assert.equal(w.r.counts().failed, 5);
    assert.deepEqual([w.told, w.tx.latch.blocked(), halts(w)], [[], [], []]);
  });

  it('`full` and `io`: told once from `record`, the storage latch and the disk halt (P: contained in silence)', () => {
    for (const code of ['full', 'io'] as const) {
      for (const [name, run] of KINDS) {
        const w = recordsWorld({ fail: { at: 1, code } });
        run(w);
        assert.deepEqual(w.told.map((x) => [x.site, x.f.code, x.f.disk]), [['record', `error:storage-${code}`, true]], name);
        assert.deepEqual(w.tx.latch.blocked(), ['storage']);
        assert.deepEqual(halts(w), ['disk-db']);
      }
    }
  });

  it('a constraint or a bad parameter: a bug alert, no latch (P: silence)', () => {
    for (const code of ['constraint', 'bad-param'] as const) {
      const w = recordsWorld({ fail: { at: 1, code } });
      write(w);
      assert.deepEqual(w.tx.alerts.seen.map((a) => [a.code, a.severity, a.codes]), [[`error:storage-${code}`, 'bug', ['record']]]);
      assert.deepEqual([w.tx.latch.blocked(), halts(w)], [[], []]);
    }
  });

  it('`poisoned` is fatal, as everywhere', () => {
    const w = recordsWorld({ fail: { at: 'begin', code: 'poisoned' } });
    write(w);
    assert.deepEqual(w.tx.fatal, ['error:storage-poisoned']);
  });

  it("an address in a verdict that is not the coin's own: `bug` latched and alerted, no row, false (P: the check left out)", () => {
    // the coin's text is an address; the reason carries another
    const w = recordsWorld();
    const v = rejectOf('too-young', { reason: verdictOf({}, 5).pool });
    assert.equal(w.r.verdict(v), false);
    assert.equal(count(w.db, 'safety_verdicts'), 0n);
    assert.deepEqual(w.told.map((x) => [x.site, x.f.code]), [['record', 'error:unexpected']]);
    assert.deepEqual(w.tx.latch.blocked(), ['bug']);
    assert.deepEqual(w.tx.alerts.seen.map((a) => [a.code, a.severity]), [['error:unexpected', 'bug']]);
  });

  it('whatever else is thrown is `error:unexpected`, one report each, with no text of it in the alert', () => {
    for (const thrown of [new AddressError('a-place', 'address'), new Error('words of an error'), 'words of an error', null, undefined, {}]) {
      const w = recordsWorld({ fail: { at: 1, code: { thrown } } });
      write(w);
      assert.deepEqual([w.told.length, w.told[0]?.f.code, w.tx.latch.blocked()], [1, 'error:unexpected', ['bug']]);
      assert.ok(!JSON.stringify(w.tx.alerts.seen).includes('words'));
    }
  });

  it('a wrong hour or a wrong coin in the sample: a bug alert, nothing written, and the good ones come after the pause', () => {
    const w = recordsWorld();
    w.r.hours([hourOf(T, 2), hourOf(T, 1, { decodeShareBps: 1 })]);
    assert.deepEqual([count(w.db, 'flow_baselines'), w.told[0]?.f.code], [0n, 'error:storage-bad-param']);
    w.pass(PAUSE);
    w.r.hours([hourOf(T, 2)]);
    assert.equal(count(w.db, 'flow_baselines'), 1n);
    w.r.sample([minuteOf(1), minuteOf(2, 3, 9, { one: { legs: -1 } })]);
    assert.deepEqual([count(w.db, 'flow_minutes'), w.told.length], [0n, 2]);
  });
});

describe('another process holds the write lock of the file (s.22.9)', () => {
  it('a real lock of a second connection: not stored, no latch, no halt, one `records-paused`; once it is gone and the pause over, the same verdict is stored', () => {
    const dir = tempDir('fomo-lock-');
    const file = path.join(dir, 'bot.sqlite');
    const w = recordsWorld({ db: setUpDb(file) });
    const other = rawDb(file);
    try {
      const v = verdictOf();
      other.exec('BEGIN IMMEDIATE');
      assert.equal(w.r.verdict(v), false);
      other.exec('ROLLBACK');
      assert.equal(w.r.verdict(v), false, 'in the pause');
      assert.deepEqual([w.tx.alerts.seen, w.told, w.tx.latch.blocked(), halts(w)], [[{ code: 'records-paused', severity: 'warn', codes: ['busy'] }], [], [], []]);
      w.pass(PAUSE);
      assert.equal(w.r.verdict(v), true);
      assert.equal(count(w.db, 'safety_verdicts'), 1n);
    } finally {
      other.close();
      w.db.close();
      removeDir(dir);
    }
  });
});

describe('readHours when it goes wrong', () => {
  it('a throw is handled as a write that threw: [], `failed`, the pause and the report by its kind (P: thrown on; busy reported)', () => {
    const kinds: readonly (readonly [StorageErrorCode, readonly string[], readonly string[]])[] = [
      ['busy', [], ['records-paused']],
      ['bad-cell', ['error:storage-bad-cell'], ['error:storage-bad-cell']],
      ['io', ['error:storage-io'], ['error:storage-io']],
    ];
    for (const [code, told, alerts] of kinds) {
      const w = recordsWorld();
      w.r.hours([hourOf(T, 1)]);
      w.k.fail = { at: 'begin', code };
      assert.deepEqual(w.r.readHours(), []);
      assert.equal(w.r.counts().failed, 1);
      assert.deepEqual(w.told.map((x) => x.f.code), told);
      assert.deepEqual(w.tx.alerts.codes().slice(0, 1), alerts);
      w.k.fail = null;
      assert.equal(write(w), false, 'in the pause');
      assert.equal(w.r.readHours().length, 1, 'which it ignores itself');
    }
  });

  it('a wall clock that throws: [], and nothing escapes', () => {
    const w = recordsWorld();
    w.tx.clock.set(Number.NaN);
    assert.deepEqual(w.r.readHours(), []);
  });
});

describe('the guard and the wall clock', () => {
  it('only `true` is trust (R471; P: any truthy answer)', () => {
    for (const trusted of [false, undefined, null, 1, 'true', {}]) {
      const w = recordsWorld({ trusted });
      for (const [, run] of KINDS) {
        run(w);
      }
      assert.deepEqual([w.r.counts().noClock, w.begun(), w.r.counts().failed, w.tx.alerts.seen], [3, 0, 0, []], String(trusted));
      w.k.trusted = true;
      assert.equal(write(w), true, 'and no pause from it');
    }
  });

  it('the guard is asked before each write, and a jump of the clock stops it at once (P166; P: asked once)', () => {
    const w = recordsWorld();
    write(w);
    w.tx.clock.advance(40 * 24 * HOUR);
    w.k.trusted = false;
    w.r.sample([]);
    assert.deepEqual([w.asked, count(w.db, 'safety_verdicts')], [[T, T + 40 * 24 * HOUR], 1n], 'nothing pruned by a clock that is ahead');
  });
});

describe('an alert sink or a fault sink that throws', () => {
  it('changes no answer and stops no pause', () => {
    const w = recordsWorld({ flushMs: 251 });
    const broken = w.tx.alerts as { alert: unknown };
    broken.alert = (): never => {
      throw new StorageError('io', 'the sink');
    };
    assert.equal(write(w), true);
    w.k.flushMs = 0;
    assert.equal(write(w), false);
    w.pass(PAUSE);
    w.k.fail = { at: 1, code: 'constraint' };
    assert.equal(write(w), false);
  });
});
