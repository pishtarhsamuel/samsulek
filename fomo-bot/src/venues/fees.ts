// The fee rules of a pool read (PHASE3_DESIGN s.16.1 and s.16.3). Pure. A read carries candidate fee sets, the
// chain's own set always among them; the fill prices every candidate and takes the worst (s.16.1: exact-in is not
// monotone in a part, so only a list that holds the chain's set gives a proof).
// - A curve: every set of the curve FeeConfig's four tables (which one the chain picks is not needed), a variant with
//   the curve's own creator fee, and a twin with Global's block 0 tax while the read is at or before the curve's
//   creation slot (the fill may land in that slot or after it: both are candidates). near = all.
// - A PumpSwap canonical pool: the fee_tiers table only (WSOL pools; the stable and exotic tables are never used,
//   C75); near = the tiers whose market-cap range meets +-3% of the read's market cap; all = the whole table (a trade
//   that moves the pool more than 1% is priced on it, s.16.1 step 1); variants for a pool creator fee and a null
//   coin creator. A mayhem pool's supply rule is unverified: near = all.
// Anything outside these rules is 'fee-unexpected', and so is any set above maxReadFeeBps or a list above
// maxCandidates: every read the reader returns passes checkedRead (C46).
import type { Address, Slot } from '../core/solana.ts';
import { ceilDiv, type Bps } from '../core/units.ts';
import type { FeeConfigAccount } from './fee-config.ts';
import type { FeeParts, FeeTier } from './math.ts';

export const FEE_RULES = Object.freeze({
  /** Tiers whose market-cap range meets +-3% of the read's market cap are all in `near`. */
  bandBps: 300,
  /** A PumpSwap trade that, with our overlay, moves more than 1% of the effective quote reserve is priced on `all`. */
  bigTradeBps: 100,
  /** The highest total a candidate set may carry: doubled for the 2x shadow, a part never reaches 10,000. */
  maxReadFeeBps: 4_999,
  /** The most sets a candidate list may hold. */
  maxCandidates: 128,
});

/** A read's candidate fee sets (s.16.1): the chain's own set is always among them; near is inside all. */
export interface FeeCandidates {
  readonly near: readonly FeeParts[];
  /** The whole table: a PumpSwap trade that moves the quote reserve by more than 1% is priced on it. */
  readonly all: readonly FeeParts[];
}

const BPS_ONE = 10_000n;

/** The market caps within FEE_RULES.bandBps of `marketCap`: lo rounded down, hi rounded up (the band only widens). */
export function feeBand(marketCap: bigint): { readonly lo: bigint; readonly hi: bigint } {
  if (typeof marketCap !== 'bigint' || marketCap < 0n) {
    throw new TypeError('a market cap is a bigint of 0 or more');
  }
  const band = BigInt(FEE_RULES.bandBps);
  return Object.freeze({ lo: (marketCap * (BPS_ONE - band)) / BPS_ONE, hi: ceilDiv(marketCap * (BPS_ONE + band), BPS_ONE) });
}

const partsOf = (f: FeeParts): FeeParts => Object.freeze({ lpBps: f.lpBps, protocolBps: f.protocolBps, creatorBps: f.creatorBps });
const withCreator = (f: FeeParts, creatorBps: number): FeeParts => Object.freeze({ lpBps: f.lpBps, protocolBps: f.protocolBps, creatorBps: creatorBps as Bps });
const totalOf = (f: FeeParts): number => f.lpBps + f.protocolBps + f.creatorBps;
const keyOf = (f: FeeParts): string => `${f.lpBps}/${f.protocolBps}/${f.creatorBps}`;

/** The sets without repeats (the first kept), frozen. */
function distinct(sets: readonly FeeParts[]): readonly FeeParts[] {
  const seen = new Set<string>();
  const out: FeeParts[] = [];
  for (const f of sets) {
    const k = keyOf(f);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(f);
    }
  }
  return Object.freeze(out);
}

/** Every set at most maxReadFeeBps, and at most maxCandidates sets: what checkedRead takes (C46). */
const withinBounds = (list: readonly FeeParts[]): boolean => list.length <= FEE_RULES.maxCandidates && list.every((f) => totalOf(f) <= FEE_RULES.maxReadFeeBps);

/**
 * A curve's candidates (s.16.3): every set of the four tables; with a curve creator fee, each also with it as the
 * creator part; with a null curve creator (the zero key), each also with creator 0 (review R2 part 3, risk 3: the
 * curve's rule for it is UNVERIFIED, and an extra candidate never makes the worst cheaper); while the read's slot is
 * at or before the curve's creation slot, each of those also with the block 0 tax added to the protocol part. Any lp
 * part: 'fee-unexpected' (a curve's lp rounding is unverified).
 */
export function curveFeeCandidates(
  config: FeeConfigAccount,
  curve: { readonly creatorFeeBps: Bps; readonly createdAtSlot: Slot | null; readonly creator: Address | null },
  pumpGlobal: { readonly block0TaxBps: Bps },
  contextSlot: Slot,
): FeeCandidates | 'fee-unexpected' {
  const base: FeeParts[] = [config.flat, ...config.tiers, ...config.stableTiers, config.exotic].map(partsOf);
  if (base.some((f) => f.lpBps !== 0)) {
    return 'fee-unexpected';
  }
  const { creatorFeeBps, createdAtSlot, creator } = curve; // each read once
  const sets = base.flatMap((f) => [f, ...(creatorFeeBps === 0 ? [] : [withCreator(f, creatorFeeBps)]), ...(creator === null ? [withCreator(f, 0)] : [])]);
  const tax = pumpGlobal.block0TaxBps;
  const taxed = createdAtSlot !== null && contextSlot <= createdAtSlot && tax !== 0;
  const list = distinct(taxed ? sets.flatMap((f) => [f, Object.freeze({ ...f, protocolBps: (f.protocolBps + tax) as Bps })]) : sets);
  return withinBounds(list) ? Object.freeze({ near: list, all: list }) : 'fee-unexpected';
}

/**
 * The table as `selectFeeTier` takes it: at least one tier, from 0, strictly increasing. A tier total of 100% or more
 * is refused by the 4,999 rule on `all`, which holds every tier's own set (so it is not checked twice here).
 */
function tableOk(tiers: readonly FeeTier[]): boolean {
  let previous = -1n;
  for (const t of tiers) {
    if (t.thresholdLamports <= previous) {
      return false;
    }
    previous = t.thresholdLamports;
  }
  return tiers[0]?.thresholdLamports === 0n; // an empty table has no first tier: refused too
}

/**
 * A canonical PumpSwap pool's candidates (s.16.3): near = the fee_tiers whose range [threshold, next threshold) meets
 * feeBand(marketCap), all = every tier (a mayhem pool: near = all); each set also with the pool's creator fee as the
 * creator part when it has one, and with creator 0 when the coin creator is null.
 */
export function swapFeeCandidates(
  config: FeeConfigAccount,
  pool: { readonly creatorFeeBps: Bps; readonly coinCreator: Address | null; readonly mayhem: boolean },
  marketCap: bigint,
): FeeCandidates | 'fee-unexpected' {
  const tiers = config.tiers;
  if (!tableOk(tiers)) {
    return 'fee-unexpected';
  }
  const { lo, hi } = feeBand(marketCap);
  const { creatorFeeBps, coinCreator, mayhem } = pool; // each read once
  const variants = (t: FeeTier): FeeParts[] => {
    const f = partsOf(t);
    const out = [f];
    if (creatorFeeBps !== 0) {
      out.push(withCreator(f, creatorFeeBps));
    }
    if (coinCreator === null) {
      out.push(withCreator(f, 0));
    }
    return out;
  };
  const nearTiers = mayhem
    ? tiers
    : tiers.filter((t, i) => {
        const next = tiers[i + 1];
        return t.thresholdLamports <= hi && (next === undefined || next.thresholdLamports > lo);
      });
  const all = distinct(tiers.flatMap(variants));
  // near's sets are some of all's, so all's bounds hold for it
  return withinBounds(all) ? Object.freeze({ near: distinct(nearTiers.flatMap(variants)), all }) : 'fee-unexpected';
}
