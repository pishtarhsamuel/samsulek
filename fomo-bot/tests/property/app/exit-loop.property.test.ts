// Step 3k-5b (docs/PHASE3_DESIGN.md s.24.23, the last item of its list): the exit loop over random histories of one to three
// positions: pools that answer, fail, are silent, late or worthless, sales that do not land, the owner's presses, both clocks
// jumping, and restarts, on the world of tests/unit/app/exit-loop-world.ts with the real steps, T1 to T3 and marks. Against a
// small model: the times T1 approved each order, by the exit watch, on the monotonic clock. Then everything is healed and each
// position is wanted by the hard stop: all must be sold. Written before src/app/exit-loop.ts. Readings:
// - R631: "sold within 75 s of its last order": counted from the end of that order, or from the healing when that is later;
//   the longest wait is 60 s, a step 1 s, the sale itself 3 s, and a first mark up to 6 s.
// - R632: left out, because each has a longer wait of its own: a honeypot answer, a day's budget that is spent, an `exiting`
//   position, and an order no run holds (their tests are in the unit files). A sale for nothing is in: a value ends its wait.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { recoverAtBoot } from '../../../src/app/reconcile-tx.ts';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { ownerTriesOf } from '../../../src/storage/repo-orders.ts';
import { FLAT, GOOD, LOSS, MIN, again, idOf, loopWorld, poolOf, show, type PoolState, type World } from '../../unit/app/exit-loop-world.ts';

type Happening =
  | { readonly kind: 'value'; readonly n: number; readonly value: bigint; readonly solBps: bigint }
  | { readonly kind: 'reads'; readonly n: number; readonly code: 'read-failed' | 'timeout' | null; readonly delay: number }
  | { readonly kind: 'fill'; readonly n: number; readonly fill: PoolState['fill'] }
  | { readonly kind: 'press'; readonly n: number; readonly what: 'panic' | 'sell' }
  | { readonly kind: 'jump'; readonly mono: number; readonly wall: number }
  | { readonly kind: 'slot'; readonly off: boolean }
  | { readonly kind: 'refuse'; readonly on: boolean }
  | { readonly kind: 'restart' };

const n = fc.integer({ min: 1, max: 3 });
const happening: fc.Arbitrary<Happening> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('value' as const), n, value: fc.constantFrom(GOOD, FLAT, LOSS, LOSS, 0n, -1n), solBps: fc.constantFrom(10_000n, 10_000n, 5_000n) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('reads' as const), n, code: fc.constantFrom('read-failed' as const, 'timeout' as const, null, null), delay: fc.constantFrom(0, 1, 700, 4_000) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('fill' as const), n, fill: fc.constantFrom('ok' as const, 'fail' as const, 'fail' as const, 'late' as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('press' as const), n, what: fc.constantFrom('panic' as const, 'sell' as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('jump' as const), mono: fc.constantFrom(0, 6_000, 40_000), wall: fc.constantFrom(0, 6_000, 40_000, -5_000) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('slot' as const), off: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('refuse' as const), on: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('restart' as const) }) },
);
const history = fc.array(fc.record({ after: fc.integer({ min: 200, max: 45_000 }), what: happening }), { minLength: 3, maxLength: 14 });

describe('the exit loop over random histories', () => {
  it('one exit at a time, 15 s between two orders, ten a request at most, and in the end all is sold', async () => {
    let orders = 0;
    let restarts = 0;
    let presses = 0;
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), history, async (count, happenings) => {
        let w: World = loopWorld();
        const mine = Array.from({ length: count }, (_v, i) => i + 1);
        mine.forEach((k) => void w.buy(k, GOOD));
        let request = 0;
        const pressed: { id: number; kind: 'panic' | 'sell'; n: number }[] = [];
        const check = (): void => {
          assert.ok(w.loop.running() <= count, `${w.loop.running()} sales of ${count} positions at once`);
          for (const k of mine) {
            const all = w.sales(k);
            assert.ok(all.filter((s) => s.status === 'approved' || s.status === 'submitted').length <= 1, `two in flight: ${show(all)}`);
            assert.ok(all.filter((s) => s.status === 'landed').length <= 1, `sold twice: ${show(all)}`);
            const at = w.watchCalls.filter((c) => c.what === 'approved' && c.id === idOf(k)).map((c) => c.at); // of this process
            assert.ok(at.slice(1).every((t, i) => t - (at[i] ?? 0) >= 15_000), `too soon: ${show(at)}`);
            for (const p of pressed) {
              assert.ok(ownerTriesOf(w.raw, idOf(k), p.id) <= HARD_CAPS.ownerExitOrders);
            }
          }
        };
        const run = async (ms: number): Promise<void> => {
          for (let left = ms; left > 0; left -= 5_000) {
            await w.run(Math.min(left, 5_000));
            check();
          }
        };
        w.loop.start();
        for (const { after, what } of happenings) {
          await run(after);
          const p = 'n' in what ? w.pools.get(poolOf(((what.n - 1) % count) + 1)) : undefined;
          if (what.kind === 'value') {
            Object.assign(p as PoolState, { value: what.value, solBps: what.solBps });
          } else if (what.kind === 'reads') {
            Object.assign(p as PoolState, { code: what.code, delay: what.delay });
          } else if (what.kind === 'fill') {
            (p as PoolState).fill = what.fill;
          } else if (what.kind === 'press') {
            const target = ((what.n - 1) % count) + 1;
            for (const old of pressed.filter((x) => w.endOf(x.id) === null && (what.what === 'panic' || (x.kind === 'sell' && x.n === target)))) {
              w.endOrder(old.id); // as the button does (s.24.19)
            }
            if (w.statusOf(target) === 'open' && !pressed.some((x) => w.endOf(x.id) === null && x.kind === what.what)) {
              presses += 1;
              w.order((request += 1), what.what, target);
              pressed.push({ id: request, kind: what.what, n: target });
            }
          } else if (what.kind === 'jump') {
            w.jump(what);
          } else if (what.kind === 'slot') {
            w.set.slotOff = what.off;
          } else if (what.kind === 'refuse') {
            w.set.refuse = what.on;
          } else {
            restarts += 1;
            const { slotOff, refuse } = w.set;
            w.die(true);
            w = again(w, null);
            Object.assign(w.set, { slotOff: false, refuse });
            assert.equal(recoverAtBoot(w.reconcile).kind, 'ok');
            w.set.slotOff = slotOff;
            w.loop.start();
          }
        }
        // healed: every pool answers, every sale lands, and each position lost over 35%
        Object.assign(w.set, { slotOff: false, refuse: false });
        for (const p of w.pools.values()) {
          Object.assign(p, { value: LOSS, solBps: 10_000n, code: null, delay: 0, fill: 'ok' });
        }
        await run(10_000); // an order that runs now may still be lost
        const busy = w.loop.running();
        await run(75_000);
        assert.deepEqual(mine.map((k) => w.statusOf(k)), mine.map(() => 'closed'), `${busy} ran; ${show([w.tries(1), w.tries(2), w.loop.report()])}`);
        await run(MIN);
        for (const p of pressed) {
          assert.notEqual(w.endOf(p.id), null, 'every order ended');
        }
        orders += w.sales().length;
      }),
      { numRuns: 60, seed: 3_052 },
    );
    assert.ok(orders > 100 && restarts > 20 && presses > 20, `${orders} orders, ${restarts} restarts, ${presses} presses`);
  });
});
