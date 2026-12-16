// Fixtures for step 3e-4's tests (PHASE3_DESIGN s.18.7 "The gap, and the least change (3e-4)", s.18.13's 3e-4 row,
// s.18.17 item 1): EntryCost doubles for the entry step. Written from the design text before the 3e-4 code exists
// (D14). No address of any person: the reads that use these are built from synthetic keys or fake ids.
import type { EntryCost } from '../../../src/app/entry-step.ts';
import { DEFAULT_TUNABLES, type Tunables } from '../../../src/config/tunables.ts';
import { lamports, type Lamports } from '../../../src/core/units.ts';
import { exactQuote, type PoolRead } from '../../../src/execution/paper-model.ts';
import { costAt } from '../../../src/safety/cost.ts';

/**
 * data-plane's entryCostOf with one change, the kept rent at 0 (the vet's kept-rent seam, 3e-3's R1): costAt with the
 * tunables in force, the paper pricer (paper-model's exactQuote) and kept rent 0; ok: its costBps, else null. In
 * production COST_RULES keeps the kept rent null (C93), so entryCostOf answers null for every input and no entry can
 * pass; this double is what lets a test reach both sides of the rule.
 */
export function keptRentZeroCost(tunables: () => Tunables = () => DEFAULT_TUNABLES): EntryCost {
  return Object.freeze({
    costBpsAt: (read: PoolRead, inAmount: Lamports, tokenAccountRent: Lamports): number | null => {
      const t = tunables();
      const c = costAt(read, inAmount, {
        pFailBps: t.paper.pFailBps,
        costRuleBps: t.risk.costRuleBps,
        tokenAccountRent,
        pricer: { exactQuote },
        keptRentLamports: lamports(0n),
      });
      return c.ok ? c.costBps : null;
    },
  });
}

export const KEPT_RENT_ZERO_COST: EntryCost = keptRentZeroCost();

/** One call of a recording EntryCost: the arguments as passed, and how many there were. */
export interface CostCall {
  readonly read: PoolRead;
  readonly inAmount: Lamports;
  readonly rent: Lamports;
  readonly args: number;
}

/** An EntryCost that records every call and answers `answer(...)` (anything at all, or a throw). */
export function recordingCost(answer: (read: PoolRead, inAmount: Lamports, rent: Lamports) => unknown): { readonly cost: EntryCost; readonly calls: CostCall[] } {
  const calls: CostCall[] = [];
  const cost = {
    costBpsAt(...args: unknown[]): number | null {
      const [read, inAmount, rent] = args as [PoolRead, Lamports, Lamports];
      calls.push(Object.freeze({ read, inAmount, rent, args: args.length }));
      return answer(read, inAmount, rent) as number | null;
    },
  };
  return { cost, calls };
}
