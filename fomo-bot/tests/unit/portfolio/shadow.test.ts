// The 2x-cost shadow, pure (ENGINE_DESIGN s.4 "2x shadow", s.22.2, s.36; RISK_POLICY invariant 9; step 8i):
// - clampShadow: a shadow fill never better than its real fill, field by field; it lands only where the real one did;
// - shadowTrade: one position's trade in the 2x ledger, the shadow PnL never above the real PnL: a landed buy at its own
//   tokens and fees, sells of the same share of what each holds (output scaled down, a failed share written off), a
//   missed entry keeping none of the gain and all of the loss, a missing shadow at twice the real fees.
// Hand-worked numbers; the property test (tests/property/portfolio/shadow.property.test.ts) covers random trades.
// Written before src/portfolio/shadow.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AmountError, type Lamports } from '../../../src/core/units.ts';
import { ShadowError, clampShadow, shadowTrade, type FillAmounts, type TradeOrder } from '../../../src/portfolio/shadow.ts';

const L = (v: bigint): Lamports => v as Lamports;

/** A fill; landed ones get a fill slot, the rest none, and zero swap amounts unless given. */
function fill(kind: FillAmounts['kind'], status: FillAmounts['status'], f: Partial<Omit<FillAmounts, 'kind' | 'status'>> = {}): FillAmounts {
  const landed = status === 'landed';
  return Object.freeze({
    kind,
    status,
    inAmount: 0n,
    outAmount: 0n,
    venueFee: L(0n),
    networkFee: L(0n),
    tip: L(0n),
    rentPaid: L(0n),
    rentRefunded: L(0n),
    fillSlot: landed ? 1_000n : null,
    latencyMs: 2_000,
    ...f,
  });
}

const shadowError = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (e: unknown) => e instanceof ShadowError && e.code === code);
};

const RENT = 2_039_280n;
const BUY = fill('buy', 'landed', { inAmount: 50_000_000n, outAmount: 1_000_000n, venueFee: L(150_000n), networkFee: L(15_000n), rentPaid: L(RENT), fillSlot: 1_000n, latencyMs: 2_000 });

describe('clampShadow: never better than its real fill, field by field (s.22.2)', () => {
  it('a landed pair: output and refund no higher, every fee and the rent paid no lower, the latency and slot no earlier', () => {
    const real = fill('sell', 'landed', { inAmount: 400n, outAmount: 9_000n, venueFee: L(300n), networkFee: L(10_000n), tip: L(1_000n), rentRefunded: L(RENT), fillSlot: 2_000n, latencyMs: 4_000 });
    const better = fill('sell', 'landed', { inAmount: 400n, outAmount: 9_500n, venueFee: L(100n), networkFee: L(5_000n), tip: L(0n), rentRefunded: L(RENT + 1n), fillSlot: 1_990n, latencyMs: 2_000 });
    assert.deepEqual(clampShadow(real, better), { ...real });
    const worse = fill('sell', 'landed', { inAmount: 400n, outAmount: 8_000n, venueFee: L(600n), networkFee: L(20_000n), tip: L(2_000n), rentRefunded: L(RENT - 1n), fillSlot: 2_010n, latencyMs: 8_000 });
    assert.deepEqual(clampShadow(real, worse), { ...worse }, 'a worse shadow is kept as it is');
    assert.ok(Object.isFrozen(clampShadow(real, worse)));
  });

  it('a buy: the rent paid no lower', () => {
    const c = clampShadow(BUY, fill('buy', 'landed', { inAmount: 50_000_000n, outAmount: 990_000n, venueFee: L(300_000n), networkFee: L(30_000n), rentPaid: L(0n) }));
    assert.equal(c.rentPaid, RENT);
    assert.equal(c.outAmount, 990_000n);
    assert.equal(c.networkFee, 30_000n);
  });

  it('a shadow never lands where the real order did not: it takes the real end, moves nothing, and pays the higher network fee', () => {
    for (const status of ['failed', 'expired'] as const) {
      const real = fill('buy', status, { networkFee: L(15_000n), latencyMs: 9_000 });
      const c = clampShadow(real, fill('buy', 'landed', { inAmount: 1n, outAmount: 5n, venueFee: L(1n), networkFee: L(10_000n), tip: L(7n), rentPaid: L(RENT) }));
      assert.deepEqual(c, { ...fill('buy', status), networkFee: 15_000n, latencyMs: 9_000 });
    }
  });

  it('a shadow that did not land stays so, whatever the real one did', () => {
    const c = clampShadow(BUY, fill('buy', 'expired', { networkFee: L(60_000n), latencyMs: 12_000 }));
    assert.deepEqual(c, { ...fill('buy', 'expired'), networkFee: 60_000n, latencyMs: 12_000 });
    const d = clampShadow(fill('sell', 'failed', { networkFee: L(9n) }), fill('sell', 'failed', { networkFee: L(3n) }));
    assert.equal(d.networkFee, 9n);
    assert.equal(d.status, 'failed');
  });

  it('refuses two kinds, a landed pair moving different inputs, and malformed fills', () => {
    shadowError(() => clampShadow(BUY, fill('sell', 'landed', { inAmount: 50_000_000n })), 'mismatch');
    shadowError(() => clampShadow(BUY, { ...BUY, inAmount: 49_999_999n }), 'mismatch');
    const bad: unknown[] = [
      null,
      7,
      { ...BUY, kind: 'withdraw' },
      { ...BUY, status: 'stuck' },
      { ...BUY, outAmount: -1n },
      { ...BUY, outAmount: 1n << 64n },
      { ...BUY, networkFee: 15_000 },
      { ...BUY, fillSlot: null },
      { ...fill('buy', 'failed'), fillSlot: 5n },
      { ...fill('buy', 'failed'), tip: 1n },
      { ...fill('buy', 'failed'), rentPaid: 1n },
      { ...fill('sell', 'expired'), rentRefunded: 1n },
      { ...fill('sell', 'expired'), inAmount: 1n },
      { ...BUY, latencyMs: -1 },
      { ...BUY, latencyMs: 1.5 },
      { ...BUY, latencyMs: Number.NaN },
      { ...BUY, latencyMs: 5n },
    ];
    for (const b of bad) {
      shadowError(() => clampShadow(b as FillAmounts, BUY), 'bad-fill');
      shadowError(() => clampShadow(BUY, b as FillAmounts), 'bad-fill');
    }
  });

  it('a getter is read once: the checked copy is what is compared and returned', () => {
    let n = 0;
    const tricky = {
      ...BUY,
      get outAmount(): bigint {
        n += 1;
        return n === 1 ? 900_000n : 2_000_000n;
      },
    };
    const c = clampShadow(BUY, tricky as FillAmounts);
    assert.equal(c.outAmount, 900_000n);
    assert.equal(n, 1);
  });
});

/** Hand-worked: buy 0.05 SOL for 1,000,000 tokens; sell 400,000 for 0.03 SOL; sell the last 600,000 and close for 0.04 SOL. */
const REAL: readonly FillAmounts[] = [
  BUY,
  fill('sell', 'landed', { inAmount: 400_000n, outAmount: 30_000_000n, venueFee: L(90_000n), networkFee: L(10_000n) }),
  fill('sell', 'landed', { inAmount: 600_000n, outAmount: 40_000_000n, venueFee: L(120_000n), networkFee: L(10_000n), rentRefunded: L(RENT) }),
];
// real: -(50,000,000 + 15,000 + 2,039,280) + (30,000,000 - 10,000) + (40,000,000 + 2,039,280 - 10,000) = 19,965,000
const REAL_PNL = 19_965_000n;

describe('shadowTrade: the 2x ledger of one trade, never above the real one (invariant 9, s.36)', () => {
  it('the real PnL is the trade net SOL flow', () => {
    const t = shadowTrade(REAL.map((real) => ({ real, shadow: real })));
    assert.equal(t.kind, 'closed');
    assert.ok(t.kind === 'closed');
    assert.equal(t.realPnl, REAL_PNL);
    assert.equal(t.shadowPnl, REAL_PNL, 'a shadow equal to its real fills gives the real PnL');
    assert.deepEqual({ missedEntry: t.missedEntry, missing: t.missing, writtenOff: t.writtenOff }, { missedEntry: false, missing: 0, writtenOff: 0n });
  });

  it('landed throughout: fewer tokens bought, the same share sold each time, each output scaled to that share', () => {
    const orders: TradeOrder[] = [
      { real: REAL[0]!, shadow: fill('buy', 'landed', { inAmount: 50_000_000n, outAmount: 960_000n, venueFee: L(300_000n), networkFee: L(30_000n), rentPaid: L(RENT) }) },
      // the real sold 400,000 of 1,000,000: the shadow 40% of its 960,000 = 384,000; its own output 29,000,000 was for
      // 400,000 tokens: scaled to 384,000, rounded down, 27,840,000
      { real: REAL[1]!, shadow: fill('sell', 'landed', { inAmount: 400_000n, outAmount: 29_000_000n, venueFee: L(180_000n), networkFee: L(20_000n) }) },
      // the rest, 576,000 of its tokens; its output 38,000,000 for 600,000, scaled: 36,480,000; the refund no higher
      { real: REAL[2]!, shadow: fill('sell', 'landed', { inAmount: 600_000n, outAmount: 38_000_000n, venueFee: L(240_000n), networkFee: L(20_000n), rentRefunded: L(RENT) }) },
    ];
    const t = shadowTrade(orders);
    assert.ok(t.kind === 'closed');
    // -(50,000,000 + 30,000 + 2,039,280) + (27,840,000 - 20,000) + (36,480,000 + 2,039,280 - 20,000) = 14,250,000
    assert.equal(t.shadowPnl, 14_250_000n);
    assert.equal(t.realPnl, REAL_PNL);
    assert.equal(t.writtenOff, 0n);
  });

  it('a shadow sell that did not land writes its share off (valued 0), and a later sell sells only what is left', () => {
    const orders: TradeOrder[] = [
      { real: REAL[0]!, shadow: REAL[0]! },
      { real: REAL[1]!, shadow: fill('sell', 'failed', { networkFee: L(40_000n) }) },
      { real: REAL[2]!, shadow: REAL[2]! },
    ];
    const t = shadowTrade(orders);
    assert.ok(t.kind === 'closed');
    // -(52,054,280) - 40,000 (its share of 400,000 written off) + (40,000,000 + 2,039,280 - 10,000) = -10,065,000
    assert.equal(t.shadowPnl, -10_065_000n);
    assert.equal(t.writtenOff, 400_000n);
  });

  it('every exit costs the shadow at least the real order fees, landed or not', () => {
    const failedReal = fill('sell', 'failed', { networkFee: L(25_000n) });
    const orders: TradeOrder[] = [
      { real: REAL[0]!, shadow: REAL[0]! },
      { real: failedReal, shadow: fill('sell', 'failed', { networkFee: L(1n) }) },
      { real: REAL[1]!, shadow: REAL[1]! },
      { real: REAL[2]!, shadow: REAL[2]! },
    ];
    const t = shadowTrade(orders);
    assert.ok(t.kind === 'closed');
    assert.equal(t.realPnl, REAL_PNL - 25_000n);
    assert.equal(t.shadowPnl, REAL_PNL - 25_000n, 'the clamp lifted 1 to 25,000');
  });

  it('a shadow exit that did not land still costs at least the real order network fee and tip', () => {
    const noRent = fill('buy', 'landed', { inAmount: 50_000_000n, outAmount: 1_000_000n, networkFee: L(15_000n) });
    // the real sell gets almost nothing (500) and pays a tip of 1,000: its shadow did not land
    const real = fill('sell', 'landed', { inAmount: 1_000_000n, outAmount: 500n, networkFee: L(10_000n), tip: L(1_000n) });
    const t = shadowTrade([
      { real: noRent, shadow: noRent },
      { real, shadow: fill('sell', 'failed', { networkFee: L(10_000n) }) },
    ]);
    assert.ok(t.kind === 'closed');
    assert.equal(t.realPnl, -50_015_000n + 500n - 11_000n);
    assert.equal(t.shadowPnl, -50_015_000n - 11_000n, 'the real 10,000 and 1,000, not its own 10,000 alone');
    assert.ok(t.shadowPnl <= t.realPnl);
  });

  it('a missed entry keeps none of the gain and all of the loss, less its own fees', () => {
    const won = shadowTrade([{ real: REAL[0]!, shadow: fill('buy', 'failed', { networkFee: L(30_000n) }) }, ...REAL.slice(1).map((real) => ({ real, shadow: real }))]);
    assert.ok(won.kind === 'closed');
    assert.equal(won.missedEntry, true);
    assert.equal(won.shadowPnl, -30_000n, 'a winner missed: its fees only');
    const lost = [BUY, fill('sell', 'landed', { inAmount: 1_000_000n, outAmount: 20_000_000n, networkFee: L(10_000n), rentRefunded: L(RENT) })];
    const realLoss = -(50_000_000n + 15_000n + RENT) + 20_000_000n + RENT - 10_000n;
    const t = shadowTrade([{ real: lost[0]!, shadow: fill('buy', 'expired', { networkFee: L(30_000n) }) }, { real: lost[1]!, shadow: null }]);
    assert.ok(t.kind === 'closed');
    assert.equal(t.realPnl, realLoss);
    assert.equal(t.shadowPnl, realLoss - 30_000n, 'a loser missed: its whole loss and its fees');
    assert.equal(t.missing, 1);
  });

  it('a missing shadow counts as not landed at twice the real fees: on the buy a missed entry, on a sell its share written off', () => {
    const t = shadowTrade([{ real: REAL[0]!, shadow: null }, ...REAL.slice(1).map((real) => ({ real, shadow: real }))]);
    assert.ok(t.kind === 'closed');
    assert.equal(t.missedEntry, true);
    assert.equal(t.shadowPnl, -30_000n, 'twice the buy network fee');
    const s = shadowTrade([{ real: REAL[0]!, shadow: REAL[0]! }, { real: REAL[1]!, shadow: null }, { real: REAL[2]!, shadow: REAL[2]! }]);
    assert.ok(s.kind === 'closed');
    assert.equal(s.shadowPnl, -(50_000_000n + 15_000n + RENT) - 20_000n + (40_000_000n + RENT - 10_000n));
    assert.equal(s.writtenOff, 400_000n);
    assert.equal(s.missing, 1);
  });

  it('a buy that never landed is the whole trade: the higher fee (twice the real one when missing)', () => {
    const real = fill('buy', 'failed', { networkFee: L(15_000n) });
    const a = shadowTrade([{ real, shadow: fill('buy', 'landed', { inAmount: 50_000_000n, outAmount: 9n, networkFee: L(20_000n), rentPaid: L(RENT) }) }]);
    assert.deepEqual(a, { kind: 'closed', realPnl: -15_000n, shadowPnl: -20_000n, missedEntry: false, missing: 0, writtenOff: 0n });
    const b = shadowTrade([{ real, shadow: null }]);
    assert.ok(b.kind === 'closed');
    assert.equal(b.shadowPnl, -30_000n);
    shadowError(() => shadowTrade([{ real, shadow: null }, { real: REAL[1]!, shadow: null }]), 'bad-trade');
  });

  it('an account close after the last sell refunds the shadow no more than the real one', () => {
    const orders: TradeOrder[] = [
      { real: BUY, shadow: BUY },
      { real: fill('sell', 'landed', { inAmount: 1_000_000n, outAmount: 60_000_000n, networkFee: L(10_000n) }), shadow: fill('sell', 'landed', { inAmount: 1_000_000n, outAmount: 59_000_000n, networkFee: L(20_000n) }) },
      { real: fill('close-account', 'failed', { networkFee: L(5_000n) }), shadow: fill('close-account', 'failed', { networkFee: L(10_000n) }) },
      { real: fill('close-account', 'landed', { networkFee: L(5_000n), rentRefunded: L(RENT) }), shadow: fill('close-account', 'landed', { networkFee: L(10_000n), rentRefunded: L(RENT + 5n) }) },
    ];
    const t = shadowTrade(orders);
    assert.ok(t.kind === 'closed');
    assert.equal(t.realPnl, -(50_000_000n + 15_000n + RENT) + 60_000_000n - 10_000n - 5_000n + RENT - 5_000n);
    assert.equal(t.shadowPnl, -(50_000_000n + 15_000n + RENT) + 59_000_000n - 20_000n - 10_000n + RENT - 10_000n);
  });

  it('a shadow close that did not land loses the rent; a shadow still holding when the real trade closes holds nothing of value', () => {
    const orders: TradeOrder[] = [
      { real: BUY, shadow: BUY },
      { real: fill('sell', 'landed', { inAmount: 1_000_000n, outAmount: 60_000_000n, networkFee: L(10_000n) }), shadow: fill('sell', 'landed', { inAmount: 1_000_000n, outAmount: 60_000_000n, networkFee: L(10_000n) }) },
      { real: fill('close-account', 'landed', { networkFee: L(5_000n), rentRefunded: L(RENT) }), shadow: fill('close-account', 'failed', { networkFee: L(5_000n) }) },
    ];
    const t = shadowTrade(orders);
    assert.ok(t.kind === 'closed');
    assert.equal(t.realPnl - t.shadowPnl, RENT);
  });

  it('open while the real trade holds tokens or rent', () => {
    assert.deepEqual(shadowTrade([{ real: BUY, shadow: BUY }]), { kind: 'open' });
    assert.deepEqual(shadowTrade([{ real: BUY, shadow: BUY }, { real: REAL[1]!, shadow: REAL[1]! }]), { kind: 'open' });
    const allSoldNoClose = fill('sell', 'landed', { inAmount: 1_000_000n, outAmount: 60_000_000n, networkFee: L(10_000n) });
    assert.deepEqual(shadowTrade([{ real: BUY, shadow: BUY }, { real: allSoldNoClose, shadow: allSoldNoClose }]), { kind: 'open' }, 'the rent is still locked');
    const noRent = fill('buy', 'landed', { inAmount: 50_000_000n, outAmount: 1_000_000n, networkFee: L(15_000n) });
    const t = shadowTrade([{ real: noRent, shadow: noRent }, { real: allSoldNoClose, shadow: allSoldNoClose }]);
    assert.ok(t.kind === 'closed', 'no rent was ever locked');
    assert.equal(t.realPnl, 60_000_000n - 50_000_000n - 15_000n - 10_000n);
  });

  it('refuses a trade that cannot be', () => {
    const sellAll = fill('sell', 'landed', { inAmount: 1_000_000n, outAmount: 1n });
    const cases: [string, readonly TradeOrder[]][] = [
      ['no order', []],
      ['a sell first', [{ real: REAL[1]!, shadow: null }]],
      ['a second buy', [{ real: BUY, shadow: null }, { real: BUY, shadow: null }]],
      ['a sell of more than is held', [{ real: BUY, shadow: null }, { real: fill('sell', 'landed', { inAmount: 1_000_001n, outAmount: 1n }), shadow: null }]],
      ['a close while tokens are held', [{ real: BUY, shadow: null }, { real: fill('close-account', 'landed', { rentRefunded: L(RENT) }), shadow: null }]],
      ['a refund of more rent than is locked', [{ real: BUY, shadow: null }, { real: { ...sellAll, rentRefunded: L(RENT + 1n) }, shadow: null }]],
    ];
    for (const [what, orders] of cases) {
      shadowError(() => shadowTrade(orders), 'bad-trade');
      assert.ok(what);
    }
    shadowError(() => shadowTrade(null as unknown as TradeOrder[]), 'bad-trade');
    shadowError(() => shadowTrade([null as unknown as TradeOrder]), 'bad-trade');
    shadowError(() => shadowTrade([{ real: BUY, shadow: { ...BUY, kind: 'sell' } }]), 'mismatch');
    shadowError(() => shadowTrade([{ real: { ...BUY, tip: -1n } as FillAmounts, shadow: null }]), 'bad-fill');
  });

  it('a PnL beyond +-(2^64 - 1) is an amount error, never a wrapped number', () => {
    const big = (1n << 64n) - 1n;
    const huge = fill('buy', 'landed', { inAmount: big, outAmount: 1n, networkFee: L(big), tip: L(big), rentPaid: L(0n) });
    const sell = fill('sell', 'landed', { inAmount: 1n, outAmount: 0n });
    assert.throws(() => shadowTrade([{ real: huge, shadow: huge }, { real: sell, shadow: sell }]), AmountError);
  });
});
