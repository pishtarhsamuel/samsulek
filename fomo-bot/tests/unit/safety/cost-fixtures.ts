// Fixtures for the 3e-1 tests of safety/cost.ts and paper-model's exactQuote (PHASE3_DESIGN s.18.1, s.18.7, s.18.13's
// 3e-1 row). Every pool and mint key is synthetic (made from bytes at run time). The reserves and fee sets are the
// public protocol numbers of VERIFIED_FACTS s.13 (pump fees live, slot 475,704,039): a fresh pump.fun curve's virtual
// SOL 30 SOL, virtual tokens 1.073e15 and real tokens 7.931e14 (Global's initial values); the curve's fee 0/95/30
// (1.25%) and its block 0 twin 0/195/30; PumpSwap's live sets 2/93/30, 20/5/95, 20/5/30, 20/5/5 and 25/5/0 (lp,
// protocol, creator). Curves part way up keep vq x vt = 30 SOL x 1.073e15 and virtual - real tokens = 279.9e12 (s.13).
// No address, amount or trade of any person.
//
// The pricers:
// - ORACLE_PRICER: the test-only statement of the fill (paper-fill-oracle.ts, on tests/reference/venue-chain.ts) at 1x
//   with no plan haircut and no competition, i.e. the engine's quote with the fill's venue fee. It assumes a read that
//   checkedRead has passed; nothing of src/execution/ prices here.
// - CHECKED_ORACLE: the same after checkedRead (src's, reviewed step 8 code), which turns a read it refuses into
//   'bad-reserves', as exactQuote does (exactQuote may also throw where exactOut throws: both are no-quote to cost.ts).
// - recordingPricer: a fake that answers what the test says and records every call's arguments.
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { base58Of } from '../../../src/core/encode.ts';
import { slot } from '../../../src/core/solana.ts';
import { lamports, tokenUnits, type Bps, type Lamports } from '../../../src/core/units.ts';
import { checkedRead, type Overlay, type PoolRead } from '../../../src/execution/paper-model.ts';
import type { Venue } from '../../../src/risk/plan.ts';
import type { CostInputs, Pricer } from '../../../src/safety/cost.ts';
import type { CurveState, FeeParts } from '../../../src/venues/math.ts';
import { oracleFill } from '../execution/paper-fill-oracle.ts';
import { U64_MAX, type RefOverlay, type RefPricer } from './cost-ref.ts';

export const SOL = 1_000_000_000n;
export const MINT = base58Of(new Uint8Array(32).fill(21));
export const POOL = base58Of(new Uint8Array(32).fill(22));

/** VERIFIED_FACTS s.3: (128 + bytes) x 5,080, the rent s.18.7's worked figures use (2026-11-29). */
export const RENT_165 = lamports(1_488_440n);
export const RENT_170 = lamports(1_513_840n);
/** PHASE3_DESIGN s.18.14 (VERIFIED_FACTS s.17, 2026-12-14): rent fell to (128 + bytes) x 2,575. */
export const RENT_165_NOW = lamports(754_475n);
export const RENT_170_NOW = lamports(767_350n);
/** s.18.14: the 137 B user volume accumulator a first buy creates and the venue keeps (C93's recommendation). */
export const ACCUMULATOR_RENT_NOW = lamports(682_375n);

export const fp = (lp: number, protocol: number, creator: number): FeeParts => Object.freeze({ lpBps: lp as Bps, protocolBps: protocol as Bps, creatorBps: creator as Bps });
/** The curve's fee today (1.25%) and in its creation slot (protocol + the block 0 tax of 100: a candidate). */
export const C125 = fp(0, 95, 30);
export const C225 = fp(0, 195, 30);
/** PumpSwap's live sets. */
export const P125 = fp(2, 93, 30);
export const P120 = fp(20, 5, 95);
export const P55 = fp(20, 5, 30);
export const P30 = fp(20, 5, 5);
export const P30F = fp(25, 5, 0);
export const LIVE_POOL: readonly FeeParts[] = Object.freeze([P125, P120, P55, P30, P30F]);
export const LIVE_CURVE: readonly FeeParts[] = Object.freeze([C125, C225]);

export const fees = (near: readonly FeeParts[], all: readonly FeeParts[] = near): PoolRead['fees'] => Object.freeze({ near: Object.freeze([...near]), all: Object.freeze([...all]) });

/** A read that checkedRead passed (a frozen copy), or the test fails. */
export function checked(r: PoolRead): PoolRead {
  const c = checkedRead(r, { venue: r.venue, pool: r.pool, mint: r.mint });
  assert.ok(typeof c === 'object', `a fixture read must pass checkedRead, got ${String(c)}`);
  return c;
}

/** A PumpSwap pool: effective quote q (by default also the payable quote reserve), base tokens, its fee lists. */
export function poolRead(o: { readonly q: bigint; readonly quoteReserve?: bigint; readonly base?: bigint; readonly near?: readonly FeeParts[]; readonly all?: readonly FeeParts[]; readonly venue?: Venue }): PoolRead {
  const near = o.near ?? [P30];
  return checked({
    venue: o.venue ?? 'pumpswap',
    pool: POOL,
    mint: MINT,
    contextSlot: slot(1_010n),
    quoteReserve: lamports(o.quoteReserve ?? o.q),
    effectiveQuote: lamports(o.q),
    tokenReserve: tokenUnits(o.base ?? 200_000_000_000_000n),
    fees: fees(near, o.all ?? near),
    feeConfigSlot: slot(1_000n),
    curve: null,
  });
}

/** A raydium-cpmm read: never priced until its own rules are verified (C70); built unchecked on purpose. */
export function raydiumRead(q: bigint): PoolRead {
  return Object.freeze({
    venue: 'raydium-cpmm',
    pool: POOL,
    mint: MINT,
    contextSlot: slot(1_010n),
    quoteReserve: lamports(q),
    effectiveQuote: lamports(q),
    tokenReserve: tokenUnits(10n ** 15n),
    fees: fees([P30]),
    feeConfigSlot: slot(1_000n),
    curve: null,
  });
}

const K = 30n * SOL * 1_073_000_000_000_000n;
const LOCKED = 279_900_000_000_000n; // virtual - real tokens on every active curve (s.13)

/** A pump.fun curve with `raised` lamports of real SOL: vq = 30 SOL + raised, vt = K / vq, real = vt - 279.9e12. */
export function curveAt(raised: bigint, near: readonly FeeParts[] = [C125]): PoolRead {
  const vq = 30n * SOL + raised;
  const vt = K / vq;
  const curve: CurveState = { virtualQuote: lamports(vq), virtualToken: tokenUnits(vt), realToken: tokenUnits(vt - LOCKED), complete: false };
  return checked({
    venue: 'pump-curve',
    pool: POOL,
    mint: MINT,
    contextSlot: slot(1_010n),
    quoteReserve: lamports(raised),
    effectiveQuote: null,
    tokenReserve: tokenUnits(vt - LOCKED),
    fees: fees(near),
    feeConfigSlot: slot(1_000n),
    curve,
  });
}

/** A fresh curve: 30 SOL virtual, 1.073e15 virtual tokens, 7.931e14 real, 0 real SOL (Global's initial values). */
export const FRESH_CURVE = curveAt(0n);
/** 10 SOL raised: 40 SOL virtual (paper-model.test.ts's CURVE). */
export const MID_CURVE = curveAt(10n * SOL);
/** 80 SOL raised, near graduation. */
export const LATE_CURVE = curveAt(80n * SOL);
/** A complete curve: no quote. */
export const COMPLETE_CURVE: PoolRead = (() => {
  const c = MID_CURVE.curve;
  assert.ok(c !== null);
  return checked({ ...MID_CURVE, curve: { ...c, complete: true } });
})();

/** A deep PumpSwap pool (1,000 SOL) at 20/5/5. */
export const DEEP_POOL = poolRead({ q: 1_000n * SOL });

// ---------------------------------------------------------------- pricers

/** The engine's quote by the oracle (1x, plan fee 0, competition 0): {out, venueFee} or the oracle's string. */
export function oracleQuote(side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: RefOverlay): { readonly out: bigint; readonly venueFee: bigint } | 'curve-complete' | 'bad-reserves' {
  const q = oracleFill(read, overlay, side, amount, 0, 0, 1);
  return typeof q === 'string' ? q : Object.freeze({ out: q.out, venueFee: q.venueFee });
}

export const ORACLE_PRICER: Pricer & RefPricer = Object.freeze({
  exactQuote: (side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: Overlay) => oracleQuote(side, amount, read, overlay),
});

/** The oracle after checkedRead: a read checkedRead refuses (or that throws while read) is 'bad-reserves'. */
export const CHECKED_ORACLE: Pricer & RefPricer = Object.freeze({
  exactQuote: (side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: Overlay) => {
    let c: ReturnType<typeof checkedRead>;
    try {
      const r = read as unknown as Record<string, unknown>;
      c = checkedRead(read, { venue: r['venue'] as Venue, pool: r['pool'] as string, mint: r['mint'] as string });
    } catch {
      return 'bad-reserves' as const;
    }
    return typeof c === 'string' ? ('bad-reserves' as const) : oracleQuote(side, amount, c, overlay);
  },
});

export interface PricerCall {
  readonly side: unknown;
  readonly amount: unknown;
  readonly read: unknown;
  /** The overlay object as passed, and a copy of its four fields at the time of the call. */
  readonly overlay: unknown;
  readonly overlayFields: Readonly<Record<string, unknown>> | null;
  readonly args: number;
}

/** A fake pricer answering `answer(side, amount, ...)` (it may return anything, or throw); every call recorded. */
export function recordingPricer(answer: (side: 'buy' | 'sell', amount: bigint, read: PoolRead, overlay: Overlay) => unknown): { readonly pricer: Pricer; readonly calls: PricerCall[] } {
  const calls: PricerCall[] = [];
  const pricer = {
    exactQuote(...args: unknown[]): never {
      const [side, amount, read, overlay] = args;
      let overlayFields: Record<string, unknown> | null = null;
      if (typeof overlay === 'object' && overlay !== null) {
        const o = overlay as Record<string, unknown>;
        overlayFields = { quoteAdded: o['quoteAdded'], quoteRemoved: o['quoteRemoved'], tokensRemoved: o['tokensRemoved'], tokensAdded: o['tokensAdded'] };
      }
      calls.push(Object.freeze({ side, amount, read, overlay, overlayFields, args: args.length }));
      return answer(side as 'buy' | 'sell', amount as bigint, read as PoolRead, overlay as Overlay) as never;
    },
  };
  return { pricer: pricer as unknown as Pricer, calls };
}

/** A fake pricer with fixed answers: the buy's, and the sell's (a function of the tokens sold, or a fixed answer). */
export function fixedPricer(buy: unknown, sell: unknown | ((t: bigint) => unknown)): { readonly pricer: Pricer; readonly calls: PricerCall[] } {
  return recordingPricer((side, amount) => {
    if (side === 'buy') {
      return buy;
    }
    return typeof sell === 'function' ? (sell as (t: bigint) => unknown)(amount) : sell;
  });
}

/** Valid inputs, the test's choices over these defaults: p 2,000, rule 500, 170 B rent, kept rent 0, the oracle. */
export function inputs(o: Partial<CostInputs> = {}): CostInputs {
  return Object.freeze({ pFailBps: 2_000, costRuleBps: 500, tokenAccountRent: RENT_170, keptRentLamports: lamports(0n), pricer: ORACLE_PRICER, ...o });
}

export const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
  } catch {
    return typeof v;
  }
};

// ---------------------------------------------------------------- generators (fast-check)

/** A part: often 0, often small, sometimes large (three of 1,666 stay within the 4,999 a read may carry). */
const part = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 1_666 }));
export const poolSetArb: fc.Arbitrary<FeeParts> = fc.oneof(fc.constantFrom(...LIVE_POOL), fc.tuple(part, part, part).map(([a, b, c]) => fp(a, b, c)));
export const curveSetArb: fc.Arbitrary<FeeParts> = fc.oneof(fc.constantFrom(...LIVE_CURVE), fc.tuple(part, part).map(([b, c]) => fp(0, b, c)));
/** near: 1 to 4 sets; all: near and up to 3 more, before or after it. */
export const listsOf = (set: fc.Arbitrary<FeeParts>): fc.Arbitrary<PoolRead['fees']> =>
  fc.tuple(fc.array(set, { minLength: 1, maxLength: 4 }), fc.array(set, { maxLength: 3 }), fc.boolean()).map(([near, extra, before]) => fees(near, before ? [...extra, ...near] : [...near, ...extra]));
/** A reserve: tiny (every rounding shows), realistic, or anywhere in a u64. */
export const reserveArb = fc.oneof(fc.bigInt({ min: 1n, max: 1_000n }), fc.bigInt({ min: 1n, max: 10n ** 15n }), fc.bigInt({ min: 10n ** 9n, max: 10n ** 13n }), fc.bigInt({ min: 1n, max: U64_MAX }));
const share = fc.oneof(fc.constant(10_000), fc.integer({ min: 0, max: 10_000 }));

export const poolReadArb: fc.Arbitrary<PoolRead> = fc
  .tuple(reserveArb, reserveArb, share, listsOf(poolSetArb))
  .map(([q, base, s, f]) =>
    checked({ venue: 'pumpswap', pool: POOL, mint: MINT, contextSlot: slot(1_010n), quoteReserve: lamports((q * BigInt(s)) / 10_000n), effectiveQuote: lamports(q), tokenReserve: tokenUnits(base), fees: f, feeConfigSlot: slot(1_000n), curve: null }),
  );

const realSolArb = fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 1_000n }), fc.bigInt({ min: 0n, max: 10n ** 11n }), fc.bigInt({ min: 0n, max: U64_MAX }));
/** A curve: random virtual reserves and real tokens, or a real pump.fun curve raised by up to 85 SOL. */
export const curveReadArb: fc.Arbitrary<PoolRead> = fc.oneof(
  fc
    .tuple(reserveArb, reserveArb, fc.integer({ min: 0, max: 10_000 }), realSolArb, listsOf(curveSetArb))
    .map(([vq, vt, s, sol, f]) =>
      checked({
        venue: 'pump-curve',
        pool: POOL,
        mint: MINT,
        contextSlot: slot(1_010n),
        quoteReserve: lamports(sol),
        effectiveQuote: null,
        tokenReserve: tokenUnits((vt * BigInt(s)) / 10_000n),
        fees: f,
        feeConfigSlot: slot(1_000n),
        curve: { virtualQuote: lamports(vq), virtualToken: tokenUnits(vt), realToken: tokenUnits((vt * BigInt(s)) / 10_000n), complete: false },
      }),
    ),
  fc.tuple(fc.bigInt({ min: 0n, max: 85n * SOL }), fc.array(curveSetArb, { minLength: 1, maxLength: 3 })).map(([raised, near]) => curveAt(raised, near)),
);

export const anyReadArb: fc.Arbitrary<PoolRead> = fc.oneof(poolReadArb, curveReadArb);

/**
 * A PumpSwap pool where sizes can pass: 1 to 6 SOL (M from the floor to the cap, so passing sizes can lie above M) or
 * 20 to 10,000 SOL deep, live sets up to 0.55% per side (the passing paths).
 */
export const passableReadArb: fc.Arbitrary<PoolRead> = fc
  .tuple(
    fc.oneof(fc.bigInt({ min: SOL, max: 6n * SOL }), fc.bigInt({ min: 20n * SOL, max: 10_000n * SOL })),
    fc.bigInt({ min: 10n ** 12n, max: 10n ** 16n }),
    fc.array(fc.constantFrom(fp(20, 5, 5), fp(20, 5, 30), fp(25, 5, 0), fp(2, 13, 10), fp(20, 5, 15)), { minLength: 1, maxLength: 3 }),
    fc.array(fc.constantFrom(fp(20, 5, 5), fp(20, 5, 30), P30F), { maxLength: 2 }),
  )
  .map(([q, base, near, extra]) => poolRead({ q, base, near, all: [...near, ...extra] }));

/** Inputs under which a deep, cheap pool passes: p up to 3,000, the rule at or near 500, a real rent, a small kept rent. */
export const passableInputsArb = fc.record({
  pFailBps: fc.integer({ min: 0, max: 3_000 }),
  costRuleBps: fc.oneof(fc.constant(500), fc.integer({ min: 300, max: 10_000 })),
  tokenAccountRent: fc.constantFrom(RENT_165, RENT_170, lamports(0n)),
  keptRentLamports: fc.oneof(fc.constant(lamports(0n)), fc.bigInt({ min: 0n, max: 1_000_000n }).map(lamports)),
});

/** A size: the vet's range most often, tiny, realistic, or anywhere in a u64 above 0. */
export const sizeArb: fc.Arbitrary<bigint> = fc.oneof(
  { weight: 4, arbitrary: fc.bigInt({ min: 10_000_000n, max: 60_000_000n }) },
  { weight: 1, arbitrary: fc.bigInt({ min: 1n, max: 1_000n }) },
  { weight: 2, arbitrary: fc.bigInt({ min: 1n, max: 10n ** 12n }) },
  { weight: 1, arbitrary: fc.bigInt({ min: 1n, max: U64_MAX }) },
);

/** Valid cost inputs but the pricer: p any 0..9,999, any integer rule, a rent and a kept rent kept so costBps stays exact. */
export const inputsArb = fc.record({
  pFailBps: fc.oneof(fc.constantFrom(0, 1_999, 2_000, 2_001, 9_999), fc.integer({ min: 0, max: 9_999 })),
  costRuleBps: fc.oneof(fc.constantFrom(-1, 0, 200, 499, 500, 501, 10_000), fc.integer({ min: -1_000, max: 100_000 })),
  tokenAccountRent: fc.oneof(fc.constantFrom(RENT_165, RENT_170, lamports(0n), lamports(1_513_841n)), fc.bigInt({ min: 0n, max: 10n ** 12n }).map(lamports)),
  keptRentLamports: fc.oneof(fc.constant(lamports(0n)), fc.bigInt({ min: 0n, max: 10n ** 11n }).map(lamports)),
});

/** Lamports, for the tests' literals. */
export const L = (v: bigint): Lamports => lamports(v);
