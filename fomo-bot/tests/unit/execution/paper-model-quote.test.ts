// execution/paper-model.ts's exactQuote, step 3e-1 (PHASE3_DESIGN s.18.1: "exactQuote is exactOut's body returning
// the worst candidate's { out, venueFee } (the fill's Quote shape); exactOut becomes exactQuote's `out`, its behaviour
// unchanged"; s.18.7's pricing paragraph, P50; s.18.13's 3e-1 row). Written before exactQuote exists (D14), from the
// design text; exactOut's own behaviour stays held by paper-model.test.ts and paper-model.property.test.ts, unchanged.
// The expected values come from exactOut itself (the out), from the test-only statement of the fill
// (paper-fill-oracle.ts on tests/reference/venue-chain.ts, nothing of src/: the venue fee), from fillQuote at 1x (the
// fill's own venue fee), and by hand where a comment shows the arithmetic. Planted-bug aims: (P: the best candidate's
// fee, the first candidate's, the fee before the cap at the budget, a different out than exactOut's).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { microLamportsPerCu, lamports, tokenUnits, type Bps } from '../../../src/core/units.ts';
import {
  NO_OVERLAY,
  PaperModelError,
  exactOut,
  exactQuote,
  fillQuote,
  paperModel,
  quoteFeeBps,
  type Overlay,
  type PoolRead,
  type Quote,
} from '../../../src/execution/paper-model.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';
import type { FeeParts } from '../../../src/venues/math.ts';
import { refCurveBuyExactQuoteIn, refCurveSell, refSwapBuyExactQuoteIn, refSwapSell } from '../../reference/venue-chain.ts';
import { MID_CURVE, MINT, P120, P30, POOL, SOL, anyReadArb, checked, fp, poolRead, show } from '../safety/cost-fixtures.ts';
import { oracleFill } from './paper-fill-oracle.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const U64 = (1n << 64n) - 1n;

// ---------------------------------------------------------------- the types: pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const TYPE_PINS = [
  true satisfies Same<Parameters<typeof exactQuote>, Parameters<typeof exactOut>>,
  true satisfies Same<ReturnType<typeof exactQuote>, Quote | 'curve-complete' | 'bad-reserves'>,
];

// ---------------------------------------------------------------- fixtures

/** paper-model.test.ts's READ, with this file's keys: a 100 SOL PumpSwap pool of 10^15 tokens at 20/5/5. */
const READ = poolRead({ q: 100n * SOL, base: 10n ** 15n });
/** Three sets, the worst (20/5/95) in the middle: neither the first nor the last. */
const MIDDLE = poolRead({ q: 100n * SOL, base: 10n ** 15n, near: [P30, P120, fp(25, 5, 0)] });

const PLAN: OrderPlan = Object.freeze({
  orderId: `or_${'2'.repeat(32)}`,
  intentId: `en_${'a'.repeat(40)}`,
  positionId: `ps_${'1'.repeat(32)}`,
  mode: 'paper',
  kind: 'buy',
  urgency: 'normal',
  venue: 'pumpswap',
  route: 'direct',
  mint: MINT,
  pool: POOL,
  tokenAccount: MINT,
  wallet: POOL,
  inAmount: 50_000_000n,
  expectedOut: 1n,
  minOut: 1n,
  slippageBps: 300 as Bps,
  feeBps: 30 as Bps,
  feeConfigSlot: 1_000n,
  cuLimit: 300_000,
  cuPrice: microLamportsPerCu(200_000n),
  tip: Object.freeze({ path: 'none' as const, lamports: lamports(0n) }),
  rentLamports: lamports(1_513_840n),
  attempts: 3,
  closeAccountAfter: false,
  quoteSlot: 1_000n,
  lastValidBlockHeight: null,
});

/** The model at its HARD_CAPS floors, 1x (competition 50 bps). */
const AT_FLOORS = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model;

const side = fc.constantFrom('buy' as const, 'sell' as const);
/** An amount biased to 0 to 400,000 (every crossover of the exact rules), and up to 2^64 - 1. */
const amount = fc.oneof(fc.bigInt({ min: 0n, max: 1_000n }), fc.bigInt({ min: 0n, max: 400_000n }), fc.bigInt({ min: 0n, max: 10n ** 13n }), fc.bigInt({ min: 0n, max: U64 }));
const ovPart = fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 1_000n }), fc.bigInt({ min: 0n, max: 10n ** 12n }));
const overlay: fc.Arbitrary<Overlay> = fc.oneof(fc.constant(NO_OVERLAY), fc.record({ quoteAdded: ovPart, quoteRemoved: ovPart, tokensRemoved: ovPart, tokensAdded: ovPart }));

const isQuote = (q: unknown): q is { readonly out: bigint; readonly venueFee: bigint } => typeof q === 'object' && q !== null;
const plain = (q: unknown): unknown => (isQuote(q) ? { out: q.out, venueFee: q.venueFee } : q);

function quoted(q: ReturnType<typeof exactQuote>): { readonly out: bigint; readonly venueFee: bigint } {
  assert.ok(isQuote(q), `a quote, got ${show(q)}`);
  return q;
}

function modelError(fn: () => unknown, code: PaperModelError['code']): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof PaperModelError, `expected a PaperModelError ${code}, got ${String(caught)}`);
  assert.equal(caught.code, code);
}

describe('exactQuote: exactOut\'s body, returning the worst candidate\'s {out, venueFee} (s.18.1, P50)', () => {
  it('its out is exactOut\'s answer on every read, side, amount and overlay, and its no-quote is exactOut\'s (P: a different out)', () => {
    assert.ok(TYPE_PINS.every((x) => x));
    fc.assert(
      fc.property(anyReadArb, side, amount, overlay, (r, kind, a, ov) => {
        const q = exactQuote(kind, a, r, ov);
        const o = exactOut(kind, a, r, ov);
        assert.deepEqual(isQuote(q) ? q.out : q, o, show({ kind, a, ov }));
      }),
    );
  });

  it('its venueFee is the fill\'s rule: equal to the fill\'s statement at 1x with no haircut and no competition (the worst set; on a tie the larger fee; a buy\'s budget - spent + fee capped at the budget; a sell\'s fee on its gross) (P: the best candidate\'s fee)', () => {
    fc.assert(
      fc.property(anyReadArb, side, amount, overlay, (r, kind, a, ov) => {
        assert.deepEqual(plain(exactQuote(kind, a, r, ov)), plain(oracleFill(r, ov, kind, a, 0, 0, 1)), show({ kind, a, ov }));
      }),
    );
  });

  it('its venueFee is the 1x fill\'s venue fee for a plan at the quote fee, and the fill\'s out is its out less the competition: one pricing for the fill and the cost rule', () => {
    fc.assert(
      fc.property(anyReadArb, side, amount, overlay, (r, kind, a, ov) => {
        const q = exactQuote(kind, a, r, ov);
        const fill = fillQuote({ ...PLAN, venue: r.venue, kind, inAmount: a, feeBps: quoteFeeBps(r) }, r, ov, AT_FLOORS);
        if (!isQuote(q)) {
          assert.equal(fill, q, 'no quote is no fill');
          return;
        }
        assert.ok(isQuote(fill), 'a quote is a fill');
        assert.equal(fill.venueFee, q.venueFee);
        assert.equal(fill.out, (q.out * 9_950n) / 10_000n);
      }),
    );
  });

  it('by hand on a 100 SOL pool at 20/5/5: a 0.05 SOL buy gets 498,256,077,123 tokens for a fee of 149,553; a sell of 10^12 tokens nets 99,600,396 for a fee of 299,703', () => {
    // buy: net0 floor(5 x 10^7 x 10^4 / 10,030) = 49,850,448; parts ceil(99,700.9) + 2 x ceil(24,925.2) = 149,553;
    // net0 + fee passes the budget by 1, so net 49,850,447 and spent 5 x 10^7: venue fee 5 x 10^7 - spent + 149,553.
    // sell: gross floor(10^11 x 10^12 / (10^15 + 10^12)) = 99,900,099; parts 199,801 + 2 x 49,951 = 299,703
    assert.deepEqual(plain(exactQuote('buy', 50_000_000n, READ, NO_OVERLAY)), { out: 498_256_077_123n, venueFee: 149_553n });
    assert.deepEqual(plain(exactQuote('sell', 10n ** 12n, READ, NO_OVERLAY)), { out: 99_600_396n, venueFee: 299_703n });
    // the curve, 40 SOL virtual: a buy's fee on its net, the whole budget spent; a sell's fee on its gross
    const c = MID_CURVE.curve;
    assert.ok(c !== null);
    const b = refCurveBuyExactQuoteIn(c.virtualQuote, c.virtualToken, c.realToken, 50_000_000n, 95n, 30n);
    assert.deepEqual(plain(exactQuote('buy', 50_000_000n, MID_CURVE, NO_OVERLAY)), { out: b.out, venueFee: b.fee });
    assert.equal(b.fee, 617_285n, 'net floor((5 x 10^7 - 1) x 10^4 / 10,125) = 49,382,715; ceil(469,135.79) + ceil(148,148.15)');
    const s = refCurveSell(c.virtualQuote, c.virtualToken, 10n ** 12n, 95n, 30n);
    assert.deepEqual(plain(exactQuote('sell', 10n ** 12n, MID_CURVE, NO_OVERLAY)), { out: s.net, venueFee: s.fee });
  });

  it('the worst set and its own fee, not the best\'s nor the first\'s, on both sides (P: the best candidate\'s fee, the first)', () => {
    const buys = [P30, P120, fp(25, 5, 0)].map((f: FeeParts) => refSwapBuyExactQuoteIn(100n * SOL, 10n ** 15n, 50_000_000n, BigInt(f.lpBps), BigInt(f.protocolBps), BigInt(f.creatorBps)));
    const [b30, b120, b25] = buys;
    assert.ok(b30 !== undefined && b120 !== undefined && b25 !== undefined);
    assert.ok(b120.out < b30.out && b120.out < b25.out, 'the case discriminates: the middle set is the worst');
    assert.ok(b120.fee > b30.fee && b120.fee !== b25.fee, 'and its fee differs from the others');
    assert.deepEqual(plain(exactQuote('buy', 50_000_000n, MIDDLE, NO_OVERLAY)), { out: b120.out, venueFee: 50_000_000n - b120.spent + b120.fee });
    const s120 = refSwapSell(100n * SOL, 10n ** 15n, 10n ** 12n, 20n, 5n, 95n);
    assert.deepEqual(plain(exactQuote('sell', 10n ** 12n, MIDDLE, NO_OVERLAY)), { out: s120.net, venueFee: s120.fee });
  });

  it('on a tie in out, the larger fee: a 3-lamport buy that gets no token either way is charged 3, not 1', () => {
    // paper-model.test.ts's case: 100 SOL and 10^9 tokens; 0/0/1 charges 1, 20/5/5 charges 3 (each part at least 1)
    const r = poolRead({ q: 100n * SOL, base: 10n ** 9n, near: [fp(0, 0, 1), P30] });
    assert.deepEqual(plain(exactQuote('buy', 3n, r, NO_OVERLAY)), { out: 0n, venueFee: 3n });
  });

  it('a buy\'s venue fee never passes its budget (the fill\'s cap): it is the budget exactly when nothing reaches the pool', () => {
    // 2 lamports at 2/93/30: net0 1, parts 3; the rule spends the budget, fee capped at 2
    const r = poolRead({ q: 100n * SOL, base: 10n ** 15n, near: [fp(2, 93, 30)] });
    assert.deepEqual(plain(exactQuote('buy', 2n, r, NO_OVERLAY)), { out: 0n, venueFee: 2n });
    fc.assert(
      fc.property(anyReadArb, amount, overlay, (rd, a, ov) => {
        const q = exactQuote('buy', a, rd, ov);
        if (isQuote(q)) {
          assert.ok(q.venueFee >= 0n && q.venueFee <= a, `${q.venueFee} of ${a}`);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('no quote where exactOut has none: an emptied side, a complete curve, a curve on a pool, a sell past the payout cap, raydium-cpmm', () => {
    assert.equal(exactQuote('buy', 1n, READ, { ...NO_OVERLAY, quoteRemoved: 100n * SOL }), 'bad-reserves');
    const c = MID_CURVE.curve;
    assert.ok(c !== null);
    assert.equal(exactQuote('buy', 1n, checked({ ...MID_CURVE, curve: { ...c, complete: true } }), NO_OVERLAY), 'curve-complete');
    assert.equal(exactQuote('buy', 1n, { ...READ, curve: c } as PoolRead, NO_OVERLAY), 'bad-reserves');
    // a vault that can pay 1 SOL of a 100 SOL pool: a sell whose gross passes 1 SOL
    const capped = poolRead({ q: 100n * SOL, quoteReserve: SOL, base: 10n ** 15n });
    assert.equal(exactQuote('sell', 10n ** 13n + 2n * 10n ** 11n, capped, NO_OVERLAY), 'bad-reserves');
    assert.equal(exactOut('sell', 10n ** 13n + 2n * 10n ** 11n, capped, NO_OVERLAY), 'bad-reserves');
    assert.equal(exactQuote('buy', 1_000n, { ...READ, venue: 'raydium-cpmm' } as PoolRead, NO_OVERLAY), 'bad-reserves');
    assert.equal(exactQuote('buy', 1_000n, { ...READ, tokenReserve: tokenUnits(0n) } as PoolRead, NO_OVERLAY), 'bad-reserves');
  });

  it('throws exactly where exactOut throws, with its codes (its body unchanged): not-a-swap, bad-plan, bad-overlay, wrong-read', () => {
    modelError(() => exactQuote('close' as 'buy', 1n, READ, NO_OVERLAY), 'not-a-swap');
    modelError(() => exactQuote('buy', -1n, READ, NO_OVERLAY), 'bad-plan');
    modelError(() => exactQuote('buy', 2n ** 64n, READ, NO_OVERLAY), 'bad-plan');
    modelError(() => exactQuote('buy', 1 as unknown as bigint, READ, NO_OVERLAY), 'bad-plan');
    modelError(() => exactQuote('buy', 1n, READ, null as unknown as Overlay), 'bad-overlay');
    modelError(() => exactQuote('buy', 1n, READ, { ...NO_OVERLAY, quoteAdded: -1n }), 'bad-overlay');
    modelError(() => exactQuote('buy', 1n, null as unknown as PoolRead, NO_OVERLAY), 'wrong-read');
    modelError(() => exactQuote('buy', 1n, { ...READ, venue: 'orca' } as unknown as PoolRead, NO_OVERLAY), 'wrong-read');
    for (const [s, a, r, ov] of [
      ['close', 1n, READ, NO_OVERLAY],
      ['buy', -1n, READ, NO_OVERLAY],
      ['buy', 1n, READ, null],
      ['buy', 1n, null, NO_OVERLAY],
    ] as const) {
      let quoteError: unknown = null;
      let outError: unknown = null;
      try {
        exactQuote(s as 'buy', a, r as unknown as PoolRead, ov as unknown as Overlay);
      } catch (e) {
        quoteError = e;
      }
      try {
        exactOut(s as 'buy', a, r as unknown as PoolRead, ov as unknown as Overlay);
      } catch (e) {
        outError = e;
      }
      assert.ok(quoteError instanceof PaperModelError && outError instanceof PaperModelError);
      assert.equal(quoteError.code, outError.code);
    }
  });

  it('a read moved by an overlay prices on the moved reserves, as exactOut (the round trip\'s sell, s.18.7 step 3)', () => {
    const ov: Overlay = { quoteAdded: 49_850_447n, quoteRemoved: 0n, tokensRemoved: 495_764_796_737n, tokensAdded: 0n };
    const s = refSwapSell(100n * SOL + 49_850_447n, 10n ** 15n - 495_764_796_737n, 495_764_796_737n, 20n, 5n, 5n);
    assert.deepEqual(plain(exactQuote('sell', 495_764_796_737n, READ, ov)), { out: s.net, venueFee: s.fee });
    assert.equal(quoted(exactQuote('sell', 495_764_796_737n, READ, ov)).out, exactOut('sell', 495_764_796_737n, READ, ov));
  });
});
