// The deploy-slot check (PHASE3_DESIGN s.18.3; RISK_POLICY s.3; D4 (8)): the vet trusts a venue's decoders only for the
// program versions they were verified against (VERIFIED_FACTS s.14, re-read 2026-12-14: s.17's C92 rows). The four
// ProgramData are read at P1 `safety` in one call, at most every 10 minutes; a program found redeployed, missing or
// malformed is latched until a restart with reviewed slots (3h adds D4 (8)'s builder self-test, C91), its venues are
// voided and noted, and every vet of an affected venue rejects `venue-changed`. Pure: the monotonic clock is handed
// in, no timer. Never throws.
import type { ReadClient } from '../chain/client.ts';
import type { Account } from '../chain/decode.ts';
import type { MonoClock } from '../core/clock.ts';
import { slot, type Address, type Slot } from '../core/solana.ts';
import type { Venue } from '../risk/plan.ts';
import { programDataPda } from '../venues/pda.ts';
import { decodeProgramData } from '../venues/program-data.ts';
import { PROGRAMS } from '../venues/programs.ts';
import { checkResult, type CheckResult } from './policy.ts';

export type DeployProgram = 'pump' | 'pumpswap' | 'pump-fees' | 'token-2022';
export type DeployWhy = 'missing' | 'owner' | 'layout' | 'slot';
type DeployVenue = 'pump-curve' | 'pumpswap';

/** s.18.3's table: the slots VERIFIED_FACTS s.14 recorded and s.17 re-read (C92, 2026-12-14). */
export const DEPLOY_SLOTS: Readonly<Record<DeployProgram, Slot>> = Object.freeze({
  pump: slot(477_469_970n),
  pumpswap: slot(477_469_907n),
  'pump-fees': slot(471_854_409n),
  'token-2022': slot(460_497_271n),
});

export const DEPLOY_RULES = Object.freeze({
  maxAgeMs: 600_000,
  slice: Object.freeze({ offset: 0, length: 45 }),
  order: Object.freeze(['pump', 'pumpswap', 'pump-fees', 'token-2022'] as const),
});

/** The programs each venue's decoders depend on. */
export const VENUE_PROGRAMS: Readonly<Record<DeployVenue, readonly DeployProgram[]>> = Object.freeze({
  'pump-curve': Object.freeze(['pump', 'pump-fees', 'token-2022'] as const),
  pumpswap: Object.freeze(['pumpswap', 'pump-fees', 'token-2022'] as const),
});

/** 3h: VENUE_CHANGED and its alert. */
export interface DeployNotes {
  deployChanged(venue: Venue, program: DeployProgram): void;
}

export interface DeployWatch {
  /** The 'deploy' CheckResult for a vet of this venue. */
  check(venue: DeployVenue): Promise<CheckResult>;
  /** The programs latched so far, in the order they were latched, each with the why it was latched with. */
  latched(): readonly { readonly program: DeployProgram; readonly why: DeployWhy }[];
}

/** The venues a changed program affects: its own, or both for the shared fee program and Token-2022. */
const AFFECTS: Readonly<Record<DeployProgram, readonly DeployVenue[]>> = Object.freeze({
  pump: Object.freeze(['pump-curve'] as const),
  pumpswap: Object.freeze(['pumpswap'] as const),
  'pump-fees': Object.freeze(['pump-curve', 'pumpswap'] as const),
  'token-2022': Object.freeze(['pump-curve', 'pumpswap'] as const),
});

/** The four ProgramData addresses, in DEPLOY_RULES.order (VERIFIED_FACTS s.14's PDAs), derived once. */
const KEYS: readonly Address[] = Object.freeze(DEPLOY_RULES.order.map((p) => programDataPda(PROGRAMS[p])));

interface Latch {
  readonly program: DeployProgram;
  readonly why: DeployWhy;
  /** The slot read, for 'slot' only. */
  readonly read: Slot | null;
}

const PASS = checkResult('deploy', 'pass', null, { programs: 3 });
const INTERNAL = checkResult('deploy', 'error', 'internal', {});
const THROW = checkResult('deploy', 'error', 'read-failed', { why: 'throw' });

const isVenue = (v: unknown): v is DeployVenue => v === 'pump-curve' || v === 'pumpswap';

/** s.18.2's judgement of an answer, in order: the error, or the answer's four entries. */
function entriesOf(r: unknown): CheckResult | readonly unknown[] {
  const { ok } = r as { readonly ok?: unknown };
  if (ok !== true) {
    const { failure } = r as { readonly failure?: unknown };
    const { kind } = failure as { readonly kind?: unknown };
    if (kind === 'stale') {
      return checkResult('deploy', 'error', 'stale-read', { why: 'stale' });
    }
    return checkResult('deploy', 'error', 'read-failed', { why: typeof kind === 'string' ? kind : 'unknown' });
  }
  const { judged, contextSlot, value } = r as { readonly judged?: unknown; readonly contextSlot?: unknown; readonly value?: unknown };
  if (judged !== true) {
    return checkResult('deploy', 'error', 'stale-read', { why: 'unjudged' });
  }
  if (contextSlot === null || contextSlot === undefined) {
    return checkResult('deploy', 'error', 'read-failed', { why: 'no-context' });
  }
  if (!Array.isArray(value) || value.length !== KEYS.length) {
    return checkResult('deploy', 'error', 'read-failed', { why: 'length' });
  }
  return Object.freeze([...(value as readonly unknown[])]);
}

/** One program's answer: null when it is the known version, else why it changed (missing first, s.18.3 step 4). */
function changeOf(program: DeployProgram, answer: unknown): Omit<Latch, 'program'> | null {
  if (answer === null || answer === undefined) {
    return { why: 'missing', read: null };
  }
  const p = decodeProgramData(answer as Account);
  if (!p.ok) {
    return { why: p.why, read: null };
  }
  return p.slot === DEPLOY_SLOTS[program] ? null : { why: 'slot', read: p.slot };
}

/**
 * The deploy watch (s.18.3). `check(venue)`: a latched program of the venue rejects with no read; a good read under 10
 * minutes old by the monotonic clock passes with no read; else one read of the four ProgramData, judged as s.18.2 (a
 * failure is that error, nothing latched or cached), every changed program latched, noted for each venue it affects
 * and those venues voided once; a read in which all four are the known versions becomes the last good one. Each
 * option is read once; never throws (options that cannot be read give a watch whose every check is `internal`).
 */
export function createDeployWatch(o: { readonly client: Pick<ReadClient, 'accounts'>; readonly mono: MonoClock; readonly notes: DeployNotes; voidVenues(venues: readonly Venue[]): void }): DeployWatch {
  let client: unknown;
  let mono: unknown;
  let notes: unknown;
  let voidVenues: unknown;
  try {
    ({ client, mono, notes, voidVenues } = o); // each read once
  } catch {
    return Object.freeze({ check: (): Promise<CheckResult> => Promise.resolve(INTERNAL), latched: () => Object.freeze([]) });
  }
  const latches: Latch[] = [];
  let lastGoodMs: number | null = null;

  const latchedFor = (venue: DeployVenue): CheckResult | null => {
    for (const program of DEPLOY_RULES.order) {
      const l = VENUE_PROGRAMS[venue].includes(program) ? latches.find((x) => x.program === program) : undefined;
      if (l !== undefined) {
        const known = DEPLOY_SLOTS[l.program].toString();
        const numbers = l.read === null ? { program: l.program, why: l.why, known } : { program: l.program, why: l.why, known, read: l.read.toString() };
        return checkResult('deploy', 'reject', 'venue-changed', numbers);
      }
    }
    return null;
  };

  const latch = (l: Latch): void => {
    latches.push(Object.freeze(l));
    const venues = AFFECTS[l.program];
    for (const venue of venues) {
      try {
        (notes as DeployNotes).deployChanged(venue, l.program);
      } catch {
        // a throwing note changes nothing: the latch holds, the other notes and the void still come
      }
    }
    try {
      (voidVenues as (v: readonly Venue[]) => void).call(o, venues);
    } catch {
      // the latch holds: every vet of these venues rejects from now on
    }
  };

  /** Every program of the read judged; true when all four are the known versions. */
  const judgeAll = (answers: readonly unknown[]): boolean => {
    let unchanged = true;
    DEPLOY_RULES.order.forEach((program, i) => {
      const change = changeOf(program, answers[i]);
      if (change === null) {
        return;
      }
      unchanged = false;
      if (!latches.some((x) => x.program === program)) {
        latch({ program, ...change }); // a latch keeps the why it was first latched with
      }
    });
    return unchanged;
  };

  const check = async (venue: DeployVenue): Promise<CheckResult> => {
    try {
      if (!isVenue(venue)) {
        return INTERNAL;
      }
      const before = latchedFor(venue);
      if (before !== null) {
        return before; // latched: no read
      }
      const now: unknown = (mono as MonoClock).nowMs();
      const fresh = typeof now === 'number' && Number.isFinite(now);
      if (fresh && lastGoodMs !== null && now - lastGoodMs >= 0 && now - lastGoodMs < DEPLOY_RULES.maxAgeMs) {
        return PASS;
      }
      let r: unknown;
      try {
        r = await (client as Pick<ReadClient, 'accounts'>).accounts(KEYS, { priority: 'P1', feature: 'safety', slice: DEPLOY_RULES.slice });
      } catch {
        return THROW; // the message is never kept
      }
      const answers = entriesOf(r);
      if (!Array.isArray(answers)) {
        return answers as CheckResult; // a failed read: nothing latched, nothing cached as good
      }
      if (judgeAll(answers) && fresh) {
        lastGoodMs = now; // all four are the known versions: the last good read
      }
      return latchedFor(venue) ?? PASS;
    } catch {
      return INTERNAL;
    }
  };

  return Object.freeze({
    check,
    latched: () => Object.freeze(latches.map((l) => Object.freeze({ program: l.program, why: l.why }))),
  });
}
