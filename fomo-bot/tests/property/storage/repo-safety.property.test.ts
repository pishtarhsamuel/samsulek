// storage/repo-safety.ts over random records (docs/PHASE3_DESIGN.md s.22.3 and s.22.11, step 3i-2): every valid record is
// stored and each cell equals its field; one broken field and nothing is written; a random address, signature, key-like
// text or tag planted in any field meets its own error and no row; and a pass of the pruning, against a plain model of its
// two bounds, never takes a row younger than its keep.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { base58Of, base64UrlOf } from '../../../src/core/encode.ts';
import { VERDICT_KEEP_MS, addVerdict, pruneVerdicts } from '../../../src/storage/repo-safety.ts';
import { TEST_NOW, migratedDb } from '../../unit/storage/helpers.ts';
import { PASS, VERDICT_EDGES, badCases, clear, mintOf, refusedWrite, storedVerdicts, verdictArb, verdictCells, withField, type Refusal } from '../../unit/storage/record-fixtures.ts';

const db = migratedDb();
after(() => db.close());

/** A path into `holders` or `probe` needs the part to be there. */
const whole = <T extends { readonly holders: unknown; readonly probe: unknown }>(r: T): T => ({ ...r, holders: r.holders ?? PASS.holders, probe: r.probe ?? PASS.probe });
const bytes = (n: number): fc.Arbitrary<Uint8Array> => fc.uint8Array({ minLength: n, maxLength: n });
const planted: fc.Arbitrary<readonly [string, Refusal]> = fc.oneof(
  bytes(32).map((b): readonly [string, Refusal] => [base58Of(b), 'address']),
  bytes(64).map((b): readonly [string, Refusal] => [base58Of(b), 'address']),
  bytes(16).map((b): readonly [string, Refusal] => [base64UrlOf(b), 'param']),
  fc.array(fc.constantFrom('Ab1_', 'x-0/', 'Zz9+', '00Oo'), { minLength: 16, maxLength: 40 }).map((xs): readonly [string, Refusal] => [xs.join(''), 'secret']),
  fc.tuple(fc.constantFrom('sk-ant-', 'my secret ', 'ApiKey=', 'token='), fc.string({ maxLength: 8 })).map(([a, b]): readonly [string, Refusal] => [a + b, 'secret']),
);
const FIELDS = Object.keys(VERDICT_EDGES).filter((f) => !['mint', 'holders', 'probe'].includes(f));

describe('repo-safety over random records', () => {
  it('P: every valid record is stored, and each cell read by plain SQL equals its field', () => {
    fc.assert(
      fc.property(fc.array(verdictArb, { minLength: 1, maxLength: 4 }), (records) => {
        clear(db);
        db.transaction((tx) => {
          records.forEach((r) => addVerdict(tx, r));
        });
        assert.deepEqual(storedVerdicts(db), records.map(verdictCells));
      }),
      { numRuns: 1_000 },
    );
  });

  it('P: a valid record with one field broken is refused with nothing written', () => {
    fc.assert(
      fc.property(verdictArb, fc.constantFrom(...badCases(VERDICT_EDGES)), (r, [path, value]) => {
        refusedWrite(db, (tx) => addVerdict(tx, withField(whole(r), path, value)), 'param');
      }),
      { numRuns: 1_000 },
    );
  });

  it('P (C22, C61, C64): an address, a signature, a key-like text or a tag in one field: its own error, no row, and no word of it in the message', () => {
    fc.assert(
      fc.property(verdictArb, fc.constantFrom(...FIELDS), planted, (r, path, [text, want]) => {
        refusedWrite(db, (tx) => addVerdict(tx, withField(whole(r), path, text)), want, [text]);
      }),
      { numRuns: 1_000 },
    );
  });

  it('P: a pass deletes exactly the rows past their keep among the 1,000 ids from the oldest, so never a younger one', () => {
    const OLD = TEST_NOW - VERDICT_KEEP_MS;
    const time = fc.oneof(fc.integer({ min: -3, max: 3 }).map((d) => OLD + d), fc.integer({ min: 0, max: TEST_NOW }));
    fc.assert(
      fc.property(fc.uniqueArray(fc.record({ id: fc.integer({ min: 1, max: 2_500 }), at: time }), { selector: (r) => r.id, maxLength: 30 }), (rows) => {
        clear(db);
        db.transaction((tx) => {
          for (const { id, at } of rows) {
            tx.run("INSERT INTO safety_verdicts (id, at, mint, venue, verdict, reason) VALUES (?, ?, ?, 'pump-curve', 'reject', 'internal')", BigInt(id), BigInt(at), mintOf(1));
          }
        });
        let left = rows.toSorted((a, b) => a.id - b.id);
        for (let pass = 0; pass < 4; pass += 1) {
          const first = left[0]?.id ?? 0;
          const stay = left.filter((r) => r.at >= OLD || r.id >= first + 1_000);
          assert.equal(
            db.transaction((tx) => pruneVerdicts(tx, TEST_NOW)),
            left.length - stay.length,
          );
          assert.deepEqual(db.all('SELECT id FROM safety_verdicts ORDER BY id').map((r) => Number(r['id'])), stay.map((r) => r.id));
          left = stay;
        }
      }),
      { numRuns: 500 },
    );
  });
});
