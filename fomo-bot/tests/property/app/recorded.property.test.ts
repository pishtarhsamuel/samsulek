// The property of app/data-plane.ts's `recorded`, step 3i-4 (PHASE3_DESIGN s.22.5, s.22.11; P162): over any verdict and any
// recorder, what comes out is a pass only if the recorder said exactly `true`; else a reject that entryVerdictOf refuses, and
// everything that is no pass comes out as the very object that went in. Written from the text before the code (D14).
// Planted bugs: a truthy answer taken; a throw taken for a yes; the pass of the cache changed; a reject voided.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { buyCapsOf } from '../../../src/app/caps.ts';
import { entryVerdictOf, recorded, type PlaneRecords } from '../../../src/app/data-plane.ts';
import { DEFAULT_TUNABLES } from '../../../src/config/tunables.ts';
import type { SafetyService } from '../../../src/safety/cache.ts';
import type { VetRequest, VetVerdict } from '../../../src/safety/vet.ts';
import { memoryRecords } from '../../unit/app/data-plane-world.ts';
import { RENT } from '../../unit/app/tx-world.ts';
import { VERSION, WALL_NOW, rejectOf, show, verdictOf } from '../../unit/safety/vet-fixtures.ts';

const RESERVE = buyCapsOf(DEFAULT_TUNABLES, RENT).reserve;

describe('recorded: a pass only when the recorder said true', () => {
  it('any verdict, any recorder, any answer of it or a throw', async () => {
    const verdict = fc.oneof(
      { weight: 4, arbitrary: fc.record({ checkedAt: fc.integer({ min: WALL_NOW - 100_000, max: WALL_NOW }), slot: fc.constantFrom(null, 1_000n), index: fc.nat({ max: 5 }) }).map(({ index, ...o }) => verdictOf(o, index)) },
      { weight: 2, arbitrary: fc.constantFrom<'too-young' | 'read-failed' | 'internal'>('too-young', 'read-failed', 'internal').map((c) => rejectOf(c)) },
      { weight: 1, arbitrary: fc.constantFrom('queue-full', 'voided').map((busy) => rejectOf('too-young', { reason: 'busy', busy })) },
      { weight: 1, arbitrary: fc.constantFrom('queue-full', 'voided').map((busy) => verdictOf({ busy })) },
      { weight: 1, arbitrary: fc.constant<'bad-request'>('bad-request') },
    );
    const answer = fc.oneof(
      { weight: 3, arbitrary: fc.constant<unknown>(true) },
      { weight: 2, arbitrary: fc.constantFrom<unknown>(false, null, undefined, 1, 'true', 'pass') },
      { weight: 1, arbitrary: fc.anything() },
    );
    let passes = 0;
    await fc.assert(
      fc.asyncProperty(verdict, answer, fc.constantFrom<'answers' | 'throws' | 'none'>('answers', 'answers', 'answers', 'throws', 'none'), async (v, said, how) => {
        const records: PlaneRecords | null =
          how === 'none'
            ? null
            : {
                ...memoryRecords(),
                verdict: (): boolean => {
                  if (how === 'throws') {
                    throw said;
                  }
                  return said as boolean;
                },
              };
        const before = show(v);
        const s = { vet: () => Promise.resolve(v), voidVenue: () => undefined, voidAll: () => undefined } as SafetyService;
        const got = await recorded(s, records).vet({} as VetRequest);
        assert.equal(show(v), before, 'what went in is not touched');
        const wasPass = v !== 'bad-request' && v.verdict === 'pass' && v.busy === null;
        const isStored = how === 'answers' && said === true;
        if (!wasPass || isStored) {
          assert.equal(got, v, 'the same object');
          passes += wasPass ? 1 : 0;
          return;
        }
        assert.ok(typeof got === 'object' && Object.isFrozen(got));
        assert.deepEqual(got, { ...(v as VetVerdict), verdict: 'reject', reason: 'busy', busy: 'voided', expiresAt: (v as VetVerdict).checkedAt });
        for (const at of [WALL_NOW, (v as VetVerdict).checkedAt]) {
          assert.equal(entryVerdictOf(got, at, VERSION, RESERVE), null);
        }
      }),
      { numRuns: 1_000 },
    );
    assert.ok(passes > 50, `passes were seen: ${String(passes)}`);
  });
});
