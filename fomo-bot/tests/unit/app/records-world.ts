// The world of step 3i-3's tests (PHASE3_DESIGN s.22.4): the real createRecords over a migrated database, the real fault sink
// with its latch and its disk-db halt (tx-world.ts), and hand clocks. The database handle is a spy between the two: it counts
// the transactions, keeps every write statement, lets the monotonic clock run while one lasts, and fails where a test says.
// No key, no network, no real time; mints, users and tags are made from a hash. Written before app/records.ts (D14).
import type { Fault, FaultSite } from '../../../src/app/faults.ts';
import { createRecords, type Records } from '../../../src/app/records.ts';
import type { FlowMinuteRecord, FlowMinuteWindow } from '../../../src/fomo/flow.ts';
import type { HourReading } from '../../../src/fomo/anchors.ts';
import type { Address } from '../../../src/core/solana.ts';
import type { Bps, Lamports, SignedLamports } from '../../../src/core/units.ts';
import { StorageError, type Db, type Row, type SqlParam, type StorageErrorCode, type Tx } from '../../../src/storage/sqlite.ts';
import { mintOf } from '../fomo/flow-window-fixtures.ts';
import { txWorld, type TxWorld } from './tx-world.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const PAUSE = 300_000;

/** Where a call of the database fails: as it begins (reads outside a transaction too), at its k-th statement, or at the COMMIT. */
export interface Failure {
  readonly at: 'begin' | 'commit' | number;
  /** A code of storage's own error, or anything else to throw. */
  readonly code: StorageErrorCode | { readonly thrown: unknown };
}
export interface Knobs {
  /** What the monotonic clock says; 'throws': it does. */
  mono: unknown;
  trusted: unknown;
  /** How long each transaction lasts on the monotonic clock: the wait for the lock, and the flush of the COMMIT. */
  waitMs: number;
  flushMs: number;
  fail: Failure | null;
}

export interface RecordsWorld {
  readonly tx: TxWorld;
  readonly db: Db;
  readonly k: Knobs;
  readonly r: Records;
  /** Transactions begun through the handle the records got. */
  readonly begun: () => number;
  /** Every INSERT, UPDATE and DELETE sent through it, in order, with its parameters. */
  readonly ran: { readonly sql: string; readonly params: readonly SqlParam[] }[];
  /** What the fault sink was told, in order. */
  readonly told: { readonly site: FaultSite; readonly f: Fault }[];
  /** The `now` each question to the guard carried. */
  readonly asked: number[];
  /** Both clocks go on. */
  readonly pass: (ms: number) => void;
  /** The mono clock as a number. */
  readonly m: () => number;
  readonly rows: (sql: string) => readonly Row[];
  readonly alertsOf: (code: string) => readonly unknown[];
}

const errorOf = (f: Failure): unknown => (typeof f.code === 'string' ? new StorageError(f.code, 'injected by the test') : f.code.thrown);

/** A handle over `real` that obeys the knobs. */
function spied(real: Db, k: Knobs, ran: RecordsWorld['ran'], began: () => void): Db {
  const pass = (ms: number): void => {
    if (typeof k.mono === 'number') {
      k.mono += ms;
    }
  };
  const start = (): void => {
    if (k.fail?.at === 'begin') {
      throw errorOf(k.fail);
    }
  };
  return {
    file: real.file,
    readOnly: false,
    get: (sql: string, ...p: SqlParam[]) => {
      start();
      return real.get(sql, ...p);
    },
    all: (sql: string, ...p: SqlParam[]) => {
      start();
      return real.all(sql, ...p);
    },
    close: () => {
      real.close();
    },
    transaction: (fn: (tx: Tx) => unknown) => {
      began();
      pass(k.waitMs);
      start();
      let n = 0;
      const hit = (): void => {
        n += 1;
        if (k.fail?.at === n) {
          throw errorOf(k.fail);
        }
      };
      const out = real.transaction((tx) => {
        const got = fn({
          get: (sql, ...p) => {
            hit();
            return tx.get(sql, ...p);
          },
          all: (sql, ...p) => {
            hit();
            return tx.all(sql, ...p);
          },
          run: (sql, ...p) => {
            hit();
            ran.push({ sql, params: p });
            return tx.run(sql, ...p);
          },
          script: (sql) => {
            tx.script(sql);
          },
        });
        pass(k.flushMs);
        if (k.fail?.at === 'commit') {
          throw errorOf(k.fail); // rolled back, as a COMMIT that fails is
        }
        return got as never;
      });
      return out;
    },
  } as unknown as Db;
}

/** `setUp: false`: `db` was set up by a world before this one (a file opened again). */
export function recordsWorld(over: Partial<Knobs> & { readonly db?: Db; readonly setUp?: boolean } = {}): RecordsWorld {
  const { db, setUp = true, ...knobs } = over;
  const tx = db === undefined ? txWorld() : txWorld(db, { setUp });
  const k: Knobs = { mono: 1_000_000, trusted: true, waitMs: 0, flushMs: 0, fail: null, ...knobs };
  const ran: { sql: string; params: readonly SqlParam[] }[] = [];
  const told: { site: FaultSite; f: Fault }[] = [];
  const asked: number[] = [];
  let begun = 0;
  const r = createRecords({
    db: spied(tx.db, k, ran, () => {
      begun += 1;
    }),
    clock: tx.clock,
    guard: {
      trusted: (now) => {
        asked.push(now);
        return k.trusted as boolean;
      },
    },
    mono: {
      nowMs: () => {
        if (k.mono === 'throws') {
          throw new Error('no monotonic clock');
        }
        return k.mono as number;
      },
    },
    faults: {
      report: (site, f) => {
        told.push({ site, f });
        tx.deps.faults.report(site, f);
      },
    },
    alerts: tx.alerts,
  });
  return {
    tx,
    db: tx.db,
    k,
    r,
    begun: () => begun,
    ran,
    told,
    asked,
    pass: (ms) => {
      tx.clock.advance(ms);
      k.mono = (k.mono as number) + ms;
    },
    m: () => k.mono as number,
    rows: (sql) => tx.db.all(sql).map((r) => ({ ...r })), // node:sqlite's rows have no prototype
    alertsOf: (code) => tx.alerts.seen.filter((a) => a.code === code),
  };
}

/** Every cell of every table, as one text (helpers.ts's dump sorts by a rowid that flow_minutes does not have). */
export function everyCell(db: Db): string {
  const tables = db.all("SELECT name FROM sqlite_schema WHERE type = 'table'").map((t) => String(t['name']));
  return JSON.stringify(tables.map((t) => [t, db.all(`SELECT * FROM "${t}"`)]), (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

// ---------------------------------------------------------------- minute records

export type WindowOver = Partial<Record<keyof FlowMinuteWindow, unknown>>;

/** One window with numbers of its own: each field another number, so a swapped one is seen. */
export function windowOf(minutes: 1 | 5 | 15, over: WindowOver = {}): FlowMinuteWindow {
  const base = 100 * minutes;
  return Object.freeze({
    minutes,
    complete: true,
    gapFree: false,
    why: 'audited',
    coverageBps: 9_990 as Bps,
    gaps: Object.freeze(['stream-down'] as const),
    legs: base + 50,
    buys: base + 1,
    sells: 49,
    lateTrades: 3,
    legsWithUser: base + 48,
    noUserLegs: 2,
    distinctBuyers: base + 4,
    distinctSellers: base + 5,
    unsizedLegs: 1,
    leftOutLegs: base + 6,
    solLegs: base + 7,
    solLegShareBps: 9_000 as Bps,
    buyLamports: BigInt(base + 8) as Lamports,
    sellLamports: BigInt(base + 9) as Lamports,
    netLamports: -1n as SignedLamports,
    medianBuyLamports: BigInt(base + 10) as Lamports,
    topBuyerShareBps: (base + 11) as Bps,
    sameSlotBuyShareBps: (base + 12) as Bps,
    identicalSizeShareBps: (base + 13) as Bps,
    ...over,
  }) as FlowMinuteWindow;
}
/** A coin whose 5-minute window has these buyers and legs. */
export function minuteOf(mint: Address | number, buyers = 3, legs = 9, over: { readonly one?: WindowOver; readonly five?: WindowOver; readonly fifteen?: WindowOver; readonly accelerationBps?: number | null } = {}): FlowMinuteRecord {
  const parts = { buys: Math.min(1, legs), noUserLegs: 0, solLegs: 0 };
  return Object.freeze({
    mint: typeof mint === 'number' ? mintOf(mint) : mint,
    atMono: 777_777,
    accelerationBps: over.accelerationBps === undefined ? 12_345 : over.accelerationBps,
    windows: Object.freeze([windowOf(1, over.one), windowOf(5, { ...parts, legs, distinctBuyers: buyers, ...over.five }), windowOf(15, over.fifteen)]),
  });
}

/** The reading of the hour that began `ago` hours before the hour of `now`. */
export const hourOf = (now: number, ago: number, over: Partial<Record<keyof HourReading, unknown>> = {}): HourReading =>
  Object.freeze({ hourUtcMs: Math.floor(now / HOUR) * HOUR - ago * HOUR, markerPerMin: 60 + ago, decodeShareBps: 9_900, signerRatioBps: 8_800 + ago, feeRatioBps: null, ...over }) as HourReading;
