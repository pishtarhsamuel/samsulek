// One timer chain of the data plane (PHASE3_DESIGN s.21.3, step 3h-2). Pure: every clock and timer is injected.
// - The next timer is set only when a step has ended (its promise settled), so a loop never overlaps itself, and a loop
//   that comes late runs one step, not the ones it missed.
// - The beat is the time of the last step that ended without a throw (the start sets it): app/health.ts reads it, and an
//   old one keeps entries off. A step that throws or rejects is told once and does not move it; the loop goes on.
// - After stop() nothing starts again: no timer is set, and one that still fires does nothing.
import type { MonoClock, Timers } from '../core/clock.ts';

export type LoopName = 'tick' | 'health' | 'p0' | 'p3' | 'tip';

/** A name type of one's own for a loop outside the plane (app/exit-loop.ts, app/run-loop.ts). */
export interface LoopOptions<N extends string = LoopName> {
  readonly name: N;
  readonly everyMs: number;
  readonly timers: Pick<Timers, 'after'>;
  readonly mono: MonoClock;
  step(): void | Promise<void>;
  threw(name: N): void;
}

export interface Loop {
  start(): void;
  stop(): void;
  /** When the last step ended without a throw; the start sets it; null before it. */
  beatMs(): number | null;
  /** When the step now running began; null between steps. */
  busySinceMs(): number | null;
  /** `latestMs`: the worst lateness of a step against its due time. */
  stats(): { readonly steps: number; readonly throws: number; readonly latestMs: number };
}

const hasFn = (v: unknown, name: string): boolean => typeof v === 'object' && v !== null && typeof (v as Readonly<Record<string, unknown>>)[name] === 'function';

/** A TypeError for a missing part, or for a period no timer takes (whole ms from 1). */
export function createLoop<N extends string = LoopName>(o: LoopOptions<N>): Loop {
  const { name, everyMs } = o;
  if (typeof name !== 'string' || !Number.isSafeInteger(everyMs) || everyMs < 1 || !hasFn(o.timers, 'after') || !hasFn(o.mono, 'nowMs') || !hasFn(o, 'step') || !hasFn(o, 'threw')) {
    throw new TypeError('a loop needs a name, a period of whole milliseconds, a timer, a monotonic clock, a step and somebody to tell of a throw');
  }
  let phase: 'new' | 'on' | 'off' = 'new';
  let cancel: (() => void) | null = null;
  let beat: number | null = null;
  let busy: number | null = null;
  let dueAt = 0;
  let steps = 0;
  let throws = 0;
  let latest = 0;

  /** NaN when the clock cannot say: no beat then, and an old beat keeps entries off. */
  const now = (): number => {
    try {
      return o.mono.nowMs();
    } catch {
      return Number.NaN;
    }
  };
  const beaten = (): void => {
    const at = now();
    beat = Number.isFinite(at) ? at : beat;
  };
  const failed = (): void => {
    throws += 1;
    try {
      o.threw(name);
    } catch {
      // whoever listens cannot stop the loop
    }
  };
  const isOn = (): boolean => phase === 'on';

  const arm = (ms: number): void => {
    if (!isOn()) {
      return;
    }
    dueAt = now() + ms;
    try {
      cancel = o.timers.after(ms, fire);
    } catch {
      failed(); // this loop is dead: its beat, or what it fed, goes stale
    }
  };
  const ended = (ok: boolean): void => {
    busy = null;
    if (ok) {
      beaten();
    } else {
      failed();
    }
    arm(everyMs);
  };
  const fire = (): void => {
    if (!isOn() || busy !== null) {
      return;
    }
    cancel = null;
    const at = now();
    busy = at;
    steps += 1;
    latest = Math.max(latest, Number.isFinite(at - dueAt) ? at - dueAt : 0);
    let r: void | Promise<void>;
    try {
      r = o.step();
    } catch {
      ended(false);
      return;
    }
    if (r instanceof Promise) {
      r.then(
        () => {
          ended(true);
        },
        () => {
          ended(false);
        },
      );
      return;
    }
    ended(true);
  };

  return Object.freeze({
    start: (): void => {
      if (phase !== 'new') {
        return;
      }
      phase = 'on';
      beaten();
      arm(0);
    },
    stop: (): void => {
      phase = 'off';
      try {
        cancel?.();
      } catch {
        // a timer that cannot be cancelled does nothing when it fires
      }
      cancel = null;
    },
    beatMs: () => beat,
    busySinceMs: () => busy,
    stats: () => Object.freeze({ steps, throws, latestMs: latest }),
  });
}
