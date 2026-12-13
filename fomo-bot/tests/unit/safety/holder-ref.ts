// An independent reference for safety/holders.ts and policy.ts's holderChecks (PHASE3_DESIGN s.17.3's table, s.17.4
// steps 3 to 9 and holderChecks), written by the test-engineer from the contract alone, before reading the code (D14).
// Plain strings and bigints only, nothing imported from src/: it states what the outcome must be for a well-formed
// input (step 1 holds and no answer failed), so the tests can compare holdersOf and holderChecks with it exactly.
// - step 3: the running count of accounts over the answers, above 20,000: holders-too-many at that answer;
// - step 5: a pubkey seen twice: holders-sum-mismatch, over null; step 6: the sum differs from supply: over = sum > supply;
// - step 7: every share of the TOTAL supply, by OWNER; top 10 and the largest rounded UP, the excluded share DOWN;
//   the creator summed over every account it owns, excluded or not; owners sorted by sum, ties by base58 text;
// - step 9: the holder list, every non-excluded account with a positive amount, by amount, ties by account text,
//   each with its owner's rank (its 1-based place in step 7's owner order).
// Text order is the strings' code-unit order (`<`), never localeCompare: base58 is ASCII, and the contract asks for a
// deterministic order, which a locale-dependent compare is not.

export const MAX_ACCOUNTS = 20_000;
export const TOP = 10;
const BPS = 10_000n;

export interface RefAccount {
  readonly pubkey: string;
  /** The token account's owner (bytes 32..64 of the slice), not the program that owns the account. */
  readonly owner: string;
  readonly amount: bigint;
}

export interface RefWorld {
  readonly supply: bigint;
  readonly excludeOwner: string;
  readonly creator: string | null;
  /** n: 1 for SPL Token, 2 for Token-2022. */
  readonly queries: 1 | 2;
  /** Each answer's context slot, in answer order. */
  readonly slots: readonly bigint[];
  readonly answers: readonly (readonly RefAccount[])[];
}

export interface RefStats {
  readonly accounts: number;
  readonly queries: 1 | 2;
  readonly slotFrom: bigint;
  readonly slotTo: bigint;
  readonly excludedBps: number;
  readonly top10Bps: number;
  readonly creatorBps: number | null;
  readonly largestBps: number;
  readonly owners: number;
}

export interface RefHolder {
  readonly account: string;
  readonly owner: string;
  readonly amount: bigint;
  readonly rank: number;
}

export type RefFailure = {
  readonly ok: false;
  readonly result: 'reject' | 'error';
  readonly code: 'holders-too-many' | 'holders-sum-mismatch' | 'stale-read' | 'read-failed' | 'internal';
  readonly query: 1 | 2 | null;
  readonly over: boolean | null;
  readonly accounts: number | null;
  readonly queries: 1 | 2 | null;
};

export type RefOutcome = { readonly ok: true; readonly stats: RefStats; readonly holders: readonly RefHolder[] } | RefFailure;

/** ceil(part x 10,000 / supply), exact bigint math, as a number (at most 10,000 when part <= supply). */
export function ceilBps(part: bigint, supply: bigint): number {
  return Number((part * BPS + supply - 1n) / supply);
}

/** floor(part x 10,000 / supply). */
export function floorBps(part: bigint, supply: bigint): number {
  return Number((part * BPS) / supply);
}

/** Code-unit order of two texts. */
export function textOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The outcome internal error (step 1, step 3's slot, step 4, or a throw): every field but the code null. */
export const REF_INTERNAL: RefFailure = Object.freeze({
  ok: false,
  result: 'error',
  code: 'internal',
  query: null,
  over: null,
  accounts: null,
  queries: null,
});

/** Step 2: a failed last answer at position `query`. */
export function refFailed(kind: string, query: 1 | 2): RefFailure {
  const code = kind === 'too-large' ? 'holders-too-many' : kind === 'stale' ? 'stale-read' : 'read-failed';
  return Object.freeze({ ok: false, result: code === 'holders-too-many' ? 'reject' : 'error', code, query, over: null, accounts: null, queries: null });
}

export function refMismatch(over: boolean | null, accounts: number, queries: 1 | 2): RefFailure {
  return Object.freeze({ ok: false, result: 'reject', code: 'holders-sum-mismatch', query: null, over, accounts, queries });
}

export function refTooMany(query: 1 | 2): RefFailure {
  return Object.freeze({ ok: false, result: 'reject', code: 'holders-too-many', query, over: null, accounts: null, queries: null });
}

/** Steps 3 (the bound only), 5, 6, 7, 8 and 9 for a well-formed world whose answers all came back. */
export function refHoldersOf(w: RefWorld): RefOutcome {
  // step 3: the answer at which the running total first goes over the bound
  let running = 0;
  for (let q = 0; q < w.answers.length; q += 1) {
    running += (w.answers[q] ?? []).length;
    if (running > MAX_ACCOUNTS) {
      return refTooMany((q + 1) as 1 | 2);
    }
  }
  const all = w.answers.flat();
  // step 5: a pubkey seen before, in this answer or an earlier one
  const seen = new Set<string>();
  for (const a of all) {
    if (seen.has(a.pubkey)) {
      return refMismatch(null, all.length, w.queries);
    }
    seen.add(a.pubkey);
  }
  // step 6: the exact sum, every account (excluded and zero ones included)
  let sum = 0n;
  for (const a of all) {
    sum += a.amount;
  }
  if (sum !== w.supply) {
    return refMismatch(sum > w.supply, all.length, w.queries);
  }
  // step 7: by owner, the excluded owner left out of every share but its own (and the creator's)
  let excluded = 0n;
  let creator = 0n;
  const byOwner = new Map<string, bigint>();
  for (const a of all) {
    if (w.creator !== null && a.owner === w.creator) {
      creator += a.amount;
    }
    if (a.owner === w.excludeOwner) {
      excluded += a.amount;
      continue;
    }
    byOwner.set(a.owner, (byOwner.get(a.owner) ?? 0n) + a.amount);
  }
  const owners = [...byOwner.entries()]
    .filter(([, total]) => total > 0n)
    .sort(([oa, ta], [ob, tb]) => (ta === tb ? textOrder(oa, ob) : ta > tb ? -1 : 1));
  const rank = new Map<string, number>(owners.map(([o], i) => [o, i + 1]));
  let top = 0n;
  for (const [, total] of owners.slice(0, TOP)) {
    top += total;
  }
  const largest = owners.length === 0 ? 0n : (owners[0]?.[1] ?? 0n);
  const slots = [...w.slots];
  const slotFrom = slots.reduce((m, s) => (s < m ? s : m));
  const slotTo = slots.reduce((m, s) => (s > m ? s : m));
  const stats: RefStats = {
    accounts: all.length,
    queries: w.queries,
    slotFrom,
    slotTo,
    excludedBps: floorBps(excluded, w.supply),
    top10Bps: ceilBps(top, w.supply),
    creatorBps: w.creator === null ? null : ceilBps(creator, w.supply),
    largestBps: ceilBps(largest, w.supply),
    owners: owners.length,
  };
  // step 9: every non-excluded account with a positive amount
  const holders: RefHolder[] = all
    .filter((a) => a.owner !== w.excludeOwner && a.amount > 0n)
    .sort((a, b) => (a.amount === b.amount ? textOrder(a.pubkey, b.pubkey) : a.amount > b.amount ? -1 : 1))
    .map((a) => ({ account: a.pubkey, owner: a.owner, amount: a.amount, rank: rank.get(a.owner) ?? -1 }));
  return { ok: true, stats, holders };
}

// ---------------------------------------------------------------- holderChecks (s.17.3's table, s.17.4)

export interface RefCheck {
  readonly name: 'holders' | 'creator';
  readonly result: 'pass' | 'reject' | 'error';
  readonly code: string | null;
  readonly numbers: Readonly<Record<string, number | string>>;
}

export interface RefLimits {
  readonly maxTop10ShareBps: number;
  readonly maxCreatorShareBps: number;
}

export const HOLDERS_INTERNAL: RefCheck = Object.freeze({ name: 'holders', result: 'error', code: 'internal', numbers: Object.freeze({}) });
export const CREATOR_INTERNAL: RefCheck = Object.freeze({ name: 'creator', result: 'error', code: 'internal', numbers: Object.freeze({}) });

const limitOk = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 10_000;

/**
 * holderChecks for a well-formed outcome (one holdersOf can return): the limits first (both internal), then a failure's
 * one 'holders' row, or 'holders' on the rounded-up top 10 ("under": top10Bps < limit) and, only when it passed,
 * 'creator' (null: creator-unreadable; creatorBps < limit passes).
 */
export function refHolderChecks(o: RefOutcome, limits: RefLimits): readonly RefCheck[] {
  if (!limitOk(limits.maxTop10ShareBps) || !limitOk(limits.maxCreatorShareBps)) {
    return [HOLDERS_INTERNAL, CREATOR_INTERNAL];
  }
  if (!o.ok) {
    switch (o.code) {
      case 'holders-sum-mismatch': {
        const numbers: Record<string, number> = { accounts: o.accounts ?? -1, queries: o.queries ?? -1 };
        if (o.over !== null) {
          numbers['over'] = o.over ? 1 : 0;
        }
        return [{ name: 'holders', result: 'reject', code: o.code, numbers }];
      }
      case 'holders-too-many':
        return [{ name: 'holders', result: 'reject', code: o.code, numbers: { query: o.query ?? -1 } }];
      case 'stale-read':
      case 'read-failed':
        return [{ name: 'holders', result: 'error', code: o.code, numbers: { query: o.query ?? -1 } }];
      case 'internal':
        return [HOLDERS_INTERNAL];
    }
  }
  const s = o.stats;
  const limit = limits.maxTop10ShareBps;
  if (!(s.top10Bps < limit)) {
    return [{ name: 'holders', result: 'reject', code: 'top10-high', numbers: { accounts: s.accounts, top10Bps: s.top10Bps, limit } }];
  }
  const holders: RefCheck = {
    name: 'holders',
    result: 'pass',
    code: null,
    numbers: { accounts: s.accounts, queries: s.queries, owners: s.owners, top10Bps: s.top10Bps, largestBps: s.largestBps, excludedBps: s.excludedBps, limit },
  };
  const cLimit = limits.maxCreatorShareBps;
  if (s.creatorBps === null) {
    return [holders, { name: 'creator', result: 'reject', code: 'creator-unreadable', numbers: {} }];
  }
  const creator: RefCheck =
    s.creatorBps < cLimit
      ? { name: 'creator', result: 'pass', code: null, numbers: { creatorBps: s.creatorBps, limit: cLimit } }
      : { name: 'creator', result: 'reject', code: 'creator-high', numbers: { creatorBps: s.creatorBps, limit: cLimit } };
  return [holders, creator];
}
