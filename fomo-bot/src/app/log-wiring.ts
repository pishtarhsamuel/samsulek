// Opens the decision log and makes the process's one writer (PHASE3_DESIGN s.24.26, C44; step 3k-7b), and turns breaker
// changes and the boot's report into lines, stamped by the guarded clock. Codes and counts only. After it is open nothing
// here throws: a clock that does is a run-loop fault, and that line is lost.
import { createDecisionLog, futureDayFiles, type LogFs } from '../ops/decision-log.ts';
import { alertSafely } from './approve-tx.ts';
import { bootLine, createDecisionWriter, feedLines, healthLine, type CountingDecisionWriter, type FeedReport } from './decisions.ts';
import { classify, type AlertSink, type EntryLatch, type FaultSink } from './faults.ts';
import type { HealthLog } from './health.ts';
import type { Clock } from './slots.ts';
import type { BootReport } from './storage-boot.ts';

export interface LogWiring {
  /** The process's one writer. */
  readonly decisions: CountingDecisionWriter;
  readonly health: HealthLog;
  /** Once, after the boot; `restarts` as for the own breakers. */
  boot(r: BootReport, restarts: number | null): void;
  /** How the live feed and the reads did, since the start (C188). */
  feed(r: FeedReport): void;
  close(): void;
}

const hasFns = (v: unknown, ...names: string[]): boolean => typeof v === 'object' && v !== null && names.every((n) => typeof (v as Readonly<Record<string, unknown>>)[n] === 'function');

export function openLog(o: { readonly dir: string; readonly clock: Clock; readonly latch: EntryLatch; readonly alerts: AlertSink; readonly faults: FaultSink; readonly fs?: LogFs }): LogWiring {
  const { dir, clock, latch, alerts, faults, fs } = o;
  if (!hasFns(clock, 'now') || !hasFns(latch, 'set') || !hasFns(alerts, 'alert') || !hasFns(faults, 'report')) {
    throw new TypeError('the decision log needs its folder, the guarded clock, the latch, the alerts and the fault sink');
  }
  const log = createDecisionLog(fs === undefined ? { dir } : { dir, fs });
  const decisions = createDecisionWriter({ log, latch, alerts });
  const safely = (fn: () => void): void => {
    try {
      fn();
    } catch (e) {
      faults.report('run-loop', classify(e));
    }
  };
  return Object.freeze({
    decisions,
    health: Object.freeze({
      change: (c: Parameters<HealthLog['change']>[0]): void => {
        safely(() => decisions.write([healthLine(c, clock.now())]));
      },
    }),
    boot: (r: BootReport, restarts: number | null): void => {
      safely(() => {
        const at = clock.now();
        const futureDays = futureDayFiles(dir, at, fs); // before the line makes today's file
        decisions.write([bootLine(r, { restarts, futureDays }, at)]);
        if (futureDays !== null && futureDays > 0) {
          alertSafely(alerts, latch, { code: 'log-rotation-stopped', severity: 'warn' });
        }
      });
    },
    feed: (r: FeedReport): void => {
      safely(() => {
        decisions.write(feedLines(r, clock.now()));
      });
    },
    close: (): void => {
      log.close();
    },
  });
}
