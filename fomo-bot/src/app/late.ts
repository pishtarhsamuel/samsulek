// Alerts and breaker changes before the Telegram queue and the decision log exist (PHASE3_DESIGN s.24.26, P258; step 3k-7b):
// the oldest 200 of each wait in memory, in order, and go on once `bind` names who takes them; from then on all goes
// straight through. Kept lines get the time of the bind. Nothing here throws but a bad or a second `bind`.
import type { Alert, AlertSink } from './faults.ts';
import type { HealthLog } from './health.ts';

/** s.24.14. */
export const LATE_MAX = 200;

type Change = Parameters<HealthLog['change']>[0];

const hasFn = (v: unknown, name: string): boolean => typeof v === 'object' && v !== null && typeof (v as Readonly<Record<string, unknown>>)[name] === 'function';

interface Late<T> {
  take(item: T): void;
  /** Hands on what waits, then what came in meanwhile; how many were lost. */
  bind(to: (item: T) => void): number;
}

function late<T>(): Late<T> {
  const kept: T[] = [];
  let lost = 0;
  let bound = false;
  let target: ((item: T) => void) | null = null;
  const hand = (to: (item: T) => void, item: T): void => {
    try {
      to(item);
    } catch {
      // whoever takes it lost this one only
    }
  };
  return {
    take: (item) => {
      if (target !== null) {
        hand(target, item);
      } else if (kept.length < LATE_MAX) {
        kept.push(item);
      } else {
        lost += 1;
      }
    },
    bind: (to) => {
      if (bound) {
        throw new TypeError('what waited is handed on once');
      }
      bound = true;
      for (let item = kept.shift(); item !== undefined; item = kept.shift()) {
        hand(to, item);
      }
      target = to;
      return lost;
    },
  };
}

/** `also` (the console) gets every alert at once, bound or not. */
export function lateAlerts(also: AlertSink | null): AlertSink & { bind(to: AlertSink): void } {
  if (also !== null && !hasFn(also, 'alert')) {
    throw new TypeError('the second sink takes alerts, or is null');
  }
  const waiting = late<Alert>();
  return Object.freeze({
    alert: (a: Alert): void => {
      try {
        also?.alert(a);
      } catch {
        // the console's failure is the console's
      }
      waiting.take(a);
    },
    bind: (to: AlertSink): void => {
      if (!hasFn(to, 'alert')) {
        throw new TypeError('the sink takes alerts');
      }
      const lost = waiting.bind((a) => to.alert(a));
      if (lost > 0) {
        waiting.take(Object.freeze({ code: 'alert-queue-overflow', severity: 'warn' }));
      }
    },
  });
}

export function lateHealthLog(): HealthLog & { bind(to: HealthLog): void } {
  const waiting = late<Change>();
  return Object.freeze({
    change: (c: Change): void => {
      waiting.take(c);
    },
    bind: (to: HealthLog): void => {
      if (!hasFn(to, 'change')) {
        throw new TypeError('the health log takes changes');
      }
      waiting.bind((c) => to.change(c));
    },
  });
}
