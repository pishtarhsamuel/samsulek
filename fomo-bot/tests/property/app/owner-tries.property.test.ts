// The owner's ten orders against a small model (docs/PHASE3_DESIGN.md s.24.23, P208, P209 and P222; step 3k-5a): whatever
// orders a position had, stamped with one request, another or none, failed, expired, landed or still in flight, at times that
// go forward and back, ownerTriesOf is the number of settled ones with the stamp after the last landing, and T1 answers an
// owner's exit by it: under ten it decides as always, from ten on it writes nothing. Written before the code. Reading:
// - R606: an order in flight at the end is asked too: under ten T1 refuses the second sale (recorded, as today), from ten on
//   it is spent before that question.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { approveExitTx } from '../../../src/app/approve-tx.ts';
import { readPosition } from '../../../src/storage/repo-book.ts';
import { ownerTriesOf } from '../../../src/storage/repo-orders.ts';
import { dump } from '../../unit/storage/helpers.ts';
import { exitOrder, landBuy } from '../../unit/storage/landed-buy.ts';
import { confirmed, overDb, pair, positionOf } from '../../unit/storage/requests-world.ts';
import { exitRequest, txWorld } from '../../unit/app/tx-world.ts';
import { T } from '../../unit/app/world.ts';

const ID = positionOf(1);
const OTHER = positionOf(2);
type End = 'failed' | 'expired' | 'landed';
interface Step {
  /** Mostly the /panic's (1); the /sell's (2), the bot's own (0). */
  readonly by: 0 | 1 | 2;
  readonly end: End;
  readonly at: number;
  /** An order of the other position in between, under the same /panic. */
  readonly other: boolean;
}
const step: fc.Arbitrary<Step> = fc.record({
  by: fc.constantFrom(1 as const, 1 as const, 1 as const, 1 as const, 2 as const, 0 as const),
  end: fc.oneof({ weight: 9, arbitrary: fc.constant<End>('failed') }, { weight: 4, arbitrary: fc.constant<End>('expired') }, { weight: 1, arbitrary: fc.constant<End>('landed') }),
  at: fc.integer({ min: 0, max: 7_200_000 }),
  other: fc.boolean(),
});

describe("the owner's ten orders (step 3k-5a)", () => {
  it('property: the count is the model\'s, and T1 stops exactly from ten on (P: by time; P: the landing passed over; P: in flight counted; P: at nine or eleven)', () => {
    const seen = { spent: 0, sold: 0, ten: 0, landed: 0, inFlight: 0 };
    fc.assert(
      fc.property(fc.array(step, { minLength: 6, maxLength: 24 }), fc.constantFrom(null, null, 'approved' as const, 'submitted' as const), (steps, inFlight) => {
        const w = txWorld();
        try {
          const rows = overDb(w.db);
          pair(rows);
          for (const [id, mint] of [[ID, 'MintA'], [OTHER, 'MintB']] as const) {
            landBuy(w.db, { id, mint, pool: 'PoolA', openedAt: T - 86_400_000 });
          }
          confirmed(rows, 1, 'panic');
          confirmed(rows, 2, 'sell', { position_id: ID });
          const want = [0, 0, 0]; // by request; 0 is the bot's own, never asked
          const order = (positionId: string, by: number, status: End | 'approved' | 'submitted', at: number): void =>
            exitOrder(w.db, { positionId, pool: 'PoolA', venue: 'pumpswap', status, units: 1_000n, fee: 5_000n, at: T - 80_000_000 + at, inputs: by === 0 ? { value: 1n } : { value: 1n, ownerRequest: by } });
          for (const s of steps) {
            order(ID, s.by, s.end, s.at);
            if (s.end === 'landed') {
              want.fill(0);
              seen.landed += 1;
            } else {
              want[s.by] = (want[s.by] ?? 0) + 1;
            }
            if (s.other) {
              order(OTHER, 1, s.end, s.at);
            }
            assert.deepEqual([ownerTriesOf(w.db, ID, 1), ownerTriesOf(w.db, ID, 2)], [want[1], want[2]]);
          }
          if (inFlight !== null) {
            order(ID, 1, inFlight, 0);
            seen.inFlight += 1;
          }
          for (const requestId of [1, 2]) {
            const tries = want[requestId] ?? 0;
            assert.equal(ownerTriesOf(w.db, ID, requestId), tries);
            const { exitSeq, tokenUnits } = readPosition(w.db, ID);
            const before = dump(w.db);
            const out = approveExitTx(w.deps, exitRequest(w.deps, ID, { origin: { kind: 'owner', requestId } }, { inAmount: tokenUnits, orderId: `order-${requestId}` }));
            if (tries >= 10) {
              assert.deepEqual({ ...out }, { kind: 'not-run', code: 'error:owner-order-spent' });
              assert.equal(dump(w.db), before);
              seen.spent += 1;
              seen.ten += tries === 10 ? 1 : 0;
            } else {
              assert.ok(out.kind === 'approved' || (out.kind === 'refused' && out.problems.includes('exit-in-flight')), out.kind);
              assert.equal(readPosition(w.db, ID).exitSeq, exitSeq + 1);
              seen.sold += 1;
            }
          }
          assert.deepEqual(w.alerts.seen.filter((a) => a.severity === 'bug'), []);
        } finally {
          w.db.close();
        }
      }),
      { numRuns: 120, seed: 3_050 },
    );
    // the property met what it is about
    assert.ok(seen.spent >= 15 && seen.ten >= 3 && seen.sold >= 60 && seen.landed >= 30 && seen.inFlight >= 20, JSON.stringify(seen));
  });
});
