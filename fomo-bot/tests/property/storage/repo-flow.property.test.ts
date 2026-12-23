// storage/repo-flow.ts over random samples and hours (docs/PHASE3_DESIGN.md s.22.3 and s.22.11, step 3i-2): every valid
// sample is stored whole and each cell equals its field; one broken or planted field in any row and none of it is there; the
// hours come back as a plain model says; and the pruning, against its model, never takes a row younger than its keep.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { base58Of, base64UrlOf } from '../../../src/core/encode.ts';
import { FLOW_KEEP_MS, HOUR_KEEP_MS, addFlowSample, addHour, pruneFlow, readHours } from '../../../src/storage/repo-flow.ts';
import { TEST_NOW, migratedDb } from '../../unit/storage/helpers.ts';
import {
  DAY,
  FLOW_EDGES,
  HOUR,
  HOUR_EDGES,
  badCases,
  clear,
  flowRowsOf,
  hourArb,
  hourCells,
  refusedWrite,
  sampleArb,
  sampleOf,
  storedFlow,
  storedHours,
  withField,
  type Refusal,
} from '../../unit/storage/record-fixtures.ts';

const db = migratedDb();
after(() => db.close());

const bytes = (n: number): fc.Arbitrary<Uint8Array> => fc.uint8Array({ minLength: n, maxLength: n });
const planted: fc.Arbitrary<readonly [string, Refusal]> = fc.oneof(
  bytes(32).map((b): readonly [string, Refusal] => [base58Of(b), 'address']),
  bytes(64).map((b): readonly [string, Refusal] => [base58Of(b), 'address']),
  bytes(16).map((b): readonly [string, Refusal] => [base64UrlOf(b), 'param']),
  fc.array(fc.constantFrom('Ab1_', 'x-0/', 'Zz9+', '00Oo'), { minLength: 16, maxLength: 40 }).map((xs): readonly [string, Refusal] => [xs.join(''), 'secret']),
);
const FIELDS = Object.keys(FLOW_EDGES).filter((f) => f !== 'mint');

describe('repo-flow over random samples and hours', () => {
  it('P: every valid sample is stored whole, and each cell read by plain SQL equals its field; a later one beside it, an older one not', () => {
    fc.assert(
      fc.property(sampleArb, sampleArb, (a, b) => {
        clear(db);
        assert.equal(
          db.transaction((tx) => addFlowSample(tx, a)),
          true,
        );
        assert.equal(
          db.transaction((tx) => addFlowSample(tx, b)),
          b.at > a.at,
        );
        assert.deepEqual(storedFlow(db), b.at > a.at ? flowRowsOf(a, b) : flowRowsOf(a));
      }),
      { numRuns: 300 },
    );
  });

  it('P: one field of one row broken, or an address, a signature, a key-like text or a tag in it: its error, and no row of the sample', () => {
    clear(db);
    const cases = fc.oneof(
      fc.constantFrom(...badCases(FLOW_EDGES)).map(([field, value]) => ({ field, value, want: 'param' as Refusal, texts: [] as string[] })),
      fc.tuple(fc.constantFrom(...FIELDS), planted).map(([field, [value, want]]) => ({ field, value, want, texts: [value] })),
    );
    fc.assert(
      fc.property(sampleArb, fc.nat(), cases, (s, at, { field, value, want, texts }) => {
        const rows = s.rows.map((r, i) => (i === at % s.rows.length ? withField(r, field, value) : r));
        refusedWrite(db, (tx) => addFlowSample(tx, { ...s, rows }), want, texts);
      }),
      { numRuns: 1_000 },
    );
  });

  it('P: every valid hour is stored once, the first one stays; one broken field and nothing is written', () => {
    fc.assert(
      fc.property(hourArb, hourArb, fc.constantFrom(...badCases(HOUR_EDGES)), (a, b, [field, value]) => {
        clear(db);
        const again = { ...b, hourUtcMs: a.hourUtcMs };
        assert.deepEqual(
          db.transaction((tx) => [addHour(tx, a), addHour(tx, again)]),
          [true, false],
        );
        assert.deepEqual(storedHours(db), [hourCells(a)]);
        refusedWrite(db, (tx) => addHour(tx, withField(b, field, value)), 'param');
      }),
      { numRuns: 500 },
    );
  });

  it('P: readHours gives the hours of the seven days before now, oldest first, exactly as they were stored', () => {
    const base = Math.floor(TEST_NOW / HOUR);
    const near = fc.record({ hour: hourArb, n: fc.integer({ min: base - 200, max: base + 5 }) }).map(({ hour, n }) => ({ ...hour, hourUtcMs: n * HOUR }));
    fc.assert(
      fc.property(fc.uniqueArray(near, { selector: (h) => h.hourUtcMs, maxLength: 60 }), fc.oneof(fc.constant(0), fc.integer({ min: -2 * HOUR, max: 2 * HOUR })), (hours, d) => {
        clear(db);
        db.transaction((tx) => {
          hours.forEach((h) => addHour(tx, h));
        });
        const now = TEST_NOW + d;
        assert.deepEqual(
          readHours(db, now),
          hours.filter((h) => h.hourUtcMs >= now - 7 * DAY && h.hourUtcMs < now).sort((a, b) => a.hourUtcMs - b.hourUtcMs),
        );
      }),
      { numRuns: 300 },
    );
  });

  it('P: a pass deletes exactly the samples past their keep within an hour of the oldest, and every hour past its own; never a younger row', () => {
    const FLOW_OLD = TEST_NOW - FLOW_KEEP_MS;
    const HOURS_OLD = TEST_NOW - HOUR_KEEP_MS;
    const at = fc.oneof(
      fc.integer({ min: -3, max: 3 }).map((d) => FLOW_OLD + d),
      fc.integer({ min: -3 * HOUR, max: HOUR }).map((d) => FLOW_OLD + d),
      fc.integer({ min: 0, max: TEST_NOW }),
    );
    fc.assert(
      fc.property(fc.uniqueArray(at, { maxLength: 12 }), fc.uniqueArray(fc.integer({ min: -30, max: 30 }), { maxLength: 12 }), (times, hours) => {
        clear(db);
        let flow = times.toSorted((a, b) => a - b);
        let hour = hours.map((h) => HOURS_OLD + h * HOUR).sort((a, b) => a - b);
        db.transaction((tx) => {
          flow.forEach((t) => addFlowSample(tx, sampleOf(1, { at: t })));
          hour.forEach((h) => addHour(tx, { hourUtcMs: h, markerPerMin: 1, decodeShareBps: null, signerRatioBps: null, feeRatioBps: null }));
        });
        for (let pass = 0; pass < 3; pass += 1) {
          const first = flow[0] ?? 0;
          const flowStay = flow.filter((t) => t >= FLOW_OLD || t >= first + HOUR);
          const hourStay = hour.filter((h) => h >= HOURS_OLD);
          assert.deepEqual(
            db.transaction((tx) => pruneFlow(tx, TEST_NOW)),
            { flow: 3 * (flow.length - flowStay.length), hours: hour.length - hourStay.length },
          );
          assert.deepEqual([...new Set(storedFlow(db).map((r) => Number(r['at'])))], flowStay);
          assert.deepEqual(storedHours(db).map((r) => Number(r['hour'])), hourStay);
          [flow, hour] = [flowStay, hourStay];
        }
      }),
      { numRuns: 300 },
    );
  });
});
