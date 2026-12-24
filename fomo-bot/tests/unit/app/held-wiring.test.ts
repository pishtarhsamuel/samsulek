// Step 3k-6b, tests first (D14): the held probe on the data plane and in the exit loop (PHASE3_DESIGN s.24.24, P239, P74). While
// C93 has no value it asks nothing, and the loop behaves as if there were no probe. createSafety's own part is in
// data-plane.test.ts; the worlds are data-plane-world.ts's and exit-loop-world.ts's.
//
// Readings:
// - R663: after stop() every request is `unclear` / `stopped`, a bad one too; before start() the function works as after it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import * as planeFile from '../../../src/app/data-plane.ts';
import type { HeldOutcome as LoopOutcome, HeldRequest as LoopRequest } from '../../../src/app/exit-loop.ts';
import type { HeldOutcome, HeldRequest } from '../../../src/safety/held.ts';
import { requestOf } from '../safety/held-fixtures.ts';
import { world as coin } from '../safety/vet-fixtures.ts';
import { MINUTE, planeWorld } from './data-plane-world.ts';
import { FLAT, GOOD, LOSS, MIN, loopWorld, type World } from './exit-loop-world.ts';

const NOT_ENABLED = { kind: 'unclear', code: 'not-enabled' } as const;

describe('held on the data plane', () => {
  it('both venues: not-enabled, no request, no simulation, not counted as a vet and not recorded (P); stopped after stop()', async () => {
    const w = planeWorld(planeFile);
    const coins = [coin({ venue: 'pump-curve' }), coin({ venue: 'pumpswap', index: 1 })];
    const ask = (over = {}): Promise<HeldOutcome[]> => Promise.all(coins.map((c) => w.plane.held(requestOf(c, over))));
    assert.deepEqual(await ask(), [NOT_ENABLED, NOT_ENABLED]);
    w.plane.start();
    await w.until(2 * MINUTE);
    const before = w.report();
    const sent = w.sent.length;
    const alerts = w.alerts.length;
    assert.deepEqual(await ask(), [NOT_ENABLED, NOT_ENABLED]);
    assert.deepEqual((await ask({ tokens: 0n })).map((o) => o.code), ['bad-request', 'bad-request']);
    assert.deepEqual([w.sent.length, w.alerts.length, w.records.verdicts], [sent, alerts, []]);
    assert.deepEqual(w.report(), before);
    assert.equal(w.report().chain.simulations, 0);
    assert.deepEqual([w.asked('simulateTransaction'), w.asked('getProgramAccounts')], [[], []]);
    w.plane.stop();
    for (const o of [...(await ask()), ...(await ask({ tokens: 0n }))]) { // R663
      assert.deepEqual(o, { kind: 'unclear', code: 'stopped' });
      assert.ok(Object.isFrozen(o));
    }
  });
});

describe('the exit loop with the plane\'s held', () => {
  it('as without a probe: the same orders, marks, waits and alerts over 32 minutes with a stop-loss and a time stop in them (P: an answer that stops a sale)', async () => {
    const run = async (held: ((r: LoopRequest) => Promise<LoopOutcome>)): Promise<World> => {
      const w = loopWorld();
      w.set.held = held;
      w.buy(1, GOOD);
      const falls = w.buy(2, FLAT); // a loss without a fall of the pool's liquidity
      w.buy(3, FLAT, { venue: 'pump-curve' });
      w.loop.start();
      await w.runTo(10 * MIN + 30_000);
      falls.value = LOSS;
      await w.runTo(32 * MIN);
      return w;
    };
    const { plane } = planeWorld(planeFile);
    const answers: LoopOutcome[] = [];
    const a = await run(async (r) => {
      const o = await plane.held(r);
      answers.push(o);
      return o;
    });
    const b = await run(() => new Promise(() => undefined));
    assert.ok(answers.length >= 12 && b.heldCalls.length >= 12, `asked ${answers.length} and ${b.heldCalls.length} times`);
    assert.ok(answers.every((o) => o.code === 'not-enabled'));
    const seen = (w: World): unknown => ({ sales: w.sales(), alerts: w.alerts, reads: w.reads, report: w.loop.report(), marks: w.marks.counts(), gaps: w.gaps, faults: w.faults, ends: [1, 2, 3].map((n) => w.statusOf(n)) });
    assert.deepEqual(seen(a), seen(b));
    assert.deepEqual([a.sales().map((s) => s.reason).sort(), a.said('exit-honeypot'), a.statusOf(1)], [['hard-stop', 'time-stop'], [], 'open']);
  });

  it('the loop\'s two types are held.ts\'s own: it declares neither', () => {
    const same = (r: HeldRequest, o: LoopOutcome): readonly [LoopRequest, HeldOutcome] => [r, o];
    assert.equal(same.length, 2);
    const text = readFileSync(new URL('../../../src/app/exit-loop.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(text, /(?:interface|type) Held(?:Request|Outcome)\b\s*[={]/);
    assert.match(text, /import type \{[^}]*\bHeldRequest\b[^}]*\} from '\.\.\/safety\/held\.ts';/);
  });
});
