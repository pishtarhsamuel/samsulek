// What the data plane reads next (PHASE3_DESIGN s.21.6, step 3h-4; the slot job s.24.24): the P0 plan, the second provider's
// plan (s.24.39), the P3 plan and the rent book. Pure:
// no clock of its own, every plan call takes the time; the loops of app/data-plane.ts do the reads and report each end.
//
// P0, one job at a time, in this order; every wait but the slot's runs from the end of the last try of that kind.
// - cluster: at once, then every 15 s while it was never good, is due, or was not good since a block lifted. While the
//   provider is blocked it is the only job, once a minute: after 15 minutes the governor lets it through as the probe.
//   Nothing else runs before the first good check.
// - clock: 5 min after a reading; 15 s after none while there never was one, else 60 s; after 'ahead-of-feed' one try
//   3 s later (C12).
// - rent: 165, 170 and 0 bytes, 15 s after the last rent try of any size (the method's cap is 1 per 10 s); asked again
//   at 24 h, given out while under 25 h old.
// - slot: always on, so the feed knows the slot without the stream too. Every getSlot, a poll's or a clock try's, begins
//   1,700 ms after the last one BEGAN: seven span 10,200 ms, so no 10 s hold more than the method's 6 (P241). A clock
//   that is due waits for that and for nothing else.
// - a denial's retry time moves that kind's next try to it, at most 60 s ahead and never sooner than the rule.
// The second provider's: its cluster as in P0, then its slot with the slot job's pace, half a beat behind the first one's
// (P319); while it is blocked the cluster only.
// P3, only while the cluster is good and the provider open: the three signature pages of an audit cycle, each 15 s after
// the last one's end (the method leaves P3 one grant per 10 s), then the pools the reader asks for.
// The marker's page is a ladder: one step down for the next cycle when an answer was too large, one up after ten good
// pages. A smaller page reaches less far back, so windows stay incomplete: fail closed.
import { rentFormula } from '../chain/decode.ts';
import type { MonoClock } from '../core/clock.ts';
import type { Lamports } from '../core/units.ts';
import { AUDIT_RULES } from '../fomo/audit.ts';
import type { RentSource } from './approve-tx.ts';
import type { AccountRent } from './entry-step.ts';

export type RentBytes = 0 | 165 | 170;
export type P0Job = { readonly kind: 'cluster' } | { readonly kind: 'clock' } | { readonly kind: 'rent'; readonly bytes: RentBytes } | { readonly kind: 'slot' };
export type P0Result = 'ok' | 'failed' | 'none' | 'ahead-of-feed';

export interface P0Plan {
  /** The job due now, or null. Changes nothing: the job stays due until its `done`. */
  next(now: number, clusterDue: boolean): P0Job | null;
  /** The end of a job; `retryAtMs` is a denial's, else null; `began` is the `now` that `next` gave it out at. */
  done(job: P0Job, r: P0Result, now: number, retryAtMs: number | null, began: number): void;
  blocked(on: boolean): void;
}

export const P0_RULES = Object.freeze({
  clusterMs: 15_000,
  blockedMs: 60_000,
  clockMs: 300_000,
  clockFirstMs: 15_000,
  clockNoneMs: 60_000,
  clockAheadMs: 3_000,
  rentMs: 15_000,
  rentAskMs: 86_400_000,
  rentKeepMs: 90_000_000,
  /** A rent under one part in ten of what the recorded formula gives is not believed (P150): it would pass for no cost. */
  rentFormulaParts: 10n,
  /** From the start of the last getSlot: 10,000 / 6 is 1,667, and 33 ms each for the timers (P241). */
  slotEveryMs: 1_700,
  retryMaxMs: 60_000,
});

const RENT_SIZES: readonly RentBytes[] = Object.freeze([165, 170, 0]);
const CLUSTER: P0Job = Object.freeze({ kind: 'cluster' });
const CLOCK: P0Job = Object.freeze({ kind: 'clock' });
const SLOT: P0Job = Object.freeze({ kind: 'slot' });
const RENT: ReadonlyMap<RentBytes, P0Job> = new Map(RENT_SIZES.map((bytes) => [bytes, Object.freeze({ kind: 'rent', bytes } as const)]));

export function createP0Plan(): P0Plan {
  const ends: Record<P0Job['kind'], number> = { cluster: Number.NEGATIVE_INFINITY, clock: Number.NEGATIVE_INFINITY, rent: Number.NEGATIVE_INFINITY, slot: Number.NEGATIVE_INFINITY };
  /** A denial's retry time per kind, already bounded. */
  const retry: Record<P0Job['kind'], number> = { cluster: Number.NEGATIVE_INFINITY, clock: Number.NEGATIVE_INFINITY, rent: Number.NEGATIVE_INFINITY, slot: Number.NEGATIVE_INFINITY };
  /** When the last getSlot began: a poll's, or a clock try's. */
  let slotAt = Number.NEGATIVE_INFINITY;
  const rentAt = new Map<RentBytes, number>();
  let everGood = false;
  let goodSinceBlock = false;
  let isBlocked = false;
  let clockWaitMs = 0;
  let everRead = false;
  let retriedAhead = false;

  const dueAfter = (kind: P0Job['kind'], waitMs: number, now: number): boolean => now >= Math.max(ends[kind] + waitMs, retry[kind]);

  const clockWait = (r: P0Result): number => {
    if (r === 'ok') {
      everRead = true;
      retriedAhead = false;
      return P0_RULES.clockMs;
    }
    if (r === 'ahead-of-feed' && !retriedAhead) {
      retriedAhead = true;
      return P0_RULES.clockAheadMs;
    }
    retriedAhead = false;
    return everRead ? P0_RULES.clockNoneMs : P0_RULES.clockFirstMs;
  };

  return Object.freeze({
    next: (now: number, clusterDue: boolean): P0Job | null => {
      if (isBlocked) {
        return dueAfter('cluster', P0_RULES.blockedMs, now) ? CLUSTER : null;
      }
      if ((!everGood || !goodSinceBlock || clusterDue) && dueAfter('cluster', P0_RULES.clusterMs, now)) {
        return CLUSTER;
      }
      if (!everGood) {
        return null;
      }
      const spaced = now >= slotAt + P0_RULES.slotEveryMs;
      if (dueAfter('clock', clockWaitMs, now)) {
        return spaced ? CLOCK : null; // nothing goes in between: it waits one spacing at most
      }
      const bytes = dueAfter('rent', P0_RULES.rentMs, now) ? RENT_SIZES.find((b) => now >= (rentAt.get(b) ?? Number.NEGATIVE_INFINITY) + P0_RULES.rentAskMs) : undefined;
      if (bytes !== undefined) {
        return RENT.get(bytes) ?? null;
      }
      return spaced && now >= retry.slot ? SLOT : null;
    },
    done: (job: P0Job, r: P0Result, now: number, retryAtMs: number | null, began: number): void => {
      ends[job.kind] = now;
      if (job.kind === 'slot' || job.kind === 'clock') {
        slotAt = Number.isFinite(began) ? began : now;
      }
      retry[job.kind] = retryAtMs !== null && Number.isFinite(retryAtMs) ? Math.min(retryAtMs, now + P0_RULES.retryMaxMs) : Number.NEGATIVE_INFINITY;
      if (job.kind === 'clock') {
        clockWaitMs = clockWait(r);
      } else if (r === 'ok' && job.kind === 'cluster') {
        everGood = true;
        goodSinceBlock = true;
      } else if (r === 'ok' && job.kind === 'rent') {
        rentAt.set(job.bytes, now);
      }
    },
    blocked: (on: boolean): void => {
      if (isBlocked && !on) {
        goodSinceBlock = false; // the provider is open again: the cluster is asked once more
      }
      isBlocked = on;
    },
  });
}

/**
 * P319: a slot is known for 2,000 ms and each provider is asked every 1,700 to 1,800, so two polls in step leave 200 ms for a
 * late answer. Half a beat apart one of them may fail, or come most of a second late, and the slot is still known.
 */
export const TIP_RULES = Object.freeze({
  /** A poll comes this long after the first provider's last one began, or later. */
  behindMs: 850,
  /** One that came later than this after it leaves out the rest of the beat once, so the next one is half a beat behind again. */
  lateMs: 1_300,
  /** The first provider's last poll is older: it is not being asked, and there is no beat to keep. */
  pollingMs: 1_850,
});

export type TipJob = 'cluster' | 'slot';

export interface TipPlan {
  /** The job due now, or null. Changes nothing: the job stays due until its `done`. */
  next(now: number, clusterDue: boolean): TipJob | null;
  /** The end of a job; `retryAtMs` is a denial's, else null; `began` is the `now` that `next` gave it out at. */
  done(job: TipJob, ok: boolean, now: number, retryAtMs: number | null, began: number): void;
  /** A slot poll of the first provider began, and the one before was answered. */
  first(began: number): void;
  blocked(on: boolean): void;
}

/** The second provider's reads (s.24.39, P314): is it on the same chain, and which slot has it reached. Its slot is as often as
 * the first one's: a slot is known for 2 s, so a slower one could not stand in for a read that failed there. */
export function createTipPlan(): TipPlan {
  const from: Record<TipJob, number> = { cluster: Number.NEGATIVE_INFINITY, slot: Number.NEGATIVE_INFINITY };
  /** A denial's retry time, already bounded. */
  const retry: Record<TipJob, number> = { cluster: Number.NEGATIVE_INFINITY, slot: Number.NEGATIVE_INFINITY };
  /** When the first provider's last slot poll began, and the one before. */
  let firstAt = Number.NEGATIVE_INFINITY;
  let firstBefore = Number.NEGATIVE_INFINITY;
  /** What the next poll waits above its pace, to be half a beat behind again. */
  let restMs = 0;
  /** A good check since the start, and since the last block began. */
  let isGood = false;
  let isBlocked = false;
  /** In the first's beat: how long the next poll still waits for it; never while the first is not asked. */
  const isTooSoon = (now: number): boolean => {
    const behind = now - firstAt;
    return behind >= 0 && behind <= TIP_RULES.pollingMs && (behind < TIP_RULES.behindMs || now < from.slot + P0_RULES.slotEveryMs + restMs);
  };
  return Object.freeze({
    next: (now: number, clusterDue: boolean): TipJob | null => {
      const waitMs = isBlocked ? P0_RULES.blockedMs : P0_RULES.clusterMs;
      if ((isBlocked || !isGood || clusterDue) && now >= Math.max(from.cluster + waitMs, retry.cluster)) {
        return 'cluster';
      }
      return isGood && !isBlocked && now >= Math.max(from.slot + P0_RULES.slotEveryMs, retry.slot) && !isTooSoon(now) ? 'slot' : null;
    },
    done: (job: TipJob, ok: boolean, now: number, retryAtMs: number | null, began: number): void => {
      from[job] = job === 'slot' && Number.isFinite(began) ? began : now;
      retry[job] = retryAtMs !== null && Number.isFinite(retryAtMs) ? Math.min(retryAtMs, now + P0_RULES.retryMaxMs) : Number.NEGATIVE_INFINITY;
      isGood ||= ok && job === 'cluster';
      if (job === 'slot') {
        const behind = began - (firstAt <= began ? firstAt : firstBefore);
        restMs = behind > TIP_RULES.lateMs && behind <= TIP_RULES.pollingMs ? P0_RULES.slotEveryMs + TIP_RULES.behindMs - behind : 0;
      }
    },
    first: (began: number): void => {
      firstBefore = firstAt;
      firstAt = began;
    },
    blocked: (on: boolean): void => {
      isGood = isGood && !on;
      isBlocked = on;
    },
  });
}

/** AHEAD_RULES' count and pace (chain/client.ts) and the slot feed's agreeSlots and maxAgeMs (P280); a test pins them. */
export const LAG_RULES = Object.freeze({ slots: 150n, freshMs: 2_000, count: 3, everyMs: 60_000 });

export interface LagWatch {
  /** After every slot poll: its slot, or null for a failed one, and the stream's last reading. True: renew the stream now. */
  poll(http: bigint | null, now: number, stream: { readonly slot: bigint; readonly at: number } | null): boolean;
}

/**
 * A stream that goes on talking far behind the polls (P280): the feed then believes neither side and knows no slot, and
 * the client's own rule for a stream behind needs a known one.
 */
export function createLagWatch(): LagWatch {
  let inRow = 0;
  let renewedAt = Number.NEGATIVE_INFINITY;
  return Object.freeze({
    poll: (http: bigint | null, now: number, stream: { readonly slot: bigint; readonly at: number } | null): boolean => {
      const age = stream === null ? Number.NaN : now - stream.at;
      const isBehind = http !== null && stream !== null && age >= 0 && age <= LAG_RULES.freshMs && http > stream.slot + LAG_RULES.slots;
      inRow = isBehind ? inRow + 1 : 0;
      if (inRow < LAG_RULES.count || now - renewedAt < LAG_RULES.everyMs) {
        return false;
      }
      inRow = 0;
      renewedAt = now;
      return true;
    },
  });
}

export type P3Job = { readonly kind: 'marker' | 'signer' | 'fee-account'; readonly limit: number } | { readonly kind: 'pools' };

export interface P3Plan {
  /** The job due now, or null; giving out the marker's page starts its cycle. */
  next(now: number, s: { readonly ready: boolean; readonly pendingPools: number }): P3Job | null;
  done(job: P3Job, r: 'ok' | 'too-large' | 'failed', now: number): void;
  /** The marker's page for the next cycle. */
  markerLimit(): number;
}

export const P3_RULES = Object.freeze({
  cycleMs: 120_000,
  pageGapMs: 15_000,
  poolsMs: 5_000,
  /** The signer's and the fee account's pages. */
  anchorLimit: 100,
  ladder: Object.freeze([AUDIT_RULES.markerLimit, 500, 250, 100] as const),
  stepUpAfter: 10,
});

const PAGES = Object.freeze(['marker', 'signer', 'fee-account'] as const);

export function createP3Plan(): P3Plan {
  /** The cycle's next page: 0 waits for the cycle's time, 1 and 2 for the last page's end only. */
  let page = 0;
  let cycleAt = Number.NEGATIVE_INFINITY;
  let pageEndAt = Number.NEGATIVE_INFINITY;
  let poolsEndAt = Number.NEGATIVE_INFINITY;
  let step = 0;
  let good = 0;

  const markerLimit = (): number => P3_RULES.ladder[step] ?? P3_RULES.anchorLimit;

  /** The ladder after a marker's page: a failed read says nothing about its size. */
  const climb = (r: 'ok' | 'too-large' | 'failed'): void => {
    if (r === 'too-large') {
      step = Math.min(step + 1, P3_RULES.ladder.length - 1);
      good = 0;
    } else if (r === 'ok' && step > 0) {
      good += 1;
      if (good >= P3_RULES.stepUpAfter) {
        step -= 1;
        good = 0;
      }
    }
  };

  return Object.freeze({
    next: (now: number, s: { readonly ready: boolean; readonly pendingPools: number }): P3Job | null => {
      if (!s.ready) {
        return null;
      }
      const kind = PAGES[page] ?? 'marker';
      if (now >= pageEndAt + P3_RULES.pageGapMs && (kind !== 'marker' || now >= cycleAt + P3_RULES.cycleMs)) {
        if (kind !== 'marker') {
          return Object.freeze({ kind, limit: P3_RULES.anchorLimit });
        }
        cycleAt = now;
        return Object.freeze({ kind, limit: markerLimit() });
      }
      return s.pendingPools > 0 && now >= poolsEndAt + P3_RULES.poolsMs ? Object.freeze({ kind: 'pools' }) : null;
    },
    done: (job: P3Job, r: 'ok' | 'too-large' | 'failed', now: number): void => {
      if (job.kind === 'pools') {
        poolsEndAt = now;
        return;
      }
      pageEndAt = now;
      page = (PAGES.indexOf(job.kind) + 1) % PAGES.length;
      if (job.kind === 'marker') {
        climb(r);
      }
    },
    markerLimit,
  });
}

export interface RentBook {
  /** Whether it was kept: not for a size nobody asks for, nor for a rent that is far too low (P150). */
  learn(bytes: RentBytes, v: Lamports): boolean;
  readonly rent: RentSource & AccountRent;
}

/** The rent last read per size, given out for 25 hours; null when unknown, too old or the clock cannot say. */
export function createRentBook(o: { readonly mono: MonoClock }): RentBook {
  const given: { readonly nowMs?: unknown } | null | undefined = o.mono;
  if (typeof given?.nowMs !== 'function') {
    throw new TypeError('createRentBook needs a monotonic clock');
  }
  /** NaN when it cannot be read: then nothing is young enough, now or later. */
  const now = (): number => {
    try {
      return o.mono.nowMs();
    } catch {
      return Number.NaN;
    }
  };
  const known = new Map<number, { readonly v: Lamports; readonly at: number }>();
  const rentFor = (bytes: number): Lamports | null => {
    const e = known.get(bytes);
    if (e === undefined) {
      return null;
    }
    const age = now() - e.at;
    return age >= 0 && age < P0_RULES.rentKeepMs ? e.v : null;
  };
  return Object.freeze({
    learn: (bytes: RentBytes, v: Lamports): boolean => {
      const at = now();
      const kept = Number.isFinite(at) && RENT_SIZES.includes(bytes) && v * P0_RULES.rentFormulaParts >= rentFormula(bytes);
      if (kept) {
        known.set(bytes, Object.freeze({ v, at }));
      }
      return kept;
    },
    rent: Object.freeze({ rentFor, wsolHelperRent: () => rentFor(165) }),
  });
}
