// What the data plane tells the owner (PHASE3_DESIGN s.21.7, step 3h-3): the class of each chain event, and the one limiter
// every other message of it passes. Codes only. A message of one key goes once per 10 minutes; the rest are counted. A
// sink that throws sets the entry latch 'bug', as faults.ts's alertSafely does.
import type { ChainEventCode } from '../chain/events.ts';
import type { ReadMethod } from '../chain/limits.ts';
import type { MonoClock } from '../core/clock.ts';
import type { ProbeVenue } from '../safety/probe.ts';
import type { Alert, AlertSeverity, AlertSink, EntryLatch } from './faults.ts';
import type { LoopName } from './loops.ts';

/** 'count': counted, no message (P134): another alert speaks for it. */
export const CHAIN_ALERTS: Readonly<Record<ChainEventCode, 'count' | AlertSeverity>> = Object.freeze({
  'chain-p0-blind': 'fatal',
  'chain-wrong-cluster': 'fatal',
  'chain-our-bug': 'bug',
  'chain-ticket-bug': 'bug',
  'chain-blocked': 'warn',
  'chain-p0-denied': 'warn',
  'chain-limit-learned': 'warn',
  'chain-budget-80': 'warn',
  'chain-shape': 'warn',
  'chain-rent-formula': 'warn',
  'chain-ws-flapping': 'warn',
  'chain-ws-sub-refused': 'warn',
  'chain-ws-share-recycle': 'warn',
  'chain-429': 'info',
  'chain-unblocked': 'info',
  'chain-api-version': 'info',
  'chain-stale': 'info',
  'chain-ws-stall': 'info',
  'chain-ws-oversize': 'info',
  'chain-ws-unknown-sub': 'info',
  'chain-ws-recycle': 'info',
  'chain-ws-logs-shed': 'info',
  'chain-ws-up': 'count',
  'chain-ws-down': 'count',
  'chain-shed-up': 'count',
  'chain-shed-down': 'count',
  'chain-ws-logs-back': 'count',
  'chain-time-none': 'count',
});

/** Every key the limiter knows: a fixed list, so its memory is bounded. */
export type AlertKey =
  | ChainEventCode
  | 'chain-event-unknown'
  | `chain-p0-blind:${ReadMethod}`
  | 'health-bug'
  | `health-loop-bug:${LoopName}`
  | `loop-stuck:${'p0' | 'p3' | 'tip'}`
  | 'logs-missing'
  | 'stream-share-recycles'
  | `token-refusals:${ReadMethod}`
  | `venue-events-newer:${ProbeVenue}`
  | 'notes-over-limit'
  | 'vet-stuck'
  | 'sell-disabled'
  | 'flow-shared-suspects'
  | 'audit-page-too-large'
  | 'slot-unknown-positions'
  | 'slot-one-channel'
  | 'entry-expired-slot-known'
  | 'money-check-stale'
  | 'second-node-quiet';

export const LIMITER_RULES = Object.freeze({ everyMs: 600_000 });

/** When a message goes (s.21.7). */
export const ALERT_RULES = Object.freeze({
  /** A breaker open since the start is news only after this. */
  startOpenMs: 900_000,
  logsMissingMs: 30_000,
  logsRecycleMs: 60_000,
  recycleEveryMs: 300_000,
  /** C56. */
  shareRecycles: 2,
  shareWindowMs: 900_000,
  /** Longer forms of known events in HEALTH_RULES.venueWindowMs: worth a look, no breaker. */
  newerEvents: 5,
  /** C52: the slot unknown, or known from one channel only, with a position open. */
  slotMs: 30_000,
});

export interface AlertLimiter {
  /** True when it was sent. No key given: the alert's code. */
  send(a: Alert & { readonly code: AlertKey }, key?: AlertKey): boolean;
  suppressed(): number;
}

const hasFn = (v: unknown, name: string): boolean => typeof v === 'object' && v !== null && typeof (v as Readonly<Record<string, unknown>>)[name] === 'function';

/** NaN when it cannot be read: the first message of a key still goes, the next ones wait for a clock. */
const readMono = (mono: MonoClock): number => {
  try {
    const at = mono.nowMs();
    return Number.isFinite(at) ? at : Number.NaN;
  } catch {
    return Number.NaN;
  }
};

export function createAlertLimiter(o: { readonly mono: MonoClock; readonly alerts: AlertSink; readonly latch: Pick<EntryLatch, 'set'> }): AlertLimiter {
  if (!hasFn(o.mono, 'nowMs') || !hasFn(o.alerts, 'alert') || !hasFn(o.latch, 'set')) {
    throw new TypeError('the alert limiter needs a monotonic clock, an alert sink and the entry latch');
  }
  const sentAt = new Map<AlertKey, number>();
  let dropped = 0;
  /** An alert was lost and the latch does not know it yet. */
  let owed = false;
  const latchBug = (): void => {
    if (!owed) {
      return;
    }
    try {
      o.latch.set('bug');
      owed = false;
    } catch {
      // asked again at the next message
    }
  };
  return Object.freeze({
    send: (a: Alert & { readonly code: AlertKey }, key: AlertKey = a.code): boolean => {
      latchBug();
      const now = readMono(o.mono);
      const before = sentAt.get(key);
      if (before !== undefined && !(now - before >= LIMITER_RULES.everyMs)) {
        if (Number.isNaN(before)) {
          sentAt.set(key, now); // sent at a moment no clock could name: counted from now
        }
        dropped += 1;
        return false;
      }
      sentAt.set(key, now);
      try {
        o.alerts.alert(a);
        return true;
      } catch {
        owed = true;
        latchBug();
        return false;
      }
    },
    suppressed: () => dropped,
  });
}
