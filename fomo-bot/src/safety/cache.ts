// The verdict cache and the safety service (PHASE3_DESIGN s.18.9): verdicts kept by their TTL, one vet at a time, a
// FIFO queue of at most 20, joiners for the same (mint, pool, venue), and a vet voided while it ran returned busy and
// never cached. Pure apart from its injected deps: promises only, no timer, no clock of its own.
import { address, type Address } from '../core/solana.ts';
import type { Venue } from '../risk/plan.ts';
import { vetOnce, type RuleSnapshot, type RuleSource, type VetDeps, type VetRequest, type VetVerdict } from './vet.ts';

export const CACHE_RULES = Object.freeze({ passMs: 60_000, rejectMs: 300_000, errorMs: 30_000, queue: 20, maxEntries: 2_048 });

export interface VerdictCache {
  get(mint: Address, pool: Address, venue: Venue, nowMs: number, version: string): VetVerdict | null;
  put(v: VetVerdict): void;
  voidVenue(v: Venue): void;
  voidAll(): void;
  generation(v: Venue): { readonly venue: number; readonly all: number };
}

export interface SafetyService {
  /** Never throws, never rejects its promise. */
  vet(r: VetRequest): Promise<VetVerdict | 'bad-request'>;
  voidVenue(v: Venue): void;
  voidAll(): void;
}

/** A verdict's life in the cache (s.5.8): null for busy (never cached) and for anything that is not a verdict. */
export function ttlOf(v: VetVerdict): number | null {
  try {
    const { verdict, reason, busy, checks } = v; // each read once
    if (busy !== null || reason === 'busy') {
      return null;
    }
    if (verdict === 'pass' && reason === null) {
      return CACHE_RULES.passMs;
    }
    if (verdict !== 'reject' || !Array.isArray(checks)) {
      return null;
    }
    const list: readonly unknown[] = checks.slice();
    const error = reason === 'internal' || list.some((c) => (c as { readonly result?: unknown }).result === 'error');
    return error ? CACHE_RULES.errorMs : CACHE_RULES.rejectMs;
  } catch {
    return null;
  }
}

const keyOf = (mint: string, pool: string): string => `${mint}|${pool}`;

/** Every venue of risk/plan.ts's VENUES (a type check below keeps the two equal; risk/ is not imported at run time). */
const REQUEST_VENUES: readonly Venue[] = Object.freeze(['pump-curve', 'pumpswap', 'raydium-cpmm'] as const);
type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const VENUES_MATCH: Exactly<(typeof REQUEST_VENUES)[number], Venue> = true;
void VENUES_MATCH;

/** s.18.2 step 1 (P56): canonical addresses, a venue of VENUES, P1 'safety'; a frozen copy, or null. Never throws. */
function requestOf(r: unknown): VetRequest | null {
  try {
    if (typeof r !== 'object' || r === null) {
      return null;
    }
    const { mint, venue, pool, priority, feature } = r as Record<string, unknown>; // each read once
    if (!REQUEST_VENUES.includes(venue as Venue) || priority !== 'P1' || feature !== 'safety') {
      return null;
    }
    return Object.freeze({ mint: address(mint), venue: venue as Venue, pool: address(pool), priority, feature });
  } catch {
    return null; // address() refused one of them (its message never echoes the value)
  }
}

/** The cache (s.18.9). Never throws. */
export function createVerdictCache(): VerdictCache {
  const entries = new Map<string, VetVerdict>();
  const venueGen = new Map<Venue, number>();
  let allGen = 0;
  return Object.freeze({
    get(mint: Address, pool: Address, venue: Venue, nowMs: number, version: string): VetVerdict | null {
      try {
        const v = entries.get(keyOf(mint, pool));
        if (v === undefined || v.venue !== venue || v.ruleVersion !== version || typeof nowMs !== 'number') {
          return null;
        }
        return v.checkedAt <= nowMs && nowMs < v.expiresAt ? v : null;
      } catch {
        return null;
      }
    },
    put(v: VetVerdict): void {
      try {
        if (ttlOf(v) === null) {
          return;
        }
        const key = keyOf(v.mint, v.pool);
        entries.delete(key);
        for (const [k, e] of entries) {
          if (e.expiresAt <= v.checkedAt) {
            entries.delete(k);
          }
        }
        while (entries.size >= CACHE_RULES.maxEntries) {
          const oldest = entries.keys().next();
          if (oldest.done === true) {
            break;
          }
          entries.delete(oldest.value);
        }
        entries.set(key, v);
      } catch {
        // nothing stored
      }
    },
    voidVenue(venue: Venue): void {
      for (const [k, e] of entries) {
        if (e.venue === venue) {
          entries.delete(k);
        }
      }
      venueGen.set(venue, (venueGen.get(venue) ?? 0) + 1);
    },
    voidAll(): void {
      entries.clear();
      allGen += 1;
    },
    generation(venue: Venue): { readonly venue: number; readonly all: number } {
      return Object.freeze({ venue: venueGen.get(venue) ?? 0, all: allGen });
    },
  });
}

const NO_PROBE = Object.freeze({ method: 'none', instruction: null, outcome: 'inconclusive', attempts: 0, lossBps: null, simSlot: null } as const);

/** A verdict with no checks: busy 'queue-full', or the 'internal' reject of a throw (s.18.9). */
function emptyVerdict(r: VetRequest, checkedAt: number, version: string, kind: 'queue-full' | 'internal'): VetVerdict {
  return Object.freeze({
    mint: r.mint,
    venue: r.venue,
    pool: r.pool,
    verdict: 'reject',
    reason: kind === 'internal' ? 'internal' : 'busy',
    busy: kind === 'internal' ? null : kind,
    checkedAt,
    expiresAt: checkedAt,
    ruleVersion: version,
    slot: null,
    checks: Object.freeze([]),
    tokenProgram: null,
    extensionTypes: Object.freeze([]),
    liquidityLamports: null,
    poolMinTrade: null,
    estCostBps: Object.freeze({ atMin: null, atMax: null }),
    holders: null,
    creatorKey: null,
    tokenAccountBytes: null,
    probe: NO_PROBE,
  });
}

interface Waiting {
  readonly key: string;
  readonly request: VetRequest;
  readonly snapshot: RuleSnapshot;
  readonly settle: (v: VetVerdict) => void;
}

/**
 * The service (s.18.9): the request checked, the rules read once, a cache hit returned, a join on the same key, busy
 * when one runs and 20 wait, else FIFO; a vet whose venue or the whole cache was voided while it ran is returned busy
 * 'voided' and not cached. Never throws, never rejects.
 */
export function createSafetyService(d: Omit<VetDeps, 'voidVenues'>, rules: RuleSource, cache: VerdictCache): SafetyService {
  const deps: VetDeps = Object.freeze({
    ...d,
    voidVenues: (venues: readonly Venue[]): void => {
      for (const v of venues) {
        cache.voidVenue(v);
      }
    },
  });
  const pending = new Map<string, Promise<VetVerdict>>();
  const queue: Waiting[] = [];
  let running = false;

  const nowOf = (): number => {
    try {
      const n: unknown = d.wall.now();
      return typeof n === 'number' && Number.isFinite(n) ? n : 0;
    } catch {
      return 0;
    }
  };

  const runOne = async (w: Waiting): Promise<VetVerdict> => {
    const before = cache.generation(w.request.venue);
    const v = await vetOnce(deps, w.request, w.snapshot);
    const after = cache.generation(w.request.venue);
    if (before.venue !== after.venue || before.all !== after.all) {
      return Object.freeze({ ...v, verdict: 'reject', reason: 'busy', busy: 'voided', expiresAt: v.checkedAt });
    }
    cache.put(v); // the vet set expiresAt by the same TTLs (s.18.8)
    return v;
  };

  const pump = (): void => {
    if (running) {
      return;
    }
    const w = queue.shift();
    if (w === undefined) {
      return;
    }
    running = true;
    void (async (): Promise<void> => {
      let v: VetVerdict;
      try {
        v = await runOne(w);
      } catch {
        v = emptyVerdict(w.request, nowOf(), w.snapshot.version, 'internal');
      }
      pending.delete(w.key);
      running = false;
      w.settle(v);
      pump();
    })();
  };

  const vet = async (r: VetRequest): Promise<VetVerdict | 'bad-request'> => {
    const request = requestOf(r);
    if (request === null) {
      return 'bad-request';
    }
    let snapshot: RuleSnapshot;
    try {
      const s = rules.snapshot();
      const { version, tunables } = s; // each read once
      snapshot = Object.freeze({ version, tunables });
      if (typeof version !== 'string') {
        throw new TypeError('rules');
      }
    } catch {
      return emptyVerdict(request, nowOf(), '', 'internal');
    }
    try {
      const hit = cache.get(request.mint, request.pool, request.venue, nowOf(), snapshot.version);
      if (hit !== null) {
        return hit;
      }
      const key = `${request.mint}|${request.pool}|${request.venue}`;
      const joined = pending.get(key);
      if (joined !== undefined) {
        return await joined;
      }
      if (running && queue.length >= CACHE_RULES.queue) {
        return emptyVerdict(request, nowOf(), snapshot.version, 'queue-full');
      }
      const p = new Promise<VetVerdict>((settle) => {
        queue.push({ key, request, snapshot, settle });
      });
      pending.set(key, p);
      pump();
      return await p;
    } catch {
      return emptyVerdict(request, nowOf(), snapshot.version, 'internal');
    }
  };

  return Object.freeze({
    vet,
    voidVenue: (v: Venue): void => {
      try {
        cache.voidVenue(v);
      } catch {
        // the version check stays a backstop
      }
    },
    voidAll: (): void => {
      try {
        cache.voidAll();
      } catch {
        // the version check stays a backstop
      }
    },
  });
}
