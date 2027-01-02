// The world of the run loop's tests (docs/PHASE3_DESIGN.md s.24.26, step 3k-7a; written before src/app/run-loop.ts): the exit
// loop's world with the real own breakers and a run loop over it, a settable free space, a chain-time reading a minute, and
// every transaction of the run loop with its statements. Times are milliseconds since the world began, on the monotonic
// clock, as in exit-loop-world.ts. The exit loop is made, not started: a test starts it when it needs it.
import type { HealthLog } from '../../../src/app/health.ts';
import { createOwnBreakers, type OwnBreakers } from '../../../src/app/own-breakers.ts';
import { createRunLoop, type RunLoop, type RunLoopDeps } from '../../../src/app/run-loop.ts';
import { slot } from '../../../src/core/solana.ts';
import type { BreakerName } from '../../../src/risk/blocks.ts';
import { StorageError, type Db, type Tx } from '../../../src/storage/sqlite.ts';
import { M0, MIN, loopWorld, type World } from './exit-loop-world.ts';

export type Change = Parameters<HealthLog['change']>[0] & { readonly at: number };
/** One transaction the run loop began: when, and what it ran. */
export interface RunTx {
  readonly at: number;
  readonly sql: string[];
}
export interface RunWorld {
  readonly w: World;
  readonly loop: RunLoop;
  readonly own: OwnBreakers;
  readonly deps: RunLoopDeps;
  readonly txs: RunTx[];
  readonly changes: Change[];
  /** When the free space was asked for. */
  readonly freeAsked: number[];
  /** When the counts of the feed were written. */
  readonly fed: number[];
  /** When a reconcile wrote its line, with the line's codes. */
  readonly reconciled: { readonly at: number; readonly codes: readonly string[] }[];
  readonly sw: {
    free: number | null | 'throw';
    /** Called at the begin of a transaction with its number from 1; what it throws, the database throws. */
    onTx: ((n: number) => void) | null;
    /** The same before a statement. */
    onSql: ((sql: string) => void) | null;
    readings: boolean;
  };
  /** The chain's time, read now. */
  reading(): void;
  /** The names of the breakers now shown. */
  open(): BreakerName[];
  /** When a statement that begins so ran, one entry each. */
  ran(begin: string): number[];
}
export const SNAPSHOT = 'INSERT INTO equity_snapshots';
export const PRUNE_BANS = 'DELETE FROM entry_bans';
export const PRUNE_REQUESTS = 'DELETE FROM owner_requests';
export const busy = (): never => {
  throw new StorageError('busy', 'injected by the test');
};

export function runWorld(o: { readonly bend?: (d: RunLoopDeps, w: World) => Partial<RunLoopDeps>; readonly readings?: boolean } = {}): RunWorld {
  const w = loopWorld();
  const txs: RunTx[] = [];
  const changes: Change[] = [];
  const freeAsked: number[] = [];
  const fed: number[] = [];
  const reconciled: { at: number; codes: readonly string[] }[] = [];
  const sw: RunWorld['sw'] = { free: 10_000_000_000, onTx: null, onSql: null, readings: o.readings ?? true };

  const real = w.engine.db;
  const db = {
    file: real.file,
    readOnly: false,
    get: (sql: string, ...p: never[]) => real.get(sql, ...p),
    all: (sql: string, ...p: never[]) => real.all(sql, ...p),
    close: () => real.close(),
    transaction: (fn: (tx: Tx) => unknown) => {
      const mine: RunTx = { at: w.at(), sql: [] };
      txs.push(mine);
      sw.onTx?.(txs.length);
      return real.transaction((tx) => {
        const seen = (sql: string): void => {
          sw.onSql?.(sql);
          mine.sql.push(sql);
        };
        const watched: Tx = {
          get: (sql, ...p) => {
            seen(sql);
            return tx.get(sql, ...p);
          },
          all: (sql, ...p) => {
            seen(sql);
            return tx.all(sql, ...p);
          },
          run: (sql, ...p) => {
            seen(sql);
            return tx.run(sql, ...p);
          },
          script: (sql) => tx.script(sql),
        };
        return fn(watched) as never;
      });
    },
  } as unknown as Db;

  const own = createOwnBreakers({ mono: w.deps.mono, alerts: w.engine.alerts, log: { change: (c) => void changes.push({ ...c, at: w.at() }) }, restarts: 0 });
  own.telegram({ ready: () => true, down: () => false });
  const plain: RunLoopDeps = {
    engine: Object.freeze({ ...w.engine, db, breakers: own }),
    guard: w.guard.guard,
    exits: w.loop,
    reconcile: {
      decisions: {
        write: (lines) => {
          for (const l of lines) {
            reconciled.push({ at: w.at(), codes: l.codes });
          }
        },
      },
      ids: w.reconcile.ids,
      running: w.running,
    },
    breakers: own,
    freeBytes: () => {
      freeAsked.push(w.at());
      if (sw.free === 'throw') {
        throw new Error('no free space known');
      }
      return sw.free;
    },
    tellFeed: () => {
      fed.push(w.at());
    },
    mono: w.deps.mono,
    timers: w.deps.timers,
  };
  const deps: RunLoopDeps = { ...plain, ...o.bend?.(plain, w) };

  const reading = (): void => {
    w.guard.note({ kind: 'time', slot: slot(w.currentSlot() ?? 1n), blockTimeMs: w.wall(), wallAtMs: w.wall(), monoAtMs: M0 + w.at() });
  };
  const again = (): void => {
    if (sw.readings) {
      reading();
    }
    w.deps.timers.after(MIN, again);
  };
  w.deps.timers.after(0, again); // before the first step: a test starts the loop later
  return {
    w, loop: createRunLoop(deps), own, deps, txs, changes, freeAsked, fed, reconciled, sw, reading,
    open: () => own.breakers().map((b) => b.name),
    ran: (begin) => txs.flatMap((t) => t.sql.filter((s) => s.startsWith(begin)).map(() => t.at)),
  };
}
