// Step 8f (docs/ENGINE_DESIGN.md s.5, s.9, s.17): the paper reconciler on the real chain (T1, T2, T3). At the boot,
// every paper order a crash left approved or submitted is failed with every allowed attempt charged ('restart'), an
// approved one through its submitted mark (C67); periodically, the books are checked against themselves, stale
// submitted orders that no run holds are failed the same way, and any mismatch sets the paper-ledger:paper halt.
// Lines hold counts and codes only. Every address below is fake.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { approveBuyTx, approveExitTx } from '../../../src/app/approve-tx.ts';
import type { DecisionWriter } from '../../../src/app/decisions.ts';
import * as file from '../../../src/app/reconcile-tx.ts';
import { reconcilePaperTx, recoverAtBoot, type ReconcileDeps } from '../../../src/app/reconcile-tx.ts';
import { markSubmittedTx, settleTx } from '../../../src/app/settle-tx.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { slot } from '../../../src/core/solana.ts';
import { lamports } from '../../../src/core/units.ts';
import type { PaperFill } from '../../../src/execution/paper-model.ts';
import type { DecisionInput } from '../../../src/ops/decision-log.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';
import { readBook, readPosition } from '../../../src/storage/repo-book.ts';
import { readHalts } from '../../../src/storage/repo-flags.ts';
import { attemptsOf, readFill } from '../../../src/storage/repo-settle.ts';
import { StorageError } from '../../../src/storage/sqlite.ts';
import { EXIT_MARKET, MARKET, WINDOW, entryRequest, exitRequest, txWorld, type TxWorld } from './tx-world.ts';
import { T } from './world.ts';

const POOL = base58Of(new Uint8Array(32).fill(9));
const mintOf = (i: number): string => base58Of(new Uint8Array(32).fill(20 + i));
const psOf = (i: number): string => `ps_${i.toString(16).padStart(32, '0')}`;
const orOf = (i: number): string => `or_${(100 + i).toString(16).padStart(32, '0')}`;
const seedOf = (i: number): string => `sd_${i.toString(16).padStart(32, '0')}`;
/** The BUY fixture's fees: 3 attempts x (5,000 + 200,000 x 300,000 / 10^6). */
const WORST = 3n * 65_000n;

function buy(w: TxWorld, i: number): OrderPlan {
  const market = { ...MARKET, pool: { ...MARKET.pool, id: POOL } };
  const out = approveBuyTx(w.deps, entryRequest({ positionId: psOf(i), mint: mintOf(i), windowStartMs: WINDOW + i, market }, { orderId: orOf(i), pool: POOL }));
  assert.equal(out.kind, 'approved');
  if (out.kind !== 'approved') {
    throw new Error('unreachable');
  }
  const r = w.authority.redeemer.redeem(out.token, out.plan);
  assert.ok(r.ok);
  return r.plan;
}

function landed(plan: OrderPlan): PaperFill {
  return {
    orderId: plan.orderId,
    positionId: plan.positionId,
    kind: 'buy',
    status: 'landed',
    attempts: [{ n: 1, at: T, readSlot: slot(1_008n), outcome: 'landed', baseFee: lamports(5_000n), priorityFee: lamports(60_000n), quotedOut: 990_000_000n, rollBps: 9_000, pFailBps: 2_000 }],
    inAmount: plan.inAmount,
    outAmount: 990_000_000n,
    venueFee: lamports(687_500n),
    networkFee: lamports(65_000n),
    tip: lamports(0n),
    rentPaid: plan.rentLamports,
    rentRefunded: lamports(0n),
    fillSlot: slot(1_008n),
    latencyMs: 3_000,
    seed: seedOf(1),
    costMultiplier: 1,
    at: T,
  };
}

function deps(w: TxWorld, running: Set<string> = new Set()): { d: ReconcileDeps; lines: DecisionInput[] } {
  const lines: DecisionInput[] = [];
  const decisions: DecisionWriter = { write: (ls) => void lines.push(...ls) };
  let n = 1_000;
  return { d: { engine: w.store, decisions, ids: { seedId: () => seedOf((n += 1)) }, running }, lines };
}

const status = (w: TxWorld, id: string): unknown => w.db.get('SELECT status FROM orders WHERE id = ?', id)?.['status'];
const halts = (w: TxWorld): string[] => readHalts(w.db).map((h) => h.reason);

describe('app/reconcile-tx.ts: the paper reconciler (step 8f)', () => {
  it('exports recoverAtBoot and reconcilePaperTx only', () => {
    assert.deepEqual(Object.keys(file).sort(), ['reconcilePaperTx', 'recoverAtBoot']);
  });

  it('at the boot: an approved and a submitted order failed with every allowed attempt charged, both positions closed (C67)', () => {
    const w = txWorld();
    const a = buy(w, 1); // left approved (redeemed, never marked)
    const b = buy(w, 2);
    assert.equal(markSubmittedTx(w.store, b.orderId), 'ok');
    const { d, lines } = deps(w);
    assert.deepEqual(recoverAtBoot(d), { kind: 'ok', restarted: 2 });
    for (const p of [a, b]) {
      assert.equal(status(w, p.orderId), 'failed');
      const f = readFill(w.db, p.orderId);
      assert.equal(f?.networkFee, WORST);
      assert.deepEqual(attemptsOf(w.db, p.orderId).map((x) => x.outcome), ['restart', 'restart', 'restart']);
      assert.equal(readPosition(w.db, p.positionId).status, 'closed');
    }
    assert.equal(readBook(w.db, 'paper').account.sol, 550_000_000n - 2n * WORST);
    assert.ok(w.alerts.seen.some((x) => x.code === 'paper-orders-restarted'));
    assert.deepEqual(lines.map((l) => [l.kind, l.codes, l.nums]), [['reconcile', ['reconcile:boot'], { restarted: 2 }]]);
    assert.deepEqual(halts(w), []);
  });

  it('at the boot with nothing left: nothing written, no alert, a line', () => {
    const w = txWorld();
    const { d, lines } = deps(w);
    assert.deepEqual(recoverAtBoot(d), { kind: 'ok', restarted: 0 });
    assert.equal(w.alerts.seen.length, 0);
    assert.equal(lines.length, 1);
  });

  it('at the boot with an order a run holds: a TypeError, and no row changes (C43, PHASE3_DESIGN s.24.26; P: not asked)', () => {
    const w = txWorld();
    const held = buy(w, 1);
    const other = buy(w, 2);
    assert.equal(markSubmittedTx(w.store, other.orderId), 'ok');
    const rows = (): unknown => [w.db.all('SELECT * FROM orders ORDER BY id'), w.db.all('SELECT * FROM positions ORDER BY id'), readBook(w.db, 'paper').account.sol, halts(w)];
    const before = rows();
    const { d, lines } = deps(w, new Set([held.orderId]));
    assert.throws(() => recoverAtBoot(d), TypeError);
    assert.deepEqual(rows(), before);
    assert.deepEqual([lines.length, w.alerts.seen.length], [0, 0]);
    assert.deepEqual(recoverAtBoot(deps(w).d), { kind: 'ok', restarted: 2 }, 'and with none held it does its work');
  });

  it('periodically: a consistent book after a landed buy is ok, with counts only', () => {
    const w = txWorld();
    const p = buy(w, 1);
    markSubmittedTx(w.store, p.orderId);
    assert.equal(settleTx(w.store, landed(p)).kind, 'settled');
    const { d, lines } = deps(w);
    assert.deepEqual(reconcilePaperTx(d), { kind: 'ok', restarted: 0 });
    assert.deepEqual(lines[0]?.codes, ['reconcile:ok']);
    assert.deepEqual(lines[0]?.nums, { orders: 1, fills: 1, positions: 1, problems: 0, restarted: 0 });
    assert.deepEqual(lines[0]?.ref, {});
  });

  it('a submitted order over 120 s old that no run holds is failed as at a restart; one a run holds is left alone', () => {
    const w = txWorld();
    const p = buy(w, 1);
    markSubmittedTx(w.store, p.orderId);
    w.clock.advance(120_000);
    assert.deepEqual(reconcilePaperTx(deps(w).d), { kind: 'ok', restarted: 0 }, 'at 120 s it is not stale yet');
    w.clock.advance(1);
    assert.deepEqual(reconcilePaperTx(deps(w, new Set([p.orderId])).d), { kind: 'ok', restarted: 0 }, 'a run holds it');
    assert.equal(status(w, p.orderId), 'submitted');
    assert.deepEqual(reconcilePaperTx(deps(w).d), { kind: 'ok', restarted: 1 });
    assert.equal(status(w, p.orderId), 'failed');
    assert.ok(w.alerts.seen.some((x) => x.code === 'paper-order-stale'));
  });

  it('an exit left approved (its submitted mark failed) blocks the exits of its position until the reconciler fails it at 120 s (review AI, risk 1)', () => {
    const w = txWorld();
    const p = buy(w, 1);
    markSubmittedTx(w.store, p.orderId);
    assert.equal(settleTx(w.store, landed(p)).kind, 'settled');
    const exit = (n: number): ReturnType<typeof approveExitTx> =>
      approveExitTx(
        w.deps,
        exitRequest(w.deps, p.positionId, { market: { ...EXIT_MARKET, pool: { ...EXIT_MARKET.pool, id: POOL } } }, { orderId: orOf(50 + n), mint: mintOf(1), pool: POOL, tokenAccount: `AtaOf${mintOf(1)}` }),
      );
    const first = exit(1);
    assert.equal(first.kind, 'approved');
    if (first.kind !== 'approved') {
      throw new Error('unreachable');
    }
    assert.ok(w.authority.redeemer.redeem(first.token, first.plan).ok); // the order is approved; the paper step's mark failed
    const blocked = exit(2);
    assert.ok(blocked.kind === 'refused' && blocked.problems.includes('exit-in-flight'), JSON.stringify(blocked.kind));
    w.clock.advance(120_000);
    assert.deepEqual(reconcilePaperTx(deps(w).d), { kind: 'ok', restarted: 0 }, 'at 120 s it is not stale yet');
    w.clock.advance(1);
    assert.deepEqual(reconcilePaperTx(deps(w, new Set([orOf(51)])).d), { kind: 'ok', restarted: 0 }, 'a run holds it');
    assert.equal(status(w, orOf(51)), 'approved');
    assert.deepEqual(reconcilePaperTx(deps(w).d), { kind: 'ok', restarted: 1 });
    assert.equal(status(w, orOf(51)), 'failed');
    assert.equal(attemptsOf(w.db, orOf(51)).length, 3, 'the worst case: every allowed attempt charged');
    assert.ok(w.alerts.seen.some((x) => x.code === 'paper-order-stale'));
    assert.equal(exit(3).kind, 'approved', 'the position can be sold again');
    assert.deepEqual(halts(w), []);
  });

  it('a mismatch sets the paper-ledger:paper halt with a bug alert and the latch; the line names the codes', () => {
    const w = txWorld();
    const p = buy(w, 1);
    markSubmittedTx(w.store, p.orderId);
    settleTx(w.store, landed(p));
    w.db.transaction((tx) => tx.run("UPDATE positions SET venue_fees = '1' WHERE id = ?", p.positionId));
    const { d, lines } = deps(w);
    assert.deepEqual(reconcilePaperTx(d), { kind: 'halted', codes: ['position-fills'], restarted: 0 });
    assert.deepEqual(halts(w), ['paper-ledger:paper']);
    assert.ok(w.alerts.seen.some((x) => x.code === 'paper-reconcile' && x.severity === 'bug'));
    assert.ok(w.latch.blocked().includes('bug'));
    assert.deepEqual(lines[0]?.codes, ['reconcile:mismatch', 'position-fills']);
  });

  it("an order whose stored plan cannot be read is a mismatch at the boot, never left approved or submitted silently", () => {
    for (const text of ['{}', '{"attempts":0,"cuLimit":300000,"cuPrice":"200000"}', '{"attempts":4,"cuLimit":300000,"cuPrice":"200000"}', '{"attempts":3,"cuLimit":300000}', '{"attempts":3,"cuLimit":0,"cuPrice":"200000"}', '[]']) {
      unreadable(text);
    }
  });

  function unreadable(text: string): void {
    const w = txWorld();
    const p = buy(w, 1);
    // the plan text is fixed once written (a trigger); a copy of the database with a bad text is what a broken file would give
    const { d } = deps(w);
    const db = w.store.db;
    const bad = {
      ...d,
      engine: {
        ...d.engine,
        db: {
          file: db.file,
          readOnly: false,
          get: (s: string, ...q: never[]) => db.get(s, ...q),
          all: (s: string, ...q: never[]) => db.all(s, ...q),
          close: () => db.close(),
          transaction: (fn: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => unknown) =>
            db.transaction((tx) => fn({ ...tx, get: tx.get.bind(tx), run: tx.run.bind(tx), script: tx.script.bind(tx), all: (s: string, ...q: never[]) => tx.all(s, ...q).map((r) => (s.includes('plan_json') ? { ...r, plan_json: text } : r)) }) as never),
        } as unknown as typeof db,
      },
    };
    assert.deepEqual(recoverAtBoot(bad), { kind: 'halted', codes: ['plan-unreadable'], restarted: 0 }, text);
    assert.equal(status(w, p.orderId), 'approved');
    assert.deepEqual(halts(w), ['paper-ledger:paper']);
  }

  it('a restart that cannot be marked submitted, or that T3 refuses, is a mismatch: the halt names it', () => {
    /** A handle whose statements starting with `prefix` throw `code`. */
    const failing = (db: TxWorld['db'], prefix: string, code: 'busy' | 'constraint'): TxWorld['db'] =>
      ({
        file: db.file,
        readOnly: false,
        get: (s: string, ...q: never[]) => db.get(s, ...q),
        all: (s: string, ...q: never[]) => db.all(s, ...q),
        close: () => db.close(),
        transaction: (fn: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => unknown) =>
          db.transaction((tx) =>
            fn({
              get: tx.get.bind(tx),
              all: tx.all.bind(tx),
              script: tx.script.bind(tx),
              run: (s: string, ...q: never[]) => {
                if (s.startsWith(prefix)) {
                  throw new StorageError(code, 'injected by the test');
                }
                return tx.run(s, ...q);
              },
            }) as never,
          ),
      }) as unknown as TxWorld['db'];
    const cases: readonly [string, 'busy' | 'constraint', string][] = [
      ["UPDATE orders SET status = 'submitted'", 'busy', 'restart-failed'],
      ['INSERT INTO fills', 'constraint', 'settle-refused'],
    ];
    for (const [prefix, code, want] of cases) {
      const w = txWorld();
      buy(w, 1);
      const { d } = deps(w);
      const out = recoverAtBoot({ ...d, engine: { ...d.engine, db: failing(w.db, prefix, code) } });
      assert.deepEqual(out, { kind: 'halted', codes: [want], restarted: 0 }, prefix);
      assert.ok(halts(w).includes('paper-ledger:paper'), prefix);
    }
    // and periodically: a stale order whose restart T3 refuses
    const w = txWorld();
    const p = buy(w, 1);
    markSubmittedTx(w.store, p.orderId);
    w.clock.advance(120_001);
    const { d } = deps(w);
    assert.deepEqual(reconcilePaperTx({ ...d, engine: { ...d.engine, db: failing(w.db, 'INSERT INTO fills', 'constraint') } }), { kind: 'halted', codes: ['settle-refused'], restarted: 0 });
  });

  it('a line writer that throws stops nothing: entries latch (decision-log)', () => {
    const w = txWorld();
    const { d } = deps(w);
    assert.deepEqual(reconcilePaperTx({ ...d, decisions: { write: () => { throw new Error('broken'); } } }), { kind: 'ok', restarted: 0 });
    assert.ok(w.latch.blocked().includes('decision-log'));
  });

  it('a database that cannot be read: an error reported at reconcile, nothing written', () => {
    const w = txWorld();
    const { d } = deps(w);
    const broken = { ...d, engine: { ...d.engine, db: { ...w.store.db, transaction: () => { throw new Error('closed'); } } as unknown as typeof w.store.db } };
    assert.equal(recoverAtBoot(broken).kind, 'error');
    assert.equal(reconcilePaperTx(broken).kind, 'error');
    assert.ok(w.latch.blocked().includes('bug'), 'an unexpected error latches entries');
  });
});
