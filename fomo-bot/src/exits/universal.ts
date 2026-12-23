// The rules that sell a position whatever its strategy (docs/PHASE3_DESIGN.md s.24.8 and s.24.22; step 3k-4): the owner's
// order, the rest of a sold position, a pool that loses its SOL, the hard stop, no price for a minute, the time stop. Pure
// arithmetic on facts the exit loop hands in (app/exit-loop.ts, 3k-5); the first rule that matches wins, and each sells
// everything. It never throws, and what is malformed or unknown never counts as a gain: when in doubt it sells too early,
// never too late. The limits are RISK_POLICY's 25 and 26 (tunables) and HARD_CAPS; none is set here but the drop of the
// pool's SOL.
import { HARD_CAPS, TUNABLE_BOUNDS } from '../config/caps.ts';
import type { Tunables } from '../config/tunables.ts';
import { isTimestamp } from '../core/time.ts';
import type { PlanUrgency } from '../risk/plan.ts';

/** ARCHITECTURE s.12: "reserves down over 30% in 1 min". */
export const EXIT_RULES = Object.freeze({ liquidityDropBps: 3_000 });

export interface HeldFacts {
  readonly status: 'open' | 'exiting';
  readonly costBasis: bigint;
  readonly openedAt: number;
  /** The guarded clock; null: it gave no time. */
  readonly now: number | null;
  /** Monotonic ms since the loop first saw the position (P217). */
  readonly watchedMs: number;
  /** What a sale of all its tokens would bring now; null: unknown. */
  readonly value: bigint | null;
  readonly unmarkedMs: number;
  readonly reserveNow: bigint | null;
  readonly reserveHigh60s: bigint | null;
  readonly owner: { readonly kind: 'panic' | 'sell'; readonly requestId: number } | null;
}

export type ExitReason = 'owner-panic' | 'owner-sell' | 'close-rest' | 'liquidity-drop' | 'hard-stop' | 'marks-stale' | 'time-stop';

export interface ExitCall {
  readonly urgency: PlanUrgency;
  readonly reason: ExitReason;
}

export type ExitSettings = Pick<Tunables['exits'], 'hardStopBps' | 'timeStopMin' | 'timeStopMinGainBps'>;

const call = (urgency: PlanUrgency, reason: ExitReason): ExitCall => Object.freeze({ urgency, reason });
const PANIC = call('emergency', 'owner-panic');
const SELL = call('protective', 'owner-sell');
const REST = call('normal', 'close-rest');
const LIQUIDITY = call('emergency', 'liquidity-drop');
const STOP = call('protective', 'hard-stop');
const STALE = call('protective', 'marks-stale');
const TIME = call('normal', 'time-stop');

const FULL = 10_000n;
const MINUTE_MS = 60_000;
const isAmount = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n;
const isSpan = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** The setting, or for one that is no whole number inside its bounds the bound that sells first. */
const setting = (v: unknown, [least, most]: readonly [number, number], first: number): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= least && v <= most ? v : first;

/** The pool's SOL is over 30% below its high: now x 10,000 < high x 7,000; false when either is null or no bigint from 0. */
export function liquidityDropped(now: bigint | null, high: bigint | null): boolean {
  return isAmount(now) && isAmount(high) && now * FULL < high * (FULL - BigInt(EXIT_RULES.liquidityDropBps));
}

/** The longer of the wall clock's and our own watch's time (P217); null when neither can be read. */
function heldMs(f: HeldFacts): number | null {
  const byWall = isTimestamp(f.now) && isTimestamp(f.openedAt) ? f.now - f.openedAt : Number.NaN;
  const known = [byWall, f.watchedMs].filter(isSpan);
  return known.length === 0 ? null : Math.max(...known);
}

/** Whether the position must be sold now, how urgently and why; null: nothing says so. */
export function exitCall(f: HeldFacts, t: ExitSettings): ExitCall | null {
  const owner = (f.owner as { readonly kind?: unknown } | null | undefined)?.kind;
  if (owner === 'panic') {
    return PANIC;
  }
  if (owner === 'sell') {
    return SELL;
  }
  if (f.status === 'exiting') {
    return REST;
  }
  if (liquidityDropped(f.reserveNow, f.reserveHigh60s)) {
    return LIQUIDITY;
  }
  const { hardStopBps, timeStopMin, timeStopMinGainBps } = TUNABLE_BOUNDS.exits;
  const cost = f.costBasis;
  const value = isAmount(f.value) && isAmount(cost) ? f.value : null; // without a cost basis nothing is a gain or a loss
  if (value !== null && value * FULL <= cost * (FULL - BigInt(setting(t.hardStopBps, hardStopBps, hardStopBps[0])))) {
    return STOP;
  }
  if (!isSpan(f.unmarkedMs) || f.unmarkedMs > HARD_CAPS.markProtectiveMs) {
    return STALE;
  }
  const held = heldMs(f);
  if (held !== null && held < setting(t.timeStopMin, timeStopMin, timeStopMin[0]) * MINUTE_MS) {
    return null;
  }
  const gain = BigInt(setting(t.timeStopMinGainBps, timeStopMinGainBps, timeStopMinGainBps[1]));
  return value === null || value * FULL < cost * (FULL + gain) ? TIME : null;
}
