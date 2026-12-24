// The two breakers the data plane does not know (PHASE3_DESIGN s.24.26, step 3k-7a; RISK_POLICY s.7 and s.8):
// - RESOURCES: the run loop is late, stood still or is dead, the monotonic clock cannot be trusted, the bot was started
//   too often, or the free disk space cannot be read. Open for 10 minutes after the last bad moment, then 5 quiet ones.
// - TELEGRAM_DOWN: the owner cannot be reached or heard. Never bound (no token): open for the whole life of the process.
// Made before the engine, which takes them at its start; the run loop feeds them (step, disk), and T1 and the entry step
// ask breakers(), which judges by itself: a dead run loop closes entries without anybody telling it to.
// Both stop entries only; no exit asks them. Quiet is shown as open, without an end time (P248), so no wall clock counts.
import type { MonoClock } from '../core/clock.ts';
import type { BreakerState } from '../risk/blocks.ts';
import type { BreakerSource } from './approve-tx.ts';
import type { AlertSink } from './faults.ts';
import type { HealthLog } from './health.ts';

export const OWN_BREAKER_RULES = Object.freeze({
  /** The run loop's pace (s.24.9). */
  everyMs: 1_000,
  /** RISK_POLICY s.8, RESOURCES: over 5 s late for 30 s; more than 3 restarts in 30 minutes; until 10 minutes are normal. */
  lagMs: 5_000,
  lagForMs: 30_000,
  restartsMax: 3,
  normalMs: 600_000,
  /** P196: a longer gap on either clock is a sleep. */
  gapMs: 60_000,
  /** RISK_POLICY s.7: after a breaker closes, entries wait this long. */
  quietMs: 300_000,
});
const RULES = OWN_BREAKER_RULES;

/** What the Telegram loop says of itself. */
export interface TelegramState {
  ready(): boolean;
  down(): boolean;
}

export interface OwnBreakers extends BreakerSource {
  /** Once, when the Telegram loop exists; a second call or a missing function: TypeError. */
  telegram(t: TelegramState): void;
  /** The run loop, at the begin of each step. */
  step(wallMs: number | null): void;
  /** The run loop, after each look at the free space. */
  disk(known: boolean): void;
  /** Final: RESOURCES stays open. */
  stop(): void;
}

type Name = 'RESOURCES' | 'TELEGRAM_DOWN';
type Phase = 'open' | 'quiet' | 'closed';
type ResourceWhy = 'clock' | 'restarts' | 'slept' | 'lag' | 'disk-unknown';

const ALERT_OF: Readonly<Record<ResourceWhy, string>> = Object.freeze({
  clock: 'loop-late',
  lag: 'loop-late',
  slept: 'slept',
  restarts: 'restart-loop',
  'disk-unknown': 'disk-unknown',
});

const hasFn = (v: unknown, name: string): boolean => typeof v === 'object' && v !== null && typeof (v as Readonly<Record<string, unknown>>)[name] === 'function';
const shown = (name: Name): BreakerState => Object.freeze({ name, scope: Object.freeze({ kind: 'all' as const }), until: null });
const RESOURCES = shown('RESOURCES');
const TELEGRAM_DOWN = shown('TELEGRAM_DOWN');
const BOTH: readonly BreakerState[] = Object.freeze([RESOURCES, TELEGRAM_DOWN]);

/** `restarts`: the starts in the 30 minutes before this one; null: unreadable. After this only telegram() can throw. */
export function createOwnBreakers(o: { readonly mono: MonoClock; readonly alerts: AlertSink; readonly log: HealthLog; readonly restarts: number | null }): OwnBreakers {
  const { mono, alerts, log, restarts } = o;
  if (!hasFn(mono, 'nowMs') || !hasFn(alerts, 'alert') || !hasFn(log, 'change') || (restarts !== null && (!Number.isSafeInteger(restarts) || restarts < 0))) {
    throw new TypeError('the own breakers need a monotonic clock, the alerts, the health log and the number of restarts, or null for an unreadable one');
  }

  /** null: the clock cannot say. */
  const monoNow = (): number | null => {
    try {
      const at: unknown = mono.nowMs();
      return typeof at === 'number' && Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  };

  const created = monoNow();
  let starting = true;
  let stopped = false;
  /** The clock was unreadable or went back at the last step: open until a step reads it again. */
  let broken = false;
  let last: number | null = null;
  let lastWall: number | null = null;
  let lagSince: number | null = null;
  let diskKnown = true; // the first look comes in the first step; until then `starting` holds entries
  /** The last bad moment, and the first step on a good clock: the quiet time follows the later of their ends. */
  let lastBad: number | null = null;
  let firstGood = 0;
  let loop: TelegramState | null = null;
  /** Since when Telegram was good at every step; null: it was not at the last one. */
  let heardSince: number | null = null;

  const phases: Record<Name, Phase | null> = { RESOURCES: null, TELEGRAM_DOWN: null };
  /** What was alerted in this opening, and whether anything was since RESOURCES was last closed. */
  const said = new Set<ResourceWhy>();
  let alerted = false;

  const alert = (code: string, severity: 'info' | 'warn', codes?: readonly string[]): void => {
    try {
      alerts.alert(codes === undefined ? { code, severity } : { code, severity, codes: Object.freeze([...codes]) });
    } catch {
      // the breaker holds without its message
    }
  };
  const move = (breaker: Name, to: Phase, why: string): void => {
    if (phases[breaker] === to) {
      return;
    }
    phases[breaker] = to;
    try {
      log.change(Object.freeze({ breaker, venue: null, to, why: to === 'open' ? why : 'normal' }));
    } catch {
      // the log's failure is the log's: a breaker never waits for it
    }
  };

  /** Since when the loop is late, asked at `at`; null: it is not. */
  const lateSince = (at: number): number | null => (last !== null && at - last - RULES.everyMs > RULES.lagMs ? (lagSince ?? last + RULES.everyMs + RULES.lagMs) : null);
  const lags = (since: number | null, at: number): boolean => since !== null && at - since >= RULES.lagForMs;

  const resourcesAt = (at: number): Phase => {
    if (stopped || starting || broken || !diskKnown || lags(lateSince(at), at)) {
      return 'open';
    }
    const normalFrom = lastBad === null ? firstGood : Math.max(firstGood, lastBad + RULES.normalMs);
    return at < normalFrom ? 'open' : at < normalFrom + RULES.quietMs ? 'quiet' : 'closed';
  };
  /** Why Telegram is down now; null: it is not. */
  const telegramWhy = (): string | null => {
    if (loop === null) {
      return 'not-bound';
    }
    try {
      if ((loop.ready() as unknown) !== true) {
        return 'not-ready';
      }
      return (loop.down() as unknown) === false ? null : 'down';
    } catch {
      return 'unreadable';
    }
  };

  /** One bad moment of RESOURCES: news once in each opening, a sleep each time. */
  const bad = (why: ResourceWhy, codes?: readonly string[]): void => {
    if (why === 'slept' || !said.has(why)) {
      said.add(why);
      alerted = true;
      alert(ALERT_OF[why], 'warn', codes);
    }
  };

  const step = (wall: number | null): void => {
    if (stopped) {
      return;
    }
    const at = monoNow();
    if (at === null || (last !== null && at < last)) {
      broken = true;
      last = null;
      lastWall = null;
      lagSince = null;
      heardSince = null;
      bad('clock');
      move('RESOURCES', 'open', 'clock');
      move('TELEGRAM_DOWN', 'open', 'clock');
      return;
    }
    let why: string = 'starting';
    if (broken) {
      broken = false; // it starts afresh here, and this is the last bad moment
      lastBad = at;
      why = 'clock';
    }
    if (starting) {
      starting = false;
      firstGood = at;
      if (restarts === null || restarts > RULES.restartsMax) {
        lastBad = Math.max(lastBad ?? -Infinity, created !== null && created <= at ? created : at);
        why = 'restarts';
        bad('restarts');
      }
    }
    const gap = Math.max(last === null ? 0 : at - last, wall !== null && lastWall !== null ? wall - lastWall : 0);
    const slept = gap > RULES.gapMs;
    if (slept) {
      lastBad = at;
      why = 'slept';
      bad('slept', [`seconds:${Math.floor(gap / 1_000)}`]);
    }
    lagSince = slept ? null : lateSince(at); // a sleep is told as a sleep, not as a late loop too
    if (lags(lagSince, at)) {
      lastBad = at;
      why = 'lag';
      bad('lag');
    }
    if (!diskKnown) {
      lastBad = at;
      why = 'disk-unknown';
      bad('disk-unknown');
    }
    last = at;
    lastWall = wall;

    const phase = resourcesAt(at);
    move('RESOURCES', phase, why);
    if (phase !== 'open') {
      said.clear();
    }
    if (phase === 'closed' && alerted) {
      alerted = false;
      alert('breaker-clear:resources', 'info');
    }

    const down = telegramWhy();
    heardSince = down === null ? (heardSince ?? at) : null;
    move('TELEGRAM_DOWN', heardSince === null ? 'open' : at - heardSince < RULES.quietMs ? 'quiet' : 'closed', down ?? 'normal');
  };

  return Object.freeze({
    telegram: (t: TelegramState): void => {
      if (loop !== null || !hasFn(t, 'ready') || !hasFn(t, 'down')) {
        throw new TypeError('the Telegram loop is bound once, and says whether it is ready and whether it is down');
      }
      loop = t;
    },
    step,
    disk: (known: boolean): void => {
      diskKnown = (known as unknown) === true;
    },
    stop: (): void => {
      if (!stopped) {
        stopped = true;
        move('RESOURCES', 'open', 'stopped');
      }
    },
    breakers: (): readonly BreakerState[] => {
      const at = monoNow();
      if (at === null || starting || broken || (last !== null && at < last)) {
        return BOTH;
      }
      const list: BreakerState[] = [];
      if (resourcesAt(at) !== 'closed') {
        list.push(RESOURCES);
      }
      if (telegramWhy() !== null || heardSince === null || at - heardSince < RULES.quietMs) {
        list.push(TELEGRAM_DOWN);
      }
      return Object.freeze(list);
    },
  });
}
