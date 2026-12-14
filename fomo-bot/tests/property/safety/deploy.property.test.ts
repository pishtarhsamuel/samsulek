// Property tests of safety/deploy.ts's watch, step 3e-2 (PHASE3_DESIGN s.18.2, s.18.3, s.18.11). Written from the design
// text before the code exists (D14). Random sequences of vets on both venues, with the monotonic clock moved forward
// (often to 599,999 and 600,000 ms) and back, the chain's four ProgramData changed (missing, another owner, a bad layout,
// another slot) and put back, and read failures of every kind injected. After every check these invariants hold:
// (1) never a throw or a rejected promise; a frozen 'deploy' CheckResult that passes the address scan; at most one read,
//     always the four keys in DEPLOY_RULES.order with slice {0, 45} at P1 'safety';
// (2) a venue with a latched program gets `venue-changed` for the first latched program of VENUE_PROGRAMS in
//     DEPLOY_RULES.order, with its first why, and no read;
// (3) a failed read gives s.18.2's error and latches nothing;
// (4) a good read latches exactly the changed programs not yet latched, and the result is the venue's reject or a pass;
// (5) a check with no read and no latch passes, and only within 600,000 ms (age at least 0) of a good read that latched
//     nothing new; a check of an unlatched venue within that window of the most recent read, when that read was good and
//     found all four unchanged, makes no read (deploy.test.ts R2: a read holding only old changes may or may not be
//     cached; a failed read since the last good one may or may not make the watch read again);
// (6) latches never clear; each latched program has had exactly one note per affected venue and one void.
// fast-check prints the seed and the shrunk case.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { ReadClient } from '../../../src/chain/client.ts';
import type { Account } from '../../../src/chain/decode.ts';
import type { ChainResult } from '../../../src/chain/rpc.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { address, type Address, type Slot } from '../../../src/core/solana.ts';
import type { Lamports } from '../../../src/core/units.ts';
import type { Venue } from '../../../src/risk/plan.ts';
import { createDeployWatch, type DeployProgram, type DeployWhy } from '../../../src/safety/deploy.ts';
import type { CheckResult } from '../../../src/safety/policy.ts';
import { synthBytes, synthKey } from '../../unit/ingest/pool-fixtures.ts';
import { FAILURES } from '../../unit/safety/holder-fixtures.ts';

fc.configureGlobal({ numRuns: 300 }); // async sequences of up to 30 checks each

const ORDER: readonly DeployProgram[] = ['pump', 'pumpswap', 'pump-fees', 'token-2022'];
/** VERIFIED_FACTS s.17 (C92): the ProgramData PDAs, their full lengths and the deploy slots. */
const C92: Readonly<Record<DeployProgram, { readonly pda: Address; readonly space: number; readonly slot: bigint }>> = {
  pump: { pda: address('B5MvUwXdiW1NMM6QFFD3ssPKBujD4zMohncbM73Z2BQu'), space: 10_485_760, slot: 477_469_970n },
  pumpswap: { pda: address('6naEzKeUuFh1Jeeu51NXQgr5qkXgXtc9WKNct4xynVJc'), space: 10_485_760, slot: 477_469_907n },
  'pump-fees': { pda: address('75Uu23mqWBb8LM8vDppqC1mQAnCcBuLXhVaDezVMQLRw'), space: 948_989, slot: 471_854_409n },
  'token-2022': { pda: address('DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY'), space: 1_382_061, slot: 460_497_271n },
};
const KEYS = ORDER.map((p) => C92[p].pda);
const OPTS = { priority: 'P1', feature: 'safety', slice: { offset: 0, length: 45 } };
const VENUE_OF: Readonly<Record<'pump-curve' | 'pumpswap', readonly DeployProgram[]>> = { 'pump-curve': ['pump', 'pump-fees', 'token-2022'], pumpswap: ['pumpswap', 'pump-fees', 'token-2022'] };
const AFFECTS: Readonly<Record<DeployProgram, readonly Venue[]>> = { pump: ['pump-curve'], pumpswap: ['pumpswap'], 'pump-fees': ['pump-curve', 'pumpswap'], 'token-2022': ['pump-curve', 'pumpswap'] };
const LOADER = address('BPFLoaderUpgradeab1e11111111111111111111111');

type State = 'good' | 'missing' | 'owner' | 'layout' | 'slot-up' | 'slot-down';
const STATES: readonly State[] = ['good', 'missing', 'owner', 'layout', 'slot-up', 'slot-down'];
const whyOf = (s: State): DeployWhy | null => (s === 'good' ? null : s === 'slot-up' || s === 'slot-down' ? 'slot' : s);
const slotOf = (p: DeployProgram, s: State): bigint => (s === 'slot-up' ? C92[p].slot + 1n : s === 'slot-down' ? C92[p].slot - 7n : C92[p].slot);

function accountOf(p: DeployProgram, s: State): Account | null {
  if (s === 'missing') {
    return null;
  }
  const d = new Uint8Array(45);
  const view = new DataView(d.buffer);
  view.setUint32(0, s === 'layout' ? 4 : 3, true);
  view.setBigUint64(4, slotOf(p, s), true);
  d[12] = 1;
  d.set(synthBytes(ORDER.indexOf(p), 72), 13);
  return Object.freeze({ lamports: 1n as Lamports, owner: s === 'owner' ? synthKey(ORDER.indexOf(p), 72) : LOADER, executable: false, rentEpoch: 0n, space: C92[p].space, data: d });
}

type Fail = 'throw' | 'reject' | 'stale' | 'timeout' | 'denied' | 'unjudged' | 'no-context' | 'short';
const FAILS: readonly Fail[] = ['throw', 'reject', 'stale', 'timeout', 'denied', 'unjudged', 'no-context', 'short'];
const errorOf = (f: Fail): { code: 'read-failed' | 'stale-read'; why: string } =>
  f === 'throw' || f === 'reject'
    ? { code: 'read-failed', why: 'throw' }
    : f === 'stale'
      ? { code: 'stale-read', why: 'stale' }
      : f === 'unjudged'
        ? { code: 'stale-read', why: 'unjudged' }
        : f === 'no-context'
          ? { code: 'read-failed', why: 'no-context' }
          : f === 'short'
            ? { code: 'read-failed', why: 'length' }
            : { code: 'read-failed', why: f };

interface Step {
  readonly advance: number;
  readonly venue: 'pump-curve' | 'pumpswap';
  readonly set: { readonly program: DeployProgram; readonly state: State } | null;
  readonly fail: Fail | null;
}

const stepArb: fc.Arbitrary<Step> = fc.record({
  advance: fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 0, max: 400_000 }) },
    { weight: 2, arbitrary: fc.constantFrom(0, 1, 599_999, 600_000, 600_001) },
    { weight: 1, arbitrary: fc.integer({ min: -700_000, max: -1 }) },
  ),
  venue: fc.constantFrom('pump-curve' as const, 'pumpswap' as const),
  // about one step in four changes one program (back to good in a third of those), one in five injects a failure
  set: fc.oneof(
    { weight: 3, arbitrary: fc.constant(null) },
    {
      weight: 1,
      arbitrary: fc.record({
        program: fc.constantFrom(...ORDER),
        state: fc.oneof({ weight: 5, arbitrary: fc.constant<State>('good') }, { weight: 10, arbitrary: fc.constantFrom(...STATES) }),
      }),
    },
  ),
  fail: fc.oneof({ weight: 4, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.constantFrom(...FAILS) }),
});

interface GoodRead {
  readonly t: number;
  readonly newLatch: boolean;
  readonly allGood: boolean;
}

describe('the deploy watch over random sequences: the invariants of s.18.2 and s.18.3', () => {
  it('(1) to (6) after every check', async () => {
    let passesFromCache = 0;
    let rejects = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 30 }), async (steps) => {
        const chain: Record<DeployProgram, State> = { pump: 'good', pumpswap: 'good', 'pump-fees': 'good', 'token-2022': 'good' };
        let now = 10_000_000;
        let pendingFail: Fail | null = null;
        const calls: { keys: Address[]; opts: unknown }[] = [];
        const notes: string[] = [];
        const voids: string[] = [];
        const accounts = (keys: readonly Address[], opts: unknown): Promise<ChainResult<readonly (Account | null)[]>> => {
          calls.push({ keys: [...keys], opts: structuredClone(opts) });
          const f = pendingFail;
          pendingFail = null;
          const value = ORDER.map((p) => accountOf(p, chain[p]));
          const ok = (o: { judged?: boolean; contextSlot?: bigint | null; value?: readonly (Account | null)[] } = {}): ChainResult<readonly (Account | null)[]> => ({
            ok: true,
            value: o.value ?? value,
            contextSlot: (o.contextSlot === undefined ? 481_447_988n : o.contextSlot) as Slot | null,
            latencyMs: 5,
            judged: o.judged ?? true,
          });
          switch (f) {
            case null:
              return Promise.resolve(ok());
            case 'throw':
              throw new Error('a transport bug');
            case 'reject':
              return Promise.reject(new Error('a rejected read'));
            case 'stale':
              return Promise.resolve({ ok: false, failure: FAILURES.stale });
            case 'timeout':
              return Promise.resolve({ ok: false, failure: FAILURES.timeout });
            case 'denied':
              return Promise.resolve({ ok: false, failure: FAILURES.denied });
            case 'unjudged':
              return Promise.resolve(ok({ judged: false }));
            case 'no-context':
              return Promise.resolve(ok({ contextSlot: null }));
            case 'short':
              return Promise.resolve(ok({ value: value.slice(0, 3) }));
          }
        };
        const watch = createDeployWatch({
          client: { accounts } as unknown as Pick<ReadClient, 'accounts'>,
          mono: { nowMs: (): number => now },
          notes: { deployChanged: (v: Venue, p: DeployProgram): void => void notes.push(`${v}:${p}`) },
          voidVenues: (vs: readonly Venue[]): void => void voids.push([...vs].sort().join(',')),
        });
        const latched = new Map<DeployProgram, { why: DeployWhy; read: bigint }>();
        const good: GoodRead[] = [];
        let lastRead: { readonly t: number; readonly allGood: boolean } | null = null;

        for (const s of steps) {
          if (s.set !== null) {
            chain[s.set.program] = s.set.state;
          }
          now += s.advance;
          if (s.fail !== null) {
            pendingFail = s.fail;
          }
          const failNow: Fail | null = pendingFail;
          const before = calls.length;
          const latchedBefore = VENUE_OF[s.venue].filter((p) => latched.has(p));
          // (5) a read is not needed: the venue is not latched, the most recent read (of any kind) was good, found all four
          // unchanged, and is 0 to 599,999 ms old. (A failed read since then is allowed to make the watch read again.)
          const mustCache = latchedBefore.length === 0 && lastRead !== null && lastRead.allGood && now - lastRead.t >= 0 && now - lastRead.t < 600_000;
          let r: CheckResult | undefined;
          await assert.doesNotReject(async () => {
            r = await watch.check(s.venue);
          });
          assert.ok(r !== undefined && Object.isFrozen(r) && Object.isFrozen(r.numbers) && r.name === 'deploy');
          assert.doesNotThrow(() => assertNoAddress(r, [], 'safety-check'));
          const reads = calls.length - before;
          assert.ok(reads <= 1, '(1) at most one read');
          if (reads === 1) {
            assert.deepEqual(calls[before], { keys: KEYS, opts: OPTS }, '(1) the call');
          }
          if (mustCache) {
            assert.equal(reads, 0, '(5) within 600,000 ms of a good read that found all four unchanged: no read');
          }

          const venueReject = (): CheckResult | null => {
            const first = VENUE_OF[s.venue].find((p) => latched.has(p));
            if (first === undefined) {
              return null;
            }
            const l = latched.get(first);
            assert.ok(l !== undefined);
            const numbers: Record<string, string> = { program: first, why: l.why, known: String(C92[first].slot) };
            if (l.why === 'slot') {
              numbers['read'] = String(l.read);
            }
            return { name: 'deploy', result: 'reject', code: 'venue-changed', numbers };
          };

          if (latchedBefore.length > 0) {
            assert.equal(reads, 0, '(2) no read for a latched venue');
            assert.deepEqual(r, venueReject(), '(2)');
            rejects += 1;
          } else if (reads === 1 && failNow !== null) {
            const e = errorOf(failNow);
            assert.deepEqual(r, { name: 'deploy', result: 'error', code: e.code, numbers: { why: e.why } }, `(3) ${failNow}`);
            lastRead = { t: now, allGood: false };
          } else if (reads === 1) {
            let newLatch = false;
            for (const p of ORDER) {
              const why = whyOf(chain[p]);
              if (why !== null && !latched.has(p)) {
                latched.set(p, { why, read: slotOf(p, chain[p]) });
                newLatch = true;
              }
            }
            const allGood = ORDER.every((p) => chain[p] === 'good');
            good.push({ t: now, newLatch, allGood });
            lastRead = { t: now, allGood };
            const rej = venueReject();
            assert.deepEqual(r, rej ?? { name: 'deploy', result: 'pass', code: null, numbers: { programs: 3 } }, '(4)');
            if (rej !== null) {
              rejects += 1;
            }
          } else {
            assert.deepEqual(r, { name: 'deploy', result: 'pass', code: null, numbers: { programs: 3 } }, '(5) no read, no latch: a pass');
            assert.ok(
              good.some((g) => !g.newLatch && now - g.t >= 0 && now - g.t < 600_000),
              '(5) a pass without a read only within 600,000 ms of a good read that latched nothing new',
            );
            passesFromCache += 1;
          }
          // (6) the notes and voids, once per latched program
          for (const p of ORDER) {
            const n = notes.filter((x) => x.endsWith(`:${p}`)).length;
            assert.equal(n, latched.has(p) ? AFFECTS[p].length : 0, `(6) notes of ${p}`);
          }
          assert.equal(voids.length, latched.size, '(6) one void per latch');
        }
      }),
    );
    assert.ok(passesFromCache >= 100 && rejects >= 100, `both paths reached: ${passesFromCache} cached passes, ${rejects} rejects`);
  });
});
