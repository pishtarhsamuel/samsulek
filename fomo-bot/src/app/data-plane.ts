// The data plane's safety wiring (PHASE3_DESIGN s.18.1, s.18.8, s.18.9; 3e-3 creates this file, 3h adds the rest).
// RESTRICTED (A4): app/engine.ts and cli/ only. createSafety fixes NEVER_SEEN, NOT_BUILT and the paper pricer here:
// none is handed in, so no caller can wire a pass probe or a first-seen source into production (P57, C98).
import { createHash } from 'node:crypto';
import type { ReadClient } from '../chain/client.ts';
import { HARD_CAPS } from '../config/caps.ts';
import type { Tunables } from '../config/tunables.ts';
import type { MonoClock, WallClock } from '../core/clock.ts';
import { base58Exact } from '../core/encode.ts';
import type { Tagger } from '../core/tags.ts';
import { lamports, type Lamports } from '../core/units.ts';
import { exactQuote, type PoolRead } from '../execution/paper-model.ts';
import { attemptCost, reserveCapsInEffect, type ReserveCaps } from '../risk/reserve.ts';
import { CACHE_RULES, createSafetyService, createVerdictCache, type SafetyService } from '../safety/cache.ts';
import { COST_RULES, costAt, type Pricer } from '../safety/cost.ts';
import { DEPLOY_RULES, DEPLOY_SLOTS, createDeployWatch, type DeployNotes } from '../safety/deploy.ts';
import { HOLDER_RULES } from '../safety/holders.ts';
import { MINT_RULES } from '../safety/mint.ts';
import { EXTENSION_POLICY, PUMP_SUPPLY } from '../safety/policy.ts';
import { NOT_BUILT, VET_CHECKS, passed, type FirstSeen, type KeptRentSource, type RuleSource, type VenueNotes, type VetVerdict } from '../safety/vet.ts';
import { FEE_RULES } from '../venues/fees.ts';
import { METAPLEX_RULES } from '../venues/metaplex.ts';
import { PROGRAM_DATA_RULES } from '../venues/program-data.ts';
import type { AccountRent, SafetyVerdict } from './entry-step.ts';

export interface SafetyWiring {
  readonly client: Pick<ReadClient, 'accounts' | 'programAccounts'>;
  readonly mono: MonoClock;
  readonly wall: WallClock;
  readonly rent: AccountRent;
  readonly tagger: Tagger;
  tunables(): Tunables;
  readonly notes: VenueNotes & DeployNotes;
}

/** 3e has no first-seen source (3g wires the stream's): every coin is unseen, so every vet rejects 'too-young'. */
export const NEVER_SEEN: FirstSeen = Object.freeze({ firstSeenMono: (): null => null });

/** The paper model's pricing, the one the fill and T1's quote use (P50, C98). */
const PAPER_PRICER: Pricer = Object.freeze({ exactQuote });

/** The kept rent exactly as COST_RULES has it (C93: null until U36's value is decided, so every cost check fails). */
const COST_KEPT_RENT: KeptRentSource = Object.freeze({ keptRentFor: (venue: 'pump-curve' | 'pumpswap') => COST_RULES.keptRentLamports[venue] });

/** Canonical JSON: keys sorted, bigints as their digits, arrays in order. */
function canonical(v: unknown): string {
  if (typeof v === 'bigint') {
    return v.toString();
  }
  if (Array.isArray(v)) {
    return `[${v.map(canonical).join(',')}]`;
  }
  if (typeof v === 'object' && v !== null) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** The rules' version (s.18.9): "r1-" and the first 16 hex characters of sha256 over the listed rules and tunables. */
export function ruleVersionOf(t: Tunables): string {
  const input = {
    HOLDER_RULES,
    MINT_RULES,
    EXTENSION_POLICY,
    PUMP_SUPPLY,
    METAPLEX_RULES,
    PROGRAM_DATA_RULES,
    DEPLOY_SLOTS,
    DEPLOY_RULES,
    COST_RULES,
    CACHE_RULES,
    VET_CHECKS,
    FEE_RULES,
    tunables: {
      safety: t.safety,
      risk: { tokenAgeMs: t.risk.tokenAgeMs, curveProgressBps: t.risk.curveProgressBps, costRuleBps: t.risk.costRuleBps },
      paper: { pFailBps: t.paper.pFailBps },
    },
  };
  return `r1-${createHash('sha256').update(canonical(input)).digest('hex').slice(0, 16)}`;
}

/** The safety service as production runs it (s.18.9): NEVER_SEEN, NOT_BUILT and the paper pricer fixed here. */
export function createSafety(w: SafetyWiring): SafetyService {
  const { client, mono, wall, rent, tagger, notes } = w; // each read once
  const tunables = w.tunables.bind(w);
  const cache = createVerdictCache();
  const deploy = createDeployWatch({
    client,
    mono,
    notes,
    voidVenues: (venues) => {
      for (const v of venues) {
        cache.voidVenue(v);
      }
    },
  });
  const rules: RuleSource = Object.freeze({
    snapshot: () => {
      const t = tunables();
      return Object.freeze({ version: ruleVersionOf(t), tunables: t });
    },
  });
  return createSafetyService({ client, deploy, firstSeen: NEVER_SEEN, mono, wall, rent, tagger, notes, probe: NOT_BUILT, pricer: PAPER_PRICER, keptRent: COST_KEPT_RENT }, rules, cache);
}

const WSOL = 'So11111111111111111111111111111111111111112';
const isAddress = (v: unknown): v is string => typeof v === 'string' && base58Exact(v, 32) !== null;

/**
 * Step 8's SafetyVerdict from a fresh pass (s.18.8), or null unless all seven conditions hold, each field read once.
 * Never throws.
 */
export function entryVerdictOf(v: VetVerdict, nowMs: number, ruleVersion: string, reserve: ReserveCaps): SafetyVerdict | null {
  try {
    const { verdict, reason, busy, checks, checkedAt, expiresAt, ruleVersion: version, venue, mint, pool, poolMinTrade, tokenAccountBytes, tokenProgram, creatorKey, probe } = v;
    if (verdict !== 'pass' || reason !== null || busy !== null || !passed(checks)) {
      return null;
    }
    if (typeof checkedAt !== 'number' || typeof expiresAt !== 'number' || typeof nowMs !== 'number' || !(checkedAt <= nowMs && nowMs < expiresAt) || !(expiresAt - checkedAt <= CACHE_RULES.passMs)) {
      return null;
    }
    if (typeof ruleVersion !== 'string' || version !== ruleVersion) {
      return null;
    }
    if ((venue !== 'pump-curve' && venue !== 'pumpswap') || !isAddress(mint) || !isAddress(pool)) {
      return null;
    }
    if (typeof poolMinTrade !== 'bigint' || poolMinTrade < HARD_CAPS.minTradeFloorLamports || poolMinTrade > HARD_CAPS.positionLamports) {
      return null;
    }
    if (!((tokenAccountBytes === 165 && tokenProgram === 'spl') || (tokenAccountBytes === 170 && tokenProgram === 'token-2022'))) {
      return null;
    }
    if (typeof creatorKey !== 'string' || creatorKey.length === 0) {
      return null;
    }
    const { outcome } = probe; // read once
    if (outcome !== 'pass') {
      return null;
    }
    return Object.freeze({
      pool: Object.freeze({ id: pool, venue, quoteMint: WSOL }),
      poolMinTrade,
      newPositionP95ExitCost: exitBudgetOf(reserve),
      wsolHelper: true,
      tokenAccountBytes,
    });
  } catch {
    return null;
  }
}

/**
 * s.18.8's newPositionP95ExitCost: risk/reserve.ts's per-position exit budget at the reserve caps in effect (3,380,000
 * at today's caps: 27 x 125,000 + 5,000), a value the reserve HOLDS for the new position. C2 (review L) keeps the
 * function's name inside risk/, so its formula is taken here from the parts risk/reserve.ts exports (attemptCost,
 * reserveCapsInEffect); a test pins it equal to positionExitBudget over random caps (P61, flagged for review R3).
 */
function exitBudgetOf(configured: ReserveCaps): Lamports {
  const caps = reserveCapsInEffect(configured);
  const attempt = attemptCost({ signatures: caps.exitSignatures, cuPrice: caps.exitCuPriceMax, cuLimit: caps.cuLimitMax, tip: lamports(0n) }, caps.baseFeePerSignature);
  return lamports(BigInt(caps.retryWindows) * BigInt(caps.attemptsPerWindow) * attempt + caps.landedTipMax);
}

/** 3e-4's figure for the entry step (s.18.7): the cost of a buy of `inAmount` on `read`, or null. */
export interface EntryCost {
  costBpsAt(read: PoolRead, inAmount: Lamports, tokenAccountRent: Lamports): number | null;
}

/**
 * The cost rule at the entry step's own size and read (s.18.7, 3e-4): costAt with the tunables in force (read on each
 * call), the paper pricer and COST_RULES' kept rent (null today, so every figure is null: C93). ok: its costBps (risk
 * compares it with the rule); not ok: null. Never throws.
 */
export function entryCostOf(tunables: () => Tunables): EntryCost {
  return Object.freeze({
    costBpsAt: (read: PoolRead, inAmount: Lamports, tokenAccountRent: Lamports): number | null => {
      try {
        const t = tunables();
        const venue: unknown = read.venue;
        if (venue !== 'pump-curve' && venue !== 'pumpswap') {
          return null;
        }
        const c = costAt(read, inAmount, {
          pFailBps: t.paper.pFailBps,
          costRuleBps: t.risk.costRuleBps,
          tokenAccountRent,
          pricer: PAPER_PRICER,
          keptRentLamports: COST_RULES.keptRentLamports[venue],
        });
        return c.ok ? c.costBps : null;
      } catch {
        return null;
      }
    },
  });
}
