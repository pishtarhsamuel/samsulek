// Property tests of the 2x-cost shadow (TEST_PLAN.md s.4, invariant 9 "2x shadow PnL <= 1x PnL"; ENGINE_DESIGN s.22.2,
// s.36; step 8i). Random trades are built through the real ledger (portfolio/ledger.ts), so every real trade is one the
// books accept, and each order gets a random shadow fill (any status, amounts from 0 to twice the real ones, or none):
// - every trade the 2x ledger calls closed is closed in the books (or holds neither tokens nor rent), and its real PnL is
//   the books' net SOL flow, their realized PnL once closed;
// - its shadow PnL is never above its real PnL, whatever the shadow fills were (shadowTrade clamps them itself);
// - clampShadow is never better than the real fill in any field, and clamping again changes nothing.
// fast-check prints the seed and the shrunk counterexample on failure.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { lamports, tokenUnits, type Lamports } from '../../../src/core/units.ts';
import { abandonOpening, applyBuy, applyClose, applySell, cashFlow, deposit, emptyLedger, openPosition, type Ledger } from '../../../src/portfolio/ledger.ts';
import { clampShadow, shadowTrade, type FillAmounts, type TradeOrder } from '../../../src/portfolio/shadow.ts';

const NUM_RUNS = 1_000; // TEST_PLAN.md s.4: 1,000 cases per property
const T0 = 1_762_000_000_000;
const POS = 'p1';
const RENTS = [0n, 2_039_280n] as const;
const L = (v: bigint): Lamports => v as Lamports;

interface ExitSpec {
  readonly landed: boolean;
  readonly expired: boolean;
  readonly fracBps: number;
  readonly out: bigint;
  readonly nf: bigint;
  readonly tip: bigint;
  readonly closeAccount: boolean;
}

interface ShadowSpec {
  readonly present: boolean;
  readonly status: 'landed' | 'failed' | 'expired';
  /** Each amount is the real one times k / 10,000 (0 to twice it), plus a small extra. */
  readonly k: readonly [number, number, number, number, number, number];
  readonly extra: bigint;
}

const exitArb: fc.Arbitrary<ExitSpec> = fc.record({
  landed: fc.boolean(),
  expired: fc.boolean(),
  fracBps: fc.oneof(fc.integer({ min: 1, max: 10_000 }), fc.constant(10_000)),
  // tiny outputs too: a sell that gets less than its own tip is where the shadow's fees must be held to the real ones
  out: fc.oneof(fc.bigInt({ min: 0n, max: 2_000n }), fc.bigInt({ min: 0n, max: 10n ** 12n })),
  nf: fc.bigInt({ min: 0n, max: 10n ** 7n }),
  tip: fc.bigInt({ min: 0n, max: 10n ** 5n }),
  closeAccount: fc.boolean(),
});

/** A multiplier in bps of the real amount: 0 to twice it. */
const K = fc.integer({ min: 0, max: 20_000 });
const shadowArb: fc.Arbitrary<ShadowSpec> = fc.record({
  present: fc.oneof({ weight: 9, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  status: fc.constantFrom('landed', 'landed', 'failed', 'expired'),
  k: fc.tuple(K, K, K, K, K, K),
  extra: fc.bigInt({ min: 0n, max: 1_000n }),
});

const tradeArb = fc.record({
  buyLanded: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  quoteIn: fc.bigInt({ min: 1n, max: 10n ** 12n }),
  tokensOut: fc.bigInt({ min: 1n, max: 10n ** 15n }),
  buyNf: fc.bigInt({ min: 0n, max: 10n ** 7n }),
  buyTip: fc.bigInt({ min: 0n, max: 10n ** 5n }),
  rent: fc.constantFrom(...RENTS),
  exits: fc.array(exitArb, { maxLength: 6 }),
  finish: fc.boolean(),
  shadows: fc.array(shadowArb, { minLength: 9, maxLength: 9 }),
});
type TradeSpec = typeof tradeArb extends fc.Arbitrary<infer T> ? T : never;

function fillOf(kind: FillAmounts['kind'], landed: boolean, expired: boolean, f: Partial<FillAmounts>): FillAmounts {
  return Object.freeze({
    kind,
    status: landed ? 'landed' : expired ? 'expired' : 'failed',
    inAmount: 0n,
    outAmount: 0n,
    venueFee: L(0n),
    networkFee: L(0n),
    tip: L(0n),
    rentPaid: L(0n),
    rentRefunded: L(0n),
    fillSlot: landed ? 500n : null,
    latencyMs: 2_000,
    ...(landed ? f : { networkFee: f.networkFee ?? L(0n) }),
  });
}

/** The real trade, built through the ledger: its fills, and the position as the books hold it at the end. */
function realTrade(s: TradeSpec): { readonly fills: readonly FillAmounts[]; readonly ledger: Ledger } {
  let l = openPosition(deposit(emptyLedger('paper'), lamports(10n ** 17n), T0), { id: POS, mint: 'MintA', strategy: 'crowdflow', openedAt: T0 });
  let n = 0;
  const at = (): number => T0 + (n += 1);
  const fills: FillAmounts[] = [];
  const buy = fillOf('buy', s.buyLanded, false, { inAmount: s.quoteIn, outAmount: s.tokensOut, networkFee: L(s.buyNf), tip: L(s.buyTip), rentPaid: L(s.rent) });
  fills.push(buy);
  l = applyBuy(l, { orderId: 'o0', positionId: POS, landed: s.buyLanded, quoteIn: lamports(s.quoteIn), venueFee: lamports(0n), tokensOut: tokenUnits(s.tokensOut), networkFee: lamports(s.buyNf), tip: lamports(s.buyTip), rentPaid: lamports(s.rent), at: at() });
  if (!s.buyLanded) {
    return { fills, ledger: abandonOpening(l, POS, at()) };
  }
  const sell = (e: ExitSpec, all: boolean): void => {
    const p = l.positions.get(POS)!;
    const amount = all || e.fracBps === 10_000 ? p.tokenUnits : (p.tokenUnits * BigInt(e.fracBps)) / 10_000n || 1n;
    const close = e.landed && amount === p.tokenUnits && (all || e.closeAccount);
    const refund = close ? p.rentLocked : 0n;
    fills.push(fillOf('sell', e.landed, e.expired, { inAmount: amount, outAmount: e.out, networkFee: L(e.nf), tip: L(e.tip), rentRefunded: L(refund) }));
    l = applySell(l, { orderId: `o${fills.length}`, positionId: POS, landed: e.landed, tokensIn: tokenUnits(amount), quoteOut: lamports(e.out), venueFee: lamports(0n), networkFee: lamports(e.nf), tip: lamports(e.tip), closeAccount: close, rentRefunded: lamports(refund), at: at() });
  };
  const close = (e: ExitSpec): void => {
    const p = l.positions.get(POS)!;
    const refund = e.landed ? p.rentLocked : 0n;
    fills.push(fillOf('close-account', e.landed, e.expired, { networkFee: L(e.nf), rentRefunded: L(refund) }));
    l = applyClose(l, { orderId: `o${fills.length}`, positionId: POS, landed: e.landed, networkFee: lamports(e.nf), rentRefunded: lamports(refund), at: at() });
  };
  for (const e of s.exits) {
    const status = l.positions.get(POS)!.status;
    if (status === 'open') {
      sell(e, false);
    } else if (status === 'exiting') {
      close(e);
    }
  }
  if (s.finish) {
    const last: ExitSpec = { landed: true, expired: false, fracBps: 10_000, out: 1_000n, nf: 5_000n, tip: 0n, closeAccount: true };
    const status = l.positions.get(POS)!.status;
    if (status === 'open') {
      sell(last, true);
    } else if (status === 'exiting') {
      close(last);
    }
  }
  return { fills, ledger: l };
}

const scale = (v: bigint, k: number): bigint => (v * BigInt(k)) / 10_000n;

/** A random shadow fill of the real one's kind (any status), or none. */
function shadowOf(real: FillAmounts, s: ShadowSpec): FillAmounts | null {
  if (!s.present) {
    return null;
  }
  const landed = s.status === 'landed';
  const [k0, k1, k2, k3, k4, k5] = s.k;
  return fillOf(real.kind, landed, s.status === 'expired', {
    // a landed pair moves one input (one plan); a shadow landing where the real did not moves any
    inAmount: real.status === 'landed' ? real.inAmount : scale(real.inAmount, k0) + 1n,
    outAmount: scale(real.outAmount, k1) + s.extra,
    venueFee: L(scale(real.venueFee, k2)),
    networkFee: L(scale(real.networkFee, k3) + s.extra),
    tip: L(scale(real.tip, k4)),
    rentPaid: L(real.kind === 'buy' ? scale(real.rentPaid, k5) : 0n),
    rentRefunded: L(scale(real.rentRefunded, k5) + s.extra),
  });
}

describe('the 2x shadow ledger (invariant 9, per trade)', () => {
  it('a closed trade in the 2x ledger is closed in the books, with the books realized PnL; its shadow PnL is never above it', () => {
    fc.assert(
      fc.property(tradeArb, (s) => {
        const { fills, ledger } = realTrade(s);
        const orders: TradeOrder[] = fills.map((real, i) => ({ real, shadow: shadowOf(real, s.shadows[i]!) }));
        const t = shadowTrade(orders);
        const p = ledger.positions.get(POS)!;
        const booksClosed = p.status === 'closed' || (p.status === 'exiting' && p.rentLocked === 0n);
        assert.equal(t.kind === 'closed', booksClosed, `books ${p.status}, rent ${p.rentLocked}`);
        if (t.kind === 'closed') {
          // the books' net SOL flow; their realized PnL once they close it (a rent-free position that sold everything
          // waits in 'exiting', a failed close's fee still in its basis)
          assert.equal(t.realPnl, cashFlow(p), 'the real PnL is the books net SOL flow');
          if (p.status === 'closed') {
            assert.equal(t.realPnl, p.realized, 'and their realized PnL');
          }
          assert.ok(t.shadowPnl <= t.realPnl, `shadow ${t.shadowPnl} above real ${t.realPnl}`);
          assert.ok(t.writtenOff >= 0n);
          assert.equal(t.missing, orders.filter((o) => o.shadow === null).length);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('clampShadow is never better than the real fill in any field, lands only where the real one did, and is stable', () => {
    fc.assert(
      fc.property(tradeArb, fc.nat({ max: 8 }), (s, pick) => {
        const { fills } = realTrade(s);
        const real = fills[pick % fills.length]!;
        const shadow = shadowOf(real, { ...s.shadows[0]!, present: true });
        assert.ok(shadow !== null);
        const c = clampShadow(real, shadow);
        assert.equal(c.kind, real.kind);
        assert.ok(c.networkFee >= real.networkFee && c.latencyMs >= real.latencyMs);
        if (c.status === 'landed') {
          assert.equal(real.status, 'landed');
          assert.equal(c.inAmount, real.inAmount);
          assert.ok(c.outAmount <= real.outAmount && c.rentRefunded <= real.rentRefunded);
          assert.ok(c.venueFee >= real.venueFee && c.tip >= real.tip && c.rentPaid >= real.rentPaid);
        } else {
          assert.deepEqual([c.inAmount, c.outAmount, c.venueFee, c.tip, c.rentPaid, c.rentRefunded, c.fillSlot], [0n, 0n, 0n, 0n, 0n, 0n, null]);
        }
        assert.deepEqual(clampShadow(real, c), c, 'clamping again changes nothing');
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
