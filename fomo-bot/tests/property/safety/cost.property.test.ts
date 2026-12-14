// Property tests of safety/cost.ts, step 3e-1 (PHASE3_DESIGN s.18.1, s.18.7 as amended on 2026-12-14 with
// `keptRentLamports` as an input, s.18.12 P46 to P50, C97, s.18.13's 3e-1 row). Written from the design text before
// the code exists (D14). fast-check prints the seed and the shrunk case on failure.
// (1) smallestPassing against a brute force on every threshold over ranges up to 600; on 10,000 random sets the result
//     passes, the size below it fails or the result is the floor, it is null exactly when no doubling point passes,
//     it is the text's algorithm's answer (cost-ref.ts), and every size it asks lies in [floor, cap]; at most 29
//     evaluations at the real range 10,000,000..60,000,000 (P: returns lo, mid off by one, the last doubling not
//     clamped to cap, the cap never tried, a linear scan);
// (2) costAt with the production pricer (paper-model's exactQuote) equals the reference (cost-ref.ts priced by the
//     fill's test-only statement after checkedRead) on random curve and pool reads, sizes and inputs, kept rent null
//     included; poolCost likewise;
// (3) C97 as a property of the rule, not a goal: on any pump.fun curve whose candidates hold the live 1.25% set, at
//     any p, rule, rent of a real token account (165 B or more at today's rate, s.18.14) and kept rent, no size in
//     [floor, 0.06 SOL] passes;
// (4) costAt, poolCost, roundTrip, smallestPassing and legAttemptLamports never throw on hostile input (a field
//     replaced by anything, a throwing getter, a throwing proxy, at every level, the pricer's answers included), every
//     returned object is frozen and of the contract's shape, and costAt and poolCost answer what the reference
//     answers, by the readings R1 to R10 that cost.test.ts names (R10: where a total leaves the u64 range, the exact
//     sums or bad-input).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import fc from 'fast-check';
import { slot } from '../../../src/core/solana.ts';
import { lamports, tokenUnits, type Lamports } from '../../../src/core/units.ts';
import { exactQuote, type PoolRead } from '../../../src/execution/paper-model.ts';
import { costAt, legAttemptLamports, poolCost, roundTrip, smallestPassing, type CostInputs, type Pricer } from '../../../src/safety/cost.ts';
import { throwingAt, throwingProxy } from '../../unit/safety/holder-fixtures.ts';
import {
  C125,
  CHECKED_ORACLE,
  L,
  MINT,
  POOL,
  RENT_165,
  RENT_165_NOW,
  anyReadArb,
  checked,
  curveAt,
  curveSetArb,
  inputsArb,
  passableInputsArb,
  passableReadArb,
  reserveArb,
  show,
  sizeArb,
} from '../../unit/safety/cost-fixtures.ts';
import { REF, U64_MAX, doublingPoints, refCostAt, refOverflows, refPoolCost, refSmallestPassing, type RefCost, type RefPoolCost } from '../../unit/safety/cost-ref.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

/** The production pricer, as app/data-plane.ts wires it (C98). */
const REAL: Pricer = Object.freeze({ exactQuote });

// ---------------------------------------------------------------- shapes

const WHYS = ['no-quote', 'kept-rent-unknown', 'bad-input'];
const POOL_WHYS = ['none-passes', 'no-quote', 'kept-rent-unknown', 'pool-too-small', 'bad-input'];
const PART_KEYS = ['keptRent', 'network', 'rentShare', 'slippage', 'total', 'venueLoss'];

/** A CostAt of the contract's shape, frozen through. */
function wellFormedCost(r: unknown): void {
  assert.ok(typeof r === 'object' && r !== null && Object.isFrozen(r), `a frozen result, got ${show(r)}`);
  const o = r as Record<string, unknown>;
  if (o['ok'] === true) {
    assert.deepEqual(Object.keys(o).sort(), ['costBps', 'ok', 'parts', 'passes']);
    const c = o['costBps'];
    assert.ok(typeof c === 'number' && Number.isInteger(c) && c >= 0, `costBps ${show(c)}`);
    assert.equal(typeof o['passes'], 'boolean');
    const p = o['parts'] as Record<string, bigint>;
    assert.ok(typeof p === 'object' && p !== null && Object.isFrozen(p), 'frozen parts');
    assert.deepEqual(Object.keys(p).sort(), PART_KEYS);
    for (const k of PART_KEYS) {
      assert.ok(typeof p[k] === 'bigint' && (p[k] as bigint) >= 0n, `${k} ${show(p[k])}`);
    }
    assert.equal(p['total'], (p['venueLoss'] as bigint) + (p['slippage'] as bigint) + (p['network'] as bigint) + (p['rentShare'] as bigint) + (p['keptRent'] as bigint));
  } else {
    assert.equal(o['ok'], false);
    assert.deepEqual(Object.keys(o).sort(), ['ok', 'why']);
    assert.ok(WHYS.includes(o['why'] as string), `why ${show(o['why'])}`);
  }
}

/** A PoolCost of the contract's shape, frozen; why null exactly with a minimum, which lies in [floor, maxSize]. */
function wellFormedPool(r: unknown): void {
  assert.ok(typeof r === 'object' && r !== null && Object.isFrozen(r), `a frozen result, got ${show(r)}`);
  const o = r as Record<string, unknown>;
  assert.deepEqual(Object.keys(o).sort(), ['atMax', 'atMin', 'maxSize', 'poolMinTrade', 'why']);
  const { poolMinTrade, atMin, atMax, maxSize, why } = o;
  assert.ok(poolMinTrade === null || typeof poolMinTrade === 'bigint');
  assert.ok(atMin === null || (typeof atMin === 'number' && Number.isInteger(atMin)));
  assert.ok(atMax === null || (typeof atMax === 'number' && Number.isInteger(atMax)));
  assert.equal(typeof maxSize, 'bigint');
  assert.ok(why === null || POOL_WHYS.includes(why as string), `why ${show(why)}`);
  assert.equal(why === null, poolMinTrade !== null, 'why is null exactly with a minimum');
  if (typeof poolMinTrade === 'bigint') {
    assert.ok(poolMinTrade >= REF.floor && poolMinTrade <= (maxSize as bigint), `${poolMinTrade} in [floor, ${String(maxSize)}]`);
    assert.ok(atMin !== null, 'a minimum has its cost');
  } else {
    assert.equal(atMin, null);
  }
}

const asCost = (r: RefCost): unknown => (r.ok ? { ok: true, costBps: r.costBps, passes: r.passes, parts: { ...r.parts } } : { ok: false, why: r.why });

/** costAt's answer against the reference's; where the total leaves the u64 range, bad-input is accepted too (R10). */
function sameCost(got: unknown, want: RefCost, what = ''): void {
  if (refOverflows(want) && isDeepStrictEqual(got, { ok: false, why: 'bad-input' })) {
    return;
  }
  assert.deepEqual(got, asCost(want), what);
}

/** poolCost's answer against the reference's, the fields the text leaves open skipped (R5, R6, R10). */
function samePool(got: unknown, want: RefPoolCost, what: string): void {
  const g = { ...(got as Record<string, unknown>) };
  const w: Record<string, unknown> = { ...want };
  for (const k of ['atMax', 'maxSize']) {
    if (w[k] === 'open') {
      delete g[k];
      delete w[k];
    }
  }
  if (w['why'] === 'open-r10') {
    assert.ok(g['why'] === 'none-passes' || g['why'] === 'bad-input', `${what}: why ${show(g['why'])} at an M whose total leaves the u64 range (R10)`);
    delete g['why'];
    delete w['why'];
  }
  assert.deepEqual(g, w, what);
}

/** The reference's costAt for an input whose pricer may be the real one: the real one is priced by CHECKED_ORACLE. */
function refCost(read: unknown, s: unknown, i: unknown): RefCost {
  let real = false;
  try {
    real = typeof i === 'object' && i !== null && (i as { pricer?: unknown }).pricer === REAL;
  } catch {
    real = false;
  }
  return refCostAt(read, s, i, real ? CHECKED_ORACLE : undefined);
}

// ---------------------------------------------------------------- (1) smallestPassing

const bitLength = (v: bigint): number => v.toString(2).length;

/** The function under test with every size asked recorded; a runaway search fails rather than hangs. */
function traced(pass: (s: bigint) => boolean, floor: bigint, cap: bigint, limit = 10_000): { readonly result: bigint | null; readonly asked: bigint[] } {
  const asked: bigint[] = [];
  const result = smallestPassing(
    (s: bigint) => {
      asked.push(s);
      if (asked.length > limit) {
        throw new Error('a runaway search');
      }
      return pass(s);
    },
    floor,
    cap,
  );
  assert.ok(asked.length <= limit, `the search ended (${asked.length} calls)`);
  return { result, asked };
}

/** One brute-force case on an up-set {s >= a}: the exact answer, sizes asked in range, few evaluations. */
function upSetCase(floor: bigint, cap: bigint, a: bigint): void {
  let calls = 0;
  let outside = false;
  const r = smallestPassing(
    (s: bigint) => {
      calls += 1;
      if (calls > 10_000) {
        throw new Error('a runaway search');
      }
      if (s < floor || s > cap) {
        outside = true;
      }
      return s >= a;
    },
    floor,
    cap,
  );
  const want = a <= floor ? floor : a <= cap ? a : null;
  if (r !== want || outside || calls > 2 * bitLength(cap) + 2) {
    assert.fail(`[${floor}, ${cap}] from ${a}: got ${String(r)}, want ${String(want)}, ${calls} calls${outside ? ', asked outside the range' : ''}`);
  }
}

/** A random set over small sizes: an up-set, an interval, a few intervals, or scattered points of a density. */
type SetSpec = { readonly kind: 'up'; readonly a: number } | { readonly kind: 'band'; readonly lo: number; readonly hi: number } | { readonly kind: 'bands'; readonly cuts: readonly number[] } | { readonly kind: 'scatter'; readonly seed: number; readonly density: number };
const setArb = (max: number): fc.Arbitrary<SetSpec> =>
  fc.oneof(
    fc.integer({ min: 0, max: max + 2 }).map((a): SetSpec => ({ kind: 'up', a })),
    fc.tuple(fc.integer({ min: 0, max: max + 2 }), fc.integer({ min: 0, max: max + 2 })).map(([x, y]): SetSpec => ({ kind: 'band', lo: Math.min(x, y), hi: Math.max(x, y) })),
    fc.array(fc.integer({ min: 0, max: max + 2 }), { minLength: 1, maxLength: 8 }).map((cuts): SetSpec => ({ kind: 'bands', cuts: [...cuts].sort((p, q) => p - q) })),
    fc.tuple(fc.integer({ min: 0, max: 2 ** 30 }), fc.integer({ min: 0, max: 100 })).map(([seed, density]): SetSpec => ({ kind: 'scatter', seed, density })),
  );
function passOf(spec: SetSpec, scale: bigint): (s: bigint) => boolean {
  switch (spec.kind) {
    case 'up':
      return (s) => s >= BigInt(spec.a) * scale;
    case 'band':
      return (s) => s >= BigInt(spec.lo) * scale && s <= BigInt(spec.hi) * scale;
    case 'bands':
      // inside when an odd number of cuts lie at or below s
      return (s) => spec.cuts.filter((c) => BigInt(c) * scale <= s).length % 2 === 1;
    case 'scatter':
      return (s) => {
        const x = Number(s % 1_000_003n);
        return ((x * 2_654_435_761 + spec.seed) >>> 0) % 100 < spec.density;
      };
  }
}

describe('(1) smallestPassing (s.18.7, P49): sound always, exact on up-sets, the text\'s search', () => {
  it('brute force, every threshold: every floor 1..600 with cap 600, and every cap from floors 1, 2, 3, 7 and 300 up to 600, and every floor <= cap <= 64', () => {
    for (let f = 1n; f <= 600n; f += 1n) {
      for (let a = f - 1n; a <= 601n; a += 1n) {
        upSetCase(f, 600n, a);
      }
    }
    for (const f of [1n, 2n, 3n, 7n, 300n]) {
      for (let cap = f; cap <= 600n; cap += 1n) {
        for (let a = f - 1n; a <= cap + 1n; a += 1n) {
          upSetCase(f, cap, a);
        }
      }
    }
    for (let f = 1n; f <= 64n; f += 1n) {
      for (let cap = f; cap <= 64n; cap += 1n) {
        for (let a = 0n; a <= cap + 1n; a += 1n) {
          upSetCase(f, cap, a);
        }
      }
    }
  });

  it('10,000 random sets over ranges up to 600: the result passes; the size below fails or the result is the floor; null exactly when no doubling point passes; the text\'s answer; asked sizes inside [floor, cap]', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 600 }), fc.integer({ min: 0, max: 600 }), setArb(600), (f, extra, spec) => {
        const floor = BigInt(f);
        const cap = BigInt(Math.min(600, f + extra));
        const pass = passOf(spec, 1n);
        const { result, asked } = traced(pass, floor, cap);
        assert.ok(asked.every((s) => s >= floor && s <= cap), `asked outside [${floor}, ${cap}]: ${asked.join(',')}`);
        assert.equal(result, refSmallestPassing(pass, floor, cap), 'the text\'s algorithm');
        const anyPoint = doublingPoints(floor, cap).some(pass);
        assert.equal(result === null, !anyPoint, 'null exactly when no doubling point passes');
        if (result !== null) {
          assert.ok(pass(result), 'the result passes');
          assert.ok(result === floor || !pass(result - 1n), 'the size below fails, or the result is the floor');
          assert.ok(result >= floor && result <= cap);
        }
      }),
      { numRuns: 10_000 },
    );
  });

  it('the real range [10,000,000, 60,000,000]: at most 29 evaluations on any up-set and any random set; exact on up-sets (P: a linear scan)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 9_999_999n, max: 60_000_001n }), (a) => {
        const { result, asked } = traced((s) => s >= a, REF.floor, REF.position);
        assert.ok(asked.length <= 29, `${asked.length} evaluations from ${a}`);
        assert.equal(result, a <= REF.floor ? REF.floor : a <= REF.position ? a : null);
      }),
      { numRuns: 2_000 },
    );
    fc.assert(
      fc.property(setArb(60), (spec) => {
        const pass = passOf(spec, 1_000_000n);
        const { result, asked } = traced(pass, REF.floor, REF.position);
        assert.ok(asked.length <= 29, `${asked.length} evaluations`);
        assert.ok(asked.every((s) => s >= REF.floor && s <= REF.position));
        assert.equal(result, refSmallestPassing(pass, REF.floor, REF.position));
      }),
      { numRuns: 2_000 },
    );
  });
});

// ---------------------------------------------------------------- (2) costAt and poolCost equal the reference

/** Any valid inputs (two in three), or inputs under which a deep, cheap pool passes (one in three). */
const fullInputsArb: fc.Arbitrary<CostInputs> = fc
  .tuple(
    fc.oneof({ weight: 2, arbitrary: inputsArb }, { weight: 1, arbitrary: passableInputsArb }),
    fc.oneof({ weight: 5, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  )
  .map(([i, unknown]) => Object.freeze({ ...i, keptRentLamports: unknown ? null : i.keptRentLamports, pricer: REAL }));
/** Any read (two in three), or a deep, cheap PumpSwap pool (one in three), so the passing paths are walked often. */
const readsArb: fc.Arbitrary<PoolRead> = fc.oneof({ weight: 2, arbitrary: anyReadArb }, { weight: 1, arbitrary: passableReadArb });

describe('(2) with the production pricer, costAt and poolCost equal the reference (s.18.7 steps 1 to 8, poolCost)', () => {
  it('costAt on random curve and pool reads, sizes and inputs (any p, any integer rule, any rent, kept rent or null)', () => {
    let passed = 0;
    fc.assert(
      fc.property(readsArb, sizeArb, fullInputsArb, (read, s, i) => {
        const got = costAt(read, L(s), i);
        wellFormedCost(got);
        if (got.ok) {
          assert.equal(got.passes, got.costBps <= Math.min(i.costRuleBps, 500));
          passed += got.passes ? 1 : 0;
        }
        sameCost(got, refCost(read, s, i), show({ s, i: { ...i, pricer: 'real' }, q: read.quoteReserve }));
      }),
    );
    assert.ok(passed >= 30, `the passing path walked ${passed} times in 1,000 (at least 30 expected)`);
  });

  it('poolCost on random reads and inputs: its minimum, atMin, atMax, maxSize and why', () => {
    let found = 0;
    fc.assert(
      fc.property(readsArb, fullInputsArb, (read, i) => {
        const got = poolCost(read, i);
        wellFormedPool(got);
        samePool(got, refPoolCost(read, (s) => refCost(read, s, i)), show({ i: { ...i, pricer: 'real' }, q: read.quoteReserve }));
        if (got.atMin !== null) {
          assert.ok(got.atMin <= Math.min(i.costRuleBps, 500), 'the minimum passes the rule');
          found += 1;
        }
      }),
    );
    assert.ok(found >= 30, `a minimum found ${found} times in 1,000 (at least 30 expected)`);
  });
});

// ---------------------------------------------------------------- (3) C97

/** A curve whose candidates hold the live 1.25% set (0/95/30), with others before or after it. */
const curveWithLiveFee: fc.Arbitrary<PoolRead> = fc.oneof(
  fc.tuple(fc.bigInt({ min: 0n, max: 85n * 1_000_000_000n }), fc.array(curveSetArb, { maxLength: 3 }), fc.boolean()).map(([raised, more, first]) => curveAt(raised, first ? [C125, ...more] : [...more, C125])),
  fc
    .tuple(reserveArb, reserveArb, fc.integer({ min: 0, max: 10_000 }), fc.oneof(fc.bigInt({ min: 0n, max: 10n ** 11n }), fc.bigInt({ min: 0n, max: U64_MAX })), fc.array(curveSetArb, { maxLength: 3 }))
    .map(([vq, vt, share, sol, more]) => {
      const real = (vt * BigInt(share)) / 10_000n;
      const near = [...more, C125];
      return checked({
        venue: 'pump-curve',
        pool: POOL,
        mint: MINT,
        contextSlot: slot(1_010n),
        quoteReserve: lamports(sol),
        effectiveQuote: null,
        tokenReserve: tokenUnits(real),
        fees: Object.freeze({ near, all: near }),
        feeConfigSlot: slot(1_000n),
        curve: { virtualQuote: lamports(vq), virtualToken: tokenUnits(vt), realToken: tokenUnits(real), complete: false },
      });
    }),
);

describe('(3) C97, a property of today\'s rule: no bonding-curve coin passes at or below 0.06 SOL', () => {
  it('any curve with the 1.25% set among its candidates, any p, any integer rule, a rent of 754,475 (165 B at today\'s rate, s.18.14) or more, any kept rent: poolMinTrade null, and no size in [floor, 0.06 SOL] passes', () => {
    // the margin is narrow (s.18.14): 502 bps at 0.06 SOL on the smallest real token account; cost.test.ts pins the
    // rent of 685,170 at which a curve coin would pass
    fc.assert(
      fc.property(
        curveWithLiveFee,
        fc.integer({ min: 0, max: 9_999 }),
        fc.integer({ min: -1_000, max: 100_000 }),
        fc.oneof(fc.constant(RENT_165_NOW), fc.constant(RENT_165), fc.bigInt({ min: RENT_165_NOW, max: 10n ** 10n }).map(lamports)),
        fc.bigInt({ min: 0n, max: 10n ** 9n }).map(lamports),
        fc.bigInt({ min: REF.floor, max: REF.position }),
        (read, p, rule, rent, kept, s) => {
          const i: CostInputs = { pFailBps: p, costRuleBps: rule, tokenAccountRent: rent, keptRentLamports: kept, pricer: REAL };
          assert.equal(poolCost(read, i).poolMinTrade, null);
          const c = costAt(read, s as Lamports, i);
          assert.ok(!(c.ok && c.passes), `${s} passes: ${show(c)}`);
          if (c.ok) {
            assert.ok(c.costBps > 500, `${c.costBps} bps at ${s}`);
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});

// ---------------------------------------------------------------- (4) never a throw

type Hostile = { readonly kind: 'replace'; readonly value: unknown } | { readonly kind: 'getter' } | { readonly kind: 'proxy' };
const odd: fc.Arbitrary<unknown> = fc.constantFrom(0n, 1n, -1n, U64_MAX, U64_MAX + 1n, 0, 1, -1, 2_000, 9_999, 10_000, 500, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '', 'pumpswap', 'pump-curve', 'raydium-cpmm', null, undefined, true, [], {}, { near: [], all: [] });
const hostileArb: fc.Arbitrary<Hostile> = fc.oneof(
  { weight: 4, arbitrary: fc.oneof(fc.anything(), odd).map((value): Hostile => ({ kind: 'replace', value })) },
  { weight: 1, arbitrary: fc.constant<Hostile>({ kind: 'getter' }) },
  { weight: 1, arbitrary: fc.constant<Hostile>({ kind: 'proxy' }) },
);

const READ_FIELDS = ['venue', 'pool', 'mint', 'contextSlot', 'quoteReserve', 'effectiveQuote', 'tokenReserve', 'fees', 'feeConfigSlot', 'curve'];
const INPUT_FIELDS = ['pFailBps', 'costRuleBps', 'tokenAccountRent', 'keptRentLamports', 'pricer'];

/** `obj` with `field` replaced (null: the whole object) by the hostile value, a throwing getter or a throwing proxy. */
function spoil(obj: object, field: string | null, h: Hostile): unknown {
  if (field === null) {
    return h.kind === 'replace' ? h.value : throwingProxy({ ...obj });
  }
  if (h.kind === 'getter') {
    return throwingAt({ ...obj }, field);
  }
  return { ...obj, [field]: h.kind === 'replace' ? h.value : throwingProxy({}) };
}

/** A pricer that misbehaves: throws, answers anything, answers a good buy and anything for the sell, or is hostile itself. */
const answerArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.anything(),
  odd,
  fc.constantFrom('curve-complete', 'bad-reserves'),
  fc.record({ out: fc.oneof(fc.bigInt({ min: -2n, max: 10n ** 12n }), odd), venueFee: fc.oneof(fc.bigInt({ min: -2n, max: 10n ** 9n }), odd) }),
  fc.record({ out: fc.bigInt({ min: 0n, max: 10n ** 12n }), venueFee: fc.bigInt({ min: 0n, max: 10n ** 8n }) }),
);
type PricerSpec = { readonly kind: 'throws'; readonly value: unknown } | { readonly kind: 'answers'; readonly buy: unknown; readonly sell: unknown } | { readonly kind: 'getter' } | { readonly kind: 'proxy' } | { readonly kind: 'not-a-function'; readonly value: unknown };
const pricerSpecArb: fc.Arbitrary<PricerSpec> = fc.oneof(
  fc.oneof(fc.anything(), fc.constant(new Error('boom'))).map((value): PricerSpec => ({ kind: 'throws', value })),
  fc.tuple(answerArb, answerArb).map(([buy, sell]): PricerSpec => ({ kind: 'answers', buy, sell })),
  fc.constant<PricerSpec>({ kind: 'getter' }),
  fc.constant<PricerSpec>({ kind: 'proxy' }),
  fc.oneof(fc.anything(), odd).map((value): PricerSpec => ({ kind: 'not-a-function', value })),
);
function pricerOf(p: PricerSpec): unknown {
  switch (p.kind) {
    case 'throws':
      return {
        exactQuote: (): never => {
          throw p.value;
        },
      };
    case 'answers':
      return { exactQuote: (side: string): unknown => (side === 'buy' ? p.buy : p.sell) };
    case 'getter':
      return throwingAt({ exactQuote: () => 'bad-reserves' }, 'exactQuote');
    case 'proxy':
      return throwingProxy({ exactQuote: () => 'bad-reserves' });
    case 'not-a-function':
      return { exactQuote: p.value };
  }
}

interface Case {
  readonly read: unknown;
  readonly s: unknown;
  readonly i: unknown;
}
const caseArb: fc.Arbitrary<Case> = fc
  .tuple(
    anyReadArb,
    sizeArb,
    fullInputsArb,
    fc.constantFrom('read', 's', 'inputs', 'pricer', 'all'),
    fc.integer({ min: 0, max: 10 }),
    hostileArb,
    fc.oneof(fc.anything(), odd),
    pricerSpecArb,
  )
  .map(([read, s, i, spot, field, h, value, p]): Case => {
    switch (spot) {
      case 'read':
        return { read: spoil(read, READ_FIELDS[field] ?? null, h), s, i };
      case 's':
        return { read, s: value, i };
      case 'inputs':
        return { read, s, i: spoil(i, INPUT_FIELDS[field % (INPUT_FIELDS.length + 1)] ?? null, h) };
      case 'pricer':
        return { read, s, i: { ...i, pricer: pricerOf(p) } };
      case 'all':
        return { read: spoil(read, READ_FIELDS[field] ?? null, h), s: value, i: { ...i, pricer: pricerOf(p) } };
    }
  });

describe('(4) never a throw on hostile input; every result frozen and of the contract\'s shape (s.18.1)', () => {
  it('costAt: one spot spoiled (the read, the size, an input, the pricer or its answers): frozen, well formed, the reference\'s answer (R1 to R4)', () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        let got: unknown;
        assert.doesNotThrow(() => {
          got = costAt(c.read as PoolRead, c.s as Lamports, c.i as CostInputs);
        });
        wellFormedCost(got);
        sameCost(got, refCost(c.read, c.s, c.i));
      }),
    );
  });

  it('poolCost: the read or the inputs spoiled: frozen, well formed, the reference\'s answer (R5, R6)', () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        let got: unknown;
        assert.doesNotThrow(() => {
          got = poolCost(c.read as PoolRead, c.i as CostInputs);
        });
        wellFormedPool(got);
        samePool(got, refPoolCost(c.read, (s) => refCost(c.read, s, c.i)), 'against the reference');
      }),
      { numRuns: 300 },
    );
  });

  it('roundTrip: anything as the read, the size or the pricer: \'no-quote\' or a frozen {tokens, buyVenueFee, net} of u64 bigints', () => {
    fc.assert(
      fc.property(caseArb, pricerSpecArb, fc.boolean(), (c, p, real) => {
        let got: unknown;
        const pricer = real ? REAL : pricerOf(p);
        assert.doesNotThrow(() => {
          got = roundTrip(c.read as PoolRead, c.s as Lamports, pricer as Pricer);
        });
        const r: unknown = got;
        if (r === 'no-quote') {
          return;
        }
        assert.ok(typeof r === 'object' && r !== null && Object.isFrozen(r), show(r));
        assert.deepEqual(Object.keys(r).sort(), ['buyVenueFee', 'net', 'tokens']);
        for (const v of Object.values(r)) {
          assert.ok(typeof v === 'bigint' && v >= 0n && v <= U64_MAX, show(r));
        }
      }),
    );
  });

  // a predicate answering something other than a boolean is a fail (settled in cost.test.ts, R9; never reached through poolCost)
  it('smallestPassing: a throwing or non-function predicate, and bounds of any kind: no throw, null or a bigint that passed (R8, R9)', () => {
    fc.assert(
      fc.property(fc.oneof(fc.bigInt({ min: -5n, max: 700n }), odd), fc.oneof(fc.bigInt({ min: -5n, max: 700n }), odd), setArb(700), fc.integer({ min: 0, max: 3 }), (floor, cap, spec, mode) => {
        const base = passOf(spec, 1n);
        let calls = 0;
        const passed = new Set<bigint>();
        const pass = (s: bigint): boolean => {
          calls += 1;
          if (calls > 2_000) {
            throw new Error('a runaway search');
          }
          if (mode === 1 && calls === 3) {
            throw new Error('a hostile predicate');
          }
          const v = typeof s === 'bigint' && base(s);
          if (v) {
            passed.add(s);
          }
          return v;
        };
        const fn = mode === 2 ? (null as unknown as (s: bigint) => boolean) : pass;
        let r: unknown;
        assert.doesNotThrow(() => {
          r = smallestPassing(fn, floor as bigint, cap as bigint);
        });
        assert.ok(calls <= 2_000, `${calls} calls`);
        assert.ok(r === null || (typeof r === 'bigint' && passed.has(r)), `${show(r)} did not pass`);
      }),
    );
  });

  it('legAttemptLamports: anything as the side, no throw', () => {
    fc.assert(
      fc.property(fc.oneof(fc.anything(), odd, fc.constantFrom('buy', 'sell')), (side) => {
        assert.doesNotThrow(() => legAttemptLamports(side as 'buy'));
      }),
    );
  });
});
