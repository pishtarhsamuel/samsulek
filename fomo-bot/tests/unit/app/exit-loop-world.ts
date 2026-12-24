// The world of the exit loop's tests (docs/PHASE3_DESIGN.md s.24.23, step 3k-5b; written before src/app/exit-loop.ts): one
// time line that moves both clocks, the timers and the slot feed; pools a test sets, whose every read is kept; the real exit
// step, T1, paper step, T2, T3 and mark book on a migrated database (in memory, or a file that a second process opens
// again); the owner's orders as confirmed rows; and recorders for the alerts, the exit watch and the faults. Every address
// is made up here. `at` is milliseconds since the world began, on the monotonic clock.
import assert from 'node:assert/strict';
import { persistHaltTx, type EngineDeps, type StoreDeps } from '../../../src/app/approve-tx.ts';
import { createEngineAuthority } from '../../../src/app/authority.ts';
import { createExitLoop, type ExitLoop, type ExitLoopDeps, type HeldOutcome, type HeldRequest } from '../../../src/app/exit-loop.ts';
import type { ExitStepDeps } from '../../../src/app/exit-step.ts';
import { createExitWatch } from '../../../src/app/exit-watch.ts';
import { createEntryLatch, createFaultSink, type Alert, type EntryLatch } from '../../../src/app/faults.ts';
import { createMarkBook, type MarkBook } from '../../../src/app/marks.ts';
import { createOverlaySource, type PaperStepDeps } from '../../../src/app/paper-step.ts';
import type { PoolReadCode, PoolReadWhy } from '../../../src/app/pool-reader.ts';
import type { ReconcileDeps } from '../../../src/app/reconcile-tx.ts';
import { createTimeGuard, type TimeGuardParts } from '../../../src/app/time-guard.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { slot, type Address, type Slot } from '../../../src/core/solana.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits } from '../../../src/core/units.ts';
import { exactOut, rollBps, type PoolRead, type ReadTarget } from '../../../src/execution/paper-model.ts';
import type { Venue } from '../../../src/risk/plan.ts';
import { readPosition } from '../../../src/storage/repo-book.ts';
import { StorageError, type Db, type Tx } from '../../../src/storage/sqlite.ts';
import { canonicalPoolPda } from '../../../src/venues/pda.ts';
import { WSOL } from '../../../src/venues/programs.ts';
import { fileDb } from '../storage/helpers.ts';
import { exitOrder, landBuy, type ExitOrder } from '../storage/landed-buy.ts';
import { confirmed, overDb, pair, rowOf, sql } from '../storage/requests-world.ts';
import { memoryAnchors } from './tx-world.ts';
import { T, setUpDb, testRng, testSentinel, type TestSentinel } from './world.ts';

/** The monotonic clock when a world begins: whole seconds, and not zero. */
export const M0 = 5_000_000;
const SLOT_MS = 214; // the pace the paper executor's own tests use
const FIRST_SLOT = 100_000n;
export const MIN = 60_000;
export const HOUR = 3_600_000;

/** What all tokens of a position bring at a sale, less one exit's fee; the buy cost 15,000 lamports. */
export const GOOD = 10_000_000n; // no rule sells: no loss, and far over the 10%
export const FLAT = 15_000n; // the time stop after 30 minutes
export const LOSS = 5_000n; // the hard stop, at once
const UNITS = 1_000_000_000_000n;
const EXIT_FEE = 125_000n;

export const idOf = (n: number): string => `ps_${n.toString(16).padStart(32, '0')}`;
export const mintOf = (n: number): string => base58Of(new Uint8Array(32).fill(n));
export const poolOf = (n: number): string => base58Of(new Uint8Array(32).fill(100 + n));
export const canonicalOf = (n: number): string => canonicalPoolPda(mintOf(n) as Address, WSOL);
export const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

const FEES = Object.freeze({ lpBps: bps(20), protocolBps: bps(5), creatorBps: bps(75) });
const CURVE_FEES = Object.freeze({ lpBps: bps(0), protocolBps: bps(95), creatorBps: bps(30) });

/** A read whose pool prices on `q`; everything else is fixed. */
function readAt(venue: Venue, pool: string, mint: string, q: bigint, at: bigint): PoolRead {
  const curve = venue === 'pump-curve';
  const fees = Object.freeze({ near: [curve ? CURVE_FEES : FEES], all: [curve ? CURVE_FEES : FEES] });
  return Object.freeze({
    venue,
    pool,
    mint,
    contextSlot: slot(at),
    quoteReserve: lamports(q),
    effectiveQuote: curve ? null : lamports(q),
    tokenReserve: tokenUnits(10n ** 15n),
    fees,
    feeConfigSlot: slot(at),
    curve: curve ? Object.freeze({ virtualQuote: lamports(q), virtualToken: tokenUnits(10n ** 15n), realToken: tokenUnits(9n * 10n ** 14n), complete: false }) : null,
  });
}
/** Our own buy, as the overlay has it in the pool it was bought in (landed-buy.ts: 10,000 lamports in, no venue fee). */
const OWN = Object.freeze({ quoteAdded: 10_000n, quoteRemoved: 0n, tokensRemoved: UNITS, tokensAdded: 0n });
const priced = new Map<string, bigint>();
/** The pool's SOL at which a sale of every token brings exactly `out` lamports. */
function quoteFor(venue: Venue, out: bigint, own: boolean): bigint {
  const key = `${venue}|${out}|${own}`;
  const known = priced.get(key);
  if (known !== undefined) {
    return known;
  }
  let low = 1n;
  let high = 10n ** 13n;
  while (low < high) {
    const mid = (low + high) / 2n;
    const got = exactOut('sell', UNITS, readAt(venue, poolOf(0), mintOf(1), mid, FIRST_SLOT), own ? OWN : { ...OWN, quoteAdded: 0n, tokensRemoved: 0n });
    if (typeof got === 'bigint' && got < out) {
      low = mid + 1n;
    } else {
      high = mid;
    }
  }
  priced.set(key, low);
  return low;
}

export interface PoolState {
  readonly venue: Venue;
  readonly mint: string;
  /** The value of the whole position in this pool, or an answer without a read. */
  value: bigint;
  /** The pool's own SOL as the chain has it, in bps of what it prices on: the liquidity rule's number. */
  solBps: bigint;
  code: PoolReadCode | null;
  /** How long an answer takes; 'never': it does not come. */
  delay: number | 'never';
  /** What the reader does instead of answering. */
  broken: 'throw' | 'reject' | null;
  /** Changes the read before it is handed out (another mint, an old slot). */
  bend: ((r: PoolRead) => unknown) | null;
  judged: boolean;
  /** What the paper executor's own reads give: 'fail' fails every attempt, 'late' lets the order expire. */
  fill: 'ok' | 'fail' | 'late' | 'never';
  /** Bought here: the overlay holds our own buy. */
  readonly own: boolean;
}

export interface ReadCall {
  readonly at: number;
  readonly pool: string;
  readonly venue: string;
  readonly priority: string;
  /** The lowest slot asked for: 0 for a mark. */
  readonly minSlot: bigint;
  readonly sale: boolean;
}
export interface SentAlert extends Alert {
  readonly at: number;
}
export interface StoredSale {
  readonly id: string;
  readonly positionId: string;
  readonly kind: string;
  readonly status: string;
  readonly at: number;
  readonly doneAt: number;
  readonly exitSeq: number;
  readonly reason: string;
  readonly urgency: string;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly inputsAsOf: number | null;
}

/** Seeds whose first roll lands whatever the model says. */
const landing: string[] = [];
function seedAt(i: number): string {
  for (let n = landing.length === 0 ? 1 : Number.parseInt((landing.at(-1) as string).slice(3), 16) + 1; landing.length <= i; n += 1) {
    const s = `sd_${n.toString(16).padStart(32, '0')}`;
    if (rollBps(s, 1) >= 9_500) {
      landing.push(s);
    }
  }
  return landing[i] as string;
}

/** What a dead process meets. */
class Dead extends Error {}

export interface WorldOptions {
  readonly db?: Db;
  /** The wall clock at the beginning (12:00 UTC on 16 November unless given). */
  readonly wall?: number;
  /** The first number of the made-up ids: another for each process on the same file. */
  readonly ids?: number;
  readonly slots?: bigint;
}

export type World = ReturnType<typeof loopWorld>;

export function loopWorld(o: WorldOptions = {}) {
  const raw = o.db ?? setUpDb();
  let mono = M0;
  let wallShift = (o.wall ?? T) - M0;
  const firstSlot = o.slots ?? FIRST_SLOT;
  let ids = o.ids ?? 1;
  let seeds = (o.ids ?? 1) >> 8;
  let dead = false;

  // ---- switches
  const set = {
    /** 'ok', a clock that throws, or one that gives no number. */
    wall: 'ok' as 'ok' | 'throw' | 'nan',
    mono: 'ok' as 'ok' | 'throw' | 'nan',
    /** The executor's own monotonic clock gives no number: a run without a fill. */
    runMono: 'ok' as 'ok' | 'nan',
    slotOff: false,
    /** The feed stands still at this slot. */
    slotHeld: null as bigint | null,
    /** Every transaction waits 5 s and is refused, as on a file another program holds. */
    locked: false,
    /** Every plain read of the loop throws. */
    noReads: false,
    /** Reading where this position was bought fails. */
    noPoolOf: null as string | null,
    alertsDown: false,
    overlay: 'ok' as 'ok' | 'throw' | 'none',
    orderIds: 'ok' as 'ok' | 'throw',
    seedIds: 'ok' as 'ok' | 'bad',
    redeem: 'ok' as 'ok' | 'refuse',
    /** Our token account is another one at every second question: risk refuses each sale. */
    refuse: false,
    why: null as 'provider-blocked' | 'cluster' | 'slot' | null | 'throw',
    held: ((): Promise<HeldOutcome> => Promise.resolve({ kind: 'unclear', code: 'x' })) as (r: HeldRequest) => Promise<HeldOutcome>,
    breakersOpen: false,
    /** What the engine says of the authority's slot (P281), null: nothing known. A function, so that it can throw or lie. */
    slotLead: null as (() => unknown) | null,
    /** Asked at every alert, before it is kept. */
    onAlert: null as ((a: Alert) => void) | null,
  };

  // ---- the time line
  const queue: { due: number; n: number; fn: () => void; off: boolean }[] = [];
  let timerSeq = 0;
  const after = (ms: number, fn: () => void): (() => void) => {
    const item = { due: mono + ms, n: (timerSeq += 1), fn, off: false };
    queue.push(item);
    return () => {
      item.off = true;
    };
  };
  const timers = { after, timeoutSignal: (): AbortSignal => new AbortController().signal };
  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  /** Moves the time line: every timer fires at its time, and all that follows from it is over before the next one. */
  const run = async (ms: number): Promise<void> => {
    const end = mono + ms;
    await settled();
    for (;;) {
      const next = queue.filter((q) => !q.off && q.due <= end).sort((a, b) => a.due - b.due || a.n - b.n)[0];
      if (next === undefined || dead) {
        break;
      }
      next.off = true;
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if ((queue[i] as { off: boolean }).off) {
          queue.splice(i, 1);
        }
      }
      mono = Math.max(mono, next.due);
      next.fn();
      await settled();
    }
    mono = Math.max(mono, end);
  };
  const sinceStart = (): number => mono - M0;
  /** Runs until `at` ms after the beginning. */
  const runTo = (at: number): Promise<void> => run(at - sinceStart());
  /** The computer sleeps, or a clock is set: no timer fires in between. */
  const jump = (by: { readonly mono?: number; readonly wall?: number }): void => {
    const m = by.mono ?? 0;
    mono += m;
    wallShift += (by.wall ?? 0) - m;
  };

  const wallNow = (): number => {
    if (set.wall === 'throw') {
      throw new Error('no wall clock');
    }
    return set.wall === 'nan' ? Number.NaN : mono + wallShift;
  };
  const monoClock = {
    nowMs: (): number => {
      if (set.mono === 'throw') {
        throw new Error('no monotonic clock');
      }
      return set.mono === 'nan' ? Number.NaN : mono;
    },
  };
  const guard: TimeGuardParts = createTimeGuard({ raw: { now: wallNow }, mono: { nowMs: () => mono } });
  const clock = guard.clock;
  const currentSlot = (): bigint | null => (set.slotOff ? null : (set.slotHeld ?? firstSlot + BigInt(Math.floor((mono - M0) / SLOT_MS))));

  // ---- the database: hooks before each transaction, a lock, and a death
  const beforeTx: (() => void)[] = [];
  const afterTx: (() => void)[] = [];
  const txs: { at: number; busy: boolean }[] = [];
  /** `keepDb`: the connection stays open, for a next process on the same database in memory. */
  const die = (keepDb = false): void => {
    if (!dead) {
      dead = true;
      queue.length = 0;
      if (!keepDb) {
        raw.close();
      }
    }
  };
  const alive = (): void => {
    if (dead) {
      throw new Dead('this process is gone');
    }
  };
  let touchedDead = 0;
  let dbReads = 0;
  const plain = <A extends unknown[], R>(fn: (...a: A) => R) =>
    (...a: A): R => {
      if (dead) {
        touchedDead += 1;
      }
      alive();
      dbReads += 1;
      if (set.noReads || (set.noPoolOf !== null && String(a[0]).startsWith('SELECT plan_json') && a.includes(set.noPoolOf))) {
        throw new StorageError('other', 'injected by the test');
      }
      return fn(...a);
    };
  const db = {
    file: raw.file,
    readOnly: false,
    get: plain((...a: Parameters<Db['get']>) => raw.get(...a)),
    all: plain((...a: Parameters<Db['all']>) => raw.all(...a)),
    close: () => raw.close(),
    transaction: (fn: (tx: Tx) => unknown) => {
      if (dead) {
        touchedDead += 1;
      }
      alive();
      beforeTx.shift()?.();
      alive();
      txs.push({ at: sinceStart(), busy: set.locked });
      if (set.locked) {
        mono += 5_000;
        throw new StorageError('busy', 'injected by the test');
      }
      const r = raw.transaction(fn as (tx: Tx) => never);
      afterTx.shift()?.();
      alive();
      return r;
    },
  } as unknown as Db;

  // ---- the engine's parts
  const alerts: SentAlert[] = [];
  const sink = {
    alert: (a: Alert): void => {
      if (set.alertsDown) {
        throw new Error('Telegram is down');
      }
      set.onAlert?.(a);
      alerts.push({ ...a, at: sinceStart() });
    },
  };
  const latch: EntryLatch = createEntryLatch();
  const faults: { at: number; site: string; code: string }[] = [];
  const late: { store: StoreDeps | null } = { store: null };
  const realFaults = createFaultSink({
    latch,
    alerts: sink,
    clock,
    onFatal: () => undefined,
    onDiskTrouble: () => {
      if (late.store !== null && !set.locked) {
        persistHaltTx(late.store, 'disk-db');
      }
    },
  });
  const faultSink: typeof realFaults = {
    report: (site, f) => {
      faults.push({ at: sinceStart(), site, code: f.code });
      realFaults.report(site, f);
    },
  };
  const anchors = memoryAnchors();
  const sentinel: TestSentinel = testSentinel();
  const slots = { currentSlot };
  const next = (prefix: string): string => `${prefix}_${(ids += 1).toString(16).padStart(32, '0')}`;
  const authority = createEngineAuthority({ db, clock, slots, rng: { ...testRng(), tokenId: () => next('tk') }, faults: faultSink, latch, sentinel });
  const gaps: { at: number; graced: boolean }[] = [];
  const book = createMarkBook();
  const marks: MarkBook = Object.freeze({
    ...book,
    gap: (graced: boolean) => {
      gaps.push({ at: sinceStart(), graced });
      book.gap(graced);
    },
  });
  const watchCalls: { at: number; what: 'approved' | 'refused' | 'failed'; id: string }[] = [];
  const watch = createExitWatch({ alerts: sink, clock, latch });
  let asked = 0;
  const engine: EngineDeps = Object.freeze({
    mode: 'paper',
    db,
    clock,
    slots,
    issuer: authority.issuer,
    marks,
    rent: { wsolHelperRent: () => lamports(2_039_280n) },
    breakers: { breakers: () => (set.breakersOpen ? [{ name: 'DATA_STALE' as const, scope: { kind: 'all' as const }, until: null }] : []) },
    identity: Object.freeze({ wallet: 'OurWallet', wsolMint: WSOL, tokenAccountOf: (mint: string) => `${set.refuse && (asked += 1) % 2 === 0 ? 'Another' : 'AtaOf'}${mint}` }),
    sentinel,
    latch,
    faults: faultSink,
    alerts: sink,
    exitWatch: {
      approved: (id: string) => void (watchCalls.push({ at: sinceStart(), what: 'approved', id }), watch.approved(id)),
      refused: (id: string, problems: readonly string[]) => void (watchCalls.push({ at: sinceStart(), what: 'refused', id }), watch.refused(id, problems)),
      failed: (id: string) => void (watchCalls.push({ at: sinceStart(), what: 'failed', id }), watch.failed(id)),
    },
    anchors,
  }) as EngineDeps;
  late.store = engine;

  // ---- the pools
  const pools = new Map<string, PoolState>();
  const reads: ReadCall[] = [];
  const readOf = (id: string, p: PoolState): unknown => {
    const q = p.value < 0n ? 1n : quoteFor(p.venue, p.value + EXIT_FEE, p.own);
    const full = readAt(p.venue, id, p.mint, q, currentSlot() ?? firstSlot + BigInt(Math.floor((mono - M0) / SLOT_MS)));
    // below 0: so little SOL and so many tokens that a sale brings nothing at all
    const r = Object.freeze({ ...full, quoteReserve: lamports((q * p.solBps) / 10_000n), ...(p.value < 0n ? { tokenReserve: tokenUnits(10n ** 19n) } : {}) });
    return p.bend === null ? r : p.bend(r);
  };
  const answerAfter = <A>(ms: number, make: () => A): Promise<A> => (ms === 0 ? Promise.resolve(make()) : new Promise((resolve) => after(ms, () => resolve(make()))));
  const readWhy = (want: ReadTarget, minSlot: Slot, priority: 'P0' | 'P1' | 'P3'): Promise<PoolReadWhy> => {
    reads.push({ at: sinceStart(), pool: want.pool, venue: want.venue, priority, minSlot, sale: minSlot > 0n });
    const p = pools.get(want.pool);
    if (p === undefined || p.venue !== want.venue) {
      return Promise.resolve({ code: 'missing' });
    }
    if (p.broken === 'throw') {
      throw new Error('the reader broke its word');
    }
    if (p.broken === 'reject') {
      return Promise.reject(new Error('the reader broke its word'));
    }
    if (p.delay === 'never') {
      return new Promise(() => undefined);
    }
    return answerAfter(p.delay, () => (p.code === null ? { read: readOf(want.pool, p) as PoolRead, judged: p.judged } : { code: p.code }));
  };
  const runReads: { at: number; pool: string }[] = [];
  const runRead = (want: ReadTarget): Promise<PoolRead | null> => {
    runReads.push({ at: sinceStart(), pool: want.pool });
    const p = pools.get(want.pool);
    if (p === undefined || p.fill === 'fail') {
      return Promise.resolve(null);
    }
    if (p.fill === 'never') {
      return new Promise(() => undefined);
    }
    const r = readOf(want.pool, p) as PoolRead;
    return Promise.resolve(p.fill === 'late' ? { ...r, contextSlot: slot(r.contextSlot + 10_000n) } : r);
  };
  const fees = { p75: () => microLamportsPerCu(100_000n) };
  const orderId = (): string => {
    if (set.orderIds === 'throw') {
      throw new Error('no order id');
    }
    return next('or');
  };
  const overlays = createOverlaySource(engine);
  /** Called when the exit step asks for the overlay: after its own checks, and before T1. */
  const beforeT1: (() => void)[] = [];
  const steps: ExitStepDeps = {
    engine,
    pools: { readWhy },
    fees,
    overlays: {
      overlayOf: (id, pool) => {
        if (set.overlay === 'throw') {
          throw new Error('no overlay');
        }
        return set.overlay === 'none' ? { quoteAdded: 0n, quoteRemoved: 10n ** 15n, tokensRemoved: 0n, tokensAdded: 0n } : overlays.overlayOf(id, pool);
      },
    },
    ids: {
      orderId: () => {
        beforeT1.shift()?.();
        return orderId();
      },
    },
  };
  const running = new Set<string>();
  /** The decision lines written, one entry each. */
  const written: unknown[] = [];
  const decisions = { write: (lines: readonly unknown[]): void => void written.push(...lines) };
  const seedId = (): string => (set.seedIds === 'bad' ? 'no seed' : seedAt((seeds += 1)));
  const paper: PaperStepDeps = {
    engine,
    redeemer: {
      mode: authority.redeemer.mode,
      redeem: (...a: Parameters<typeof authority.redeemer.redeem>) => (set.redeem === 'refuse' ? ({ ok: false, problems: ['expired'] } as unknown as ReturnType<typeof authority.redeemer.redeem>) : authority.redeemer.redeem(...a)),
    },
    exec: { pools: { read: runRead }, fees, timers, mono: { nowMs: () => (set.runMono === 'nan' ? Number.NaN : mono) }, slots },
    decisions,
    ids: { seedId },
    running,
    shadow: { start: () => ({ done: () => undefined }) } as unknown as PaperStepDeps['shadow'],
  };
  const heldCalls: (HeldRequest & { readonly at: number })[] = [];
  /** When the loop asked how far the authority's slot stands above the chain's. */
  const leadCalls: number[] = [];
  const deps: ExitLoopDeps = {
    slotLead: () => {
      leadCalls.push(sinceStart());
      return (set.slotLead === null ? null : set.slotLead()) as bigint | null;
    },
    steps,
    paper,
    marks,
    held: (r) => {
      heldCalls.push({ ...r, at: sinceStart() });
      return set.held(r);
    },
    why: () => {
      if (set.why === 'throw') {
        throw new Error('no cause');
      }
      return set.why;
    },
    mono: monoClock,
    timers: { after },
  };
  const loop: ExitLoop = createExitLoop(deps);

  // ---- positions and orders
  /** The number of the last pair() and of the requests, on this database. */
  const requests = overDb(raw);
  const pairOnce = (): void => {
    if (raw.get('SELECT owner_id FROM telegram_auth WHERE id = 1')?.['owner_id'] == null) {
      pair(requests, undefined, T - 2 * HOUR);
    }
  };
  const wallAt = (): number => mono + wallShift;
  const pool = (id: string, venue: Venue, mint: string, value: bigint, own: boolean): PoolState => {
    const p: PoolState = { venue, mint, value, solBps: 10_000n, code: null, delay: 0, broken: null, bend: null, judged: true, fill: 'ok', own };
    pools.set(id, p);
    return p;
  };
  /** An open position bought `ago` ms before now, its pool worth `value` to us. */
  const buy = (n: number, value = GOOD, more: { readonly ago?: number; readonly venue?: Venue } = {}): PoolState => {
    const { ago = 2 * MIN, venue = 'pumpswap' } = more;
    const openedAt = wallAt() - ago;
    landBuy(raw, { id: idOf(n), mint: mintOf(n), pool: poolOf(n), venue, units: UNITS, openedAt, landedAt: openedAt + Math.min(1_000, Math.max(0, ago)) });
    return pool(poolOf(n), venue, mintOf(n), value, true);
  };
  /** The coin's canonical PumpSwap pool, where a finished curve goes. */
  const newPool = (n: number, value = GOOD): PoolState => pool(canonicalOf(n), 'pumpswap', mintOf(n), value, false);
  /** Every token sold, the account still open. */
  const soldOut = (n: number): void => {
    raw.transaction((tx) => tx.run("UPDATE positions SET status = 'exiting', token_units = '0', tokens_sold = tokens_bought WHERE id = ?", idOf(n)));
  };
  /** The owner's confirmed order `q`: a /panic, or a /sell of position `n`. */
  const order = (q: number, kind: 'panic' | 'sell', n = 1): void => {
    pairOnce();
    confirmed(requests, q, kind, { created_at: wallAt() - 1_000, position_id: kind === 'sell' ? idOf(n) : null });
  };
  const endOf = (q: number): string | null => rowOf(requests, q).outcome;
  const endOrder = (q: number, outcome = 'superseded'): void => {
    sql(requests, 'UPDATE owner_requests SET finished_at = ?, outcome = ? WHERE id = ?', wallAt(), outcome, q);
  };
  /** An exit order of position `n` written past the loop. */
  const wrote = (n: number, status: ExitOrder['status'], more: Partial<ExitOrder> = {}): void => {
    const p = pools.get(poolOf(n)) as PoolState;
    exitOrder(raw, { positionId: idOf(n), pool: poolOf(n), venue: p.venue, status, at: wallAt(), orderId: next('or'), units: 1_000n, ...more });
  };
  const statusOf = (n: number): string => readPosition(raw, idOf(n)).status;
  const SALES =
    "SELECT o.id, o.position_id, o.kind, o.status, o.created_at, o.updated_at, i.exit_seq, i.reasons_json, i.urgency, i.inputs_json, i.inputs_as_of FROM orders AS o JOIN intents AS i ON i.id = o.intent_id WHERE o.kind IN ('sell', 'close-account') ORDER BY o.rowid";
  /** Every stored exit order, oldest first, its times on this time line (while no clock jumped). */
  const sales = (n?: number): StoredSale[] =>
    raw
      .all(SALES)
      .map((r) => ({
        id: r['id'] as string,
        positionId: r['position_id'] as string,
        kind: r['kind'] as string,
        status: r['status'] as string,
        at: Number(r['created_at']) - wallShift - M0,
        doneAt: Number(r['updated_at']) - wallShift - M0,
        exitSeq: Number(r['exit_seq']),
        reason: (JSON.parse(r['reasons_json'] as string) as { readonly reasons: string[] }).reasons.join(','),
        urgency: r['urgency'] as string,
        inputs: JSON.parse(r['inputs_json'] as string) as Record<string, unknown>,
        inputsAsOf: r['inputs_as_of'] === null ? null : Number(r['inputs_as_of']),
      }))
      .filter((s) => n === undefined || s.positionId === idOf(n));
  /** When each try of a sale read its pool. */
  const tries = (id: string | number): number[] => reads.filter((r) => r.sale && r.pool === (typeof id === 'number' ? poolOf(id) : id)).map((r) => r.at);
  const markReads = (id: string | number): number[] => reads.filter((r) => !r.sale && r.pool === (typeof id === 'number' ? poolOf(id) : id)).map((r) => r.at);
  const said = (code: string): SentAlert[] => alerts.filter((a) => a.code === code);
  const numbersUsed = (n: number): number => readPosition(raw, idOf(n)).exitSeq;
  const slotAfter = (ms: number): bigint => firstSlot + BigInt(Math.ceil((mono - M0 + ms) / SLOT_MS));
  const reconcile: ReconcileDeps = { engine, decisions, ids: { seedId }, running };

  return {
    raw, db, set, run, runTo, jump, at: sinceStart, wall: wallAt, guard, engine, deps, steps, paper, marks, loop, latch, sentinel,
    alerts, said, gaps, faults, watchCalls, txs, beforeTx, afterTx, beforeT1, die, isDead: () => dead, touchedDead: () => touchedDead, dbReads: () => dbReads,
    pools, reads, runReads, heldCalls, leadCalls, running, reconcile, written, nextId: () => ids,
    buy, newPool, soldOut, order, endOf, endOrder, wrote, statusOf, sales, tries, markReads, numbersUsed, currentSlot, slotAfter,
  };
}

/** The next process on the same file (null: on the database in memory that `die(true)` left open), `ms` after the last ended. */
export function again(old: World, file: string | null, ms = 5_000): World {
  assert.ok(old.isDead(), 'the first process must be gone');
  const w = loopWorld({ db: file === null ? old.raw : fileDb(file, false), wall: old.wall() + ms, ids: old.nextId() + 4_096, slots: old.slotAfter(ms) });
  for (const [id, p] of old.pools) {
    w.pools.set(id, p);
  }
  return w;
}
