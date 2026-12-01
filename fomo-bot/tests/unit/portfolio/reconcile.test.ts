// Step 8f (docs/ENGINE_DESIGN.md s.5, s.17): the paper reconciler's checks, pure. Our own books against themselves:
// conservation; one fill per settled order and a settled order per fill, of the same status; each fill within what
// risk approved (review AG, risk 1); the cost lines of each order equal to its fill; each position's stored columns
// the sum of its fills, as portfolio/ledger.ts books them; no opening position whose buy has a fill; no unreadable
// plan; no shadow fill in the main book. Approved or submitted orders older than 120 s that no run holds are stale. Written
// before src/portfolio/reconcile.ts, on a hand-made view of one landed buy and one failed sell.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lamports, signedLamports, tokenUnits } from '../../../src/core/units.ts';
import * as file from '../../../src/portfolio/reconcile.ts';
import { RECONCILE_RULES, paperProblems, type BookView, type ViewCostKind, type ViewFill, type ViewOrder, type ViewPosition } from '../../../src/portfolio/reconcile.ts';

const T = Date.UTC(2026, 11, 1, 12);
const L = lamports;
const BUY_COST = 55_000_000n + 65_000n + 2_039_280n;

const POSITION: ViewPosition = Object.freeze({
  id: 'ps_1',
  mint: 'MintA',
  strategy: 'momentum',
  status: 'open',
  openedAt: T,
  closedAt: null,
  tokenUnits: tokenUnits(1_000n),
  costBasis: L(BUY_COST + 130_000n),
  rentLocked: L(2_039_280n),
  realized: signedLamports(0n),
  bought: L(55_000_000n),
  sold: L(0n),
  venueFees: L(687_500n),
  networkFees: L(65_000n),
  failedFees: L(130_000n),
  tips: L(0n),
  rentPaid: L(2_039_280n),
  rentRefunded: L(0n),
  tokensBought: tokenUnits(1_000n),
  tokensSold: tokenUnits(0n),
  exitFees: L(0n),
  basisReleased: L(0n),
});

const order = (o: Partial<ViewOrder> & Pick<ViewOrder, 'id' | 'kind' | 'status'>): ViewOrder =>
  Object.freeze({ positionId: 'ps_1', inAmount: 0n, minOut: 0n, maxSpend: L(400_000n), updatedAt: T, plan: { attempts: 3, cuPrice: 200_000n, cuLimit: 300_000 }, ...o });
const fill = (o: Partial<ViewFill> & Pick<ViewFill, 'orderId' | 'kind' | 'status'>): ViewFill =>
  Object.freeze({ positionId: 'ps_1', inAmount: 0n, outAmount: 0n, venueFee: L(0n), networkFee: L(0n), tip: L(0n), rentPaid: L(0n), rentRefunded: L(0n), costMultiplier: 1, at: T, ...o });

function view(o: Partial<BookView> = {}): BookView {
  return {
    account: { sol: L(550_000_000n - BUY_COST - 130_000n), totalDeposits: L(550_000_000n), totalWithdrawals: L(0n) },
    positions: [POSITION],
    orders: [
      order({ id: 'or_buy', kind: 'buy', status: 'landed', inAmount: 55_000_000n, minOut: 980n, maxSpend: L(57_300_000n) }),
      order({ id: 'or_sell', kind: 'sell', status: 'failed', inAmount: 1_000n, minOut: 1n }),
    ],
    fills: [
      fill({ orderId: 'or_buy', kind: 'buy', status: 'landed', inAmount: 55_000_000n, outAmount: 1_000n, venueFee: L(687_500n), networkFee: L(65_000n), rentPaid: L(2_039_280n) }),
      fill({ orderId: 'or_sell', kind: 'sell', status: 'failed', networkFee: L(130_000n) }),
    ],
    lineSums: new Map([
      ['or_buy', { 'venue-fee': 687_500n, 'base-fee': 5_000n, 'priority-fee': 60_000n, 'rent-paid': 2_039_280n }],
      ['or_sell', { 'base-fee': 10_000n, 'priority-fee': 120_000n }],
    ]),
    attemptCounts: new Map([
      ['or_buy', 1],
      ['or_sell', 2],
    ]),
    ...o,
  };
}

const codes = (v: BookView, now = T, running: ReadonlySet<string> = new Set()): string[] => paperProblems(v, now, running).problems.map((p) => p.code);
const swapFill = (v: BookView, i: number, o: Partial<ViewFill>): readonly ViewFill[] => v.fills.map((f, j) => (j === i ? { ...f, ...o } : f));
const swapOrder = (v: BookView, i: number, o: Partial<ViewOrder>): readonly ViewOrder[] => v.orders.map((x, j) => (j === i ? { ...x, ...o } : x));

describe('portfolio/reconcile.ts: the paper books against themselves (step 8f)', () => {
  it('exports the checks and their rules only', () => {
    assert.deepEqual(Object.keys(file).sort(), ['RECONCILE_RULES', 'paperProblems']);
    assert.equal(RECONCILE_RULES.staleOrderMs, 120_000);
  });

  it('a consistent book has no problem and nothing stale', () => {
    assert.deepEqual(paperProblems(view(), T, new Set()), { problems: [], stale: [] });
  });

  it('1. conservation: a SOL that does not add up, a basis off its lines', () => {
    assert.deepEqual(codes(view({ account: { ...view().account, sol: L(1n) } })), ['conservation']);
    assert.ok(codes(view({ positions: [{ ...POSITION, costBasis: L(1n) }] })).includes('conservation'));
  });

  it('2. one fill per settled order, of its status, and a settled order per fill', () => {
    const v = view();
    assert.deepEqual(codes({ ...v, fills: v.fills.slice(0, 1), lineSums: new Map([...v.lineSums].slice(0, 1)) }), ['order-fill', 'position-fills']);
    assert.ok(codes({ ...v, fills: [...v.fills, v.fills[1] as ViewFill] }).includes('order-fill'));
    assert.ok(codes({ ...v, orders: swapOrder(v, 1, { status: 'expired' }) }).includes('order-fill'));
    assert.ok(codes({ ...v, orders: swapOrder(v, 1, { status: 'submitted' }) }).includes('order-fill'));
    assert.ok(codes({ ...v, orders: v.orders.slice(0, 1) }).includes('order-fill'));
  });

  it('R1: each fill within what risk approved', () => {
    const v = view();
    for (const bad of [
      { attemptCounts: new Map([['or_buy', 4], ['or_sell', 2]]) },
      { orders: swapOrder(v, 0, { inAmount: 55_000_001n }) },
      { orders: swapOrder(v, 0, { minOut: 1_001n }) },
      { orders: swapOrder(v, 0, { maxSpend: L(BUY_COST - 1n) }) },
      { orders: swapOrder(v, 1, { maxSpend: L(129_999n) }) },
      { orders: swapOrder(v, 1, { plan: { attempts: 1, cuPrice: 1n, cuLimit: 1 } }) },
      { orders: swapOrder(v, 0, { kind: 'sell' }) },
      { orders: swapOrder(v, 0, { positionId: 'ps_2' }) },
    ] as Partial<BookView>[]) {
      assert.ok(codes(view(bad)).includes('fill-not-approved'), JSON.stringify(Object.keys(bad)));
    }
    assert.deepEqual(codes(view({ orders: swapOrder(v, 0, { maxSpend: L(BUY_COST) }) })), [], 'the cap itself is within');
  });

  it('3a. the cost lines of each order equal its fill, per kind', () => {
    const variants: Partial<Record<ViewCostKind, bigint>>[] = [
      { 'venue-fee': 687_500n, 'base-fee': 5_000n, 'priority-fee': 60_001n, 'rent-paid': 2_039_280n },
      { 'venue-fee': 687_499n, 'base-fee': 5_000n, 'priority-fee': 60_000n, 'rent-paid': 2_039_280n },
      { 'venue-fee': 687_500n, 'base-fee': 5_000n, 'priority-fee': 60_000n },
      { 'venue-fee': 687_500n, 'base-fee': 5_000n, 'priority-fee': 60_000n, 'rent-paid': 2_039_280n, tip: 1n },
      { 'venue-fee': 687_500n, 'base-fee': 5_000n, 'priority-fee': 60_000n, 'rent-paid': 2_039_280n, 'rent-refunded': 1n },
    ];
    for (const sums of variants) {
      const sell: Partial<Record<ViewCostKind, bigint>> = { 'base-fee': 10_000n, 'priority-fee': 120_000n };
      assert.deepEqual(codes(view({ lineSums: new Map([['or_buy', sums], ['or_sell', sell]]) })), ['cost-lines'], JSON.stringify(sums, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}` : x)));
    }
    // a venue's rent is a network cost line
    const rent = view({
      fills: swapFill(view(), 1, { networkFee: L(130_100n) }),
      lineSums: new Map([['or_buy', view().lineSums.get('or_buy') ?? {}], ['or_sell', { 'base-fee': 10_000n, 'priority-fee': 120_000n, 'venue-rent': 100n }]]),
    });
    assert.ok(!codes(rent).includes('cost-lines'));
  });

  it("3b. each position's stored columns are the sum of its fills, as the ledger books them", () => {
    for (const k of ['bought', 'tokensBought', 'sold', 'tokensSold', 'venueFees', 'networkFees', 'failedFees', 'tips', 'rentPaid', 'rentRefunded', 'exitFees'] as const) {
      const p = { ...POSITION, [k]: (POSITION[k] as bigint) + 1n };
      assert.ok(codes(view({ positions: [p] })).includes('position-fills'), k);
    }
    assert.ok(codes(view({ fills: swapFill(view(), 0, { venueFee: L(1n) }), lineSums: new Map([['or_buy', { 'venue-fee': 1n, 'base-fee': 5_000n, 'priority-fee': 60_000n, 'rent-paid': 2_039_280n }], ['or_sell', { 'base-fee': 10_000n, 'priority-fee': 120_000n }]]) })).includes('position-fills'));
  });

  it('3b. a landed sell with a tip: its tip in tips and in the exit fees, as the ledger books it', () => {
    const sold = 60_000_000n;
    const released = BUY_COST - 2_039_280n;
    const p: ViewPosition = {
      ...POSITION,
      status: 'exiting',
      tokenUnits: tokenUnits(0n),
      costBasis: L(2_039_280n),
      realized: signedLamports(sold - 66_000n - released),
      sold: L(sold),
      venueFees: L(687_500n + 600_000n),
      networkFees: L(130_000n),
      failedFees: L(0n),
      tips: L(1_000n),
      tokensSold: tokenUnits(1_000n),
      exitFees: L(66_000n),
      basisReleased: L(released),
    };
    const v = view({
      account: { sol: L(550_000_000n - BUY_COST + sold - 66_000n), totalDeposits: L(550_000_000n), totalWithdrawals: L(0n) },
      positions: [p],
      orders: swapOrder(view(), 1, { status: 'landed', minOut: 1n }),
      fills: swapFill(view(), 1, { status: 'landed', inAmount: 1_000n, outAmount: sold, venueFee: L(600_000n), networkFee: L(65_000n), tip: L(1_000n) }),
      lineSums: new Map([['or_buy', view().lineSums.get('or_buy') ?? {}], ['or_sell', { 'venue-fee': 600_000n, 'base-fee': 5_000n, 'priority-fee': 60_000n, tip: 1_000n }]]),
      attemptCounts: new Map([['or_buy', 1], ['or_sell', 1]]),
    });
    assert.deepEqual(codes(v), []);
  });

  it('5. no opening position whose buy has a fill', () => {
    const opening = { ...POSITION, status: 'opening' as const };
    assert.ok(codes(view({ positions: [opening] })).includes('opening-with-fill'));
  });

  it('an unreadable plan and a shadow fill are problems', () => {
    const v = view();
    assert.ok(codes({ ...v, orders: swapOrder(v, 1, { plan: null }) }).includes('plan-unreadable'));
    assert.ok(codes({ ...v, fills: swapFill(v, 1, { costMultiplier: 2 }) }).includes('shadow-fill'));
  });

  it('4. stale: approved or submitted, updated more than 120 s ago, and held by no run (review AI, risk 1)', () => {
    const v = view();
    const sub = order({ id: 'or_new', kind: 'sell', status: 'submitted', updatedAt: T });
    const withSub = { ...v, orders: [...v.orders, sub] };
    assert.deepEqual(paperProblems(withSub, T + 120_000, new Set()).stale, []);
    assert.deepEqual(paperProblems(withSub, T + 120_001, new Set()).stale, ['or_new']);
    assert.deepEqual(paperProblems(withSub, T + 120_001, new Set(['or_new'])).stale, []);
    assert.deepEqual(paperProblems(withSub, T + 120_001, new Set()).problems, [], 'a stale order is no mismatch: it is failed as at a restart');
    // an order left approved (its submitted mark failed) blocks its position's exits (exit-in-flight): stale too
    const approved = { ...v, orders: [...v.orders, { ...sub, status: 'approved' as const }] };
    assert.deepEqual(paperProblems(approved, T + 120_000, new Set()).stale, []);
    assert.deepEqual(paperProblems(approved, T + 120_001, new Set()).stale, ['or_new']);
    assert.deepEqual(paperProblems(approved, T + 120_001, new Set(['or_new'])).stale, []);
    for (const status of ['landed', 'failed', 'expired'] as const) {
      const done = { ...v, orders: [...v.orders, { ...sub, status }] };
      assert.deepEqual(paperProblems(done, T + 999_999, new Set()).stale, [], `a ${status} order is never stale`);
    }
  });

  it('each problem names its order or position, once', () => {
    const v = view();
    const p = paperProblems({ ...v, orders: swapOrder(v, 1, { plan: null }) }, T, new Set()).problems;
    assert.deepEqual(p, [{ code: 'plan-unreadable', orderId: 'or_sell' }]);
    assert.ok(Object.isFrozen(p));
  });
});
