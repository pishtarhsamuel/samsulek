// Step 3k-5b (docs/PHASE3_DESIGN.md s.24.23, "The owner's orders: when they end" and "The process dies"): a /panic and a /sell
// from their first try to their end, and through the death of the process at each point of its table; written before
// src/app/exit-loop.ts. A process dies here when its database closes and none of its timers fires again; the next one opens
// the same file 5 s later. Readings:
// - R618: the loop's own step ends a request, so an end shows at the first step after its cause, not before it.
// - R619: an order whose end cannot be written is tried again 15 s after the failed write.
// - R620: "sold" is one landed exit order; an order that was on its way at the death is booked as failed by recoverAtBoot,
//   and is the only other one.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { recoverAtBoot, reconcilePaperTx } from '../../../src/app/reconcile-tx.ts';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { lamports } from '../../../src/core/units.ts';
import { insertOpening, readPosition } from '../../../src/storage/repo-book.ts';
import { StorageError } from '../../../src/storage/sqlite.ts';
import { removeDir, tempDir } from '../storage/helpers.ts';
import { setUpDb } from './world.ts';
import { GOOD, LOSS, MIN, again, idOf, loopWorld, mintOf, show, type World } from './exit-loop-world.ts';

const noop = (): void => undefined;
const TEN = HARD_CAPS.ownerExitOrders;
const landed = (w: World, n: number): number => w.sales(n).filter((s) => s.status === 'landed').length;
const close = (w: World, n: number): void => {
  w.raw.transaction((tx) => tx.run("UPDATE positions SET status = 'closed', closed_at = ?, max_spend = NULL WHERE id = ?", BigInt(w.wall()), idOf(n)));
};

describe('when an order of the owner ends', () => {
  it('a /panic over three, one of which never sells: two sold, ten orders for the third, its alert, then gave-up; a rule that sells it later changes nothing', async () => {
    const w = loopWorld();
    [1, 2, 3].forEach((n) => void w.buy(n, GOOD));
    const stuck = [...w.pools.values()][2] as { fill: string; value: bigint };
    stuck.fill = 'fail';
    w.order(1, 'panic');
    const endAtAlert: (string | null)[] = [];
    w.set.onAlert = (a) => void (a.code === 'owner-order-gave-up' && endAtAlert.push(w.endOf(1)));
    w.loop.start();
    await w.runTo(20_000);
    assert.deepEqual([w.statusOf(1), w.statusOf(2), w.statusOf(3), w.endOf(1)], ['closed', 'closed', 'open', null]);
    await w.runTo(15 * MIN);
    assert.deepEqual([w.sales(3).length, w.endOf(1), endAtAlert], [TEN, 'gave-up', [null]], show(w.sales(3).map((s) => s.at)));
    assert.deepEqual(w.said('owner-order-gave-up').map((a) => [a.severity, a.codes]), [['warn', [idOf(3)]]]);
    const last = w.sales(3).at(-1);
    const later = (w.said('owner-order-gave-up')[0]?.at ?? 0) - (last?.doneAt ?? 0);
    assert.ok(later >= 0 && later <= 1_000, `${later} ms after the tenth ended`);
    assert.ok(w.sales(3).every((s) => s.reason === 'owner-panic'));
    stuck.fill = 'ok';
    stuck.value = LOSS; // now a rule wants it
    await w.runTo(17 * MIN);
    assert.deepEqual([w.statusOf(3), w.sales(3).length, w.endOf(1), w.said('owner-order-gave-up').length], ['closed', TEN + 1, 'gave-up', 1], show(w.alerts.slice(-3)));
    assert.notEqual(w.sales(3).at(-1)?.reason, 'owner-panic');
  });

  it('the first that gave up ends nothing while another is left, and one whose pool cannot be read uses up none of its ten', async () => {
    const w = loopWorld();
    const unread = w.buy(1, GOOD);
    w.buy(2, GOOD).fill = 'fail';
    w.order(1, 'panic');
    unread.code = 'read-failed';
    w.loop.start();
    await w.runTo(20 * MIN);
    assert.deepEqual([w.sales(1).length, w.sales(2).length, w.said('owner-order-gave-up').length, w.endOf(1)], [0, TEN, 1, null]);
    unread.code = null;
    await w.run(10_000);
    assert.deepEqual([w.statusOf(1), w.sales(1)[0]?.reason, w.statusOf(2), w.endOf(1)], ['closed', 'owner-panic', 'open', 'gave-up']);
  });

  it("after a give-up a /sell of that position works at once, with ten of its own", async () => {
    const w = loopWorld();
    const p = w.buy(1, GOOD);
    p.fill = 'fail';
    for (let i = 0; i < TEN - 1; i += 1) {
      w.order(1 + i, 'sell'); // other orders of the owner, all over: none of theirs count
      w.wrote(1, 'failed', { inputs: { ownerRequest: 1 + i } });
      w.endOrder(1 + i);
    }
    w.order(20, 'panic');
    for (let i = 0; i < TEN; i += 1) {
      w.wrote(1, 'failed', { inputs: { ownerRequest: 20 } });
    }
    w.order(21, 'sell');
    w.loop.start();
    await w.runTo(0);
    assert.deepEqual([w.endOf(20), w.endOf(21), w.tries(1)], ['gave-up', null, [0]]);
    await w.runTo(15 * MIN);
    assert.deepEqual([w.sales(1).filter((s) => String(s.inputs['ownerRequest']) === '21').length, w.endOf(21)], [TEN, 'gave-up']);
  });

  it('the tenth is no give-up while it runs: it lands, and the order is done', async () => {
    const w = loopWorld();
    w.buy(1, GOOD);
    w.order(1, 'panic');
    for (let i = 0; i < TEN - 1; i += 1) {
      w.wrote(1, 'failed', { inputs: { ownerRequest: 1 } });
    }
    w.loop.start();
    await w.runTo(MIN);
    assert.deepEqual([w.statusOf(1), w.sales(1).length, w.endOf(1), w.said('owner-order-gave-up')], ['closed', TEN, 'done', []]);
  });

  it('its ten are used up, but another exit order of the position is still in flight: no give-up yet; that one sells it, and the order is done', async () => {
    const w = loopWorld();
    w.buy(1, GOOD);
    w.order(1, 'panic');
    for (let i = 0; i < TEN; i += 1) {
      w.wrote(1, 'failed', { inputs: { ownerRequest: 1 } });
    }
    w.wrote(1, 'submitted'); // an automatic one, left by the process before
    w.loop.start();
    await w.runTo(MIN);
    assert.deepEqual([w.endOf(1), w.said('owner-order-gave-up'), w.tries(1)], [null, [], []]);
    close(w, 1);
    await w.run(1_000);
    assert.deepEqual([w.endOf(1), w.said('owner-order-gave-up')], ['done', []]);
  });

  it('a /panic and a /sell of the same position: it is sold as the /panic, the more urgent one, whichever was asked last', async () => {
    for (const kinds of [['panic', 'sell'], ['sell', 'panic']] as const) {
      const w = loopWorld();
      w.buy(1, GOOD);
      kinds.forEach((kind, i) => void w.order(i + 1, kind));
      w.loop.start();
      await w.runTo(5_000);
      assert.deepEqual(w.sales(1).map((s) => [s.reason, s.status]), [['owner-panic', 'landed']], kinds.join());
    }
  });

  it('a position still opening is waited for; one closed by a rule, or before, ends its /sell as done', async () => {
    const w = loopWorld();
    w.buy(1, GOOD);
    w.raw.transaction((tx) => insertOpening(tx, { id: idOf(2), mint: mintOf(2), strategy: 'momentum', mode: 'paper', openedAt: w.wall() - 5_000, maxSpend: lamports(30_000_000n) }, lamports(125_000n)));
    w.order(1, 'panic');
    w.loop.start();
    await w.runTo(MIN);
    assert.deepEqual([w.statusOf(1), w.statusOf(2), w.endOf(1)], ['closed', 'opening', null]);
    close(w, 2);
    await w.run(1_000);
    assert.equal(w.endOf(1), 'done');

    const rule = loopWorld();
    const p = rule.buy(1, GOOD);
    p.code = 'read-failed'; // the order cannot be carried out
    rule.order(1, 'sell');
    rule.loop.start();
    await rule.runTo(20_000);
    assert.equal(rule.endOf(1), null);
    close(rule, 1);
    await rule.run(1_000);
    assert.deepEqual([rule.endOf(1), rule.sales(1).length, rule.said('owner-order-gave-up').length], ['done', 0, 0]);

    const before = loopWorld();
    before.buy(1, GOOD);
    before.order(1, 'sell');
    close(before, 1);
    before.loop.start();
    await before.runTo(0);
    assert.equal(before.endOf(1), 'done');
  });

  it('the end cannot be written: again after 15 s, not every second; without a time it waits for one', async () => {
    const w = loopWorld();
    w.buy(1, GOOD);
    w.order(1, 'sell');
    close(w, 1);
    w.set.wall = 'throw';
    w.loop.start();
    await w.runTo(3_500);
    assert.deepEqual([w.txs.length, w.endOf(1)], [0, null]);
    w.set.wall = 'ok';
    let asked = 0;
    const refuse = (): void => {
      asked += 1;
      throw new StorageError('busy', 'injected by the test');
    };
    w.beforeTx.push(refuse, refuse);
    await w.runTo(18_500);
    assert.equal(asked, 1);
    assert.deepEqual(w.faults.map((f) => f.site), ['owner']);
    await w.runTo(33_500);
    assert.deepEqual([asked, w.endOf(1)], [2, null]);
    await w.runTo(34_000);
    assert.deepEqual([w.endOf(1), w.txs.map((t) => t.at)], ['done', [34_000]]);
  });
});

describe('the process dies, and the next one goes on', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach(removeDir));
  const onFile = (): { w: World; file: string } => {
    const dir = tempDir('fomo-exit-loop-');
    dirs.push(dir);
    const file = path.join(dir, 'bot.sqlite');
    return { w: loopWorld({ db: setUpDb(file) }), file };
  };
  /** A sale's transactions: the step's own read, T1, T2, the submitted mark, T3. */
  const DEATHS: readonly { readonly name: string; readonly at: (w: World) => void; readonly counted: number }[] = [
    { name: "before T1's COMMIT", at: (w) => void w.beforeTx.push(noop, w.die), counted: 0 },
    { name: 'after T1, before T2', at: (w) => void w.afterTx.push(noop, w.die), counted: 0 },
    { name: 'after T2, before the submitted mark', at: (w) => void w.afterTx.push(noop, noop, w.die), counted: 1 },
    { name: 'after the submitted mark', at: (w) => void w.afterTx.push(noop, noop, noop, w.die), counted: 1 },
  ];

  for (const { name, at, counted } of DEATHS) {
    it(`${name}: sold after the start, once, by the owner's order or by the rule`, async () => {
      for (const owner of [true, false]) {
        const { w, file } = onFile();
        w.buy(1, owner ? GOOD : LOSS);
        w.loop.start();
        await w.runTo(20_500 - (owner ? 0 : 11_000));
        if (owner) {
          w.order(1, 'panic');
        }
        at(w);
        await w.run(MIN);
        assert.ok(w.isDead());
        const next = again(w, file);
        assert.equal(landed(next, 1), 0);
        assert.equal(recoverAtBoot(next.reconcile).kind, 'ok');
        next.loop.start();
        await next.runTo(2 * MIN);
        assert.deepEqual([next.statusOf(1), landed(next, 1), next.sales(1).length], ['closed', 1, 1 + counted], show(next.sales(1)));
        assert.ok(owner || (next.tries(1)[0] ?? 0) >= 10_000, 'an automatic one after 10 s');
        assert.ok(!owner || (next.tries(1)[0] ?? 99_000) <= 2_000, "the owner's at once, as soon as the unused token is out");
        assert.equal(next.endOf(1), owner ? 'done' : undefined);
        next.raw.close();
      }
    });
  }

  it('the order is still in flight after the start (recoverAtBoot failed): no second sale; the reconciler is asked for, then it is sold', async () => {
    const { w, file } = onFile();
    w.buy(1, GOOD);
    w.order(1, 'panic');
    w.afterTx.push(noop, noop, noop, w.die);
    w.loop.start();
    await w.runTo(MIN);
    const next = again(w, file);
    next.loop.start();
    await next.runTo(125_000);
    assert.deepEqual([next.sales(1).length, next.tries(1), next.loop.needsReconcile()], [1, [], false]);
    await next.runTo(135_000);
    assert.equal(next.loop.needsReconcile(), true);
    assert.equal(reconcilePaperTx(next.reconcile).kind, 'ok');
    await next.run(10_000);
    assert.deepEqual([next.sales(1).map((s) => s.status), next.statusOf(1), next.endOf(1)], [['failed', 'landed'], 'closed', 'done']);
    next.raw.close();
  });

  it("after T3's COMMIT: not asked again; the order that was not ended ends in the first step", async () => {
    const { w, file } = onFile();
    w.buy(1, GOOD);
    w.order(1, 'panic');
    w.afterTx.push(noop, noop, noop, noop, w.die);
    w.loop.start();
    await w.runTo(MIN);
    const next = again(w, file);
    assert.deepEqual([next.statusOf(1), next.endOf(1)], ['closed', null]);
    next.loop.start();
    await next.runTo(0);
    assert.equal(next.endOf(1), 'done');
    await next.runTo(MIN);
    assert.deepEqual([next.sales(1).length, next.reads.length], [1, 0]);
    next.raw.close();
  });

  it('the ten are not begun again: eight before the death, two after it; the alert of a give-up may come twice, the orders do not', async () => {
    const { w, file } = onFile();
    w.buy(1, GOOD).fill = 'fail';
    w.order(1, 'panic');
    for (let i = 0; i < 7; i += 1) {
      w.wrote(1, 'failed', { inputs: { ownerRequest: 1 } });
    }
    w.loop.start();
    await w.runTo(10_000); // the eighth
    assert.equal(w.sales(1).length, 8);
    w.die();
    const next = again(w, file);
    next.loop.start();
    await next.runTo(20_000);
    assert.equal(next.sales(1).length, 9);
    next.set.onAlert = (a) => void (a.code === 'owner-order-gave-up' && next.beforeTx.push(next.die));
    await next.runTo(3 * MIN);
    assert.ok(next.isDead());
    assert.equal(next.said('owner-order-gave-up').length, 1);
    const last = again(next, file);
    assert.equal(last.endOf(1), null);
    last.loop.start();
    await last.runTo(3 * MIN);
    assert.deepEqual([last.sales(1).length, last.said('owner-order-gave-up').length, last.endOf(1), last.tries(1)], [TEN, 1, 'gave-up', []]);
    assert.equal(readPosition(last.raw, idOf(1)).exitSeq, TEN);
    last.raw.close();
  });
});
