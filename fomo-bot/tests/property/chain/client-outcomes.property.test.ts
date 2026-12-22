// Step 3h-1's client outcomes over random reads (PHASE3_DESIGN s.21.2, s.21.12): any sequence of reads, answers, denials,
// feeds and lock states through the real client (tests/unit/chain/outcome-fixtures.ts). For every call, worked out from
// what the caller got and what the budget was asked and settled, never from the code:
// - a read that is one request tells exactly one outcome: the caller's failure, or null, at the call's own method, feature
//   and priority, with the bytes settled for it (0 when nothing was sent);
// - chainTime tells one per request it asked the budget for, in their order (one, getSlot, at a closed gate; none when the
//   feed knows no slot); only the last can carry a failure, and only one its caller got (R165);
// - over a run the outcomes' bytes add up to every byte settled, so the data the P3 tally counts is what was spent;
// - the same run with a sink that throws, and with none, gives the same results, events, reports and settlements.
// Written before the code (D14). The readings are client-outcomes.test.ts's (R162 to R166).
// Planted bugs: only failures told; the gate, a refusal or a denial forgotten; told before the slot checks; told twice; the
// text's length for the bytes; the throw of the sink let through.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { CallOpts, Feature, ReadOutcome } from '../../../src/chain/client.ts';
import type { DenyReason } from '../../../src/chain/budget.ts';
import type { Priority } from '../../../src/chain/limits.ts';
import { MAINNET_GENESIS_HASH } from '../../../src/chain/providers.ts';
import type { ChainFailure, ChainResult } from '../../../src/chain/rpc.ts';
import type { ChainTimeReading } from '../../../src/chain/time.ts';
import { CALLS, DEVNET, FEED, REFUSED, good, nodeError, ok200, plain, result, rig, status, type Answer, type Rig, type SinkKind } from '../../unit/chain/outcome-fixtures.ts';

const READS = [...CALLS, ...REFUSED];
const ANSWERS: readonly (readonly [string, Answer])[] = [
  ['timeout', () => ({ kind: 'timeout', bytes: 77 })],
  ['transport', () => ({ kind: 'transport', bytes: 0 })],
  ['shutdown', () => ({ kind: 'shutdown', bytes: 0 })],
  ['too-large', () => ({ kind: 'too-large', bytes: 70_000 })],
  ['utf8', () => ({ kind: 'utf8', bytes: 13 })],
  ['429', () => status(429)],
  ['403', () => status(403)],
  ['502', () => status(502)],
  ['400', () => status(400)],
  ['html', () => ok200('<html>')],
  ['shape', (s) => result(s, { odd: 1n })],
  ['null', (s) => result(s, null)],
  ['id', (s) => result({ ...s, id: s.id + 9n }, null)],
  ...[429, -32602, -32005, -32004, -32007, -32603].map((code): readonly [string, Answer] => [`error ${String(code)}`, (s) => nodeError(s, code)]),
];

interface Step {
  /** An index into READS, or one of the two reads that are the client's own. */
  readonly read: number | 'chainTime' | 'verifyCluster';
  readonly priority: Priority;
  readonly feature: Feature;
  /** null: a good answer at the slots below. */
  readonly answer: number | null;
  /** The same for the second request of a chainTime. */
  readonly second: number | null;
  /** The answer's slot against the feed at 0. */
  readonly offset: number;
  readonly feed: number | null;
  readonly deny: DenyReason | null;
  readonly devnet: boolean;
}
const offsetArb = fc.oneof(fc.constant(0), fc.integer({ min: -3, max: 3 }), fc.constantFrom(-1_000, -151, -150, -76, -75, 150, 151, 1_000));
const answerArb = fc.option(fc.nat({ max: ANSWERS.length - 1 }), { nil: null, freq: 2 });
const stepArb: fc.Arbitrary<Step> = fc.record({
  read: fc.oneof({ weight: 8, arbitrary: fc.nat({ max: READS.length - 1 }) }, { weight: 3, arbitrary: fc.constant('chainTime' as const) }, { weight: 1, arbitrary: fc.constant('verifyCluster' as const) }),
  priority: fc.constantFrom<Priority>('P0', 'P1', 'P2', 'P3', 'P4'),
  feature: fc.constantFrom<Feature>('exit-marks', 'clock', 'safety', 'audit', 'anchors', 'twins'),
  answer: answerArb,
  second: answerArb,
  offset: offsetArb,
  feed: fc.option(offsetArb, { nil: null, freq: 9 }),
  deny: fc.oneof({ weight: 6, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.constantFrom<DenyReason>('method-cap', 'shed', 'data-cap', 'blocked') }),
  devnet: fc.boolean(),
});
/** `open`: whether the lock is opened first; a run may also open or latch it by itself. */
const runArb = fc.record({ open: fc.constantFrom(true, true, true, false), steps: fc.array(stepArb, { minLength: 1, maxLength: 25 }) });

type Got = ChainResult<unknown> | ChainTimeReading;
async function play(r: Rig, s: Step): Promise<Got> {
  r.contextSlot = FEED + BigInt(s.offset);
  r.txSlot = FEED + BigInt(s.offset);
  r.feed = s.feed === null ? null : FEED + BigInt(s.feed);
  r.deny = s.deny;
  r.genesis = s.devnet ? DEVNET : MAINNET_GENESIS_HASH;
  let n = 0;
  r.answer = (q, x) => {
    const pick = n === 0 ? s.answer : s.second;
    n += 1;
    return pick === null ? good(q, x) : (ANSWERS[pick] as readonly [string, Answer])[1](q, x);
  };
  const o: CallOpts = { priority: s.priority, feature: s.feature };
  if (s.read === 'chainTime') {
    return r.client.chainTime(o);
  }
  if (s.read === 'verifyCluster') {
    return r.client.verifyCluster();
  }
  const c = READS[s.read] as (typeof READS)[number];
  // getProgramAccounts has no P0
  return c.go(r.client, c.method === 'getProgramAccounts' && s.priority === 'P0' ? { ...o, priority: 'P1' } : o);
}

/** What one call must have told, from the caller's result and the budget's own record of it. */
function expected(s: Step, got: Got, asked: Rig['asked'], settled: Rig['settled']): ReadOutcome[] {
  const bytes = [...settled];
  const cost = asked.map((a) => (a.granted ? (bytes.shift()?.decodedBytes ?? NaN) : 0));
  if ('kind' in got) {
    const failure = got.kind === 'none' && got.why === 'failed' ? got.failure : null;
    const methods = asked.length > 0 ? asked.map((a) => a.method) : failure === null ? [] : (['getSlot'] as const);
    return methods.map((method, i) => ({ method, feature: s.feature, priority: s.priority, failure: i === methods.length - 1 ? failure : null, bytes: cost[i] ?? 0 }));
  }
  const failure: ChainFailure | null = got.ok ? null : got.failure;
  if (s.read === 'verifyCluster') {
    return [{ method: 'getGenesisHash', feature: 'boot', priority: 'P0', failure, bytes: cost[0] ?? 0 }];
  }
  const { method } = READS[s.read as number] as (typeof READS)[number];
  return [{ method, feature: s.feature, priority: method === 'getProgramAccounts' && s.priority === 'P0' ? 'P1' : s.priority, failure, bytes: cost[0] ?? 0 }];
}

describe('the read client\'s outcomes over random reads (3h-1)', () => {
  it('each call tells what its caller got, once per request, with the bytes it cost; a sink that throws, or none, changes nothing', async () => {
    const seen = new Map<string, number>();
    await fc.assert(
      fc.asyncProperty(runArb, async ({ open, steps }) => {
        const rigs = (['keeps', 'throws', 'none'] as const satisfies readonly SinkKind[]).map((sink) => rig({ sink }));
        const [r, angry, without] = rigs as [Rig, Rig, Rig];
        if (open) {
          for (const x of rigs) {
            await x.client.verifyCluster();
          }
        }
        for (const s of steps) {
          const from = { asked: r.asked.length, settled: r.settled.length, outcomes: r.outcomes.length };
          const got = await play(r, s);
          const want = expected(s, got, r.asked.slice(from.asked), r.settled.slice(from.settled));
          assert.deepEqual(r.outcomes.slice(from.outcomes).map(plain), want);
          assert.deepEqual(await play(angry, s), got, 'a sink that throws');
          assert.deepEqual(await play(without, s), got, 'no sink');
          for (const o of want) {
            const k = o.failure?.kind ?? 'answered';
            seen.set(k, (seen.get(k) ?? 0) + 1);
          }
        }
        for (const x of [angry, without]) {
          assert.deepEqual([x.events, x.reports, x.settled, x.sent], [r.events, r.reports, r.settled, r.sent]);
        }
        assert.deepEqual(angry.outcomes, r.outcomes);
        const sum = (list: readonly number[]): number => list.reduce((a, b) => a + b, 0);
        assert.equal(sum(r.outcomes.map((o) => o.bytes)), sum(r.settled.map((s) => s.decodedBytes)), 'every byte settled is told once');
      }),
      { numRuns: 300 },
    );
    const kinds = ['answered', 'unverified', 'wrong-cluster', 'blocked', 'shutdown', 'timeout', 'transport', 'too-large', 'denied', 'rate-limited', 'http', 'bad-response', 'our-bug', 'node-behind', 'not-readable', 'stale', 'rpc'];
    assert.deepEqual([...seen.keys()].sort(), [...kinds].sort(), 'every kind of failure was met');
  });
});
