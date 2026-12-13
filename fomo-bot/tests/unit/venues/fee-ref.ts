// A test-only statement of the 3c-3 fee candidate rules (PHASE3_DESIGN s.16.3; the 3c-3 contract's "venues/fees.ts"),
// written from the contract's text by the test-engineer before the code, without reading it, and importing nothing
// from src/ but types. Sets are compared as text keys "lp/protocol/creator", order-free (the order is not part of the
// contract). Used by tests/unit/venues/fees.test.ts and tests/property/ingest/pools.property.test.ts.
import assert from 'node:assert/strict';
import type { FeeParts, FeeTier } from '../../../src/venues/math.ts';
import type { Bps, Lamports } from '../../../src/core/units.ts';

/** FEE_RULES as the contract states them (a test pins the code's object to these). */
export const RULES = Object.freeze({ bandBps: 300, bigTradeBps: 100, maxReadFeeBps: 4_999, maxCandidates: 128 });

export interface RefConfig {
  readonly flat: FeeParts;
  readonly tiers: readonly FeeTier[];
  readonly stableTiers: readonly FeeTier[];
  readonly exotic: FeeParts;
}

export const parts = (lp: number, protocol: number, creator: number): FeeParts =>
  Object.freeze({ lpBps: lp as Bps, protocolBps: protocol as Bps, creatorBps: creator as Bps });
export const tier = (threshold: bigint, lp: number, protocol: number, creator: number): FeeTier =>
  Object.freeze({ thresholdLamports: threshold as Lamports, lpBps: lp as Bps, protocolBps: protocol as Bps, creatorBps: creator as Bps });

/** A config whose four tables are given (thresholds as written: the curve rules ignore them). */
export function config(o: { flat?: FeeParts; tiers?: readonly FeeTier[]; stable?: readonly FeeTier[]; exotic?: FeeParts }): RefConfig {
  return Object.freeze({
    flat: o.flat ?? parts(0, 95, 30),
    tiers: Object.freeze([...(o.tiers ?? [tier(0n, 0, 95, 30)])]),
    stableTiers: Object.freeze([...(o.stable ?? [tier(0n, 0, 95, 30)])]),
    exotic: o.exotic ?? parts(0, 95, 30),
  });
}

/** The live curve FeeConfig's shape (VERIFIED_FACTS s.13): every table one set, 0/95/30. */
export const LIVE_CURVE = config({});

export const keyOfSet = (f: FeeParts): string => `${f.lpBps}/${f.protocolBps}/${f.creatorBps}`;
/** A list as its sorted keys (duplicates kept, so a test can see them). */
export const keysOf = (list: readonly FeeParts[]): string[] => list.map(keyOfSet).sort();
/** Distinct sets of a list, as sorted keys. */
export const setOf = (list: readonly FeeParts[]): string[] => [...new Set(list.map(keyOfSet))].sort();
export const total = (f: FeeParts): number => f.lpBps + f.protocolBps + f.creatorBps;

const withCreator = (f: FeeParts, creator: number): FeeParts => parts(f.lpBps, f.protocolBps, creator);
const withTax = (f: FeeParts, tax: number): FeeParts => parts(f.lpBps, f.protocolBps + tax, f.creatorBps);
const onlyParts = (f: FeeParts): FeeParts => parts(f.lpBps, f.protocolBps, f.creatorBps);

function distinct(list: readonly FeeParts[]): FeeParts[] {
  const seen = new Map<string, FeeParts>();
  for (const f of list) {
    if (!seen.has(keyOfSet(f))) {
      seen.set(keyOfSet(f), onlyParts(f));
    }
  }
  return [...seen.values()];
}

export interface RefCandidates {
  readonly near: readonly FeeParts[];
  readonly all: readonly FeeParts[];
}

/** The 4,999 and 128 rules, on both lists. */
function limited(c: RefCandidates): RefCandidates | 'fee-unexpected' {
  for (const list of [c.near, c.all]) {
    if (list.length > RULES.maxCandidates || list.some((f) => total(f) > RULES.maxReadFeeBps)) {
      return 'fee-unexpected';
    }
  }
  return c;
}

/** lo = floor(mc x 9,700 / 10,000), hi = ceil(mc x 10,300 / 10,000). */
export function refBand(mc: bigint): { readonly lo: bigint; readonly hi: bigint } {
  return { lo: (mc * 9_700n) / 10_000n, hi: (mc * 10_300n + 9_999n) / 10_000n };
}

/** curveFeeCandidates by the contract's steps 1 to 5. */
export function refCurve(
  cfg: RefConfig,
  curve: { readonly creatorFeeBps: number; readonly createdAtSlot: bigint | null; readonly creator: string | null },
  global: { readonly block0TaxBps: number },
  contextSlot: bigint,
): RefCandidates | 'fee-unexpected' {
  const base = distinct([cfg.flat, ...cfg.tiers, ...cfg.stableTiers, cfg.exotic]);
  if (base.some((f) => f.lpBps !== 0)) {
    return 'fee-unexpected';
  }
  let sets = base;
  if (curve.creatorFeeBps !== 0) {
    sets = distinct([...base, ...base.map((f) => withCreator(f, curve.creatorFeeBps))]);
  }
  if (curve.creator === null) {
    // review R2 part 3, risk 3: a null curve creator also gets creator 0 (as a PumpSwap pool's null coin creator does)
    sets = distinct([...sets, ...base.map((f) => withCreator(f, 0))]);
  }
  if (curve.createdAtSlot !== null && contextSlot <= curve.createdAtSlot && global.block0TaxBps !== 0) {
    sets = distinct([...sets, ...sets.map((f) => withTax(f, global.block0TaxBps))]);
  }
  return limited({ near: sets, all: sets });
}

/** The indexes of the tiers that are NEAR a market cap (no table checks here). */
export function refNearTiers(thresholds: readonly bigint[], mc: bigint): number[] {
  const { lo, hi } = refBand(mc);
  const out: number[] = [];
  thresholds.forEach((t, i) => {
    const next = thresholds[i + 1];
    if (t <= hi && (next === undefined || next > lo)) {
      out.push(i);
    }
  });
  return out;
}

/** swapFeeCandidates by the contract's steps 1 to 4. */
export function refSwap(
  cfg: RefConfig,
  pool: { readonly creatorFeeBps: number; readonly coinCreator: string | null; readonly mayhem: boolean },
  mc: bigint,
): RefCandidates | 'fee-unexpected' {
  const tiers = cfg.tiers;
  const first = tiers[0];
  if (first === undefined || first.thresholdLamports !== 0n) {
    return 'fee-unexpected';
  }
  for (let i = 0; i < tiers.length; i += 1) {
    const t = tiers[i];
    assert.ok(t !== undefined);
    const before = tiers[i - 1];
    if ((before !== undefined && t.thresholdLamports <= before.thresholdLamports) || total(t) >= 10_000) {
      return 'fee-unexpected';
    }
  }
  const variants = (f: FeeParts): FeeParts[] => [
    onlyParts(f),
    ...(pool.creatorFeeBps !== 0 ? [withCreator(f, pool.creatorFeeBps)] : []),
    ...(pool.coinCreator === null ? [withCreator(f, 0)] : []),
  ];
  const near = pool.mayhem ? tiers.map((_t, i) => i) : refNearTiers(tiers.map((t) => t.thresholdLamports), mc);
  return limited({
    near: distinct(near.flatMap((i) => variants(tiers[i] as FeeTier))),
    all: distinct(tiers.flatMap(variants)),
  });
}

/**
 * Every rule the contract puts on any answer: lists frozen, sets frozen, no duplicate set, near inside all, each
 * total at most 4,999, each list 1 to 128 sets. Fails the test with `what` otherwise.
 */
export function assertCandidateShape(c: { readonly near: readonly FeeParts[]; readonly all: readonly FeeParts[] }, what: string): void {
  for (const [name, list] of [
    ['near', c.near],
    ['all', c.all],
  ] as const) {
    assert.ok(Array.isArray(list), `${what}: ${name} is an array`);
    assert.ok(Object.isFrozen(list), `${what}: ${name} is frozen`);
    assert.ok(list.length >= 1 && list.length <= RULES.maxCandidates, `${what}: ${name} holds 1 to 128 sets, got ${list.length}`);
    for (const f of list) {
      assert.ok(Object.isFrozen(f), `${what}: every set in ${name} is frozen`);
      assert.ok(total(f) <= RULES.maxReadFeeBps, `${what}: a set in ${name} totals ${total(f)} bps`);
    }
    assert.equal(new Set(list.map(keyOfSet)).size, list.length, `${what}: no duplicate set in ${name}: ${keysOf(list).join(', ')}`);
  }
  const all = new Set(c.all.map(keyOfSet));
  for (const f of c.near) {
    assert.ok(all.has(keyOfSet(f)), `${what}: near set ${keyOfSet(f)} is in all`);
  }
}
