// storage/repo-flow.ts (docs/PHASE3_DESIGN.md s.22.3; step 3i-2): one minute sample of the busiest coins, whole or not at
// all; one row a UTC hour, never overwritten; the hours read back at a start, a cell that cannot be read giving none; and
// the two deletes, an hour of samples at most in one pass.
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { MAX_TIMESTAMP_MS } from '../../../src/core/time.ts';
import * as repo from '../../../src/storage/repo-flow.ts';
import { FLOW_KEEP_MS, HOUR_KEEP_MS, addFlowSample, addHour, pruneFlow, readHours, type FlowRow, type FlowSample, type HourRow } from '../../../src/storage/repo-flow.ts';
import type { Db } from '../../../src/storage/sqlite.ts';
import { TEST_NOW, fileDb, migratedDb, removeDir, storageError, tamper, tempDir } from './helpers.ts';
import {
  DAY,
  FLOW_EDGES,
  HOUR,
  HOUR_EDGES,
  HOUR_ROW,
  PLANTS,
  ROW,
  SAMPLE_EDGES,
  badCases,
  clear,
  flowCells,
  flowRowsOf,
  foreign,
  getters,
  hourCells,
  mintOf,
  okCases,
  refusedWrite,
  sampleOf,
  storedFlow,
  storedHours,
  windowsOf,
  withField,
  without,
  wordMint,
} from './record-fixtures.ts';

const db = migratedDb();
after(() => db.close());
beforeEach(() => clear(db));

const add = (s: FlowSample): boolean => db.transaction((tx) => addFlowSample(tx, s));
const addH = (h: HourRow): boolean => db.transaction((tx) => addHour(tx, h));
const prune = (now: number): { readonly flow: number; readonly hours: number } => db.transaction((tx) => pruneFlow(tx, now));
const WEEK = 7 * DAY;

/** A sample of one coin whose 1-minute row has this field; its other counts are 0, so no rule between two is met. */
const QUIET: Partial<FlowRow> = { buys: 0, noUserLegs: 0, solLegs: 0 };
const withRowField = (field: string, value: unknown): FlowSample =>
  sampleOf(1, { rows: windowsOf(mintOf(1), field === 'minutes' ? { ...QUIET, accelerationBps: null } : QUIET).map((r) => (r.minutes === 1 ? withField(r, field, value) : r)) });

describe('repo-flow: addFlowSample', () => {
  it('the file exports what s.22.3 shows, and no reader of the flow rows (P168)', () => {
    assert.deepEqual(Object.keys(repo).sort(), ['FLOW_KEEP_MS', 'HOUR_KEEP_MS', 'addFlowSample', 'addHour', 'pruneFlow', 'readHours']);
    assert.deepEqual([FLOW_KEEP_MS, HOUR_KEEP_MS], [30 * DAY, 8 * DAY]);
  });

  it('0, 3 and 30 rows: each field in its own column, with the sample\'s time and count on every row', () => {
    assert.equal(add(sampleOf(0)), true);
    assert.deepEqual(storedFlow(db), []);
    const one = sampleOf(1, { at: TEST_NOW + 1 });
    const ten = sampleOf(10, { at: TEST_NOW + 2 });
    assert.deepEqual([add(one), add(ten)], [true, true]);
    assert.equal(ten.rows.length, 30);
    assert.deepEqual(storedFlow(db), flowRowsOf(one, ten));
  });

  it('31 and 33 rows are refused, whatever they are', () => {
    refusedWrite(db, (tx) => addFlowSample(tx, sampleOf(11)), 'param');
    refusedWrite(db, (tx) => addFlowSample(tx, sampleOf(10, { rows: [...sampleOf(10).rows, { ...ROW, mint: mintOf(99) }] })), 'param');
  });

  it('a coin has exactly its three windows, each once, in any order', () => {
    const [w1, w5, w15] = windowsOf(mintOf(1)) as [FlowRow, FlowRow, FlowRow];
    const other = windowsOf(mintOf(2)) as [FlowRow, FlowRow, FlowRow];
    for (const rows of [[w1], [w1, w5], [w5, w15], [w1, w5, w5], [w1, w1, w5, w15], [w1, w5, w15, w15], [w1, w5, ...other], [w1, w5, w15, other[0], other[1]], [w1, w5, w1, w15, other[1], other[2]], [w1, w5, w15, w1, w5, w15]]) {
      refusedWrite(db, (tx) => addFlowSample(tx, sampleOf(2, { rows })), 'param');
    }
    const mixed = sampleOf(2, { rows: [other[2], w5, w1, other[0], w15, other[1]] });
    assert.equal(add(mixed), true);
    assert.deepEqual(storedFlow(db), flowRowsOf(mixed));
  });

  it('`coins`: from the number of coins in the rows to 2,000', () => {
    for (const [n, coins] of [[2, 1], [2, 0], [10, 9], [1, 0], [1, 2_001], [1, -1]] as const) {
      refusedWrite(db, (tx) => addFlowSample(tx, sampleOf(n, { coins })), 'param');
    }
    const fine = [sampleOf(2, { at: 1, coins: 2 }), sampleOf(10, { at: 2, coins: 10 }), sampleOf(1, { at: 3, coins: 2_000 })];
    assert.deepEqual(fine.map(add), [true, true, true]);
    assert.deepEqual(storedFlow(db), flowRowsOf(...fine));
  });

  it('a sample without a row has no coin: true, and nothing is written, also at a time already stored', () => {
    assert.equal(add(sampleOf(0, { coins: 0 })), true);
    add(sampleOf(1));
    for (const at of [TEST_NOW - 1, TEST_NOW, TEST_NOW + 1]) {
      assert.equal(add(sampleOf(0, { at, coins: 0 })), true, String(at));
    }
    assert.equal(storedFlow(db).length, 3);
  });

  it('`at` later than the newest stored one, else false and nothing written; a bad sample is refused all the same', () => {
    const first = sampleOf(2);
    assert.equal(add(first), true);
    for (const at of [TEST_NOW, TEST_NOW - 1, 0]) {
      assert.equal(add(sampleOf(1, { at })), false, String(at));
      assert.equal(add(sampleOf(1, { at, rows: windowsOf(mintOf(50)) })), false, 'other coins at that time too');
      refusedWrite(db, (tx) => addFlowSample(tx, sampleOf(1, { at, coins: 0 })), 'param');
    }
    assert.deepEqual(storedFlow(db), flowRowsOf(first));
    const next = sampleOf(1, { at: TEST_NOW + 2 });
    assert.equal(add(next), true);
    assert.equal(add(sampleOf(1, { at: TEST_NOW + 1 })), false); // later than the newest, not only than the first
    assert.deepEqual(storedFlow(db), flowRowsOf(first, next));
  });

  it('each field at its edges is stored as it is', () => {
    let at = 0;
    for (const [field, value] of okCases(FLOW_EDGES)) {
      const mint = field === 'mint' ? (value as string) : mintOf(1);
      const s = sampleOf(1, { at: (at += 1), rows: field === 'mint' ? windowsOf(mint) : withRowField(field, value).rows });
      clear(db);
      assert.equal(add(s), true, `${field}: ${String(value)}`);
      assert.deepEqual(storedFlow(db), flowRowsOf(s), `${field}: ${String(value)}`);
    }
    for (const [field, value] of okCases(SAMPLE_EDGES)) {
      const s = withField(sampleOf(1), field, value);
      clear(db);
      assert.equal(add(s), true);
      assert.deepEqual(storedFlow(db), flowRowsOf(s));
    }
  });

  it('each field one step past its edges, of another type, or outside its list: bad-param, nothing written', () => {
    for (const [field, value] of badCases(FLOW_EDGES)) {
      refusedWrite(db, (tx) => addFlowSample(tx, field === 'mint' ? sampleOf(1, { rows: windowsOf(value as string) }) : withRowField(field, value)), 'param');
    }
    for (const [field, value] of badCases(SAMPLE_EDGES)) {
      refusedWrite(db, (tx) => addFlowSample(tx, withField(sampleOf(1), field, value)), 'param');
    }
  });

  it('the rules between two fields: no count of a part above the legs, an acceleration on the 1-minute row only', () => {
    const over = (minutes: number, part: Partial<FlowRow>): FlowSample => sampleOf(1, { rows: windowsOf(mintOf(1)).map((r) => (r.minutes === minutes ? { ...r, ...part } : r)) });
    for (const minutes of [1, 5, 15]) {
      for (const field of ['buys', 'noUserLegs', 'solLegs']) {
        const legs = 40;
        refusedWrite(db, (tx) => addFlowSample(tx, over(minutes, { ...QUIET, legs, [field]: legs + 1 })), 'param');
        clear(db);
        assert.equal(add(over(minutes, { ...QUIET, legs, [field]: legs })), true);
      }
    }
    for (const minutes of [5, 15]) {
      refusedWrite(db, (tx) => addFlowSample(tx, over(minutes, { accelerationBps: 0 })), 'param');
    }
    clear(db);
    assert.equal(add(over(1, { accelerationBps: null, distinctBuyers: 20_000, leftOutLegs: 20_000 })), true); // no rule on those
  });

  it('every row is checked before one is written: a fault in the last row, and none of the sample is there', () => {
    const good = sampleOf(10);
    const spoil = (over: Partial<Record<keyof FlowRow, unknown>>): FlowSample => ({ ...good, rows: good.rows.map((r, i) => (i === 29 ? ({ ...r, ...over } as FlowRow) : r)) });
    refusedWrite(db, (tx) => addFlowSample(tx, spoil({ buys: -1 })), 'param');
    refusedWrite(db, (tx) => addFlowSample(tx, spoil({ mint: mintOf(77) })), 'param');
    refusedWrite(db, (tx) => addFlowSample(tx, spoil({ why: foreign() })), 'address', [foreign()]);
    refusedWrite(db, (tx) => addFlowSample(tx, spoil({ why: 'sk-ant-made-up' })), 'secret');
    db.transaction((tx) => {
      storageError(() => addFlowSample(tx, spoil({ legs: 20_001 })), 'bad-param');
      assert.equal(addFlowSample(tx, good), true); // the same minute again, now whole
    });
    assert.deepEqual(storedFlow(db), flowRowsOf(good));
  });
});

describe('repo-flow: what is never stored (C22, C61, C64), and a sample is read once', () => {
  it('an address, a signature, a key-like text and a tag in any field of a row but the mint: each its own error', () => {
    for (const field of Object.keys(FLOW_EDGES).filter((f) => f !== 'mint')) {
      for (const [, planted, want] of PLANTS) {
        refusedWrite(db, (tx) => addFlowSample(tx, withRowField(field, planted)), want, [planted]);
      }
    }
    for (const [what, planted] of PLANTS.filter(([w]) => w !== 'an address')) {
      refusedWrite(db, (tx) => assert.fail(`${what}: ${String(addFlowSample(tx, sampleOf(1, { rows: windowsOf(planted) })))}`), 'param', [planted]);
    }
  });

  it("a coin that spells a secret's word is stored; a coin's mint in a row's other field is bad-param in its own row, foreign in another's", () => {
    const words = ['secret', 'apikey', 'mnemonic'].map((w) => wordMint(w));
    const s = sampleOf(3, { rows: words.flatMap((mint) => windowsOf(mint)) });
    assert.equal(add(s), true);
    assert.deepEqual(storedFlow(db), flowRowsOf(s));
    refusedWrite(db, (tx) => addFlowSample(tx, withRowField('why', mintOf(1))), 'param', [mintOf(1)]);
    const two = sampleOf(2, { at: TEST_NOW + 1 });
    refusedWrite(db, (tx) => addFlowSample(tx, { ...two, rows: two.rows.map((r, i) => (i === 0 ? withField(r, 'why', mintOf(2)) : r)) }), 'address', [mintOf(2)]);
  });

  it('within a row the first fault decides: a missing field, the mint, the address, the secret, then the lists and ranges', () => {
    const other = foreign(3);
    const cases: readonly (readonly [Partial<Record<keyof FlowRow, unknown>>, 'address' | 'secret' | 'param'])[] = [
      [{ legs: undefined, why: other }, 'param'],
      [{ why: other, buys: -1 }, 'address'],
      [{ why: 'sk-ant-made-up', topBuyerBps: other }, 'address'],
      [{ why: 'sk-ant-made-up', buys: -1 }, 'secret'],
    ];
    for (const [over, want] of cases) {
      refusedWrite(db, (tx) => addFlowSample(tx, sampleOf(1, { rows: windowsOf(mintOf(1), over as Partial<FlowRow>) })), want, [other]);
    }
    refusedWrite(db, (tx) => addFlowSample(tx, sampleOf(1, { rows: windowsOf('x', { why: other as 'audited' }) })), 'param', [other]);
  });

  it('no object, and each field missing, undefined or throwing: bad-param', () => {
    for (const v of [null, undefined, 5, 'x', true, [], {}]) {
      refusedWrite(db, (tx) => addFlowSample(tx, v as unknown as FlowSample), 'param');
    }
    const throws = {
      enumerable: true,
      get: (): never => {
        throw new Error(`a getter that tells ${foreign()}`);
      },
    };
    const spoilt = (build: (r: FlowRow) => FlowRow): FlowSample => sampleOf(1, { rows: windowsOf(mintOf(1)).map((r) => (r.minutes === 5 ? build(r) : r)) });
    for (const field of Object.keys(FLOW_EDGES)) {
      for (const build of [(r: FlowRow) => without(r, field), (r: FlowRow) => withField(r, field, undefined), (r: FlowRow) => Object.defineProperty({ ...r }, field, throws)]) {
        refusedWrite(db, (tx) => addFlowSample(tx, spoilt(build)), 'param', [foreign()]);
      }
    }
    for (const field of Object.keys(SAMPLE_EDGES)) {
      for (const s of [without(sampleOf(1), field), withField(sampleOf(1), field, undefined), Object.defineProperty({ ...sampleOf(1) }, field, throws)]) {
        refusedWrite(db, (tx) => addFlowSample(tx, s), 'param', [foreign()]);
      }
    }
    refusedWrite(db, (tx) => addFlowSample(tx, { ...sampleOf(1), rows: Object.defineProperty(windowsOf(mintOf(1)), 2, throws) }), 'param', [foreign()]);
  });

  it('a field, or a row of the list, that answers differently the second time: read once, the first answer is judged and stored', () => {
    for (const later of ['changed', foreign(), -1, undefined, null, []]) {
      const s = sampleOf(2);
      const counts = s.rows.map(() => new Map<string, number>());
      const outer = new Map<string, number>();
      const picked = s.rows.map(() => 0);
      const rows = s.rows.map((r, i) => getters(r, counts[i] as Map<string, number>, later));
      const list: FlowRow[] = [];
      rows.forEach((r, i) => {
        Object.defineProperty(list, i, { enumerable: true, configurable: true, get: () => ((picked[i] = (picked[i] ?? 0) + 1), picked[i] === 1 ? r : later) });
      });
      clear(db);
      assert.equal(add(getters({ ...s, rows: list }, outer, later)), true);
      assert.deepEqual(storedFlow(db), flowRowsOf(s));
      assert.deepEqual([...outer.entries()].sort(), [['at', 1], ['coins', 1], ['rows', 1]]);
      assert.deepEqual(picked, s.rows.map(() => 1));
      for (const reads of counts) {
        assert.deepEqual([...reads.entries()].filter(([, n]) => n !== 1), []);
        assert.equal(reads.size, Object.keys(FLOW_EDGES).length);
      }
    }
  });

  it('any other field is not read: a tag or an address beside the numbers is neither stored nor a fault', () => {
    let reads = 0;
    const extra = <T extends object>(o: T): T => Object.defineProperty({ ...o, sells: foreign(1), atMono: 5, [Symbol('s')]: 'secret' }, 'topBuyer', { enumerable: true, get: () => ((reads += 1), foreign(3)) });
    const s = sampleOf(1);
    assert.equal(add(extra({ ...s, rows: s.rows.map((r) => extra(r)) })), true);
    assert.equal(reads, 0);
    assert.deepEqual(storedFlow(db), flowRowsOf(s));
    assert.equal(addH(extra(HOUR_ROW)), true);
    assert.equal(reads, 0);
    assert.deepEqual(storedHours(db), [hourCells(HOUR_ROW)]);
  });
});

describe('repo-flow: addHour', () => {
  it('each field in its own column; each at its edges; the hours without a figure too', () => {
    assert.equal(addH(HOUR_ROW), true);
    assert.deepEqual(storedHours(db), [hourCells(HOUR_ROW)]);
    const none: HourRow = { hourUtcMs: 0, markerPerMin: null, decodeShareBps: null, signerRatioBps: null, feeRatioBps: null };
    for (const h of [none, ...okCases(HOUR_EDGES).map(([field, value]) => withField(HOUR_ROW, field, value))]) {
      clear(db);
      assert.equal(addH(h), true);
      assert.deepEqual(storedHours(db), [hourCells(h)]);
    }
  });

  it('an hour stored already: false, and the first stays as it was, whatever the second says', () => {
    assert.equal(addH(HOUR_ROW), true);
    const again: HourRow = { hourUtcMs: HOUR_ROW.hourUtcMs, markerPerMin: null, decodeShareBps: 10_000, signerRatioBps: 1, feeRatioBps: null };
    assert.deepEqual([addH(again), addH(HOUR_ROW)], [false, false]);
    assert.deepEqual(storedHours(db), [hourCells(HOUR_ROW)]);
    refusedWrite(db, (tx) => addHour(tx, { ...HOUR_ROW, decodeShareBps: 8_999 }), 'param'); // a bad one is no "stored already"
    assert.deepEqual([addH({ ...again, hourUtcMs: again.hourUtcMs - HOUR }), addH({ ...again, hourUtcMs: again.hourUtcMs + HOUR })], [true, true]); // an older one too
    assert.equal(storedHours(db).length, 3);
  });

  it('a half hour, each field past its edges or of another type, missing, undefined or throwing: bad-param; a planted text by its kind', () => {
    for (const [field, value] of badCases(HOUR_EDGES)) {
      refusedWrite(db, (tx) => addHour(tx, withField(HOUR_ROW, field, value)), 'param');
    }
    for (const v of [null, undefined, 5, 'x', [], {}]) {
      refusedWrite(db, (tx) => addHour(tx, v as unknown as HourRow), 'param');
    }
    for (const field of Object.keys(HOUR_EDGES)) {
      refusedWrite(db, (tx) => addHour(tx, without(HOUR_ROW, field)), 'param');
      refusedWrite(db, (tx) => addHour(tx, withField(HOUR_ROW, field, undefined)), 'param');
      for (const [, planted, want] of PLANTS) {
        refusedWrite(db, (tx) => addHour(tx, withField(HOUR_ROW, field, planted)), want, [planted]);
      }
      const trap = Object.defineProperty({ ...HOUR_ROW }, field, {
        enumerable: true,
        get: () => {
          throw new Error(`a getter that tells ${foreign()}`);
        },
      });
      refusedWrite(db, (tx) => addHour(tx, trap), 'param', [foreign()]);
    }
    const reads = new Map<string, number>();
    assert.equal(addH(getters(HOUR_ROW, reads)), true);
    assert.deepEqual([...reads.values()], [1, 1, 1, 1, 1]);
    assert.deepEqual(storedHours(db), [hourCells(HOUR_ROW)]);
  });
});

describe('repo-flow: readHours', () => {
  const hourAt = (hourUtcMs: number): HourRow => ({ ...HOUR_ROW, hourUtcMs, markerPerMin: 1 + ((hourUtcMs / HOUR) % 1_000) });
  const seed = (hours: readonly number[]): void => hours.forEach((h) => assert.equal(addH(hourAt(h)), true));

  it('an empty table: []; every field comes back, null as null; from a transaction as from the handle', () => {
    assert.deepEqual(readHours(db, TEST_NOW), []);
    const bare: HourRow = { hourUtcMs: TEST_NOW - 2 * HOUR, markerPerMin: null, decodeShareBps: null, signerRatioBps: null, feeRatioBps: null };
    addH(HOUR_ROW);
    addH(bare);
    assert.deepEqual(readHours(db, TEST_NOW), [bare, HOUR_ROW]);
    assert.deepEqual(db.transaction((tx) => [...readHours(tx, TEST_NOW)]), [bare, HOUR_ROW]);
  });

  it('the hours from seven days before now, that one too, up to now, that one not; oldest first, whatever the order they came in', () => {
    const at = [0, WEEK, HOUR, WEEK + HOUR, -HOUR, 3 * DAY, WEEK - HOUR].map((ago) => TEST_NOW - ago);
    seed(at);
    assert.deepEqual(readHours(db, TEST_NOW), [WEEK, WEEK - HOUR, 3 * DAY, HOUR].map((ago) => hourAt(TEST_NOW - ago)));
    // one ms on: the week's first hour is too old, and the hour that has just begun is in (the baselines refuse it themselves)
    assert.deepEqual(readHours(db, TEST_NOW + 1).map((h) => h.hourUtcMs), [WEEK - HOUR, 3 * DAY, HOUR, 0].map((ago) => TEST_NOW - ago));
    assert.deepEqual(readHours(db, TEST_NOW - 1).map((h) => h.hourUtcMs), [WEEK, WEEK - HOUR, 3 * DAY, HOUR].map((ago) => TEST_NOW - ago));
  });

  it('168 stored hours come back whole, of 169 the newest 168', () => {
    seed(Array.from({ length: 168 }, (_v, i) => TEST_NOW - (i + 1) * HOUR));
    const whole = readHours(db, TEST_NOW);
    assert.deepEqual([whole.length, whole[0]?.hourUtcMs, whole[167]?.hourUtcMs], [168, TEST_NOW - WEEK, TEST_NOW - HOUR]);
    seed([TEST_NOW - WEEK - HOUR]);
    assert.deepEqual(readHours(db, TEST_NOW), whole);
    seed([TEST_NOW]);
    assert.deepEqual(readHours(db, TEST_NOW + HOUR / 2).map((h) => h.hourUtcMs), [...whole.slice(1).map((h) => h.hourUtcMs), TEST_NOW]);
  });

  it('in the first week of 1970 there is no time before zero; a time that is none is refused', () => {
    seed([0, HOUR]);
    assert.deepEqual(readHours(db, 2 * HOUR).map((h) => h.hourUtcMs), [0, HOUR]);
    assert.deepEqual(readHours(db, 0), []);
    for (const now of [-1, 1.5, Number.NaN, MAX_TIMESTAMP_MS + 1, '5', null, undefined]) {
      storageError(() => readHours(db, now as number), 'bad-param');
    }
  });

  it('a cell it cannot read, in a file edited behind the bot: bad-cell, and none of the good hours either', () => {
    const LOOSE = 'DROP TABLE flow_baselines; CREATE TABLE flow_baselines (hour, marker_per_min, decode_bps, signer_ratio_bps, fee_ratio_bps);';
    const good = TEST_NOW - 5 * HOUR;
    const row = (cells: readonly (string | number)[]): string => `INSERT INTO flow_baselines VALUES (${cells.join(', ')});`;
    const values = [good + HOUR, 146, 9_871, 10_402, 9_203] as const;
    const at = (k: number, v: string | number): (string | number)[] => values.map((x, i) => (i === k ? v : x));
    const bad: readonly (readonly (string | number)[])[] = [
      at(0, good + HOUR / 2), // no whole hour
      at(0, `${good + HOUR}.5`),
      ...[0, 1_000_001, "'146'", 146.5, "x'01'"].map((v) => at(1, v)),
      ...[8_999, 10_001, "'9871'", '9871.0'].map((v) => at(2, v)),
      ...[-1, 1_000_001, "''"].flatMap((v) => [at(3, v), at(4, v)]),
    ];
    const dir = tempDir();
    try {
      const read = (script: string, use: (d: Db) => void): void => {
        const file = path.join(dir, 'x.sqlite');
        const made = migratedDb(file);
        made.transaction((tx) => addHour(tx, hourAt(good)));
        made.close();
        tamper(file, script);
        const edited = fileDb(file, false);
        try {
          use(edited);
        } finally {
          edited.close();
          ['', '-wal', '-shm'].forEach((end) => removeDir(`${file}${end}`));
        }
      };
      read(`${LOOSE}${row(at(0, good))}${row(values)}`, (d) => assert.equal(readHours(d, TEST_NOW).length, 2)); // the edit itself is not the fault
      for (const cells of bad) {
        read(`${LOOSE}${row(at(0, good))}${row(cells)}`, (d) => {
          storageError(() => readHours(d, TEST_NOW), 'bad-cell');
        });
      }
    } finally {
      removeDir(dir);
    }
  });
});

describe('repo-flow: pruneFlow', () => {
  const FLOW_OLD = TEST_NOW - FLOW_KEEP_MS;
  const HOURS_OLD = TEST_NOW - HOUR_KEEP_MS;
  const samplesAt = (...at: readonly number[]): void => at.forEach((t) => assert.equal(add(sampleOf(1, { at: t })), true));
  const flowAt = (): number[] => [...new Set(storedFlow(db).map((r) => Number(r['at'])))];
  const hoursAt = (): number[] => storedHours(db).map((r) => Number(r['hour']));

  it('exactly at the keep a row stays, one ms older it goes; the hours by their own keep; empty tables: 0 and 0', () => {
    assert.deepEqual(prune(TEST_NOW), { flow: 0, hours: 0 });
    samplesAt(FLOW_OLD - 1, FLOW_OLD, FLOW_OLD + 1, HOURS_OLD - 1, TEST_NOW);
    for (const h of [HOURS_OLD - HOUR, HOURS_OLD, HOURS_OLD + HOUR, TEST_NOW]) {
      addH({ ...HOUR_ROW, hourUtcMs: h });
    }
    assert.deepEqual(prune(TEST_NOW), { flow: 3, hours: 1 }); // rows, not samples
    assert.deepEqual([flowAt(), hoursAt()], [[FLOW_OLD, FLOW_OLD + 1, HOURS_OLD - 1, TEST_NOW], [HOURS_OLD, HOURS_OLD + HOUR, TEST_NOW]]);
    assert.deepEqual(prune(TEST_NOW), { flow: 0, hours: 0 });
    assert.deepEqual(prune(TEST_NOW + 1), { flow: 3, hours: 1 });
    assert.deepEqual([flowAt(), hoursAt()], [[FLOW_OLD + 1, HOURS_OLD - 1, TEST_NOW], [HOURS_OLD + HOUR, TEST_NOW]]);
  });

  it('one pass takes one hour of samples from the oldest: 59 minutes on goes, 60 and 61 wait for the next', () => {
    const minute = 60_000;
    samplesAt(0, 59 * minute, HOUR - 1, HOUR, 61 * minute, 2 * HOUR - 1, 2 * HOUR);
    assert.deepEqual(prune(TEST_NOW), { flow: 9, hours: 0 });
    assert.deepEqual(flowAt(), [HOUR, 61 * minute, 2 * HOUR - 1, 2 * HOUR]);
    assert.deepEqual(prune(TEST_NOW), { flow: 9, hours: 0 });
    assert.deepEqual(prune(TEST_NOW), { flow: 3, hours: 0 });
    assert.deepEqual([prune(TEST_NOW), flowAt()], [{ flow: 0, hours: 0 }, []]);
  });

  it('the hours have no such bound; a time before the keep deletes nothing, one that is none is refused', () => {
    for (let h = 0; h < 300; h += 1) {
      addH({ ...HOUR_ROW, hourUtcMs: h * HOUR });
    }
    samplesAt(0);
    for (const now of [0, 1, HOUR_KEEP_MS]) {
      assert.deepEqual(prune(now), { flow: 0, hours: 0 }, String(now));
    }
    assert.deepEqual(prune(HOUR_KEEP_MS + 1), { flow: 0, hours: 1 });
    assert.deepEqual(prune(FLOW_KEEP_MS), { flow: 0, hours: 299 });
    assert.deepEqual(prune(FLOW_KEEP_MS + 1), { flow: 3, hours: 0 });
    samplesAt(0);
    for (const now of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMESTAMP_MS + 1, '5', null, undefined]) {
      refusedWrite(db, (tx) => pruneFlow(tx, now as number), 'param');
    }
  });

  it('it touches no other table, and a pruned sample leaves the newest time of the rest', () => {
    db.transaction((tx) => tx.run("INSERT INTO safety_verdicts (at, mint, venue, verdict, reason) VALUES (0, ?, 'pump-curve', 'reject', 'internal')", mintOf(1)));
    const [old, kept] = [sampleOf(1, { at: 5 }), sampleOf(1)];
    assert.deepEqual([add(old), add(kept)], [true, true]);
    prune(TEST_NOW);
    assert.deepEqual(storedFlow(db), kept.rows.map((r) => flowCells(kept, r)));
    assert.equal(add(sampleOf(1, { at: 6 })), false);
    assert.equal(db.all('SELECT id FROM safety_verdicts').length, 1);
  });
});
