// C98 (PHASE3_DESIGN s.18.7's pricing paragraph, P50; s.18.12; s.18.13's 3e-1 row): safety/cost.ts prices only through
// the injected Pricer, and production wires paper-model's exactQuote. This file holds the overlay cost.ts builds to the
// one the fill uses: for random curve and pool reads and sizes, roundTrip with the real pricer gives tokens equal to
// exactOut('buy', s, read, NO_OVERLAY), a buy venue fee equal to exactQuote's, and a net equal to exactOut('sell', t,
// read, overlayOf([that landed buy], pool)); the overlay it hands the pricer is overlayOf's, field by field. Then the
// cases where that overlay decides the answer, with the real pricer: the sell's 1% switch counting our own buy, the
// payout cap after our own buy on a fresh curve (0 real SOL), the worst candidate on both legs, and the reads the
// pricer refuses (raydium-cpmm, C70; a complete curve; R3 of cost.test.ts: a read that is not one). Written before
// cost.ts and exactQuote exist (D14). It runs with any change to either file (C98), C85's fix included.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Lamports } from '../../../src/core/units.ts';
import { NO_OVERLAY, exactOut, exactQuote, overlayOf, type Overlay, type PoolRead } from '../../../src/execution/paper-model.ts';
import { costAt, roundTrip, type Pricer } from '../../../src/safety/cost.ts';
import { refCurveBuyExactQuoteIn, refCurveSell, refSwapBuyExactQuoteIn, refSwapSell } from '../../reference/venue-chain.ts';
import {
  COMPLETE_CURVE,
  FRESH_CURVE,
  L,
  MID_CURVE,
  P120,
  P30,
  SOL,
  anyReadArb,
  curveReadArb,
  fp,
  inputs,
  poolRead,
  poolReadArb,
  raydiumRead,
  recordingPricer,
  show,
  sizeArb,
} from './cost-fixtures.ts';
import { buyOverlay } from './cost-ref.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

/** The production pricer: paper-model's exactQuote, as app/data-plane.ts wires it (C98). */
const REAL: Pricer = Object.freeze({ exactQuote });

/** The real pricer behind a recorder, to see the arguments cost.ts passes. */
const recordedReal = (): ReturnType<typeof recordingPricer> => recordingPricer((side, amount, read, overlay) => exactQuote(side, amount, read, overlay));

type Trip = { readonly tokens: bigint; readonly buyVenueFee: bigint; readonly net: bigint } | 'no-quote';

/** What the round trip must be, from exactOut, exactQuote's fee and overlayOf (s.18.7's agreement property). */
function expectedTrip(read: PoolRead, s: bigint): { readonly trip: Trip; readonly overlay: Overlay | null } {
  const t = exactOut('buy', s, read, NO_OVERLAY);
  const q = exactQuote('buy', s, read, NO_OVERLAY);
  if (typeof t !== 'bigint' || typeof q !== 'object' || t === 0n || q.venueFee > s) {
    return { trip: 'no-quote', overlay: null };
  }
  const ov = overlayOf([{ pool: read.pool, kind: 'buy', status: 'landed', inAmount: s, outAmount: t, venueFee: q.venueFee as Lamports }], read.pool);
  const n = exactOut('sell', t, read, ov);
  return { trip: typeof n === 'bigint' ? { tokens: t, buyVenueFee: q.venueFee, net: n } : 'no-quote', overlay: ov };
}

const plainTrip = (r: unknown): unknown => (typeof r === 'object' && r !== null ? { ...(r as object) } : r);

describe('C98: roundTrip with the real pricer agrees with exactOut and overlayOf', () => {
  it('on random curve and pool reads and sizes: tokens = exactOut(buy, s, NO_OVERLAY), fee = exactQuote\'s, net = exactOut(sell, t, overlayOf([the landed buy])) (P: near only on the sell, the sell on the unmoved read, quoteAdded = s)', () => {
    fc.assert(
      fc.property(anyReadArb, sizeArb, (read, s) => {
        const got = roundTrip(read, L(s), REAL);
        const { trip } = expectedTrip(read, s);
        assert.deepEqual(plainTrip(got), trip, show({ s, q: read.quoteReserve }));
        if (got !== 'no-quote') {
          assert.ok(Object.isFrozen(got), 'a frozen result');
        }
      }),
    );
  });

  it('the overlay cost.ts hands the sell is overlayOf\'s for that one landed buy, field by field: {s - fb, 0, t, 0}; the buy\'s is zero', () => {
    fc.assert(
      fc.property(fc.oneof(poolReadArb, curveReadArb), sizeArb, (read, s) => {
        const rec = recordedReal();
        roundTrip(read, L(s), rec.pricer);
        const { overlay } = expectedTrip(read, s);
        const [buy, sell] = rec.calls;
        assert.ok(buy !== undefined);
        assert.deepEqual(buy.overlayFields, { quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 0n });
        if (overlay === null) {
          return; // no tokens or no buy: the sell is not asked with an overlay of a landed buy
        }
        assert.ok(sell !== undefined, 'a buy with tokens is followed by its sell');
        assert.deepEqual(sell.overlayFields, { ...overlay });
        const t = overlay.tokensRemoved;
        assert.deepEqual({ ...overlay }, { ...buyOverlay(s, t, s - overlay.quoteAdded) }, 'overlayOf\'s rule is the reference\'s {s - fb, 0, t, 0}');
      }),
      { numRuns: 500 },
    );
  });

  it('costAt\'s venue loss with the real pricer is max(0, s - that net) at every size of the vet\'s range', () => {
    fc.assert(
      fc.property(anyReadArb, fc.bigInt({ min: 10_000_000n, max: 60_000_000n }), (read, s) => {
        const r = costAt(read, L(s), inputs({ pricer: REAL }));
        const { trip } = expectedTrip(read, s);
        if (trip === 'no-quote') {
          assert.deepEqual(r, { ok: false, why: 'no-quote' });
          return;
        }
        assert.ok(r.ok);
        assert.equal(r.parts.venueLoss, s > trip.net ? s - trip.net : 0n);
      }),
      { numRuns: 500 },
    );
  });
});

describe('the cases where our own buy in the exit quote decides the answer (real pricer)', () => {
  it('PumpSwap\'s 1% switch on the sell counts our own buy: 0.6 SOL into 100 SOL buys on near (0.6%), and its sell, with the 0.598 SOL our buy put in, moves 1.19% and prices on all (P: the switch without the overlay)', () => {
    // near [20/5/5], all [20/5/5, 20/5/95]; 2 x 10^14 tokens (cost-fixtures' default)
    const read = poolRead({ q: 100n * SOL, near: [P30], all: [P30, P120] });
    const s = 600_000_000n;
    const b = refSwapBuyExactQuoteIn(100n * SOL, 200_000_000_000_000n, s, 20n, 5n, 5n);
    const fb = s - b.spent + b.fee;
    const added = s - fb;
    const q = 100n * SOL + added;
    const base = 200_000_000_000_000n - b.out;
    const at120 = refSwapSell(q, base, b.out, 20n, 5n, 95n);
    const at30 = refSwapSell(q, base, b.out, 20n, 5n, 5n);
    assert.ok((added + at120.gross) * 100n > 100n * SOL, 'our buy and the sell move more than 1%');
    assert.ok(at120.gross * 100n <= 100n * SOL, 'the sell alone would not: the case discriminates');
    assert.ok(at120.net < at30.net);
    assert.deepEqual(plainTrip(roundTrip(read, L(s), REAL)), { tokens: b.out, buyVenueFee: fb, net: at120.net });
    // 0.4 SOL: 0.4 + 0.4 under 1%: near both legs
    const s4 = 400_000_000n;
    const b4 = refSwapBuyExactQuoteIn(100n * SOL, 200_000_000_000_000n, s4, 20n, 5n, 5n);
    const fb4 = s4 - b4.spent + b4.fee;
    const n4 = refSwapSell(100n * SOL + s4 - fb4, 200_000_000_000_000n - b4.out, b4.out, 20n, 5n, 5n).net;
    assert.deepEqual(plainTrip(roundTrip(read, L(s4), REAL)), { tokens: b4.out, buyVenueFee: fb4, net: n4 });
  });

  it('the payout cap is on quoteReserve after our own buy: a fresh curve (0 real SOL) pays our sell from the SOL our buy put in (P: the sell on the unmoved read, no quote)', () => {
    const c = FRESH_CURVE.curve;
    assert.ok(c !== null);
    const s = 10_000_000n;
    const b = refCurveBuyExactQuoteIn(c.virtualQuote, c.virtualToken, c.realToken, s, 95n, 30n);
    const sold = refCurveSell(c.virtualQuote + (s - b.fee), c.virtualToken - b.out, b.out, 95n, 30n);
    assert.deepEqual(plainTrip(roundTrip(FRESH_CURVE, L(s), REAL)), { tokens: b.out, buyVenueFee: b.fee, net: sold.net });
    assert.equal(exactOut('sell', b.out, FRESH_CURVE, NO_OVERLAY), 'bad-reserves', 'on the unmoved read the curve could pay nothing: the case discriminates');
  });

  it('the worst candidate on both legs: three sets with the worst (20/5/95) in the middle (P: best, first)', () => {
    const read = poolRead({ q: 30n * SOL, near: [P30, P120, fp(25, 5, 0)] });
    const s = 20_000_000n;
    const b = refSwapBuyExactQuoteIn(30n * SOL, 200_000_000_000_000n, s, 20n, 5n, 95n);
    const fb = s - b.spent + b.fee;
    const n = refSwapSell(30n * SOL + s - fb, 200_000_000_000_000n - b.out, b.out, 20n, 5n, 95n).net;
    assert.deepEqual(plainTrip(roundTrip(read, L(s), REAL)), { tokens: b.out, buyVenueFee: fb, net: n });
  });

  it('reads the pricer refuses or throws on are no-quote, never a throw: raydium-cpmm (C70), a complete curve, null, an empty object, an unknown venue (R3)', () => {
    for (const read of [raydiumRead(100n * SOL), COMPLETE_CURVE, null, {}, { ...MID_CURVE, venue: 'orca' }, 'read'] as unknown[]) {
      assert.equal(roundTrip(read as PoolRead, L(10_000_000n), REAL), 'no-quote', show(read));
      assert.deepEqual(costAt(read as PoolRead, L(10_000_000n), inputs({ pricer: REAL })), { ok: false, why: 'no-quote' }, show(read));
    }
  });

  it('a size past what the curve can sell gets its real tokens only: priced, never better than the reference (the buy is capped, not refused)', () => {
    // s.18.7 lists "over the curve's real tokens" among the no-quote causes; exactOut (whose body exactQuote keeps)
    // caps the buy's tokens at the real tokens and quotes it. Held here to exactOut, whatever s.18.7's word: the cost is
    // then large (the SOL above the cap is lost), and the rule fails such sizes either way
    const c = MID_CURVE.curve;
    assert.ok(c !== null);
    const s = 300n * SOL;
    const { trip } = expectedTrip(MID_CURVE, s);
    assert.deepEqual(plainTrip(roundTrip(MID_CURVE, L(s), REAL)), trip);
    assert.ok(trip !== 'no-quote' && trip.tokens === c.realToken, 'the buy took every real token');
  });
});
