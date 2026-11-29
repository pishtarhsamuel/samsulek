// The time guard (docs/CHAIN_DESIGN.md s.3, s.8 and s.28, R9 and R11; RISK_POLICY contract 8 and s.8's
// CLOCK row; decisions D16 and D18; step 7g): whether the bot's wall clock can be trusted, and the guarded
// clock, the one clock the engine's parts take (app/slots.ts's Clock is this type), so contract 8's clock
// is the feed's and the observation's by construction. Only app/engine.ts makes one (the architecture
// test), and nothing else in src/ can mint the brand or stand in for the guard (rule 6).
// - Against the chain: each reading of a finalized block's time (chain/time.ts) is compared with the wall
//   time read on its receipt (D16: block time moves in whole seconds and runs seconds behind, so the 2 s
//   and 10 s thresholds cannot be used against it). Within 60 s, either way, it is a good reading: the
//   fresh one and the drift's new anchor. More than 60 s apart (D18): the first such reading starts a
//   suspicion, entries off ('chain-suspect') for 30 minutes (monotonic), good readings or not (review AC,
//   risk 1); it is no good reading (the stale rule runs on, the drift keeps its anchor). A second skewed
//   reading in those 30 minutes, at least 60 s after the first and of a later slot, is the halt; one too
//   soon, or of the same or an older slot, changes nothing; after them, a skewed reading starts a new
//   suspicion. A reading older (monotonic) than the newest one noted, good or skewed, is ignored.
// - Against the computer's own steady timer: the drift is how far the wall clock has moved apart from the
//   monotonic clock since the last good reading (before the first, since the guard was made). It is
//   watched on every reading of the guarded clock and every verdict, so a step nobody asked about still
//   counts, and the drift up to a new reading is judged before that reading re-anchors it. Over 2 s:
//   entries off, until it has stayed under 1 s for 5 minutes; over 10 s: a halt.
// - No reading yet, or the last one over 10 minutes old (monotonic): entries off.
// - A halt verdict latches until a restart: the day observation stores it (app/day-tx.ts's CLOCK_HALTS),
//   so it is lifted only by the owner at the server. A clock that throws or gives no usable number is a
//   halt too.
// - `verdict(now)` judges a fresh reading of the raw clock, and trusts only a `now` within 2 s of it (a
//   reading of this clock just taken); a stale or foreign `now` is not trusted this once and latches
//   nothing (review AB, risk 2).
// Exits never consult it. Never throws, but the guarded clock passes on the raw clock's own error.
import type { MonoClock, WallClock } from '../core/clock.ts';
import type { ChainTimeReading } from '../chain/time.ts';
import { slot as asSlot, type Slot } from '../core/solana.ts';

declare const guarded: unique symbol;
/** The raw wall clock, branded: minted only here (R11). */
export interface GuardedClock extends WallClock {
  readonly [guarded]: true;
}

/** Contract 8's verdict on one clock reading, as a yes or no (the settings and jump steps need no more). */
export interface TimeGuard {
  trusted(now: number): boolean;
}

export type TimeVerdict = 'trusted' | 'no-reading' | 'stale-reading' | 'wall-mono-drift' | 'chain-suspect' | 'wall-mono-skew' | 'chain-skew';

/** What the observation needs: the verdict, to store a halt. */
export interface VerdictGuard extends TimeGuard {
  verdict(now: number): TimeVerdict;
}

export interface TimeGuardParts {
  readonly clock: GuardedClock;
  readonly guard: VerdictGuard;
  /** Each chainTime reading (chain/client.ts); no reading, an unusable or an older one is ignored (s.28). */
  note(r: ChainTimeReading): void;
}

export const TIME_GUARD_RULES = Object.freeze({
  /** A reading older than this (monotonic) is stale: entries off. */
  staleReadingMs: 600_000,
  /** Wall against monotonic, more than this: entries off... */
  driftOffMs: 2_000,
  /** ...more than this: a halt. */
  driftHaltMs: 10_000,
  /** Entries come back once the drift has stayed under this... */
  driftClearMs: 1_000,
  /** ...for this long. */
  driftClearForMs: 300_000,
  /** Wall time against a block's time, more than this: entries off, and a halt once confirmed (D16, D18). */
  chainSkewMs: 60_000,
  /** A second skewed reading confirms the first only this long after it or later (monotonic; D18)... */
  chainConfirmGapMs: 60_000,
  /** ...and at most this long after it; for as long, entries stay off (review AC, risk 1). */
  chainSuspectForMs: 1_800_000,
});

export type TimeAction = 'none' | 'entries-off' | 'halt';

/** RISK_POLICY s.8's CLOCK row: what the app does with each verdict (entries only; exits never ask). */
export const VERDICT_ACTIONS: Readonly<Record<TimeVerdict, TimeAction>> = Object.freeze({
  trusted: 'none',
  'no-reading': 'entries-off',
  'stale-reading': 'entries-off',
  'wall-mono-drift': 'entries-off',
  'chain-suspect': 'entries-off',
  'wall-mono-skew': 'halt',
  'chain-skew': 'halt',
});

const R = TIME_GUARD_RULES;

interface Reading {
  readonly slot: Slot;
  readonly blockTimeMs: number;
  readonly wallAtMs: number;
  readonly monoAtMs: number;
}

const hasFn = (v: unknown, member: string): boolean => typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>)[member] === 'function';
const isWall = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isMono = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const slotOrNull = (v: unknown): Slot | null => {
  try {
    return asSlot(v);
  } catch {
    return null;
  }
};

/** A good reading's numbers, or null. Read field by field: a reading is never trusted for its shape. */
function usable(r: unknown): Reading | null {
  if (typeof r !== 'object' || r === null || (r as { readonly kind?: unknown }).kind !== 'time') {
    return null;
  }
  const { slot, blockTimeMs, wallAtMs, monoAtMs } = r as { readonly [K in keyof Reading]?: unknown };
  const s = slotOrNull(slot);
  return s !== null && isWall(blockTimeMs) && isWall(wallAtMs) && isMono(monoAtMs) ? { slot: s, blockTimeMs, wallAtMs, monoAtMs } : null;
}

export function createTimeGuard(o: { readonly raw: WallClock; readonly mono: MonoClock }): TimeGuardParts {
  const { raw, mono } = o;
  if (!hasFn(raw, 'now') || !hasFn(mono, 'nowMs')) {
    throw new TypeError('a time guard needs a wall clock and a monotonic clock');
  }
  const wall0 = raw.now();
  const mono0 = mono.nowMs();
  if (!isWall(wall0) || !isMono(mono0)) {
    throw new TypeError('a time guard needs a wall clock of whole milliseconds and a finite monotonic clock');
  }
  /** The pair the drift is measured from: the guard's start, then each good reading's receipt. */
  let base = { wall: wall0, mono: mono0 };
  /** The last good reading (within 60 s of its block time): the one the stale rule judges. */
  let reading: Reading | null = null;
  /** The skewed reading that started the current suspicion (D18): for 30 minutes from its receipt. */
  let suspect: Reading | null = null;
  /** The newest usable reading noted, good or skewed (monotonic): an older one is ignored. */
  let newestMono = Number.NEGATIVE_INFINITY;
  let halted: 'wall-mono-skew' | 'chain-skew' | null = null;
  let drifting = false;
  /** While drifting: the monotonic time the drift was last seen at 1 s or more. */
  let driftSeenAt = 0;

  const readMono = (): number => {
    try {
      return mono.nowMs();
    } catch {
      return Number.NaN;
    }
  };

  /** One pair of readings of the two clocks, taken together. */
  const observe = (wall: number, m: number): void => {
    if (halted !== null) {
      return;
    }
    if (!isWall(wall) || !isMono(m)) {
      halted = 'wall-mono-skew'; // a clock that gives no usable number cannot be trusted again
      return;
    }
    const drift = Math.abs(wall - base.wall - (m - base.mono));
    if (drift > R.driftHaltMs) {
      halted = 'wall-mono-skew';
    } else if (drift > R.driftOffMs || (drifting && drift >= R.driftClearMs)) {
      drifting = true;
      driftSeenAt = m;
    } else if (drifting && m - driftSeenAt >= R.driftClearForMs) {
      drifting = false;
    }
  };

  const clock = Object.freeze({
    now: (): number => {
      let wall: number;
      try {
        wall = raw.now();
      } catch (e) {
        halted ??= 'wall-mono-skew';
        throw e;
      }
      observe(wall, readMono());
      return wall;
    },
  }) as GuardedClock;

  const verdict = (now: number): TimeVerdict => {
    let wall: number;
    try {
      wall = raw.now();
    } catch {
      halted ??= 'wall-mono-skew';
      return halted;
    }
    const m = readMono();
    observe(wall, m);
    if (halted !== null) {
      return halted;
    }
    if (drifting || !isWall(now) || Math.abs(now - wall) > R.driftOffMs) {
      return 'wall-mono-drift';
    }
    if (suspect !== null && m - suspect.monoAtMs <= R.chainSuspectForMs) {
      return 'chain-suspect';
    }
    if (reading === null) {
      return 'no-reading';
    }
    return m - reading.monoAtMs > R.staleReadingMs ? 'stale-reading' : 'trusted';
  };

  const guard: VerdictGuard = Object.freeze({ verdict, trusted: (now: number): boolean => verdict(now) === 'trusted' });

  const note = (r: ChainTimeReading): void => {
    const u = usable(r);
    if (u === null || u.monoAtMs < newestMono) {
      return;
    }
    newestMono = u.monoAtMs;
    observe(u.wallAtMs, u.monoAtMs); // the drift up to this reading, from the old pair
    if (Math.abs(u.wallAtMs - u.blockTimeMs) <= R.chainSkewMs) {
      reading = u; // a good reading: the fresh one and the drift's anchor; a suspicion runs its 30 minutes
      base = { wall: u.wallAtMs, mono: u.monoAtMs };
      return;
    }
    if (suspect === null || u.monoAtMs - suspect.monoAtMs > R.chainSuspectForMs) {
      suspect = u; // D18: entries off; neither the fresh reading nor an anchor
    } else if (u.monoAtMs - suspect.monoAtMs >= R.chainConfirmGapMs && u.slot > suspect.slot) {
      halted ??= 'chain-skew'; // a second, separate reading agrees
    }
  };

  return Object.freeze({ clock, guard, note });
}
