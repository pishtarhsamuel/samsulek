// Step 3g-1 (PHASE3_DESIGN s.20.1, s.20.19's 3g-1 list): ingest/logs.ts now names a frame of either router label
// ('dflow', 'okx-router'; venues/labels.ts), so a simulated sell whose first `failed` line is such a frame reaches the
// probe with a label as its program. Labels are never money (decision 1): the probe judges that failure as any program
// outside its table, 'other', and keeps no label name in its result (P: a label added to its table). Written before the
// change (D14) over probe-fixtures.ts's harness; the router ids are imported from venues/labels.ts (A8).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ROUTER_LABELS } from '../../../src/venues/labels.ts';
import { expectCheck, failText, failWith, harness, prefixLines, pworld, show, venueId, type Outcome, type PWorldSpec } from './probe-fixtures.ts';

const CURVE: PWorldSpec = { venue: 'pump-curve', program: 'token-2022' };
const SWAP: PWorldSpec = { venue: 'pumpswap', program: 'token-2022' };

/** One probe over one qualified holder, its simulation a failure whose first `failed` line is `id` at depth 2 inside the sell. */
async function failingIn(spec: PWorldSpec, id: string, code: number): Promise<Outcome> {
  const pw = pworld({ ...spec, candidates: 1 });
  const h = harness(pw);
  const v = venueId(pw);
  const e = failText(code);
  const lines = [...prefixLines(pw), `Program ${v} invoke [1]`, `Program ${id} invoke [2]`, `Program ${id} failed: ${e}`, `Program ${v} failed: ${e}`];
  h.script.simulate = failWith(h, 'other', code, { lines });
  const o = await h.run();
  assert.deepEqual(h.errors, [], 'the fixture decoded every transaction');
  return o;
}

describe("the probe judges a label-named failing program as 'other' (s.20.1; decision 1: labels, never money)", () => {
  it('both labels are here, so no loop in this file is vacuous', () => {
    assert.deepEqual(Object.keys(ROUTER_LABELS), ['dflow', 'okx-router']);
  });

  for (const [label, id] of Object.entries(ROUTER_LABELS) as [string, string][]) {
    for (const spec of [CURVE, SWAP]) {
      // codes of every class in the table: a Token honeypot (17), a balance (1), a pump.fun curve-complete (6005), a
      // PumpSwap venue-disabled (6021), probe-wrong ranges (100, 6001) and the pump-fees span (0)
      for (const code of [0, 1, 17, 100, 6001, 6005, 6021]) {
        it(`P: a label added to its table: ${label} failing with ${code} on ${spec.venue ?? '?'} is {why: code, program: other}`, async () => {
          const o = await failingIn(spec, id, code);
          expectCheck(o, 'reject', 'probe-inconclusive', { why: 'code', program: 'other', code, attempts: 1, tried: 1 });
          assert.equal(o.summary.outcome, 'inconclusive');
          assert.ok(!show(o).includes(label) && !show(o).includes(id.slice(0, 12)), `no label name or id in the result: ${show(o)}`);
        });
      }
    }
  }

  it('the same answer as a synthetic program outside the table, for both labels and both venues', async () => {
    for (const id of Object.values(ROUTER_LABELS) as string[]) {
      for (const spec of [CURVE, SWAP]) {
        const pw = pworld({ ...spec, candidates: 1 });
        const h = harness(pw);
        h.script.simulate = failWith(h, 'other', 6023);
        const unlisted = await h.run();
        const labelled = await failingIn(spec, id, 6023);
        assert.deepEqual(labelled.check, unlisted.check, `${spec.venue ?? '?'}: ${show(labelled)}`);
      }
    }
  });
});
