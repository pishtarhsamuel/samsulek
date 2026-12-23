// Property tests of the 3c-3 pool read (PHASE3_DESIGN s.16.3; the 3c-3 contract's "ingest/pools.ts" and "venues/fees.ts";
// C46). Written from the contract before reading the code. (1) On random field values of a curve and of a canonical
// PumpSwap pool (reserves over their whole range, signed virtual reserves, waiting fees, supplies, creator fees, fee
// tables, block 0 tax and slots), every answer of poolReadOf is a refusal of the contract's list or a frozen read that
// passes checkedRead unchanged (C46), and it equals the contract's own statement: the refusal the first failing check
// gives, or the read's reserves and fee sets (tests/unit/venues/fee-ref.ts). (2) poolReadOf never throws on random
// bytes, random account objects (fast-check's anything), random lengths and a valid world with one byte changed.
// (3) The fee rules on random tables: every answer that is not 'fee-unexpected' has near inside all, totals at most
// 4,999, 1 to 128 sets a list, frozen, no duplicates, and equals the contract statement. fast-check prints the seed
// and the shrunk case on failure.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Account } from '../../../src/chain/decode.ts';
import type { Address, Slot } from '../../../src/core/solana.ts';
import type { Bps } from '../../../src/core/units.ts';
import { checkedRead, type PoolRead, type ReadTarget } from '../../../src/execution/paper-model.ts';
import { poolReadOf, type PoolKeysLearned } from '../../../src/ingest/pools.ts';
import { curveFeeCandidates, swapFeeCandidates, type FeeCandidates } from '../../../src/venues/fees.ts';
import type { FeeTier } from '../../../src/venues/math.ts';
import { poolAuthorityPda } from '../../../src/venues/pda.ts';
import { assertCandidateShape, config, parts, refCurve, refSwap, setOf, tier, type RefConfig } from '../../unit/venues/fee-ref.ts';
import {
  I128_MAX,
  I128_MIN,
  I63_MAX,
  PROGRAM,
  SWAP_FEE_CONFIG,
  U64_MAX,
  WSOL,
  buildCurve,
  buildFeeConfig,
  buildMint,
  buildPumpGlobal,
  buildSwapGlobalConfig,
  buildSwapPool,
  buildTokenAccount,
  keyOf,
  show,
  type Parts,
  type Tier,
} from '../../unit/venues/layouts.ts';
import { REFUSALS, acct, bytesOf, curveWorld, swapWorld } from '../../unit/ingest/pool-fixtures.ts';

/** A synthetic curve creator for the direct curveFeeCandidates properties (any address: only null matters). */
const CURVE_CREATOR: Address = keyOf(61);

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const CURVE = curveWorld();
const POOL = swapWorld();
const POOL_AUTHORITY = bytesOf(poolAuthorityPda(POOL.learned.baseMint));

/** An answer is a refusal of the list, or a frozen read that checkedRead passes unchanged (C46). */
function holds(r: unknown, want: ReadTarget): void {
  if (typeof r === 'string') {
    assert.ok((REFUSALS as readonly string[]).includes(r), `a refusal of the contract's list, got ${r}`);
    return;
  }
  assert.ok(typeof r === 'object' && r !== null, `a read or a refusal, got ${show(r)}`);
  assert.ok(Object.isFrozen(r), 'the read is frozen');
  const c = checkedRead(r, want);
  assert.equal(typeof c, 'object', `checkedRead refused the read (${String(c)}): ${show(r)}`);
  assert.deepEqual(c, r);
}

// ---------------------------------------------------------------- arbitraries

/** `likely` most of the time (so reads are reached), `rare` the rest (so every refusal is). */
const mostly = <T>(likely: fc.Arbitrary<T>, rare: fc.Arbitrary<T>, weight = 9): fc.Arbitrary<T> =>
  fc.oneof({ arbitrary: likely, weight }, { arbitrary: rare, weight: 1 });

const u64 = fc.oneof(fc.bigInt({ min: 0n, max: 1_000n }), fc.bigInt({ min: 0n, max: 1n << 50n }), fc.bigInt({ min: 0n, max: U64_MAX }), fc.constantFrom(0n, 1n, U64_MAX));
const positive = mostly(fc.oneof(fc.bigInt({ min: 1n, max: 1n << 50n }), fc.bigInt({ min: 1n, max: U64_MAX })), u64);
const smallBps = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 120 }), fc.integer({ min: 0, max: 10_000 }), fc.constantFrom(4_999, 5_000, 9_999, 10_000));
const feeBps = mostly(fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 300 })), smallBps);
const partsArb = fc.tuple(fc.oneof(fc.constant(0), fc.constant(0), smallBps), smallBps, smallBps);
/** Live-like parts: lp up to 30, protocol up to 120, creator up to 100. */
const tameParts = fc.tuple(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 120 }), fc.integer({ min: 0, max: 100 }));
/** Curve parts: no lp, small protocol and creator. */
const curveParts = fc.tuple(fc.constant(0), fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 100 }));
const threshold = fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 1n << 45n }), fc.bigInt({ min: 0n, max: U64_MAX }));

const tierOf = (t: bigint, p: readonly [number, number, number]): Tier => [t, BigInt(p[0]), BigInt(p[1]), BigInt(p[2])];

/** A table strictly increasing from 0 (gaps over several scales), parts from `ps`. */
const increasingTable = (maxLength: number, ps: fc.Arbitrary<readonly [number, number, number]>, minLength = 1): fc.Arbitrary<readonly Tier[]> =>
  fc
    .tuple(
      fc.array(fc.oneof(fc.bigInt({ min: 1n, max: 1_000n }), fc.bigInt({ min: 1n, max: 1n << 40n }), fc.bigInt({ min: 1n, max: 1n << 55n })), { minLength: Math.max(0, minLength - 1), maxLength: maxLength - 1 }),
      fc.array(ps, { minLength: maxLength, maxLength }),
    )
    .map(([gaps, parts]) => {
      let t = 0n;
      const out: Tier[] = [];
      for (let i = 0; i <= gaps.length && t <= U64_MAX; i += 1) {
        out.push(tierOf(t, parts[i] ?? [0, 0, 0]));
        t += gaps[i] ?? 0n;
      }
      return out;
    });

/** Any table: thresholds in any order (from 0 or not, repeated), parts over the whole bps range, 0 tiers included. */
const anyTable = (maxLength: number): fc.Arbitrary<readonly Tier[]> =>
  fc.oneof(
    increasingTable(maxLength, partsArb, 0),
    increasingTable(maxLength, partsArb).map((t) => t.map(([th, ...p]): Tier => [th + 1n, ...p])),
    fc.array(fc.tuple(threshold, partsArb).map(([t, p]) => tierOf(t, p)), { minLength: 0, maxLength }),
  );

const tableArb = (maxLength: number): fc.Arbitrary<readonly Tier[]> => mostly(increasingTable(maxLength, tameParts), anyTable(maxLength), 3);
const curveTable = (maxLength: number): fc.Arbitrary<readonly Tier[]> =>
  mostly(fc.array(fc.tuple(threshold, curveParts).map(([t, p]) => tierOf(t, p)), { minLength: 0, maxLength }), anyTable(maxLength), 19);

const refTier = ([t, lp, protocol, creator]: Tier): FeeTier => tier(t, Number(lp), Number(protocol), Number(creator));
const refParts = (p: readonly [number, number, number]): ReturnType<typeof parts> => parts(p[0], p[1], p[2]);
const toParts = (p: readonly [number, number, number]): Parts => [BigInt(p[0]), BigInt(p[1]), BigInt(p[2])];

// ---------------------------------------------------------------- (1) random field values

interface CurveCase {
  readonly virtualToken: bigint;
  readonly virtualQuote: bigint;
  readonly realToken: bigint;
  readonly realQuote: bigint;
  readonly complete: number;
  readonly mayhem: number;
  readonly sol: boolean;
  readonly creatorFeeBps: number;
  /** The curve's creator is the zero key (null): its sets get creator 0 too (R2 part 3, risk 3). */
  readonly creatorNull: boolean;
  readonly createdAtSlot: bigint;
  readonly contextSlot: bigint;
  readonly tax: number;
  readonly flat: readonly [number, number, number];
  readonly tiers: readonly Tier[];
  readonly stable: readonly Tier[];
  readonly exotic: readonly [number, number, number];
}

const curveCase: fc.Arbitrary<CurveCase> = fc
  .record({
    virtualToken: positive,
    virtualQuote: positive,
    realTokenShare: mostly(fc.bigInt({ min: 0n, max: 1_000n }), fc.constant(-1n)),
    realToken: u64,
    realQuote: u64,
    complete: fc.constantFrom(0, 1),
    mayhem: fc.constantFrom(0, 1),
    sol: mostly(fc.constant(true), fc.constant(false), 19),
    creatorFeeBps: feeBps,
    creatorNull: mostly(fc.constant(false), fc.constant(true), 4),
    createdAtSlot: fc.oneof(fc.constant(0n), fc.bigInt({ min: 1n, max: 1_000_000n }), fc.bigInt({ min: 1n, max: I63_MAX })),
    slotDelta: fc.oneof(fc.bigInt({ min: -3n, max: 3n }), fc.bigInt({ min: -1_000_000n, max: 1_000_000n })),
    tax: mostly(fc.constantFrom(0, 100, 500), smallBps),
    flat: mostly(curveParts, partsArb, 19),
    tiers: curveTable(6),
    stable: curveTable(6),
    exotic: mostly(curveParts, partsArb, 19),
    liveShape: fc.boolean(),
    // (P157) which of the four reserves are 0, a bit each: none most of the time, all four in every tenth curve
    zeros: fc.oneof({ arbitrary: fc.constant(0), weight: 17 }, { arbitrary: fc.integer({ min: 1, max: 14 }), weight: 1 }, { arbitrary: fc.constant(15), weight: 2 }),
  })
  .map((c) => {
    const s = c.createdAtSlot + c.slotDelta;
    // half the time the live shape (VERIFIED_FACTS s.13): one set in all four tables
    const live = c.liveShape ? { flat: c.flat, tiers: [tierOf(0n, c.flat)], stable: [tierOf(0n, c.flat)], exotic: c.flat } : {};
    const left = (bit: number, v: bigint): bigint => ((c.zeros >> bit) % 2 === 1 ? 0n : v);
    return {
      ...c,
      ...live,
      virtualToken: left(0, c.virtualToken),
      virtualQuote: left(1, c.virtualQuote),
      // a real token reserve at or below the virtual one most of the time (curveState refuses more)
      realToken: left(2, c.realTokenShare < 0n ? c.realToken : (c.virtualToken * c.realTokenShare) / 1_000n),
      realQuote: left(3, c.realQuote),
      contextSlot: s < 0n ? 0n : s > I63_MAX ? I63_MAX : s,
    };
  });

/** The contract's answer for a decodable curve case: the refusal, or the read's fields and fee sets. */
function expectCurve(c: CurveCase, cfg: RefConfig): string | { quoteReserve: bigint; tokenReserve: bigint; near: string[]; all: string[] } {
  if (!c.sol) {
    return 'quote-not-sol';
  }
  if (c.complete === 1 && [c.virtualToken, c.virtualQuote, c.realToken, c.realQuote].every((v) => v === 0n)) {
    return 'curve-complete'; // P157: before the fees
  }
  if (c.virtualQuote === 0n || c.virtualToken === 0n || c.realToken > c.virtualToken) {
    return 'malformed';
  }
  const fees = refCurve(cfg, { creatorFeeBps: c.creatorFeeBps, createdAtSlot: c.createdAtSlot === 0n ? null : c.createdAtSlot, creator: c.creatorNull ? null : 'set' }, { block0TaxBps: c.tax }, c.contextSlot);
  if (fees === 'fee-unexpected') {
    return 'fee-unexpected';
  }
  return { quoteReserve: c.realQuote, tokenReserve: c.realToken, near: setOf(fees.near), all: setOf(fees.all) };
}

interface SwapCase {
  readonly vault: bigint;
  readonly virtual: bigint;
  readonly protocolFees: bigint;
  readonly creatorFees: bigint;
  readonly base: bigint;
  readonly supply: bigint;
  readonly creatorFeeBps: number;
  readonly coinCreator: boolean;
  readonly mayhem: number;
  readonly disableFlags: number;
  readonly tiers: readonly Tier[];
}

const swapCase: fc.Arbitrary<SwapCase> = fc
  .record({
    vault: positive,
    virtualKind: fc.constantFrom('zero', 'zero', 'share', 'share', 'share', 'near', 'any', 'wide'),
    virtualShare: fc.bigInt({ min: -999n, max: 3_000n }),
    virtualNear: fc.bigInt({ min: -1_000n, max: 1_000n }),
    virtualAny: fc.bigInt({ min: -(1n << 64n), max: 1n << 64n }),
    virtualWide: fc.bigInt({ min: I128_MIN, max: I128_MAX }),
    waitingShare: mostly(fc.bigInt({ min: 0n, max: 999n }), fc.constantFrom(1_000n, 1_001n)),
    creatorSplit: fc.bigInt({ min: 0n, max: 100n }),
    base: mostly(positive, fc.constant(0n), 19),
    supply: fc.oneof(fc.bigInt({ min: 1n, max: 1n << 50n }), fc.bigInt({ min: 1n, max: U64_MAX }), fc.constant(1_000_000_000_000_000n)),
    creatorFeeBps: feeBps,
    coinCreator: fc.boolean(),
    mayhem: mostly(fc.constant(0), fc.constant(1), 4),
    disableFlags: mostly(fc.constant(0), fc.integer({ min: 0, max: 255 }), 19),
    tiers: tableArb(30),
  })
  .map((c) => {
    const virtual =
      c.virtualKind === 'zero'
        ? 0n
        : c.virtualKind === 'share'
          ? (c.vault * c.virtualShare) / 1_000n // -99.9% to +300% of the vault
          : c.virtualKind === 'near'
            ? -c.vault + c.virtualNear
            : c.virtualKind === 'any'
              ? c.virtualAny
              : c.virtualWide;
    const waiting = (c.vault * c.waitingShare) / 1_000n + (c.waitingShare > 1_000n ? 1n : 0n);
    const creatorFees = (waiting * c.creatorSplit) / 100n;
    const protocolFees = waiting - creatorFees;
    const u64Of = (v: bigint): bigint => (v > U64_MAX ? U64_MAX : v); // the account holds u64s
    return {
      vault: c.vault,
      virtual: virtual < I128_MIN ? I128_MIN : virtual > I128_MAX ? I128_MAX : virtual,
      protocolFees: u64Of(protocolFees),
      creatorFees: u64Of(creatorFees),
      base: c.base,
      supply: c.supply,
      creatorFeeBps: c.creatorFeeBps,
      coinCreator: c.coinCreator,
      mayhem: c.mayhem,
      disableFlags: c.disableFlags,
      tiers: c.tiers.slice(0, 64),
    };
  });

function swapAccounts(c: SwapCase): (Account | null)[] {
  const pool = POOL.want.pool;
  return [
    acct(
      PROGRAM.pumpswap,
      buildSwapPool(301, {
        index: 0,
        creator: POOL_AUTHORITY,
        baseMint: bytesOf(POOL.want.mint),
        quoteMint: bytesOf(WSOL),
        baseVault: bytesOf(POOL.learned.baseVault),
        quoteVault: bytesOf(POOL.learned.quoteVault),
        virtualQuoteReserves: c.virtual,
        protocolFees: c.protocolFees,
        creatorFees: c.creatorFees,
        creatorFeeBps: BigInt(c.creatorFeeBps),
        coinCreator: c.coinCreator ? bytesOf(keyOf(66)) : null,
        mayhem: c.mayhem,
      }),
    ),
    acct(PROGRAM.splToken, buildTokenAccount(165, { mint: bytesOf(POOL.want.mint), owner: bytesOf(pool), amount: c.base })),
    acct(PROGRAM.splToken, buildTokenAccount(165, { mint: bytesOf(WSOL), owner: bytesOf(pool), amount: c.vault })),
    acct(PROGRAM.splToken, buildMint(82, { supply: c.supply })),
    acct(PROGRAM.pumpFees, buildFeeConfig({ ...SWAP_FEE_CONFIG, tiers: c.tiers })),
    acct(PROGRAM.pumpswap, buildSwapGlobalConfig({ disableFlags: c.disableFlags })),
  ];
}

/** The contract's answer for a swap case (steps 8, 10 and 11 vary; the rest is valid). */
function expectSwap(c: SwapCase): string | { quoteReserve: bigint; effectiveQuote: bigint; tokenReserve: bigint; near: string[]; all: string[] } {
  if (c.disableFlags !== 0) {
    return 'venue-disabled';
  }
  const q = c.vault + c.virtual;
  const waiting = c.protocolFees + c.creatorFees;
  if (q < 1n || q > U64_MAX || c.vault < waiting || c.base === 0n) {
    return 'malformed';
  }
  const mc = (q * c.supply) / c.base;
  const cfg = config({ tiers: c.tiers.map(refTier) });
  const fees = refSwap(cfg, { creatorFeeBps: c.creatorFeeBps, coinCreator: c.coinCreator ? 'set' : null, mayhem: c.mayhem === 1 }, mc);
  if (fees === 'fee-unexpected') {
    return 'fee-unexpected';
  }
  const payable = c.vault - waiting;
  return { quoteReserve: q < payable ? q : payable, effectiveQuote: q, tokenReserve: c.base, near: setOf(fees.near), all: setOf(fees.all) };
}

const LEARNED = POOL.learned as PoolKeysLearned;

/** Counts an expected outcome: its refusal code, or 'read' / 'read-multi' (2 or more near sets). */
function tally(seen: Map<string, number>, want: string | { readonly near: readonly string[] }): void {
  const k = typeof want === 'string' ? want : want.near.length >= 2 ? 'read-multi' : 'read';
  seen.set(k, (seen.get(k) ?? 0) + 1);
}

/** The generators reached each outcome at least 10 times in the run (so the property is not all refusals). */
function reached(seen: Map<string, number>, outcomes: readonly string[]): void {
  for (const o of outcomes) {
    assert.ok((seen.get(o) ?? 0) >= 10, `the run reached '${o}' ${seen.get(o) ?? 0} times: ${show([...seen])}`);
  }
}

describe('poolReadOf on random field values: a refusal or a read that passes checkedRead (C46), as the contract says', () => {
  it('curves: reserves over the whole u64 range, any creator fee, tax and slot, random fee tables', () => {
    const seen = new Map<string, number>();
    fc.assert(
      fc.property(curveCase, (c) => {
        const accounts = [
          acct(
            PROGRAM.pump,
            buildCurve(206, {
              virtualToken: c.virtualToken,
              virtualQuote: c.virtualQuote,
              realToken: c.realToken,
              realQuote: c.realQuote,
              complete: c.complete,
              mayhem: c.mayhem,
              quoteMint: c.sol ? null : bytesOf(keyOf(2)),
              creatorFeeBps: BigInt(c.creatorFeeBps),
              createdAtSlot: c.createdAtSlot,
              ...(c.creatorNull ? { creator: null } : {}),
            }),
          ),
          acct(PROGRAM.pumpFees, buildFeeConfig({ flat: toParts(c.flat), tiers: c.tiers, stable: c.stable, exotic: toParts(c.exotic) })),
          acct(PROGRAM.pump, buildPumpGlobal({ block0TaxBps: BigInt(c.tax) })),
        ];
        const r = poolReadOf(CURVE.want, c.contextSlot as Slot, accounts, null);
        holds(r, CURVE.want);
        const cfg = config({ flat: refParts(c.flat), tiers: c.tiers.map(refTier), stable: c.stable.map(refTier), exotic: refParts(c.exotic) });
        const want = expectCurve(c, cfg);
        tally(seen, want);
        if (typeof want === 'string') {
          assert.equal(r, want);
        } else {
          assert.equal(typeof r, 'object', `expected a read, got ${String(r)}`);
          const p = r as PoolRead;
          assert.deepEqual(
            { quoteReserve: p.quoteReserve, tokenReserve: p.tokenReserve, near: setOf(p.fees.near), all: setOf(p.fees.all), effectiveQuote: p.effectiveQuote, slot: p.contextSlot, feeSlot: p.feeConfigSlot },
            { ...want, effectiveQuote: null, slot: c.contextSlot, feeSlot: c.contextSlot },
          );
          assert.deepEqual({ ...p.curve }, { virtualQuote: c.virtualQuote, virtualToken: c.virtualToken, realToken: c.realToken, complete: c.complete === 1 });
        }
      }),
    );
    reached(seen, ['read', 'read-multi', 'quote-not-sol', 'curve-complete', 'malformed', 'fee-unexpected']);
  });

  it('PumpSwap pools: Q over and under its bounds, waiting fees around the vault, any supply, base and fee table', () => {
    const seen = new Map<string, number>();
    fc.assert(
      fc.property(swapCase, fc.bigInt({ min: 0n, max: I63_MAX }), (c, slot) => {
        const r = poolReadOf(POOL.want, slot as Slot, swapAccounts(c), LEARNED);
        holds(r, POOL.want);
        const want = expectSwap(c);
        tally(seen, want);
        if (typeof want === 'string') {
          assert.equal(r, want);
        } else {
          assert.equal(typeof r, 'object', `expected a read, got ${String(r)}`);
          const p = r as PoolRead;
          assert.deepEqual(
            { quoteReserve: p.quoteReserve, effectiveQuote: p.effectiveQuote, tokenReserve: p.tokenReserve, near: setOf(p.fees.near), all: setOf(p.fees.all) },
            want,
          );
          assert.ok(p.quoteReserve <= (p.effectiveQuote ?? 0n), 'the payable quote never above Q');
          assert.equal(p.curve, null);
        }
      }),
    );
    reached(seen, ['read', 'read-multi', 'venue-disabled', 'malformed', 'fee-unexpected']);
  });
});

// ---------------------------------------------------------------- (2) never a throw

const OWNERS: readonly Address[] = [PROGRAM.pump, PROGRAM.pumpswap, PROGRAM.pumpFees, PROGRAM.splToken, PROGRAM.token2022, PROGRAM.system, keyOf(201)];
const LENGTHS = [0, 8, 82, 150, 151, 165, 166, 206, 207, 287, 301, 302, 949, 950, 1_096, 1_104, 1_105, 4_097, 4_098];
const randomData = fc.oneof(
  fc.uint8Array({ maxLength: 400 }),
  fc.constantFrom(...LENGTHS).chain((n) => fc.uint8Array({ minLength: n, maxLength: n })),
);
const randomAccount: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant(null),
  fc.record({ lamports: u64, owner: fc.constantFrom(...OWNERS), executable: fc.boolean(), rentEpoch: u64, space: fc.nat(), data: randomData }),
  fc.anything(),
);

/** A valid world's account with its data replaced by random bytes, or with one byte changed. */
function mutated(list: readonly (Account | null)[], i: number, at: number, v: number, cut: number | null): (Account | null)[] {
  const out = [...list];
  const a = out[i % out.length];
  if (a) {
    const d = a.data.slice(0, cut === null ? a.data.length : Math.min(cut, a.data.length));
    if (d.length > 0) {
      d[at % d.length] = v;
    }
    out[i % out.length] = acct(a.owner, d);
  }
  return out;
}

describe('poolReadOf never throws (random bytes, random account objects)', () => {
  it('random account lists of any length, for a curve and a PumpSwap target, with any learned value', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<ReadTarget>(CURVE.want, POOL.want, { ...CURVE.want, venue: 'raydium-cpmm' }),
        fc.array(randomAccount, { maxLength: 8 }),
        fc.oneof(fc.constant(null), fc.constant(LEARNED), fc.anything()),
        fc.oneof(fc.bigInt({ min: 0n, max: I63_MAX }), fc.anything()),
        (want, accounts, learned, slot) => {
          let r: unknown;
          assert.doesNotThrow(() => {
            r = poolReadOf(want, slot as Slot, accounts as (Account | null)[], learned as PoolKeysLearned | null);
          });
          holds(r, want);
        },
      ),
    );
  });

  it('a valid world with one byte changed, or one account cut short, gives a refusal or a read that passes checkedRead', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.nat(), fc.nat(), fc.integer({ min: 0, max: 255 }), fc.option(fc.nat({ max: 5_000 })), (curve, i, at, v, cut) => {
        const w = curve ? CURVE : POOL;
        const learned = curve ? null : LEARNED;
        const accounts = mutated(w.accounts, i, at, v, cut);
        let r: unknown;
        assert.doesNotThrow(() => {
          r = poolReadOf(w.want, 478_990_000n as Slot, accounts, learned);
        });
        holds(r, w.want);
      }),
    );
  });

  it('the six PumpSwap accounts each random (right owners, random bytes of layout lengths)', () => {
    const owners = [PROGRAM.pumpswap, PROGRAM.splToken, PROGRAM.splToken, PROGRAM.splToken, PROGRAM.pumpFees, PROGRAM.pumpswap];
    fc.assert(
      fc.property(fc.array(randomData, { minLength: 6, maxLength: 6 }), fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }), (datas, keep) => {
        const accounts = owners.map((o, i) => (keep[i] === true ? (POOL.accounts[i] ?? null) : acct(o, datas[i] ?? new Uint8Array(0))));
        let r: unknown;
        assert.doesNotThrow(() => {
          r = poolReadOf(POOL.want, 1n as Slot, accounts, LEARNED);
        });
        holds(r, POOL.want);
      }),
    );
  });
});

// ---------------------------------------------------------------- (3) the fee rules

describe('the fee rules on random tables: near inside all, totals at most 4,999, at most 128 sets, as the contract says', () => {
  const asCandidates = (a: FeeCandidates | 'fee-unexpected', seen: Map<string, number>): { near: string[]; all: string[] } | 'fee-unexpected' => {
    if (a === 'fee-unexpected') {
      seen.set(a, (seen.get(a) ?? 0) + 1);
      return a;
    }
    assertCandidateShape(a, 'the answer');
    const k = a.near.length < a.all.length ? 'near-smaller' : 'near-all';
    seen.set(k, (seen.get(k) ?? 0) + 1);
    return { near: setOf(a.near), all: setOf(a.all) };
  };

  it('curveFeeCandidates', () => {
    const seen = new Map<string, number>();
    fc.assert(
      fc.property(
        partsArb,
        tableArb(40),
        tableArb(40),
        partsArb,
        smallBps,
        fc.option(fc.bigInt({ min: 0n, max: 1_000n })),
        fc.oneof(fc.constantFrom(0, 100, 500), smallBps),
        fc.bigInt({ min: 0n, max: 1_000n }),
        fc.boolean(),
        (flat, tiers, stable, exotic, creatorFeeBps, createdAtSlot, tax, contextSlot, creatorNull) => {
          const cfg = config({ flat: refParts(flat), tiers: tiers.map(refTier), stable: stable.map(refTier), exotic: refParts(exotic) });
          const creator = creatorNull ? null : CURVE_CREATOR;
          const got = asCandidates(curveFeeCandidates(cfg, { creatorFeeBps: creatorFeeBps as Bps, createdAtSlot: createdAtSlot as Slot | null, creator }, { block0TaxBps: tax as Bps }, contextSlot as Slot), seen);
          const ref = refCurve(cfg, { creatorFeeBps, createdAtSlot, creator: creatorNull ? null : 'set' }, { block0TaxBps: tax }, contextSlot);
          assert.deepEqual(got, ref === 'fee-unexpected' ? ref : { near: setOf(ref.near), all: setOf(ref.all) });
        },
      ),
    );
    reached(seen, ['fee-unexpected']);
  });

  it('curveFeeCandidates on lp-free tables of small parts (mostly not fee-unexpected)', () => {
    const lpFree = fc.tuple(fc.constant(0), fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 100 }));
    const lpFreeTable = fc.array(fc.tuple(threshold, lpFree).map(([t, p]): Tier => [t, 0n, BigInt(p[1]), BigInt(p[2])]), { maxLength: 40 });
    const seen = new Map<string, number>();
    fc.assert(
      fc.property(lpFree, lpFreeTable, lpFreeTable, lpFree, fc.integer({ min: 0, max: 300 }), fc.option(fc.bigInt({ min: 0n, max: 10n })), fc.constantFrom(0, 100, 500), fc.bigInt({ min: 0n, max: 10n }), fc.boolean(), (flat, tiers, stable, exotic, creatorFeeBps, createdAtSlot, tax, contextSlot, creatorNull) => {
        const cfg = config({ flat: refParts(flat), tiers: tiers.map(refTier), stable: stable.map(refTier), exotic: refParts(exotic) });
        const creator = creatorNull ? null : CURVE_CREATOR;
        const got = asCandidates(curveFeeCandidates(cfg, { creatorFeeBps: creatorFeeBps as Bps, createdAtSlot: createdAtSlot as Slot | null, creator }, { block0TaxBps: tax as Bps }, contextSlot as Slot), seen);
        const ref = refCurve(cfg, { creatorFeeBps, createdAtSlot, creator: creatorNull ? null : 'set' }, { block0TaxBps: tax }, contextSlot);
        assert.deepEqual(got, ref === 'fee-unexpected' ? ref : { near: setOf(ref.near), all: setOf(ref.all) });
      }),
    );
    reached(seen, ['near-all']);
  });

  it('swapFeeCandidates, the market cap anywhere (near a threshold half the time)', () => {
    const seen = new Map<string, number>();
    fc.assert(
      fc.property(
        tableArb(64),
        smallBps,
        fc.boolean(),
        fc.boolean(),
        fc.nat(),
        fc.bigInt({ min: -400n, max: 400n }),
        fc.oneof(fc.bigInt({ min: 0n, max: 1n << 60n }), fc.bigInt({ min: 0n, max: 1n << 80n })),
        fc.boolean(),
        (tiers, creatorFeeBps, coinCreator, mayhem, pick, offset, anyMc, nearThreshold) => {
          const cfg = config({ tiers: tiers.map(refTier) });
          const t = tiers.length > 0 ? (tiers[pick % tiers.length]?.[0] ?? 0n) : 0n;
          const shifted = (t * (10_000n + offset)) / 10_000n;
          const mc = nearThreshold ? (shifted < 0n ? 0n : shifted) : anyMc;
          const pool = { creatorFeeBps: creatorFeeBps as Bps, coinCreator: coinCreator ? keyOf(66) : null, mayhem };
          const got = asCandidates(swapFeeCandidates(cfg, pool, mc), seen);
          const ref = refSwap(cfg, { creatorFeeBps, coinCreator: coinCreator ? 'set' : null, mayhem }, mc);
          assert.deepEqual(got, ref === 'fee-unexpected' ? ref : { near: setOf(ref.near), all: setOf(ref.all) });
        },
      ),
    );
    reached(seen, ['near-smaller', 'near-all', 'fee-unexpected']);
  });
});
