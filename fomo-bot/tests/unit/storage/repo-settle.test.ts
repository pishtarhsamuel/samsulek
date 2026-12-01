// Step 8a (ENGINE_DESIGN.md s.2, s.3 step 5 and s.10): T3's reviewed writers. An order moves from
// approved to submitted, then T3 settles it once: the order's final status, its fill, attempts and
// cost lines, the position by a pinned pair of statuses with its amounts compared and set, and the
// paper SOL by compare-and-set. Every refusal leaves the database as it was. The rows a settlement
// stands on are made with raw SQL, as the migration 2 tests make them.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lamports, signedLamports, tokenUnits, type Lamports } from '../../../src/core/units.ts';
import type { Position } from '../../../src/portfolio/ledger.ts';
import { readBook, readPosition } from '../../../src/storage/repo-book.ts';
import * as settleFile from '../../../src/storage/repo-settle.ts';
import {
  attemptsOf,
  costLinesOf,
  fillsOf,
  markSubmitted,
  poolFillsOf,
  readFill,
  readSettleOrder,
  settleOrder,
  type AttemptRecord,
  type CostLine,
  type FillRecord,
  type Settlement,
} from '../../../src/storage/repo-settle.ts';
import { StorageError, type Db, type SqlParam } from '../../../src/storage/sqlite.ts';
import { TEST_NOW, count, dump, migratedDb, storageError } from './helpers.ts';

const T = TEST_NOW;
const HEX = (n: number): string => n.toString(16).padStart(64, '0');
const SOL0 = 1_000_000_000n;

function withDb(fn: (db: Db) => void): void {
  const db = migratedDb();
  try {
    fn(db);
  } finally {
    db.close();
  }
}

const write = (db: Db, sql: string, ...params: SqlParam[]): number => db.transaction((tx) => tx.run(sql, ...params));

// ---------------------------------------------------------------- the rows a settlement stands on

const INSERT_VERSION = "INSERT INTO config_versions (id, created_at, author, values_json, changed_json, undo_to) VALUES (1, ?, 'default', '{}', '[]', NULL)";
const INSERT_ACCOUNT = 'INSERT INTO ledger_accounts (mode, sol, total_deposits, total_withdrawals, updated_at) VALUES (?, ?, ?, \'0\', ?)';
const INSERT_POSITION =
  "INSERT INTO positions (id, mint, strategy, mode, status, opened_at, max_spend, p95_exit_cost, updated_at) VALUES (?, ?, 'crowdflow', ?, 'opening', ?, '50000000', '400000', ?)";
const INSERT_INTENT =
  "INSERT INTO intents (id, kind, mode, strategy, mint, position_id, size_hint, confidence_bps, exit_seq, fraction_bps, urgency, created_at, inputs_as_of, reasons_json, inputs_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '{}')";
const INSERT_DECISION =
  "INSERT INTO risk_decisions (intent_id, at, approved, stage, reasons_json, size, limited_by, binding, slot, config_version) VALUES (?, ?, 1, NULL, '[]', '50000000', NULL, NULL, 1000, 1)";
const INSERT_TOKEN =
  "INSERT INTO approvals (token_id, intent_id, position_id, mode, kind, reduce_only, plan_hash, max_spend, min_out, quote_slot, expires_at_slot, issued_at, consumed_at, consumed_slot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1000, 1025, ?, ?, 1010)";
const INSERT_ORDER =
  "INSERT INTO orders (id, intent_id, token_id, position_id, mode, kind, status, plan_hash, plan_json, in_amount, min_out, max_spend, quote_slot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, 1000, ?, ?)";
/** The stored plan text: only its attempts are read back here. */
const planText = (attempts: number | null): string => (attempts === null ? '{}' : `{"attempts":${attempts}}`);
const ORDER_STATUS = 'SELECT status, updated_at FROM orders WHERE id = ?';
const ACCOUNT = 'SELECT sol, updated_at FROM ledger_accounts WHERE mode = ?';
const MAX_SPEND = 'SELECT max_spend FROM positions WHERE id = ?';

/** The config version and both ledger accounts (paper holds SOL0). */
function setUp(db: Db): void {
  write(db, INSERT_VERSION, BigInt(T));
  write(db, INSERT_ACCOUNT, 'paper', SOL0.toString(), SOL0.toString(), BigInt(T));
  write(db, INSERT_ACCOUNT, 'live', '0', '0', BigInt(T));
}

/** Position p<n>, opening, with its approved buy order o<n> (50,000,000 in, a spend cap of 53,000,000, `attempts` attempts). */
function buyOrder(db: Db, n: number, mode: 'paper' | 'live' = 'paper', o: { readonly maxSpend?: string; readonly attempts?: number | null; readonly plan?: string } = {}): void {
  const maxSpend = o.maxSpend ?? '53000000';
  write(db, INSERT_POSITION, `p${n}`, `Mint${n}`, mode, BigInt(T), BigInt(T));
  write(db, INSERT_INTENT, `i${n}`, 'entry', mode, 'crowdflow', `Mint${n}`, `p${n}`, 'normal', 7_000n, null, null, null, BigInt(T), BigInt(T));
  write(db, INSERT_DECISION, `i${n}`, BigInt(T));
  write(db, INSERT_TOKEN, `t${n}`, `i${n}`, `p${n}`, mode, 'buy', 0n, HEX(1), maxSpend, '1000', BigInt(T), BigInt(T));
  write(db, INSERT_ORDER, `o${n}`, `i${n}`, `t${n}`, `p${n}`, mode, 'buy', HEX(1), o.plan ?? planText(o.attempts === undefined ? 3 : o.attempts), '50000000', '1000', maxSpend, BigInt(T), BigInt(T));
}

/** An approved exit order (`kind`) x<n>-<k> of position p<n>, which must be open or exiting. */
function exitOrder(db: Db, n: number, k: number, kind: 'sell' | 'close-account', tokens = '1000', maxSpend = '200000', plan = planText(3)): string {
  const id = `${n}-${k}`;
  write(db, INSERT_INTENT, `ix${id}`, 'exit', 'paper', null, `Mint${n}`, `p${n}`, null, null, BigInt(k), 10_000n, 'protective', BigInt(T), BigInt(T));
  write(db, INSERT_DECISION, `ix${id}`, BigInt(T));
  write(db, INSERT_TOKEN, `tx${id}`, `ix${id}`, `p${n}`, 'paper', kind, 1n, HEX(2), maxSpend, kind === 'sell' ? '1000' : '0', BigInt(T), BigInt(T));
  write(db, INSERT_ORDER, `x${id}`, `ix${id}`, `tx${id}`, `p${n}`, 'paper', kind, HEX(2), plan, kind === 'sell' ? tokens : '0', kind === 'sell' ? '1000' : '0', maxSpend, BigInt(T), BigInt(T));
  return `x${id}`;
}

const submit = (db: Db, orderId: string, at = T + 1): boolean => db.transaction((tx) => markSubmitted(tx, orderId, at));
const settle = (db: Db, s: Settlement): void => db.transaction((tx) => settleOrder(tx, s));
const paperSol = (db: Db): bigint => BigInt(String(db.get(ACCOUNT, 'paper')?.['sol']));

// ---------------------------------------------------------------- settlements as the ledger would build them

const ZERO = lamports(0n);
const L = (v: bigint): Lamports => lamports(v);

/** The position as stored right after its opening. */
function opening(n: number): Position {
  return Object.freeze({
    id: `p${n}`,
    mint: `Mint${n}`,
    strategy: 'crowdflow',
    status: 'opening',
    openedAt: T,
    closedAt: null,
    tokenUnits: tokenUnits(0n),
    costBasis: ZERO,
    rentLocked: ZERO,
    realized: signedLamports(0n),
    bought: ZERO,
    sold: ZERO,
    venueFees: ZERO,
    networkFees: ZERO,
    failedFees: ZERO,
    tips: ZERO,
    rentPaid: ZERO,
    rentRefunded: ZERO,
    tokensBought: tokenUnits(0n),
    tokensSold: tokenUnits(0n),
    exitFees: ZERO,
    basisReleased: ZERO,
  });
}

/** An attempt; one whose read failed has no read slot and no roll, one that never rolled has no roll. */
const attempt = (n: number, outcome: AttemptRecord['outcome'], baseFee = 5_000n, priorityFee = 60_000n): AttemptRecord =>
  Object.freeze({
    n,
    at: T + 2_000 * n,
    readSlot: outcome === 'read-failed' ? null : 1_004n + BigInt(n),
    outcome,
    baseFee: L(baseFee),
    priorityFee: L(priorityFee),
    quotedOut: 1_000_000n,
    rollBps: outcome === 'landed' ? 9_000 : outcome === 'rolled-fail' ? 100 : null,
    pFailBps: 2_000,
  });

const line = (kind: CostLine['kind'], v: bigint): CostLine => Object.freeze({ kind, lamports: L(v) });

function fillOf(o: Partial<FillRecord> & Pick<FillRecord, 'orderId' | 'positionId' | 'kind' | 'status'>): FillRecord {
  const landed = o.status === 'landed';
  return Object.freeze({
    inAmount: 0n,
    outAmount: 0n,
    venueFee: ZERO,
    networkFee: L(65_000n),
    tip: ZERO,
    rentPaid: ZERO,
    rentRefunded: ZERO,
    fillSlot: landed ? 1_005n : null,
    latencyMs: 2_400,
    seed: `sd-${o.orderId}`,
    at: T + 3_000,
    ...o,
  });
}

/** A landed buy of p<n>: 50,000,000 in (625,000 venue fee), 1,000 tokens out, one attempt, rent 2,039,280. */
function landedBuy(n: number, solBefore = SOL0): Settlement {
  const cost = 50_000_000n + 65_000n + 2_039_280n;
  const position: Position = Object.freeze({
    ...opening(n),
    status: 'open',
    tokenUnits: tokenUnits(1_000n),
    costBasis: L(cost),
    rentLocked: L(2_039_280n),
    bought: L(50_000_000n),
    venueFees: L(625_000n),
    networkFees: L(65_000n),
    rentPaid: L(2_039_280n),
    tokensBought: tokenUnits(1_000n),
  });
  return Object.freeze({
    fill: fillOf({ orderId: `o${n}`, positionId: `p${n}`, kind: 'buy', status: 'landed', inAmount: 50_000_000n, outAmount: 1_000n, venueFee: L(625_000n), rentPaid: L(2_039_280n) }),
    attempts: Object.freeze([attempt(1, 'landed')]),
    costLines: Object.freeze([line('venue-fee', 625_000n), line('base-fee', 5_000n), line('priority-fee', 60_000n), line('rent-paid', 2_039_280n)]),
    position,
    solBefore: L(solBefore),
    solAfter: L(solBefore - cost),
    at: T + 3_000,
  });
}

/** A buy of p<n> that never landed after three attempts, abandoned in the same settlement. */
function failedBuy(n: number, status: 'failed' | 'expired' = 'failed'): Settlement {
  const fees = 3n * 65_000n;
  const position: Position = Object.freeze({
    ...opening(n),
    status: 'closed',
    closedAt: T + 7_000,
    realized: signedLamports(-fees),
    failedFees: L(fees),
    basisReleased: L(fees),
  });
  return Object.freeze({
    fill: fillOf({ orderId: `o${n}`, positionId: `p${n}`, kind: 'buy', status, networkFee: L(fees) }),
    attempts: Object.freeze([attempt(1, 'rolled-fail'), attempt(2, 'read-failed'), attempt(3, 'rolled-fail')]),
    costLines: Object.freeze([line('base-fee', 5_000n), line('priority-fee', 60_000n), line('base-fee', 5_000n), line('priority-fee', 60_000n), line('base-fee', 5_000n), line('priority-fee', 60_000n)]),
    position,
    solBefore: L(SOL0),
    solAfter: L(SOL0 - fees),
    at: T + 7_000,
  });
}

/** A sell of `tokens` of an open p<n> (after landedBuy) for `out` lamports; `to` is the next status. */
function sell(n: number, orderId: string, before: Position, solBefore: bigint, tokens: bigint, out: bigint, to: 'open' | 'exiting' | 'closed'): Settlement {
  const fee = 65_000n;
  const refund = to === 'closed' ? before.rentLocked : 0n;
  const held = before.costBasis - before.rentLocked;
  const released = tokens === before.tokenUnits ? held : (held * tokens + before.tokenUnits - 1n) / before.tokenUnits;
  const rentReleased = to === 'closed' ? before.rentLocked : 0n;
  const position: Position = Object.freeze({
    ...before,
    status: to,
    closedAt: to === 'closed' ? T + 9_000 : null,
    tokenUnits: tokenUnits(before.tokenUnits - tokens),
    costBasis: L(before.costBasis - released - rentReleased),
    rentLocked: L(before.rentLocked - rentReleased),
    realized: signedLamports(before.realized + out + refund - fee - released - rentReleased),
    sold: L(before.sold + out),
    venueFees: L(before.venueFees + 3_000n),
    networkFees: L(before.networkFees + fee),
    rentRefunded: L(before.rentRefunded + refund),
    tokensSold: tokenUnits(before.tokensSold + tokens),
    exitFees: L(before.exitFees + fee),
    basisReleased: L(before.basisReleased + released + rentReleased),
  });
  return Object.freeze({
    fill: fillOf({ orderId, positionId: `p${n}`, kind: 'sell', status: 'landed', inAmount: tokens, outAmount: out, venueFee: L(3_000n), rentRefunded: L(refund) }),
    attempts: Object.freeze([attempt(1, 'landed')]),
    costLines: Object.freeze([line('venue-fee', 3_000n), line('base-fee', 5_000n), line('priority-fee', 60_000n), ...(refund > 0n ? [line('rent-refunded', refund)] : [])]),
    position,
    solBefore: L(solBefore),
    solAfter: L(solBefore + out + refund - fee),
    at: T + 9_000,
  });
}

/** An exit (`kind`) of p<n> that did not land: its fees go into the basis, the status stays. */
function failedExit(n: number, orderId: string, kind: 'sell' | 'close-account', before: Position, solBefore: bigint): Settlement {
  const fee = 65_000n;
  return Object.freeze({
    fill: fillOf({ orderId, positionId: `p${n}`, kind, status: 'expired' }),
    attempts: Object.freeze([attempt(1, 'window-passed')]),
    costLines: Object.freeze([line('base-fee', 5_000n), line('priority-fee', 60_000n)]),
    position: Object.freeze({ ...before, costBasis: L(before.costBasis + fee), failedFees: L(before.failedFees + fee) }),
    solBefore: L(solBefore),
    solAfter: L(solBefore - fee),
    at: T + 9_000,
  });
}

/** The close of an exiting p<n>: the rent locked comes back. */
function close(n: number, orderId: string, before: Position, solBefore: bigint): Settlement {
  const fee = 5_000n;
  const position: Position = Object.freeze({
    ...before,
    status: 'closed',
    closedAt: T + 11_000,
    costBasis: L(before.costBasis - before.rentLocked),
    rentLocked: ZERO,
    realized: signedLamports(before.realized - fee),
    networkFees: L(before.networkFees + fee),
    rentRefunded: L(before.rentRefunded + before.rentLocked),
    exitFees: L(before.exitFees + fee),
    basisReleased: L(before.basisReleased + before.rentLocked),
  });
  return Object.freeze({
    fill: fillOf({ orderId, positionId: `p${n}`, kind: 'close-account', status: 'landed', networkFee: L(fee), rentRefunded: before.rentLocked }),
    attempts: Object.freeze([attempt(1, 'landed', 5_000n, 0n)]),
    costLines: Object.freeze([line('base-fee', 5_000n), line('rent-refunded', before.rentLocked)]),
    position,
    solBefore: L(solBefore),
    solAfter: L(solBefore + before.rentLocked - fee),
    at: T + 11_000,
  });
}

/** The stored position without what only the book keeps, to compare with the ledger's Position. */
function asPosition(db: Db, id: string): Position {
  const { mode: _mode, maxSpend: _maxSpend, p95ExitCost: _p95, exitSeq: _seq, updatedAt: _updated, ...p } = readPosition(db, id);
  return p;
}

/** The settlement, refused with `code` and a detail matching `why`; the database is left as it was. */
function refusedSettle(db: Db, s: Settlement, code: Parameters<typeof storageError>[1], why: RegExp): void {
  const before = dump(db);
  const e = storageError(() => settle(db, s), code);
  assert.match(e.detail, why);
  assert.equal(dump(db), before, 'nothing written');
}

// ---------------------------------------------------------------- the tests

describe('repo-settle: the order moves and T3 settles it once (step 8a)', () => {
  it('exports exactly the writers and readers of 8a', () => {
    assert.deepEqual(Object.keys(settleFile).sort(), ['attemptsOf', 'costLinesOf', 'fillsOf', 'markSubmitted', 'poolFillsOf', 'readFill', 'readSettleOrder', 'settleOrder']);
  });

  it('markSubmitted moves an approved paper order to submitted once; a second call writes nothing', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      assert.equal(submit(db, 'o1', T + 5), true);
      assert.deepEqual({ ...db.get(ORDER_STATUS, 'o1') }, { status: 'submitted', updated_at: BigInt(T + 5) });
      const before = dump(db);
      assert.equal(submit(db, 'o1', T + 6), false);
      assert.equal(dump(db), before);
      storageError(() => submit(db, 'o9'), 'row-missing');
    });
  });

  it('markSubmitted refuses a live order (paper only) before any write', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1, 'live');
      const before = dump(db);
      storageError(() => submit(db, 'o1'), 'bad-param');
      assert.equal(dump(db), before);
    });
  });

  it('a landed buy: the order landed, its fill, attempts and cost lines, the position open with its spend cleared, the SOL moved', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const s = landedBuy(1);
      settle(db, s);
      assert.deepEqual({ ...db.get(ORDER_STATUS, 'o1') }, { status: 'landed', updated_at: BigInt(s.at) });
      assert.deepEqual(asPosition(db, 'p1'), s.position);
      assert.equal(db.get(MAX_SPEND, 'p1')?.['max_spend'], null, 'the held-back spend is cleared when the buy settles');
      assert.equal(readPosition(db, 'p1').updatedAt, s.at);
      assert.deepEqual({ ...db.get(ACCOUNT, 'paper') }, { sol: s.solAfter.toString(), updated_at: BigInt(s.at) });
      assert.deepEqual(readFill(db, 'o1'), { ...s.fill, costMultiplier: 1 });
      assert.deepEqual(fillsOf(db, 'p1'), [{ ...s.fill, costMultiplier: 1 }]);
      assert.deepEqual(attemptsOf(db, 'o1'), s.attempts);
      assert.deepEqual(costLinesOf(db, 'o1'), s.costLines);
      assert.equal(readFill(db, 'o2'), null);
      assert.deepEqual(fillsOf(db, 'p2'), []);
      assert.deepEqual([...readBook(db, 'paper').settledOrders], ['o1']);
      assert.ok(Object.isFrozen(readFill(db, 'o1')) && Object.isFrozen(attemptsOf(db, 'o1')) && Object.isFrozen(costLinesOf(db, 'o1')));
    });
  });

  it('a buy that never landed (failed or expired) is abandoned in the same settlement: closed, fees only, spend cleared', () => {
    for (const status of ['failed', 'expired'] as const) {
      withDb((db) => {
        setUp(db);
        buyOrder(db, 1);
        submit(db, 'o1');
        const s = failedBuy(1, status);
        settle(db, s);
        assert.equal(db.get(ORDER_STATUS, 'o1')?.['status'], status);
        assert.deepEqual(asPosition(db, 'p1'), s.position);
        assert.equal(db.get(MAX_SPEND, 'p1')?.['max_spend'], null);
        assert.equal(paperSol(db), SOL0 - 3n * 65_000n);
        assert.equal(readFill(db, 'o1')?.status, status);
        assert.equal(readFill(db, 'o1')?.fillSlot, null);
        assert.deepEqual(attemptsOf(db, 'o1'), s.attempts); // a failed read: no read slot, no roll
        assert.deepEqual(costLinesOf(db, 'o1'), s.costLines);
      });
    }
  });

  it('sells: a part keeps it open, the rest makes it exiting, and the close returns the rent; a failed exit only adds its fee', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const buy = landedBuy(1);
      settle(db, buy);
      // a failed sell: open stays open, the fee goes into the basis
      const x0 = exitOrder(db, 1, 0, 'sell');
      submit(db, x0);
      const f0 = failedExit(1, x0, 'sell', buy.position, buy.solAfter);
      settle(db, f0);
      assert.deepEqual(asPosition(db, 'p1'), f0.position);
      // a part: open to open
      const x1 = exitOrder(db, 1, 1, 'sell', '400');
      submit(db, x1);
      const s1 = sell(1, x1, f0.position, f0.solAfter, 400n, 30_000_000n, 'open');
      settle(db, s1);
      assert.deepEqual(asPosition(db, 'p1'), s1.position);
      // the rest: open to exiting
      const x2 = exitOrder(db, 1, 2, 'sell', '600');
      submit(db, x2);
      const s2 = sell(1, x2, s1.position, s1.solAfter, 600n, 40_000_000n, 'exiting');
      settle(db, s2);
      assert.deepEqual(asPosition(db, 'p1'), s2.position);
      // a failed close: exiting stays exiting
      const x3 = exitOrder(db, 1, 3, 'close-account');
      submit(db, x3);
      const f3 = failedExit(1, x3, 'close-account', s2.position, s2.solAfter);
      settle(db, f3);
      assert.deepEqual(asPosition(db, 'p1'), f3.position);
      // the close: exiting to closed
      const x4 = exitOrder(db, 1, 4, 'close-account');
      submit(db, x4);
      const c = close(1, x4, f3.position, f3.solAfter);
      settle(db, c);
      assert.deepEqual(asPosition(db, 'p1'), c.position);
      assert.equal(paperSol(db), c.solAfter);
      assert.deepEqual([...readBook(db, 'paper').settledOrders].sort(), ['o1', x0, x1, x2, x3, x4].sort());
      assert.deepEqual(fillsOf(db, 'p1').map((f) => f.orderId), ['o1', x0, x1, x2, x3, x4]);
    });
  });

  it('a full sell that also closes the account: open to closed in one settlement', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const buy = landedBuy(1);
      settle(db, buy);
      const x = exitOrder(db, 1, 0, 'sell');
      submit(db, x);
      const s = sell(1, x, buy.position, buy.solAfter, 1_000n, 60_000_000n, 'closed');
      settle(db, s);
      assert.deepEqual(asPosition(db, 'p1'), s.position);
      assert.equal(readPosition(db, 'p1').closedAt, s.at);
    });
  });

  it('one settlement per order: a second one is refused and writes nothing', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      settle(db, landedBuy(1));
      refusedSettle(db, landedBuy(1, SOL0 - 52_104_280n), 'row-count', /settled already/);
    });
  });

  it('refuses an order that is not submitted, of another kind or position, or live', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      refusedSettle(db, landedBuy(1), 'row-count', /submitted/); // still approved
      submit(db, 'o1');
      const s = landedBuy(1);
      refusedSettle(db, { ...s, fill: { ...s.fill, kind: 'sell' } }, 'bad-param', /kind/);
      buyOrder(db, 2);
      refusedSettle(db, { ...s, fill: { ...s.fill, positionId: 'p2' } }, 'bad-param', /position/);
      refusedSettle(db, { ...s, position: { ...s.position, id: 'p2' } }, 'bad-param', /position/);
      // a fill and a position that agree with each other, but not with the order
      refusedSettle(db, { ...s, fill: { ...s.fill, positionId: 'p2' }, position: { ...s.position, id: 'p2', mint: 'Mint2' } }, 'bad-param', /position/);
      buyOrder(db, 3, 'live');
      write(db, 'UPDATE orders SET status = \'submitted\' WHERE id = ?', 'o3');
      refusedSettle(db, { ...landedBuy(3) }, 'bad-param', /paper/);
      storageError(() => settle(db, landedBuy(9)), 'row-missing');
    });
  });

  it('refuses a move its order kind does not make, back to opening, from closed, or to stuck', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const s = landedBuy(1);
      for (const status of ['exiting', 'closed', 'opening', 'stuck'] as const) {
        refusedSettle(db, { ...s, position: { ...s.position, status: status as Position['status'] } }, 'bad-param', /move/);
      }
      const f = failedBuy(1);
      refusedSettle(db, { ...f, position: { ...f.position, status: 'opening', closedAt: null } }, 'bad-param', /move/); // a failed buy is abandoned with it
      settle(db, s);
      const x = exitOrder(db, 1, 0, 'close-account');
      submit(db, x);
      // a close from open is not a move a close makes
      refusedSettle(db, close(1, x, s.position, s.solAfter), 'bad-param', /move/);
    });
  });

  it('a sell that did not land leaves the position open: it cannot make it exiting or closed', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const s = landedBuy(1);
      settle(db, s);
      const x = exitOrder(db, 1, 0, 'sell');
      submit(db, x);
      const f = failedExit(1, x, 'sell', s.position, s.solAfter);
      refusedSettle(db, { ...f, position: { ...f.position, status: 'exiting' } }, 'bad-param', /move/);
      refusedSettle(db, { ...f, position: { ...f.position, status: 'closed', closedAt: f.at } }, 'bad-param', /move/);
      settle(db, f);
      assert.equal(readPosition(db, 'p1').status, 'open');
    });
  });

  it('refuses a stale SOL, a time before the position opened, and a closing time that is not the settlement\'s', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const s = landedBuy(1);
      refusedSettle(db, { ...s, solBefore: L(SOL0 - 1n) }, 'row-count', /SOL/);
      refusedSettle(db, { ...s, at: T - 1 }, 'bad-param', /opened/);
      refusedSettle(db, { ...s, position: { ...s.position, closedAt: s.at } }, 'bad-param', /closing time/);
      const f = failedBuy(1);
      refusedSettle(db, { ...f, position: { ...f.position, closedAt: f.at + 1 } }, 'bad-param', /closing time/);
      refusedSettle(db, { ...s, position: { ...s.position, mint: 'Other' } }, 'bad-param', /position/);
      refusedSettle(db, { ...s, position: { ...s.position, strategy: 'momentum' } }, 'bad-param', /position/);
      refusedSettle(db, { ...s, position: { ...s.position, openedAt: T + 1 } }, 'bad-param', /position/);
      refusedSettle(db, { ...s, fill: { ...s.fill, latencyMs: 86_400_001 } }, 'bad-param', /latency/);
      refusedSettle(db, { ...s, fill: { ...s.fill, kind: 'swap' as 'buy' } }, 'bad-param', /order kind/);
      refusedSettle(db, { ...s, fill: { ...s.fill, status: 'submitted' as 'landed' } }, 'bad-param', /final order status/);
    });
  });

  it('refuses cost lines that do not add up to the fill, and attempts that do not match them or the fill', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const s = landedBuy(1);
      const lines = (...l: CostLine[]): Settlement => ({ ...s, costLines: l });
      refusedSettle(db, lines(line('base-fee', 5_000n), line('priority-fee', 60_000n), line('rent-paid', 2_039_280n)), 'bad-param', /venue fee/);
      refusedSettle(db, lines(line('venue-fee', 625_000n), line('base-fee', 5_000n), line('rent-paid', 2_039_280n)), 'bad-param', /network fee/);
      refusedSettle(db, lines(line('venue-fee', 625_000n), line('base-fee', 5_000n), line('priority-fee', 60_000n)), 'bad-param', /rent paid/);
      refusedSettle(db, lines(...s.costLines, line('tip', 1n)), 'bad-param', /tip/);
      refusedSettle(db, lines(...s.costLines, line('rent-refunded', 1n)), 'bad-param', /rent refunded/);
      // the network fee is every attempt's base and priority fee, and a venue's rent
      refusedSettle(db, { ...s, attempts: [attempt(1, 'landed', 5_000n, 50_000n)] }, 'bad-param', /attempts/);
      refusedSettle(db, { ...s, attempts: [attempt(1, 'landed', 15_000n, 60_000n)] }, 'bad-param', /attempts/);
      refusedSettle(db, { ...s, costLines: [...s.costLines, line('venue-rent', 100n)] }, 'bad-param', /network fee/);
      // the last attempt lands exactly when the fill did; no attempt before it lands
      refusedSettle(db, { ...s, attempts: [attempt(1, 'rolled-fail')] }, 'bad-param', /attempts/);
      refusedSettle(db, { ...s, attempts: [] }, 'bad-param', /attempts/);
      const twice = { ...s, attempts: [attempt(1, 'landed'), attempt(2, 'landed')], costLines: [...s.costLines, line('base-fee', 5_000n), line('priority-fee', 60_000n)], fill: { ...s.fill, networkFee: L(130_000n) } };
      refusedSettle(db, twice, 'bad-param', /attempts/);
      const f = failedBuy(1);
      refusedSettle(db, { ...f, attempts: [attempt(1, 'rolled-fail'), attempt(2, 'read-failed'), attempt(3, 'landed')] }, 'bad-param', /attempts/);
      refusedSettle(db, { ...f, attempts: [attempt(1, 'rolled-fail'), attempt(3, 'rolled-fail'), attempt(2, 'rolled-fail')] }, 'bad-param', /attempts/);
      // four attempts whose fees match their lines and the fill: refused for their count alone (planted bug 13)
      const four = [1, 2, 3, 4].map((n) => attempt(n, 'rolled-fail'));
      const fourLines = four.flatMap(() => [line('base-fee', 5_000n), line('priority-fee', 60_000n)]);
      refusedSettle(db, { ...f, attempts: four, costLines: fourLines, fill: { ...f.fill, networkFee: L(260_000n) } }, 'bad-param', /from 1 to 3/);
      // the schema's own rules, checked in code too (each refusal before the first write: the next test)
      refusedSettle(db, { ...s, fill: { ...s.fill, fillSlot: null } }, 'bad-param', /fill slot/);
      refusedSettle(db, { ...f, fill: { ...f.fill, fillSlot: 1_005n } }, 'bad-param', /fill slot/);
      // each with its matching cost line, so only the rule refuses it
      const moves = [['inAmount'], ['outAmount'], ['venueFee', 'venue-fee'], ['tip', 'tip'], ['rentPaid', 'rent-paid'], ['rentRefunded', 'rent-refunded']] as const;
      for (const [moved, kind] of moves) {
        const extra = kind === undefined ? [] : [line(kind, 1n)];
        refusedSettle(db, { ...f, fill: { ...f.fill, [moved]: 1n }, costLines: [...f.costLines, ...extra] }, 'bad-param', /moved nothing/);
      }
      refusedSettle(db, { ...s, fill: { ...s.fill, latencyMs: -1 } }, 'bad-param', /latency/);
      refusedSettle(db, lines(...s.costLines, ...Array.from({ length: 13 }, () => line('tip', 0n))), 'bad-param', /16 cost lines/);
      refusedSettle(db, lines(...s.costLines, line('bogus' as CostLine['kind'], 0n)), 'bad-param', /cost kind/);
      const lost = f.attempts.map((a, j) => (j === 2 ? { ...a, outcome: 'lost' as AttemptRecord['outcome'] } : a));
      refusedSettle(db, { ...f, attempts: lost }, 'bad-param', /outcome/);
      for (const o of [{ rollBps: 10_000 }, { rollBps: -1 }, { rollBps: 0.5 }, { pFailBps: 10_001 }, { pFailBps: -1 }]) {
        refusedSettle(db, { ...f, attempts: f.attempts.map((a, j) => (j === 0 ? { ...a, ...o } : a)) }, 'bad-param', /roll/);
      }
      // at the edges: 16 lines, a roll of 9,999, a p of 10,000 and a latency of 0 settle
      const edge = landedBuy(1);
      settle(db, {
        ...edge,
        fill: { ...edge.fill, latencyMs: 0 },
        attempts: edge.attempts.map((a) => ({ ...a, rollBps: 9_999, pFailBps: 10_000 })),
        costLines: [...edge.costLines, ...Array.from({ length: 12 }, () => line('tip', 0n))],
      });
      assert.equal(costLinesOf(db, 'o1').length, 16);
    });
  });

  it('every check runs before the first write: a refusal caught inside the caller\'s own transaction leaves nothing written', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const s = landedBuy(1);
      const f = failedBuy(1);
      const before = dump(db);
      const fa = (i: number, o: Partial<AttemptRecord>): Settlement => ({ ...f, attempts: f.attempts.map((a, j) => (j === i ? { ...a, ...o } : a)) });
      const negative = -1n as Lamports;
      const refusals: readonly Settlement[] = [
        { ...s, solBefore: L(SOL0 - 1n) },
        { ...s, at: T - 1 },
        { ...s, position: { ...s.position, status: 'exiting' } },
        { ...s, costLines: s.costLines.slice(1) },
        { ...s, attempts: [attempt(1, 'rolled-fail')] },
        { ...s, fill: { ...s.fill, latencyMs: 86_400_001 } },
        // what the schema refuses at a write is refused before the first one, each value converted first
        { ...s, fill: { ...s.fill, fillSlot: null } },
        { ...f, fill: { ...f.fill, fillSlot: 1_005n } },
        { ...f, fill: { ...f.fill, inAmount: 1n } },
        { ...f, fill: { ...f.fill, tip: L(1n) }, costLines: [...f.costLines, line('tip', 1n)] },
        { ...s, fill: { ...s.fill, latencyMs: -1 } },
        { ...s, fill: { ...s.fill, latencyMs: 2.5 } },
        { ...s, fill: { ...s.fill, seed: 'not an id!' } },
        { ...s, fill: { ...s.fill, at: 1.5 } },
        { ...s, fill: { ...s.fill, outAmount: -1n } },
        fa(2, { outcome: 'lost' as AttemptRecord['outcome'] }),
        fa(0, { rollBps: 10_000 }),
        fa(0, { rollBps: 1.5 }),
        fa(0, { pFailBps: 10_001 }),
        fa(1, { readSlot: -1n }),
        fa(0, { quotedOut: -1n }),
        fa(2, { at: Number.NaN }),
        { ...s, costLines: [...s.costLines, line('bogus' as CostLine['kind'], 0n)] },
        { ...s, costLines: [...s.costLines, ...Array.from({ length: 13 }, () => line('tip', 0n))] },
        { ...s, costLines: [...s.costLines, { kind: 'tip', lamports: negative }, line('tip', 1n)] },
        { ...s, position: { ...s.position, tokenUnits: -1n as Position['tokenUnits'] } },
        { ...s, position: { ...s.position, realized: (1n << 64n) as Position['realized'] } },
        { ...s, solAfter: negative },
      ];
      for (const r of refusals) {
        db.transaction((tx) => {
          assert.throws(() => settleOrder(tx, r), StorageError);
        });
        assert.equal(dump(db), before);
      }
      const x = { ...s, fill: { ...s.fill, orderId: 'o1' } };
      db.transaction((tx) => {
        settleOrder(tx, x);
        assert.throws(() => settleOrder(tx, x), StorageError); // the second, in the same transaction
      });
      assert.equal(count(db, 'fills'), 1n);
    });
  });

  it('the fill is what risk approved: the input, the minimum output, the spend cap and the plan\'s attempts (review AG, risk 1)', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const s = landedBuy(1);
      refusedSettle(db, { ...s, fill: { ...s.fill, inAmount: 50_000_001n } }, 'bad-param', /exactly the approved/);
      refusedSettle(db, { ...s, fill: { ...s.fill, inAmount: 49_999_999n } }, 'bad-param', /exactly the approved/);
      refusedSettle(db, { ...s, fill: { ...s.fill, outAmount: 999n } }, 'bad-param', /minimum output/);
    });
    // the spend: 50,000,000 + 65,000 + 2,039,280 = 52,104,280, under a cap one lamport less, and at the cap
    const one = (o: Parameters<typeof buyOrder>[3], run: (db: Db) => void): void =>
      withDb((db) => {
        setUp(db);
        buyOrder(db, 1, 'paper', o);
        submit(db, 'o1');
        run(db);
      });
    one({ maxSpend: '52104279' }, (db) => refusedSettle(db, landedBuy(1), 'bad-param', /max spend/));
    one({ maxSpend: '52104280' }, (db) => settle(db, landedBuy(1)));
    // (a failed buy's fees alone can never pass the cap: the schema keeps a buy's cap at or above its input)
    // an exit's fees within its cap: 65,000 of fees under a cap of 64,999 refused, at 65,000 settled
    for (const [cap, ok] of [['64999', false], ['65000', true]] as const) {
      withDb((db) => {
        setUp(db);
        buyOrder(db, 1);
        submit(db, 'o1');
        const b = landedBuy(1);
        settle(db, b);
        const x = exitOrder(db, 1, 1, 'sell', '1000', cap);
        submit(db, x);
        const f = failedExit(1, x, 'sell', b.position, b.solAfter);
        if (ok) {
          settle(db, f);
        } else {
          refusedSettle(db, f, 'bad-param', /exit's fees/);
        }
      });
    }
    // the plan's attempts; a plan whose attempts cannot be read refuses
    one({ attempts: 2 }, (db) => refusedSettle(db, failedBuy(1), 'bad-param', /approved plan allows/));
    // a plan whose attempts cannot be read, or are not 1 to 3: the run never starts (markSubmitted reads the order too)
    for (const attempts of [null, 0, 4]) {
      withDb((db) => {
        setUp(db);
        buyOrder(db, 1, 'paper', { attempts });
        const before = dump(db);
        assert.match(storageError(() => submit(db, 'o1'), 'bad-param').detail, /cannot be read/);
        assert.equal(dump(db), before);
      });
    }
  });

  it('a venue\'s rent is a network cost line: it settles when the lines add up', () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1);
      submit(db, 'o1');
      const s = landedBuy(1);
      const rent: Settlement = {
        ...s,
        fill: { ...s.fill, networkFee: L(65_100n) },
        costLines: [...s.costLines, line('venue-rent', 100n)],
        position: { ...s.position, costBasis: L(s.position.costBasis + 100n), networkFees: L(65_100n) },
        solAfter: L(s.solAfter - 100n),
      };
      settle(db, rent);
      assert.deepEqual(costLinesOf(db, 'o1').at(-1), line('venue-rent', 100n));
    });
  });

  it('readBook rebuilds the settled orders of its own mode only, from the fills', () => {
    withDb((db) => {
      setUp(db);
      assert.deepEqual([...readBook(db, 'paper').settledOrders], []);
      buyOrder(db, 1);
      buyOrder(db, 2);
      submit(db, 'o1');
      submit(db, 'o2');
      const a = landedBuy(1);
      settle(db, a);
      settle(db, { ...failedBuy(2), solBefore: a.solAfter, solAfter: L(a.solAfter - 195_000n) });
      const book = readBook(db, 'paper');
      assert.deepEqual([...book.settledOrders].sort(), ['o1', 'o2']);
      assert.ok(Object.isFrozen(book.settledOrders));
      assert.deepEqual([...readBook(db, 'live').settledOrders], []);
      assert.equal(count(db, 'fills'), 2n);
    });
  });
});

// ---------------------------------------------------------------- step 8e: what T3 and the overlay read of an order

describe("repo-settle.ts, step 8e: an order's close flag and pool, and a position's fills with their pools", () => {
  /** A stored plan text with the fields read here (T2 stores the whole canonical plan; only these are read back). */
  const plan = (o: { readonly attempts?: unknown; readonly closeAccountAfter?: unknown; readonly pool?: unknown }): string =>
    JSON.stringify({ attempts: 3, closeAccountAfter: false, pool: 'PoolOfP1', ...o });

  it("readSettleOrder: the order row and its plan's close flag and pool, frozen", () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1, 'paper', { plan: plan({ pool: 'PoolOfP1' }) });
      const o = readSettleOrder(db, 'o1');
      assert.deepEqual(o, { id: 'o1', positionId: 'p1', mode: 'paper', kind: 'buy', status: 'approved', closeAccountAfter: false, pool: 'PoolOfP1' });
      assert.ok(Object.isFrozen(o));
      submit(db, 'o1');
      assert.equal(readSettleOrder(db, 'o1').status, 'submitted');
      const b = landedBuy(1);
      settle(db, b);
      const x = exitOrder(db, 1, 0, 'sell', '1000', '200000', plan({ closeAccountAfter: true, pool: 'PoolTwo' }));
      assert.deepEqual(readSettleOrder(db, x), { id: x, positionId: 'p1', mode: 'paper', kind: 'sell', status: 'approved', closeAccountAfter: true, pool: 'PoolTwo' });
    });
  });

  it('readSettleOrder refuses a missing order and a plan text without a boolean close flag or an id-shaped pool', () => {
    withDb((db) => {
      setUp(db);
      storageError(() => readSettleOrder(db, 'o1'), 'row-missing');
    });
    const bad = ['{}', plan({ closeAccountAfter: 'true' }), plan({ closeAccountAfter: null }), plan({ pool: '' }), plan({ pool: 7 }), plan({ pool: 'a b' }), '[1]', 'null', '"text"'];
    for (const text of bad) {
      withDb((db) => {
        setUp(db);
        buyOrder(db, 1, 'paper', { plan: text });
        assert.match(storageError(() => readSettleOrder(db, 'o1'), 'bad-cell').detail, /plan/, text);
      });
    }
  });

  it("poolFillsOf: a position's fills, oldest first, each with its own order's pool", () => {
    withDb((db) => {
      setUp(db);
      assert.deepEqual(poolFillsOf(db, 'p1'), []);
      buyOrder(db, 1, 'paper', { plan: plan({ pool: 'CurvePool' }) });
      submit(db, 'o1');
      const b = landedBuy(1);
      settle(db, b);
      const x = exitOrder(db, 1, 0, 'sell', '400', '200000', plan({ pool: 'SwapPool' }));
      submit(db, x);
      settle(db, failedExit(1, x, 'sell', b.position, b.solAfter));
      const fills = poolFillsOf(db, 'p1');
      assert.deepEqual(
        fills.map((f) => [f.orderId, f.pool, f.kind, f.status]),
        [
          ['o1', 'CurvePool', 'buy', 'landed'],
          [x, 'SwapPool', 'sell', 'expired'],
        ],
      );
      assert.deepEqual({ ...fills[0], pool: undefined }, { ...readFill(db, 'o1'), pool: undefined });
      assert.ok(Object.isFrozen(fills) && fills.every((f) => Object.isFrozen(f)));
      assert.deepEqual(poolFillsOf(db, 'p2'), []);
    });
  });

  it("poolFillsOf refuses a fill whose order's plan names no id-shaped pool", () => {
    withDb((db) => {
      setUp(db);
      buyOrder(db, 1, 'paper', { plan: plan({ pool: 7 }) });
      submit(db, 'o1');
      settle(db, landedBuy(1));
      assert.match(storageError(() => poolFillsOf(db, 'p1'), 'bad-cell').detail, /plan/);
    });
  });
});
