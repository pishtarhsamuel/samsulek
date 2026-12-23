// storage/repo-safety.ts (docs/PHASE3_DESIGN.md s.22.3; step 3i-2): one row a finished vet, written once, deleted after 30
// days, never read back. The order of the checks is the text's: the fields read once, the mint, the address scan, the
// secret filter, then lists, ranges and the rules between two fields; a refusal leaves nothing written.
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TIMESTAMP_MS } from '../../../src/core/time.ts';
import * as repo from '../../../src/storage/repo-safety.ts';
import { VERDICT_KEEP_MS, addVerdict, pruneVerdicts, type VerdictRecord } from '../../../src/storage/repo-safety.ts';
import { SCHEMA_V4_COPIES as V4 } from '../../../src/storage/schema-v4.ts';
import { TEST_NOW, migratedDb, storageError } from './helpers.ts';
import {
  FULL_REJECT,
  PASS,
  PLANTS,
  REJECT,
  VERDICT_EDGES,
  badCases,
  clear,
  foreign,
  getters,
  mintOf,
  okCases,
  refusedWrite,
  storedVerdicts,
  verdictCells,
  withField,
  without,
  wordMint,
} from './record-fixtures.ts';

const db = migratedDb();
after(() => db.close());
beforeEach(() => clear(db));

const add = (r: VerdictRecord): void => db.transaction((tx) => addVerdict(tx, r));
const ids = (): number[] => db.all('SELECT id FROM safety_verdicts ORDER BY id').map((r) => Number(r['id']));
/** Rows as [id, at], by plain SQL. */
const seed = (rows: Iterable<readonly [number, number]>): void =>
  db.transaction((tx) => {
    for (const [id, at] of rows) {
      tx.run("INSERT INTO safety_verdicts (id, at, mint, venue, verdict, reason) VALUES (?, ?, ?, 'pump-curve', 'reject', 'internal')", BigInt(id), BigInt(at), mintOf(1));
    }
  });
const prune = (now: number): number => db.transaction((tx) => pruneVerdicts(tx, now));

describe('repo-safety: addVerdict', () => {
  it('the file exports its two writers and the keep, and no reader (P168, C99)', () => {
    assert.deepEqual(Object.keys(repo).sort(), ['VERDICT_KEEP_MS', 'addVerdict', 'pruneVerdicts']);
    assert.equal(VERDICT_KEEP_MS, 30 * 86_400_000);
  });

  it('each field lands in its own column, null where the record has none; the ids count up', () => {
    const records = [PASS, REJECT, FULL_REJECT, { ...REJECT, reason: 'internal', failedCheck: null }, PASS] as const;
    records.forEach((r) => assert.equal(add(r), undefined));
    assert.deepEqual(storedVerdicts(db), records.map(verdictCells));
    assert.deepEqual(ids(), [1, 2, 3, 4, 5]); // the same coin twice: two vets, two rows
  });

  it('each field at its edges is stored as it is', () => {
    for (const [path, value] of okCases(VERDICT_EDGES)) {
      const r = withField(FULL_REJECT, path, value);
      clear(db);
      add(r);
      assert.deepEqual(storedVerdicts(db), [verdictCells(r)], `${path}: ${String(value)}`);
    }
  });

  it('each field one step past its edges, of another type, or outside its list: bad-param, nothing written', () => {
    for (const [path, value] of badCases(VERDICT_EDGES)) {
      refusedWrite(db, (tx) => addVerdict(tx, withField(FULL_REJECT, path, value)), 'param');
    }
  });

  it('the rules between two fields are checked before the database is asked', () => {
    const both: readonly (readonly [string, VerdictRecord])[] = [
      ['a pass with a reason', { ...PASS, reason: 'too-young' }],
      ['a pass with a failed check', { ...PASS, failedCheck: 'age' }],
      ['a pass without its rules', { ...PASS, ruleVersion: null }],
      ['a pass without its smallest trade', { ...PASS, poolMinTrade: null }],
      ['a pass without a probe', { ...PASS, probe: null }],
      ...V4.probeOutcomes.filter((o) => o !== 'pass').map((outcome): readonly [string, VerdictRecord] => [`a pass whose probe says ${outcome}`, { ...PASS, probe: { outcome, attempts: 1, lossBps: null } }]),
      ['a reject without a reason', { ...FULL_REJECT, reason: null }],
      ...V4.reasons.filter((r) => r !== 'internal').map((reason): readonly [string, VerdictRecord] => [`${reason} without its check`, { ...REJECT, reason, failedCheck: null }]),
    ];
    for (const [what, r] of both) {
      refusedWrite(db, (tx) => assert.fail(`${what} was taken: ${String(addVerdict(tx, r))}`), 'param');
    }
    // and what they let through
    const bare = { slot: null, tokenProgram: null, liquidity: null, costMinBps: null, costMaxBps: null, holders: null } as const;
    const fine: readonly VerdictRecord[] = [
      { ...PASS, ...bare },
      { ...REJECT, reason: 'internal', failedCheck: 'creator' },
      { ...REJECT, reason: 'internal', failedCheck: null },
      { ...FULL_REJECT, probe: { outcome: 'pass', attempts: 0, lossBps: null } },
      { ...FULL_REJECT, costMinBps: 9, costMaxBps: 1 }, // the schema ties no two figures of a cost or of the holders
    ];
    fine.forEach(add);
    assert.deepEqual(storedVerdicts(db), fine.map(verdictCells));
  });

  it('a refused record harms nothing else of its transaction', () => {
    db.transaction((tx) => {
      addVerdict(tx, PASS);
      storageError(() => addVerdict(tx, { ...REJECT, failedCheck: null }), 'bad-param');
      addVerdict(tx, REJECT);
    });
    assert.deepEqual(storedVerdicts(db), [PASS, REJECT].map(verdictCells));
  });
});

describe('repo-safety: what is never stored, and the order of the checks (C22, C61, C64)', () => {
  const FIELDS = Object.keys(VERDICT_EDGES).filter((f) => !['mint', 'holders', 'probe'].includes(f));

  it('an address, a signature, a key-like text and a tag in any field but the mint: each its own error, which repeats nothing', () => {
    for (const path of FIELDS) {
      for (const [, planted, want] of PLANTS) {
        refusedWrite(db, (tx) => addVerdict(tx, withField(FULL_REJECT, path, planted)), want, [planted]);
      }
    }
  });

  it("as the mint: another address is just another coin; a signature, a key and a tag are bad-param; a coin that spells a secret's word is stored (P165)", () => {
    for (const [what, planted] of PLANTS.filter(([w]) => w !== 'an address')) {
      refusedWrite(db, (tx) => assert.fail(`${what}: ${String(addVerdict(tx, { ...PASS, mint: planted }))}`), 'param', [planted]);
    }
    const mints = [foreign(), wordMint('secret'), wordMint('apikey'), wordMint('mnemonic'), wordMint('SeCReT')];
    mints.forEach((mint) => add({ ...PASS, mint }));
    assert.deepEqual(storedVerdicts(db).map((r) => r['mint']), mints);
  });

  it("the coin's own mint in another field is no foreign address, but no known word either; with a secret's word in it, it is searched there", () => {
    for (const path of ['venue', 'verdict', 'reason', 'failedCheck', 'ruleVersion', 'tokenProgram', 'probe.outcome']) {
      refusedWrite(db, (tx) => addVerdict(tx, withField(FULL_REJECT, path, FULL_REJECT.mint)), 'param', [FULL_REJECT.mint]);
      const mint = wordMint('secret');
      refusedWrite(db, (tx) => addVerdict(tx, withField({ ...FULL_REJECT, mint }, path, mint)), 'secret', [mint]);
    }
  });

  it('the first fault decides: a missing field, the mint, the address, the secret, then the lists and ranges', () => {
    const other = foreign(3);
    const secret = 'sk-ant-made-up';
    const cases: readonly (readonly [Partial<Record<keyof VerdictRecord, unknown>>, 'address' | 'secret' | 'param'])[] = [
      [{ at: undefined, reason: other }, 'param'],
      [{ probe: { outcome: other, attempts: 1 }, reason: secret }, 'param'], // an inner field missing
      [{ mint: 'x', reason: other }, 'param'],
      [{ mint: secret, venue: other }, 'param'],
      [{ mint: other, reason: PASS.mint }, 'address'], // the record's own mint is the one it names
      [{ reason: other, venue: secret }, 'address'],
      [{ reason: secret, venue: other }, 'address'],
      [{ reason: secret, probe: { outcome: other, attempts: 1, lossBps: null } }, 'address'],
      [{ reason: other, at: -1 }, 'address'],
      [{ at: -1, probe: { outcome: other, attempts: 9, lossBps: null } }, 'address'],
      [{ reason: secret, at: -1, liquidity: -1n }, 'secret'],
      [{ verdict: 'pass', probe: { outcome: secret, attempts: 9, lossBps: 1.5 } }, 'secret'],
    ];
    for (const [over, want] of cases) {
      refusedWrite(db, (tx) => addVerdict(tx, { ...FULL_REJECT, ...over } as VerdictRecord), want, [other, secret]);
    }
  });

  it('each text is searched alone: two halves of a word in two fields are only unknown words', () => {
    refusedWrite(db, (tx) => addVerdict(tx, { ...FULL_REJECT, reason: 'api', failedCheck: 'key' } as unknown as VerdictRecord), 'param');
  });
});

describe('repo-safety: a record is read once (step 1)', () => {
  it('no object, and each field missing, undefined or throwing, inner ones too: bad-param', () => {
    for (const v of [null, undefined, 5, 'x', true, [], {}]) {
      refusedWrite(db, (tx) => addVerdict(tx, v as unknown as VerdictRecord), 'param');
    }
    for (const path of Object.keys(VERDICT_EDGES)) {
      refusedWrite(db, (tx) => addVerdict(tx, without(PASS, path)), 'param');
      refusedWrite(db, (tx) => addVerdict(tx, withField(PASS, path, undefined)), 'param');
      const [head = '', inner] = path.split('.');
      const trap = (o: object, name: string): object =>
        Object.defineProperty({ ...o }, name, {
          enumerable: true,
          get: () => {
            throw new Error(`a getter that tells ${foreign()}`);
          },
        });
      const record = (inner === undefined ? trap(PASS, head) : { ...PASS, [head]: trap(PASS[head as 'holders'] as object, inner) }) as VerdictRecord;
      refusedWrite(db, (tx) => addVerdict(tx, record), 'param', [foreign()]);
    }
  });

  it('a field that answers differently the second time: read once, the first answer is judged and stored', () => {
    for (const later of ['changed', foreign(), -1, undefined, null]) {
      const reads = new Map<string, number>();
      clear(db);
      add(getters(PASS, reads, later));
      assert.deepEqual(storedVerdicts(db), [verdictCells(PASS)]);
      assert.deepEqual(new Set(reads.keys()), new Set(Object.keys(VERDICT_EDGES)));
      assert.deepEqual([...reads.values()].filter((n) => n !== 1), []);
    }
  });

  it('any other field is not read: a tag or an address beside the record is neither stored nor a fault', () => {
    let reads = 0;
    const extra = (o: object): object => {
      const out = { ...o, creatorKey: foreign(1), checks: [foreign(2)], [Symbol('s')]: 'secret' };
      return Object.defineProperty(out, 'pool', { enumerable: true, get: () => ((reads += 1), foreign(3)) });
    };
    add(extra({ ...PASS, holders: extra(PASS.holders as object), probe: extra(PASS.probe as object) }) as VerdictRecord);
    assert.equal(reads, 0);
    assert.deepEqual(storedVerdicts(db), [verdictCells(PASS)]);
  });
});

describe('repo-safety: pruneVerdicts', () => {
  const OLD = TEST_NOW - VERDICT_KEEP_MS;

  it('a row exactly 30 days old stays, one ms older goes; a younger one never; an empty table is 0', () => {
    assert.equal(prune(TEST_NOW), 0);
    seed([[1, OLD - 1], [2, OLD], [3, OLD + 1], [4, TEST_NOW], [5, TEST_NOW + 1], [6, 0]]);
    assert.equal(prune(TEST_NOW), 2);
    assert.deepEqual(ids(), [2, 3, 4, 5]);
    assert.equal(prune(TEST_NOW), 0);
    assert.equal(prune(TEST_NOW + 1), 1);
    assert.deepEqual(ids(), [3, 4, 5]);
  });

  it('before 30 days have passed since 1970 nothing is old; a time that is none is refused', () => {
    seed([[1, 0], [2, 1]]);
    for (const now of [0, 1, VERDICT_KEEP_MS - 1, VERDICT_KEEP_MS]) {
      assert.equal(prune(now), 0, String(now));
    }
    assert.equal(prune(VERDICT_KEEP_MS + 1), 1);
    for (const now of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMESTAMP_MS + 1, '5', 5n, null, undefined]) {
      refusedWrite(db, (tx) => pruneVerdicts(tx, now as number), 'param');
    }
    assert.deepEqual(ids(), [2]);
  });

  it('1,000 old rows go in one pass, of 1,001 one is left for the next, and a long absence is caught up pass by pass (U49)', () => {
    const old = (n: number): Iterable<readonly [number, number]> => Array.from({ length: n }, (_v, i) => [i + 1, i] as const);
    seed(old(1_000));
    assert.equal(prune(TEST_NOW), 1_000);
    assert.deepEqual(ids(), []);
    seed(old(1_001));
    assert.deepEqual([prune(TEST_NOW), ids(), prune(TEST_NOW), prune(TEST_NOW)], [1_000, [1_001], 1, 0]);
    seed([...old(2_500), [2_501, TEST_NOW]]);
    assert.deepEqual([prune(TEST_NOW), prune(TEST_NOW), prune(TEST_NOW), prune(TEST_NOW), ids()], [1_000, 1_000, 500, 0, [2_501]]);
  });

  it('one pass covers 1,000 ids from the oldest one, whatever their number', () => {
    seed([[500, 0], [501, TEST_NOW], [1_499, 0], [1_500, 0], [9_999, 0]]);
    assert.equal(prune(TEST_NOW), 2);
    assert.deepEqual(ids(), [501, 1_500, 9_999]);
    assert.equal(prune(TEST_NOW), 1); // from 501 on
    assert.deepEqual(ids(), [501, 9_999]);
  });

  it('it touches no other table', () => {
    db.transaction((tx) => {
      tx.run('INSERT INTO flow_baselines (hour) VALUES (0)');
      tx.run(
        "INSERT INTO flow_minutes (at, mint, minutes, coins, why, legs, buys, no_user_legs, sol_legs, distinct_buyers, distinct_sellers, left_out_legs, buy_lamports, sell_lamports) VALUES (0, ?, 1, 1, 'audited', 0, 0, 0, 0, 0, 0, 0, '0', '0')",
        mintOf(1),
      );
    });
    seed([[1, 0]]);
    assert.equal(prune(TEST_NOW), 1);
    assert.equal(db.all('SELECT at FROM flow_minutes').length, 1);
    assert.equal(db.all('SELECT hour FROM flow_baselines').length, 1);
  });
});
