// Step 8e, part 2 (docs/ENGINE_DESIGN.md s.3 "T3, exactly", s.17, s.22.2): T3, the settlement transaction. One
// synchronous BEGIN IMMEDIATE transaction per paper fill: a fill already stored is a duplicate (nothing written); the
// book is read with readBook inside the transaction, the next ledger built from it and the very fill it writes
// (applyBuy, applySell, applyClose; a buy that never landed is abandoned in the same transaction), booked at
// max(guarded now, openedAt), written through repo-settle.ts, then re-read, checked for conservation and compared
// field by field with the next ledger. A ledger rule, a refused fill or any difference rolls everything back and sets
// the paper-ledger:paper halt (entries stop, exits go on), with a bug alert and the latch. Written before
// src/app/settle-tx.ts, on the approval world of tx-world.ts, with orders made by the real T1 and T2. Every address
// below is fake.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { approveBuyTx, approveExitTx, type EngineDeps } from '../../../src/app/approve-tx.ts';
import * as settleFile from '../../../src/app/settle-tx.ts';
import { markSubmittedTx, overlayFor, settleTx, type SettleOutcome } from '../../../src/app/settle-tx.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { slot } from '../../../src/core/solana.ts';
import { lamports, type Lamports } from '../../../src/core/units.ts';
import { NO_OVERLAY, type PaperAttempt, type PaperFill } from '../../../src/execution/paper-model.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';
import { readBook, readPosition } from '../../../src/storage/repo-book.ts';
import { readHalts } from '../../../src/storage/repo-flags.ts';
import { attemptsOf, costLinesOf, readFill } from '../../../src/storage/repo-settle.ts';
import type { Db, Row, Tx } from '../../../src/storage/sqlite.ts';
import { count, dump } from '../storage/helpers.ts';
import { EXIT_MARKET, MARKET, entryRequest, exitRequest, txWorld, type TxWorld } from './tx-world.ts';
import { faulty } from './faulty-db.ts';
import { T } from './world.ts';

const MINT = base58Of(new Uint8Array(32).fill(7));
const POOL = base58Of(new Uint8Array(32).fill(9));
const OTHER_POOL = base58Of(new Uint8Array(32).fill(11));
// real-shaped ids, as core/rng.ts makes them
const PS = `ps_${'a1'.repeat(16)}`;
const OR_BUY = `or_${'11'.repeat(16)}`;
const OR_SELL = `or_${'22'.repeat(16)}`;
const OR_CLOSE = `or_${'33'.repeat(16)}`;
const SEED = `sd_${'0123456789abcdef'.repeat(2)}`;
const SOL0 = 550_000_000n;
const OUT = 990_000_000n; // tokens a landed buy gets (the plan's minimum is 980,000,000)

const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

/** The buy of PS through the real T1 and T2: the order is approved, its frozen plan returned. */
function approvedBuy(w: TxWorld, plan: Partial<OrderPlan> = {}): OrderPlan {
  const market = { ...MARKET, pool: { ...MARKET.pool, id: POOL } };
  const out = approveBuyTx(w.deps, entryRequest({ positionId: PS, mint: MINT, market }, { orderId: OR_BUY, pool: POOL, ...plan }));
  assert.equal(out.kind, 'approved', show(out));
  if (out.kind !== 'approved') {
    throw new Error('unreachable');
  }
  const r = w.authority.redeemer.redeem(out.token, out.plan);
  assert.ok(r.ok, show(r));
  return r.plan;
}

/** An exit of PS through the real T1 and T2 (the position must be open or exiting). */
function approvedExit(w: TxWorld, plan: Partial<OrderPlan>): OrderPlan {
  const market = { ...EXIT_MARKET, pool: { ...EXIT_MARKET.pool, id: POOL } };
  const out = approveExitTx(w.deps, exitRequest(w.deps, PS, { market }, { mint: MINT, pool: POOL, tokenAccount: `AtaOf${MINT}`, ...plan }));
  assert.equal(out.kind, 'approved', show(out));
  if (out.kind !== 'approved') {
    throw new Error('unreachable');
  }
  const r = w.authority.redeemer.redeem(out.token, out.plan);
  assert.ok(r.ok, show(r));
  return r.plan;
}

const FEE = { baseFee: lamports(5_000n), priorityFee: lamports(60_000n) };
const NO_FEE = { baseFee: lamports(0n), priorityFee: lamports(0n) };

function attempt(n: number, outcome: PaperAttempt['outcome'], quotedOut = 0n): PaperAttempt {
  const sent = outcome !== 'gate-closed' && outcome !== 'window-passed';
  return Object.freeze({
    n,
    at: T + 2_000 * n,
    readSlot: outcome === 'read-failed' || !sent ? null : slot(1_003n + 5n * BigInt(n)),
    outcome,
    ...(sent ? FEE : NO_FEE),
    quotedOut,
    rollBps: outcome === 'landed' ? 9_000 : outcome === 'rolled-fail' ? 100 : null,
    pFailBps: sent ? 2_000 : 0,
  });
}

const feesOf = (attempts: readonly PaperAttempt[]): Lamports => lamports(attempts.reduce((a, t) => a + t.baseFee + t.priorityFee, 0n));

/** A fill of `plan` as the executor makes one: landed, or failed or expired with only its fees. */
function fillOf(plan: OrderPlan, status: PaperFill['status'], attempts: readonly PaperAttempt[], o: Partial<PaperFill> = {}): PaperFill {
  const landed = status === 'landed';
  const kind = plan.kind as PaperFill['kind'];
  return Object.freeze({
    orderId: plan.orderId,
    positionId: plan.positionId,
    kind,
    status,
    attempts: Object.freeze([...attempts]),
    inAmount: landed ? plan.inAmount : 0n,
    outAmount: landed ? (kind === 'buy' ? OUT : kind === 'sell' ? 1_000_000_000n : 0n) : 0n,
    venueFee: lamports(landed && kind !== 'close-account' ? 687_500n : 0n),
    networkFee: feesOf(attempts),
    tip: lamports(0n),
    rentPaid: lamports(landed && kind === 'buy' ? plan.rentLamports : 0n),
    rentRefunded: lamports(0n),
    fillSlot: landed ? slot(1_008n) : null,
    latencyMs: 3_000,
    seed: SEED,
    costMultiplier: 1,
    at: T + 6_000,
    ...o,
  });
}

const landedBuyFill = (plan: OrderPlan): PaperFill => fillOf(plan, 'landed', [attempt(1, 'landed', OUT)]);

/** markSubmittedTx, asserted to pass. */
function submitted(w: TxWorld, plan: OrderPlan): OrderPlan {
  assert.equal(markSubmittedTx(w.store, plan.orderId), 'ok');
  return plan;
}

const orderStatus = (w: TxWorld, id: string): unknown => w.db.get('SELECT status FROM orders WHERE id = ?', id)?.['status'];
const sol = (w: TxWorld): bigint => readBook(w.db, 'paper').account.sol;
const halts = (w: TxWorld): string[] => readHalts(w.db).map((h) => h.reason);

/** The position open after a landed buy; returns its sol and the buy plan. */
function openedWith(w: TxWorld): { readonly buy: OrderPlan; readonly sol: bigint } {
  const buy = submitted(w, approvedBuy(w));
  const out = settleTx(w.store, landedBuyFill(buy));
  assert.equal(out.kind, 'settled', show(out));
  return { buy, sol: sol(w) };
}

/**
 * A handle whose first transaction reads one column differently once the paper SOL was written (T3's last write):
 * what the re-read would see if a write had stored something else. Later transactions pass through.
 */
function bending(real: Db, sql: RegExp, column: string, value: unknown): Db {
  let first = true;
  const bend = (row: Row | undefined, s: string, after: boolean): Row | undefined => (after && row !== undefined && sql.test(s) ? { ...row, [column]: value as Row[string] } : row);
  return {
    file: real.file,
    readOnly: false,
    get: (s: string, ...p: never[]) => real.get(s, ...p),
    all: (s: string, ...p: never[]) => real.all(s, ...p),
    close: () => real.close(),
    transaction: (fn: (tx: Tx) => unknown) => {
      const armed = first;
      first = false;
      let written = false;
      return real.transaction((tx) => {
        const wrapped: Tx = {
          get: (s, ...p) => bend(tx.get(s, ...p), s, armed && written),
          all: (s, ...p) => tx.all(s, ...p).map((r) => bend(r, s, armed && written) as Row),
          run: (s, ...p) => {
            const n = tx.run(s, ...p);
            written ||= s.startsWith('UPDATE ledger_accounts SET sol');
            return n;
          },
          script: (s) => tx.script(s),
        };
        return fn(wrapped) as never;
      });
    },
  } as unknown as Db;
}

/** A halted settlement: the paper-ledger:paper halt set, a bug alert, the latch, and nothing else of the fill written. */
function assertHalted(w: TxWorld, out: SettleOutcome, before: { readonly fills: bigint; readonly sol: bigint }, orderId: string): void {
  assert.equal(out.kind, 'halted', show(out));
  assert.deepEqual(halts(w), ['paper-ledger:paper']);
  assert.ok(w.latch.blocked().includes('bug'));
  assert.ok(w.alerts.seen.some((a) => a.code === 'paper-ledger' && a.severity === 'bug'), show(w.alerts.seen));
  assert.equal(count(w.db, 'fills'), before.fills);
  assert.equal(sol(w), before.sol);
  assert.equal(orderStatus(w, orderId), 'submitted');
}

describe('app/settle-tx.ts: T3, the settlement transaction (step 8e)', () => {
  it('exports markSubmittedTx, settleTx and overlayFor only', () => {
    assert.deepEqual(Object.keys(settleFile).sort(), ['markSubmittedTx', 'overlayFor', 'settleTx']);
  });

  it('reads the whole book (readBook), never a valuation-only ledger (review AG, risk 2)', () => {
    const text = readFileSync(new URL('../../../src/app/settle-tx.ts', import.meta.url), 'utf8');
    assert.ok(!text.includes('VALUATION_ONLY'), 'settle-tx.ts names VALUATION_ONLY');
    assert.ok(!/settledOrders\s*:/.test(text), 'settle-tx.ts builds a book of its own');
    assert.equal(text.match(/readBook\(tx, 'paper'\)/g)?.length, 2, 'the book is read inside the transaction, before and after the writes');
  });

  it('markSubmittedTx: an approved order becomes submitted once; again, or an unknown order, writes nothing', () => {
    const w = txWorld();
    const plan = approvedBuy(w);
    assert.equal(orderStatus(w, OR_BUY), 'approved');
    assert.equal(markSubmittedTx(w.store, OR_BUY), 'ok');
    assert.equal(orderStatus(w, OR_BUY), 'submitted');
    const before = dump(w.db);
    assert.equal(markSubmittedTx(w.store, plan.orderId), 'not-approved');
    assert.equal(markSubmittedTx(w.store, OR_SELL), 'error');
    assert.equal(markSubmittedTx(w.store, 'or_bad'), 'error');
    assert.equal(dump(w.db), before);
  });

  it('a landed buy: the order landed, its fill, attempts and cost lines, the position open, the SOL down by every cost', () => {
    const w = txWorld();
    const plan = submitted(w, approvedBuy(w));
    const fill = landedBuyFill(plan);
    const out = settleTx(w.store, fill);
    const cost = plan.inAmount + 65_000n + plan.rentLamports;
    assert.deepEqual(out, { kind: 'settled', orderId: OR_BUY, fill: 'landed', status: 'open', realized: 0n, sol: SOL0 - cost });
    assert.equal(orderStatus(w, OR_BUY), 'landed');
    const p = readPosition(w.db, PS);
    assert.equal(p.status, 'open');
    assert.equal(p.tokenUnits, OUT);
    assert.equal(p.costBasis, cost);
    assert.equal(p.rentLocked, plan.rentLamports);
    assert.equal(p.maxSpend, null);
    assert.equal(p.updatedAt, T);
    assert.equal(sol(w), SOL0 - cost);
    const stored = readFill(w.db, OR_BUY);
    assert.ok(stored !== null);
    const { attempts: _attempts, ...record } = fill;
    assert.deepEqual(stored, record);
    assert.deepEqual(attemptsOf(w.db, OR_BUY), fill.attempts);
    assert.deepEqual(costLinesOf(w.db, OR_BUY), [
      { kind: 'venue-fee', lamports: 687_500n },
      { kind: 'base-fee', lamports: 5_000n },
      { kind: 'priority-fee', lamports: 60_000n },
      { kind: 'rent-paid', lamports: plan.rentLamports },
    ]);
    assert.deepEqual(halts(w), []);
    assert.deepEqual(w.latch.blocked(), []);
  });

  it('one settlement per order: a second settleTx of the same fill is a duplicate and writes nothing', () => {
    const w = txWorld();
    const plan = submitted(w, approvedBuy(w));
    assert.equal(settleTx(w.store, landedBuyFill(plan)).kind, 'settled');
    const before = dump(w.db);
    assert.deepEqual(settleTx(w.store, landedBuyFill(plan)), { kind: 'duplicate', orderId: OR_BUY });
    assert.deepEqual(settleTx(w.store, fillOf(plan, 'failed', [attempt(1, 'rolled-fail')])), { kind: 'duplicate', orderId: OR_BUY });
    assert.equal(dump(w.db), before);
  });

  it('a buy that never landed is abandoned in the same transaction: closed, its fees realized as a loss', () => {
    for (const status of ['failed', 'expired'] as const) {
      const w = txWorld();
      const plan = submitted(w, approvedBuy(w));
      const attempts = [attempt(1, 'rolled-fail'), attempt(2, 'read-early'), attempt(3, status === 'failed' ? 'rolled-fail' : 'read-failed')];
      const out = settleTx(w.store, fillOf(plan, status, attempts));
      assert.deepEqual(out, { kind: 'settled', orderId: OR_BUY, fill: status, status: 'closed', realized: -195_000n, sol: SOL0 - 195_000n });
      assert.equal(orderStatus(w, OR_BUY), status);
      const p = readPosition(w.db, PS);
      assert.equal(p.status, 'closed');
      assert.equal(p.closedAt, T);
      assert.equal(p.failedFees, 195_000n);
      assert.equal(p.costBasis, 0n);
      assert.equal(p.maxSpend, null);
      assert.deepEqual(costLinesOf(w.db, OR_BUY), [
        { kind: 'base-fee', lamports: 15_000n },
        { kind: 'priority-fee', lamports: 180_000n },
      ]);
    }
  });

  it('a buy the gate stopped before attempt 1: one gate-closed attempt, no fees, no cost line; the position closed at no cost', () => {
    const w = txWorld();
    const plan = submitted(w, approvedBuy(w));
    const out = settleTx(w.store, fillOf(plan, 'failed', [attempt(1, 'gate-closed')]));
    assert.deepEqual(out, { kind: 'settled', orderId: OR_BUY, fill: 'failed', status: 'closed', realized: 0n, sol: SOL0 });
    assert.deepEqual(costLinesOf(w.db, OR_BUY), []);
    assert.equal(attemptsOf(w.db, OR_BUY)[0]?.outcome, 'gate-closed');
  });

  it('a clock behind the opening books at the opening time, in the ledger and the settlement alike (C29)', () => {
    const w = txWorld();
    const plan = submitted(w, approvedBuy(w));
    w.clock.set(T - 5_000);
    const out = settleTx(w.store, fillOf(plan, 'failed', [attempt(1, 'rolled-fail')]));
    assert.equal(out.kind, 'settled', show(out));
    const p = readPosition(w.db, PS);
    assert.equal(p.closedAt, T);
    assert.equal(p.updatedAt, T);
    assert.equal(w.db.get('SELECT updated_at FROM orders WHERE id = ?', OR_BUY)?.['updated_at'], BigInt(T));
    w.clock.set(T + 9_000);
    const w2 = txWorld();
    const plan2 = submitted(w2, approvedBuy(w2));
    w2.clock.set(T + 9_000);
    settleTx(w2.store, landedBuyFill(plan2));
    assert.equal(readPosition(w2.db, PS).updatedAt, T + 9_000);
  });

  it('a landed sell of every token with the close: the position closed, the rent refunded, realized booked', () => {
    const w = txWorld();
    const { buy, sol: solBuy } = openedWith(w);
    const sell = submitted(w, approvedExit(w, { orderId: OR_SELL, inAmount: OUT, closeAccountAfter: true }));
    const fill = fillOf(sell, 'landed', [attempt(1, 'landed', 1_000_000_000n)], { rentRefunded: buy.rentLamports });
    const out = settleTx(w.store, fill);
    const basis = buy.inAmount + 65_000n + buy.rentLamports;
    const realized = 1_000_000_000n + buy.rentLamports - 65_000n - basis;
    assert.deepEqual(out, { kind: 'settled', orderId: OR_SELL, fill: 'landed', status: 'closed', realized, sol: solBuy + 1_000_000_000n + buy.rentLamports - 65_000n });
    assert.equal(readPosition(w.db, PS).rentLocked, 0n);
    assert.deepEqual(costLinesOf(w.db, OR_SELL), [
      { kind: 'venue-fee', lamports: 687_500n },
      { kind: 'base-fee', lamports: 5_000n },
      { kind: 'priority-fee', lamports: 60_000n },
      { kind: 'rent-refunded', lamports: buy.rentLamports },
    ]);
  });

  it('a landed sell of every token without the close leaves it exiting; the account close then closes it', () => {
    const w = txWorld();
    const { buy } = openedWith(w);
    const sell = submitted(w, approvedExit(w, { orderId: OR_SELL, inAmount: OUT, closeAccountAfter: false }));
    const s = settleTx(w.store, fillOf(sell, 'landed', [attempt(1, 'landed', 1_000_000_000n)]));
    assert.equal(s.kind === 'settled' ? s.status : s.kind, 'exiting');
    assert.equal(readPosition(w.db, PS).rentLocked, buy.rentLamports);
    const close = submitted(
      w,
      approvedExit(w, { orderId: OR_CLOSE, kind: 'close-account', inAmount: 0n, expectedOut: 0n, minOut: 0n, slippageBps: 0 as OrderPlan['slippageBps'], attempts: 1 }),
    );
    const c = settleTx(w.store, fillOf(close, 'landed', [attempt(1, 'landed')], { rentRefunded: buy.rentLamports }));
    assert.equal(c.kind === 'settled' ? c.status : c.kind, 'closed', show(c));
    assert.equal(readPosition(w.db, PS).costBasis, 0n);
  });

  it('a sell that did not land leaves the position open with its fees in the basis', () => {
    const w = txWorld();
    const { sol: solBuy } = openedWith(w);
    const sell = submitted(w, approvedExit(w, { orderId: OR_SELL, inAmount: OUT, closeAccountAfter: true }));
    const out = settleTx(w.store, fillOf(sell, 'expired', [attempt(1, 'rolled-fail'), attempt(2, 'window-passed')]));
    assert.deepEqual(out, { kind: 'settled', orderId: OR_SELL, fill: 'expired', status: 'open', realized: 0n, sol: solBuy - 65_000n });
    assert.equal(readPosition(w.db, PS).failedFees, 65_000n);
  });

  it('a ledger rule broken by the fill: everything rolls back, the paper-ledger:paper halt, a bug alert, the latch', () => {
    const w = txWorld();
    const plan = submitted(w, approvedBuy(w));
    const before = { fills: count(w.db, 'fills'), sol: sol(w) };
    // the venue fee above the swap's input: applyBuy refuses it
    assertHalted(w, settleTx(w.store, fillOf(plan, 'landed', [attempt(1, 'landed', OUT)], { venueFee: lamports(plan.inAmount + 1n) })), before, OR_BUY);
  });

  it('a fill the approval or the store refuses halts too: under the minimum, a sell paying rent, the order not submitted', () => {
    const cases: readonly [string, (w: TxWorld) => { plan: OrderPlan; fill: PaperFill }][] = [
      ['under the minimum output', (w) => {
        const plan = submitted(w, approvedBuy(w));
        return { plan, fill: fillOf(plan, 'landed', [attempt(1, 'landed', 1n)], { outAmount: plan.minOut - 1n }) };
      }],
      ['an order still approved', (w) => {
        const plan = approvedBuy(w);
        return { plan, fill: landedBuyFill(plan) };
      }],
      ['a sell that pays rent (venue rent is booked only on the buy)', (w) => {
        openedWith(w);
        const plan = submitted(w, approvedExit(w, { orderId: OR_SELL, inAmount: OUT, closeAccountAfter: false }));
        return { plan, fill: fillOf(plan, 'landed', [attempt(1, 'landed', 1n)], { rentPaid: lamports(1n) }) };
      }],
      ['an account close that pays a tip (the ledger books none on a close: it would vanish)', (w) => {
        openedWith(w);
        const sell = submitted(w, approvedExit(w, { orderId: OR_SELL, inAmount: OUT, closeAccountAfter: false }));
        assert.equal(settleTx(w.store, fillOf(sell, 'landed', [attempt(1, 'landed', 1_000_000_000n)])).kind, 'settled');
        const plan = submitted(
          w,
          approvedExit(w, { orderId: OR_CLOSE, kind: 'close-account', inAmount: 0n, expectedOut: 0n, minOut: 0n, slippageBps: 0 as OrderPlan['slippageBps'], attempts: 1 }),
        );
        return { plan, fill: fillOf(plan, 'landed', [attempt(1, 'landed')], { tip: lamports(1_000n), rentRefunded: readPosition(w.db, PS).rentLocked }) };
      }],
      ['a shadow fill (costMultiplier 2) for the main ledger', (w) => {
        const plan = submitted(w, approvedBuy(w));
        return { plan, fill: { ...landedBuyFill(plan), costMultiplier: 2 } };
      }],
      ['a fill of another position than its order', (w) => {
        const plan = submitted(w, approvedBuy(w));
        return { plan, fill: { ...landedBuyFill(plan), positionId: `ps_${'b2'.repeat(16)}` } };
      }],
      ['a fill of another kind than its order', (w) => {
        const plan = submitted(w, approvedBuy(w));
        return { plan, fill: { ...landedBuyFill(plan), kind: 'sell' } };
      }],
      ['more attempts than three', (w) => {
        const plan = submitted(w, approvedBuy(w));
        const a = [attempt(1, 'rolled-fail'), attempt(2, 'rolled-fail'), attempt(3, 'rolled-fail'), attempt(4, 'rolled-fail')];
        return { plan, fill: fillOf(plan, 'failed', a) };
      }],
    ];
    for (const [what, make] of cases) {
      const w = txWorld();
      const { plan, fill } = make(w);
      const before = { fills: count(w.db, 'fills'), sol: sol(w) };
      const status = orderStatus(w, plan.orderId);
      const out = settleTx(w.store, fill);
      assert.equal(out.kind, 'halted', `${what}: ${show(out)}`);
      assert.deepEqual(halts(w), ['paper-ledger:paper'], what);
      assert.equal(count(w.db, 'fills'), before.fills, what);
      assert.equal(sol(w), before.sol, what);
      assert.equal(orderStatus(w, plan.orderId), status, what);
    }
  });

  it('a malformed fill halts without touching the database: not an object, bad ids, a seed of another kind, a float', () => {
    const w0 = txWorld();
    const plan = submitted(w0, approvedBuy(w0));
    const good = landedBuyFill(plan);
    const bad: readonly unknown[] = [
      null,
      7,
      { ...good, orderId: 'order-1' },
      { ...good, positionId: 'ps_short' },
      { ...good, seed: `cf_${'0'.repeat(32)}` },
      { ...good, inAmount: 55_000_000 },
      { ...good, networkFee: -1n },
      { ...good, attempts: 'none' },
      { ...good, status: 'stuck' },
    ];
    for (const f of bad) {
      const w = txWorld();
      submitted(w, approvedBuy(w));
      const out = settleTx(w.store, f as PaperFill);
      assert.equal(out.kind, 'halted', show(f));
      assert.equal(count(w.db, 'fills'), 0n);
    }
  });

  it('the re-read compares every field: a stored value that differs from the next ledger rolls back and halts (R2)', () => {
    // one cell each, as the re-read sees it after the writes: amounts no conservation identity covers, the
    // held-back spend, the account's time, the fill and its cost lines
    const bends: readonly [string, RegExp, string, unknown][] = [
      ['venue fees', /FROM positions WHERE mode/, 'venue_fees', '1'],
      ['the opening time', /FROM positions WHERE mode/, 'opened_at', BigInt(T - 1)],
      ['the strategy', /FROM positions WHERE mode/, 'strategy', 'crowdflow'],
      ['the max spend', /FROM positions WHERE mode/, 'max_spend', '1'],
      ['the account time', /FROM ledger_accounts WHERE mode/, 'updated_at', BigInt(T - 1)],
      ['the fill', /FROM fills WHERE order_id/, 'latency_ms', 2_999n],
      ['the fill seed', /FROM fills WHERE order_id/, 'seed', `sd_${'f'.repeat(32)}`],
      ['a cost line', /FROM cost_lines WHERE order_id/, 'lamports', '1'],
    ];
    for (const [what, sql, column, value] of bends) {
      const w = txWorld();
      const plan = submitted(w, approvedBuy(w));
      const before = { fills: count(w.db, 'fills'), sol: sol(w) };
      const out = settleTx({ ...w.store, db: bending(w.db, sql, column, value) }, landedBuyFill(plan));
      assert.equal(out.kind, 'halted', `${what}: ${show(out)}`);
      assertHalted(w, out, before, OR_BUY);
      assert.equal(readPosition(w.db, PS).status, 'opening', what);
    }
  });

  it('the re-read checks conservation: a stored deposit total that does not add up rolls back and halts', () => {
    const w = txWorld();
    const plan = submitted(w, approvedBuy(w));
    const before = { fills: count(w.db, 'fills'), sol: sol(w) };
    const out = settleTx({ ...w.store, db: bending(w.db, /FROM ledger_accounts WHERE mode/, 'total_deposits', '1') }, landedBuyFill(plan));
    assert.equal(out.kind === 'halted' ? out.code : out.kind, 'error:ledger');
    assertHalted(w, out, before, OR_BUY);
  });

  it('busy at any statement: an error the caller may retry, nothing written, no halt; the retry settles once', () => {
    const w = txWorld();
    const plan = submitted(w, approvedBuy(w));
    const before = dump(w.db);
    const out = settleTx({ ...w.store, db: faulty(w.db, 1, 'busy').db }, landedBuyFill(plan));
    assert.equal(out.kind, 'error', show(out));
    assert.ok(out.kind === 'error' && out.busy);
    assert.equal(dump(w.db), before);
    assert.deepEqual(halts(w), []);
    assert.equal(settleTx(w.store, landedBuyFill(plan)).kind, 'settled');
    assert.equal(settleTx(w.store, landedBuyFill(plan)).kind, 'duplicate');
  });

  it('a fault at each statement leaves nothing of the settlement; a full disk or an I/O error is no ledger halt', () => {
    const probe = txWorld();
    const plan0 = submitted(probe, approvedBuy(probe));
    const counter = faulty(probe.db, 0, 'busy');
    assert.equal(settleTx({ ...probe.store, db: counter.db }, landedBuyFill(plan0)).kind, 'settled');
    const total = counter.statements();
    assert.ok(total >= 10, `T3 runs its reads, its writes and the re-read: ${total}`);
    for (let k = 1; k <= total; k += 1) {
      for (const code of ['full', 'io', 'constraint', 'bad-param', 'busy'] as const) {
        const w = txWorld();
        const plan = submitted(w, approvedBuy(w));
        const out = settleTx({ ...w.store, db: faulty(w.db, k, code).db }, landedBuyFill(plan));
        const where = `statement ${k}, ${code}: ${show(out)}`;
        assert.equal(count(w.db, 'fills'), 0n, where);
        assert.equal(orderStatus(w, OR_BUY), 'submitted', where);
        assert.equal(readPosition(w.db, PS).status, 'opening', where);
        if (code === 'constraint' || code === 'bad-param') {
          assert.equal(out.kind, 'halted', where);
        } else {
          assert.equal(out.kind, 'error', where);
          assert.ok(!halts(w).includes('paper-ledger:paper'), where);
        }
      }
    }
  });

  it("overlayFor: our landed fills in the pool asked for, each fill's pool from its own order", () => {
    const w = txWorld();
    assert.deepEqual(overlayFor(w.store, PS, POOL), NO_OVERLAY);
    const { buy } = openedWith(w);
    const ov = overlayFor(w.store, PS, POOL);
    assert.deepEqual(ov, { quoteAdded: buy.inAmount - 687_500n, quoteRemoved: 0n, tokensRemoved: OUT, tokensAdded: 0n });
    assert.deepEqual(overlayFor(w.store, PS, OTHER_POOL), NO_OVERLAY);
    assert.throws(() => overlayFor(w.store, PS, 'PoolA'));
  });

  it("overlayFor: a stored part sale takes the formula's amount out, the competition share at its largest (3k-1, C85; P: the old rule)", () => {
    const w = txWorld();
    const { buy } = openedWith(w);
    const sell = submitted(w, approvedExit(w, { orderId: OR_SELL, inAmount: 400_000_000n }));
    const out = settleTx(w.store, fillOf(sell, 'landed', [attempt(1, 'landed', 1_000_000_000n)]));
    assert.equal(out.kind, 'settled', show(out));
    assert.equal(readPosition(w.db, PS).tokenUnits, OUT - 400_000_000n);
    // 1,000,000,001 x 10,000 / 9,700 = 1,030,927,836.08...: 1,030,927,837, and the fee of 687,500
    assert.deepEqual(overlayFor(w.store, PS, POOL), { quoteAdded: buy.inAmount - 687_500n, quoteRemoved: 1_031_615_337n, tokensRemoved: OUT, tokensAdded: 400_000_000n });
    assert.equal(readFill(w.db, OR_SELL)?.outAmount, 1_000_000_000n, 'the stored fill is as before');
    assert.deepEqual(overlayFor(w.store, PS, OTHER_POOL), NO_OVERLAY);
  });

  it('the engine deps it takes: the store only (no issuer, no redeemer)', () => {
    const w = txWorld();
    const plan = submitted(w, approvedBuy(w));
    const deps: Partial<EngineDeps> = { db: w.db, clock: w.clock, slots: w.store.slots, latch: w.latch, faults: w.store.faults, alerts: w.alerts, anchors: w.anchors };
    assert.equal(settleTx(deps as EngineDeps, landedBuyFill(plan)).kind, 'settled');
  });
});
