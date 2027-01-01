// The world of step 3h-6's tests (PHASE3_DESIGN s.21.2, s.21.5, s.21.9, s.21.12's 3h-6 list): the real engine, and the real
// read-only shadow, over the fake provider of data-plane-world.ts. engineWorld was in engine.test.ts until this step.
// - One hand clock for both: the provider's queue of moments holds the plane's timers and the node's answers, and the
//   engine's wall and monotonic clocks are the provider's. T (world.ts) is the wall time when the provider begins.
// - The provider's world makes its own plane; here the plane belongs to the engine or the shadow, so the world is given a
//   stand-in that asks the plane which `join` handed over. Its report() and open() then speak of the engine's plane.
// - `healthy` runs the engine's plane for ten fake minutes, the first moment an entry can pass (s.21.5).
// - `paper` is one coin's paper trade over the engine's own plane: the real entry, exit and paper steps with the plane's pool
//   reads and rent, on the provider's timers.
// - `spiedEngine` loads a copy of app/engine.ts whose makers (createDataPlane, bootStorage, ...) go through a spy: it sees
//   what each was given, and may answer something else. The copy lives in this process's module map only.
// - `slotMs` (P156, PHASE3_DESIGN s.21.21): the provider's chain has a slot every 400 ms; with another slot time, or while
//   `chain.behind` is not 0, a wrapper around the transports and the socket rewrites the slots of what the providers say. The
//   feed's provider always tells the chain's own slot, over HTTP as on the stream; only the node of the reads trails it. data-plane-world.ts is as it was.
// No key, no network, no real time, no file outside a temp folder. Written before the code (D14).
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import type { EngineDeps, EntryRequest } from '../../../src/app/approve-tx.ts';
import type { DataPlane, DataPlaneOptions } from '../../../src/app/data-plane.ts';
import type * as engineFile from '../../../src/app/engine.ts';
import type { PaperEngine, PaperEngineOptions } from '../../../src/app/engine.ts';
import type { HttpRequest, HttpOutcome } from '../../../src/chain/http.ts';
import type { SocketHandlers } from '../../../src/chain/ws.ts';
import { entryStep, type EntryStepDeps, type SafetyVerdict } from '../../../src/app/entry-step.ts';
import { exitStep, type ExitStepDeps } from '../../../src/app/exit-step.ts';
import { createOverlaySource, paperStep, type PaperOrder, type PaperStepDeps } from '../../../src/app/paper-step.ts';
import { nodeFsProbe } from '../../../src/app/run-files.ts';
import { createShadowRunner, type ShadowRunner } from '../../../src/app/shadow-step.ts';
import { SLOT_FEED_DEFAULTS } from '../../../src/app/slots.ts';
import { parseLossless, stringifyLossless, type Json } from '../../../src/core/json.ts';
import { slot } from '../../../src/core/solana.ts';
import { lamports, microLamportsPerCu } from '../../../src/core/units.ts';
import { rollBps } from '../../../src/execution/paper-model.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';
import { insertSnapshot } from '../../../src/storage/repo-observe.ts';
import { setStrategyMode } from '../../../src/storage/repo-owner.ts';
import type { Db } from '../../../src/storage/sqlite.ts';
import { WSOL } from '../risk/fixtures.ts';
import { world as vetWorld, type World as Coin } from '../safety/vet-fixtures.ts';
import { removeDir, tempDir } from '../storage/helpers.ts';
import { BASE, M0, planeWorld, type Knobs, type PlaneWorld } from './data-plane-world.ts';
import { MARKET, SLOT, entryRequest } from './tx-world.ts';
import { T, recordingAlerts, setUpDb, testRng, type RecordingAlerts, type TestRng } from './world.ts';

export const POSIX = process.platform !== 'win32';
export const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

// ---------------------------------------------------------------- the provider without a plane of its own

/** What the engine and the shadow are handed of the provider. */
export type DataParts = PaperEngineOptions['data'];

/** The chain as the two providers tell it. */
export interface Chain {
  readonly slotMs: number;
  /** How many slots the node of the reads trails the chain; a test may change it. */
  behind: bigint;
  /** The chain's slot now: what the feed's provider tells. */
  top(): bigint;
}

export interface Provider {
  readonly chain: Chain;
  readonly net: PlaneWorld;
  readonly data: DataParts;
  /** From here on net.plane, net.report() and net.open() are this plane's. */
  join(p: DataPlane): void;
}

type Fields = Record<string, Json>;
/** The provider's parts with every slot they tell as this chain has it (the provider itself counts 400 ms a slot). */
function retold(net: PlaneWorld, chain: Chain): Pick<DataParts, 'transport' | 'feed'> {
  const { transport, feed } = net.options;
  const same = (): boolean => chain.slotMs === 400 && chain.behind === 0n;
  /** A slot of the provider's own count, at this chain's pace. */
  const paced = (s: bigint): bigint => BASE + ((s - BASE) * 400n) / BigInt(chain.slotMs);
  const finalized = 32n;
  const postTo = (to: DataParts['transport'], trails: () => bigint) => async (r: HttpRequest): Promise<HttpOutcome> => {
    const out = await to.post(r);
    if (same() || out.kind !== 'response' || out.bodyText === null) {
      return out;
    }
    const body = parseLossless(out.bodyText) as Fields;
    const asked = parseLossless(r.bodyText) as { readonly method: string; readonly params: readonly Json[] };
    if (body['result'] === undefined) {
      return out;
    }
    const node = chain.top() - trails(); // the chain at the end of the read
    let result = body['result'] as Json;
    if (asked.method === 'getSlot') {
      result = (asked.params[0] as Fields)['commitment'] === 'finalized' ? node - finalized : node; // the clock's, else a poll's
    } else if (asked.method === 'getMultipleAccounts') {
      const r2 = result as Fields;
      result = { ...r2, context: { ...(r2['context'] as Fields), slot: node } };
    } else if (asked.method === 'getBlockTime') {
      result = BigInt(Math.floor((M0 + Number((asked.params[0] as bigint) - BASE) * chain.slotMs + net.clock.wallShift) / 1_000));
    } else if (asked.method === 'getSignaturesForAddress') {
      result = (result as readonly Fields[]).map((e) => ({ ...e, slot: paced(e['slot'] as bigint) }));
    }
    const bodyText = stringifyLossless({ ...body, result });
    return { ...out, bodyText, bytes: new TextEncoder().encode(bodyText).byteLength };
  };
  const told = (text: string): string => {
    const m = parseLossless(text) as Fields;
    const params = m['params'] as Fields | undefined;
    if (same() || params === undefined) {
      return text;
    }
    const r = params['result'] as Fields;
    const top = chain.top();
    const at = m['method'] === 'slotNotification' ? top : paced((r['context'] as Fields)['slot'] as bigint);
    const result: Json = m['method'] === 'slotNotification' ? { ...r, parent: top - 1n, root: top - finalized, slot: top } : { ...r, context: { ...(r['context'] as Fields), slot: at }, value: { ...(r['value'] as Fields), slot: at } };
    return stringifyLossless({ ...m, params: { ...params, result } });
  };
  return {
    transport: { post: postTo(transport, () => chain.behind) },
    feed: { ...feed, transport: { post: postTo(feed.transport, () => 0n) }, socket: (url: string, h: SocketHandlers) => feed.socket(url, { ...h, message: (text: string) => { h.message(told(text)); } }) },
  };
}

export function provider(knobs: Partial<Knobs> & { readonly wall?: number; readonly slotMs?: number } = {}): Provider {
  const { slotMs = 400, ...own } = knobs;
  let plane: DataPlane | null = null;
  const it = (): DataPlane => {
    assert.ok(plane !== null, 'a plane was handed over (join)');
    return plane;
  };
  const standIn = {
    start: () => {
      it().start();
    },
    stop: () => {
      it().stop();
    },
    breakers: { breakers: () => it().breakers.breakers() },
    report: () => it().report(),
  } as unknown as DataPlane;
  const net = planeWorld({ createDataPlane: () => standIn }, { wall: T, ...own });
  const { endpoint, timers } = net.options;
  const chain: Chain = { slotMs, behind: 0n, top: () => BASE + BigInt(Math.floor((net.clock.mono - M0) / slotMs)) };
  return {
    chain,
    net,
    data: { endpoint, ...retold(net, chain), timers },
    join: (p) => {
      plane = p;
    },
  };
}

/** The coin's accounts on the chain. */
export const serve = (net: PlaneWorld, coin: Coin): void => {
  for (const [k, a] of coin.chain) {
    net.chain.set(k, a);
  }
};

// ---------------------------------------------------------------- the engine

export interface EngineWorld extends Provider {
  readonly dir: string;
  readonly file: string;
  /** The wall clock; `advance` moves both clocks and runs nothing (a plane that was not started has nothing to run). */
  readonly clock: { now(): number; advance(ms: number): void };
  readonly alerts: RecordingAlerts;
  readonly rng: TestRng;
  /** Every token id drawn: one for each token the authority issued. */
  readonly issued: string[];
  readonly fatal: string[];
  readonly options: PaperEngineOptions;
}

/** A data folder with a set-up database (momentum on paper), closed again, and the engine's options. */
export function engineWorld(prepare: (db: Db) => void = () => undefined, seed = 1, knobs: Partial<Knobs> & { readonly slotMs?: number } = {}): EngineWorld {
  const dir = realpathSync(tempDir('fomo-engine-'));
  mkdirSync(path.join(dir, 'run'), { mode: 0o700 });
  mkdirSync(path.join(dir, 'db-copies'), { mode: 0o700 });
  const file = path.join(dir, 'bot.sqlite');
  const db = setUpDb(file);
  db.transaction((tx) => {
    setStrategyMode(tx, T - 1, 'owner-telegram', 'momentum', 'paper');
    insertSnapshot(tx, 'paper', T, lamports(550_000_000n), lamports(550_000_000n)); // the money check T1 needs fresh (6e-2)
  });
  prepare(db);
  db.close();
  const p = provider(knobs);
  const alerts = recordingAlerts();
  const rng = testRng(seed);
  const issued: string[] = [];
  const fatal: string[] = [];
  const options: PaperEngineOptions = {
    boot: {
      dataDir: dir,
      dbFile: 'bot.sqlite',
      copyDir: 'db-copies',
      runDir: 'run',
      platform: process.platform,
      uid: process.getuid?.() ?? null,
      windows: { userProfile: null, oneDriveRoots: [] },
      nodeVersion: 'v26.13.0',
      busyTimeoutMs: 100,
      fs: nodeFsProbe,
      runLock: { held: true },
    },
    wall: p.net.options.rawWall,
    mono: p.net.options.mono, // real time: both move together
    rng: {
      ...rng,
      tokenId: () => {
        const id = rng.tokenId();
        issued.push(id);
        return id;
      },
    },
    alerts,
    marks: { marks: () => new Map() },
    data: p.data,
    log: p.net.options.log,
    breakers: { breakers: () => [] },
    identity: Object.freeze({ wallet: 'OurWallet', wsolMint: WSOL, tokenAccountOf: (mint: string) => `AtaOf${mint}` }),
    slotOptions: { ...SLOT_FEED_DEFAULTS },
    onFatal: (code) => void fatal.push(code),
  };
  return { ...p, dir, file, clock: { now: p.net.options.rawWall.now, advance: p.net.freeze }, alerts, rng, issued, fatal, options };
}

export async function withEngine(w: EngineWorld, fn: (w: EngineWorld) => void | Promise<void>): Promise<void> {
  try {
    await fn(w);
  } finally {
    removeDir(w.dir);
  }
}

/** The descriptors of this process that point at the file (Linux): a closed engine leaves none. */
const openHandles = (file: string): number =>
  readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === file;
    } catch {
      return false;
    }
  }).length;

export const closed = (w: EngineWorld): void => {
  if (process.platform === 'linux') {
    assert.equal(openHandles(w.file), 0, 'the database is closed');
  }
};

/** Both providers report `at`: the slot the fixtures' plans quote near (1,005) unless told otherwise. */
export const atSlot = (e: PaperEngine, at = SLOT): void => {
  e.slotFeed.report('http-2', at);
  e.slotFeed.report('http', at);
};
/** Both providers know the chain's next slot: another node may tell of a slot before the one of the reads answers at it. */
export const nextSlot = (w: EngineWorld, e: PaperEngine): void => {
  atSlot(e, w.chain.top() + 1n);
};
/** From now on the slot feed is told every slot as it begins (the polls of the two providers tell one every 1.7 s each). */
export function everySlot(w: EngineWorld, e: PaperEngine): void {
  const tell = (): void => {
    e.slotFeed.report('http-2', w.chain.top());
    const next = Number(w.chain.top() + 1n - BASE) * w.chain.slotMs; // ms after M0, when the next slot begins
    w.net.at(next, tell);
  };
  tell();
}

// ---------------------------------------------------------------- a healthy plane

/** s.21.5: the first moment an entry can pass, RPC_ERRORS being the last breaker of the start to leave; and a second more. */
export const HEALTHY_MS = 601_000;

/** The money check T1 needs, taken now (it holds for 30 s). */
export function moneyCheck(e: PaperEngine): void {
  e.deps.db.transaction((tx) => insertSnapshot(tx, 'paper', e.deps.clock.now(), lamports(550_000_000n), lamports(550_000_000n)));
}

/** Starts the engine's plane and runs it until nothing but crowd flow's own signal is off; then a fresh money check. */
export async function healthy(w: EngineWorld, e: PaperEngine): Promise<void> {
  w.join(e.data);
  e.data.start();
  await w.net.advance(HEALTHY_MS);
  assert.deepEqual(e.deps.breakers.breakers().map((b) => [b.name, b.until]), [['FOMO_SIGNAL', null]], 'after ten minutes only crowd flow is held off');
  assert.deepEqual([w.alerts.seen.filter((a) => a.severity === 'bug' || a.severity === 'fatal'), e.deps.latch.blocked()], [[], []]);
  moneyCheck(e);
}

/** entryRequest quoted at the feed's slot and stamped now: a momentum buy that passes everything on a healthy engine. */
export function buyNow(e: PaperEngine, over: Partial<EntryRequest> = {}, plan: Partial<OrderPlan> = {}): EntryRequest {
  const feed = e.slotFeed.currentSlot();
  assert.ok(feed !== null, 'the feed knows a slot');
  const at = slot(feed - 5n);
  const now = e.deps.clock.now();
  const quote = Object.freeze({ ...MARKET.quote, slot: at, feeConfigSlot: slot(at - 5n) });
  return entryRequest({ windowStartMs: now - 60_000, inputsAsOf: now - 1_000, ...over, market: { ...MARKET, quote, ...over.market } }, { quoteSlot: at, feeConfigSlot: slot(at - 5n), ...plan });
}

/**
 * The wall clock steps by `ms` while the monotonic one stands, and the chain's next slot comes in on both channels: no loop
 * of the plane has run in between. (Without a new slot a step of 2 s or more makes the slot unknown by itself: R312.)
 */
export function stepWall(w: EngineWorld, e: PaperEngine, ms: number): void {
  w.net.clock.wallShift += ms;
  nextSlot(w, e);
}

/** Moves the clocks on until `p` settles. */
export async function settled<X>(net: PlaneWorld, p: Promise<X>, maxMs = 60_000): Promise<X> {
  let got: { readonly v: X } | null = null;
  let threw: { readonly e: unknown } | null = null;
  p.then(
    (v) => {
      got = { v };
    },
    (e: unknown) => {
      threw = { e };
    },
  );
  for (let ms = 0; ms <= maxMs; ms += 250) {
    await net.advance(ms === 0 ? 0 : 250);
    const [ok, bad] = [got, threw] as [{ readonly v: X } | null, { readonly e: unknown } | null];
    if (bad !== null) {
      throw bad.e;
    }
    if (ok !== null) {
      return ok.v;
    }
  }
  return assert.fail(`nothing came of it in ${String(maxMs)} ms`);
}

// ---------------------------------------------------------------- one coin's paper trade on the engine's plane

const seedOf = (i: number): string => `sd_${i.toString(16).padStart(32, '0')}`;
const seedWhere = (ok: (s: string) => boolean): string => {
  let i = 1;
  while (!ok(seedOf(i))) {
    i += 1;
  }
  return seedOf(i);
};
/** Paper seeds: lands at its first attempt whatever the model asks; fails all three at the default 2,000 bps. */
export const LANDS = seedWhere((s) => rollBps(s, 1) >= 9_500);
export const FAILS = seedWhere((s) => [1, 2, 3].every((n) => rollBps(s, n) < 2_000));

/** What one run of the executor asked, with the time of each (ms after the run's start). */
export interface Asked {
  /** The age of the decision's inputs when the run began (D); null: unknown. */
  readonly age: number | null;
  readonly quoteSlot: bigint;
  /** What the slot feed said: A at the start, then S0 and S1 of each attempt (P156 item 2). */
  readonly feeds: { readonly at: number; readonly slot: bigint | null }[];
  /** Each pool read: when it went, its floor, the node's slot when it answered, and the state's slot that came of it. */
  readonly reads: { readonly at: number; readonly minSlot: bigint; readonly priority: string; readonly node: bigint; readonly got: bigint | null }[];
  /** The waits it set. */
  readonly waits: { readonly at: number; readonly ms: number }[];
}

export interface Paper {
  readonly coin: Coin;
  /** The entry step to T1, approved; its inputs are of this moment, or `age` ms old, or of an unknown time. */
  buy(age?: number | null): Promise<PaperOrder>;
  /** The exit step to T1, approved; its inputs are of this moment unless told otherwise. */
  sell(positionId: string, inputsAsOf?: number | null): Promise<PaperOrder>;
  /** The paper step to its booked end. */
  run(o: PaperOrder): Promise<{ readonly orderId: string; readonly fill: string; readonly status: string }>;
  /** Called as the settle of attempt n ends (n from 1): the moment before S1, the gate, the window and the read (P156). */
  before: (n: number) => void;
  /** What the last run asked. */
  asked(): Asked;
  /** The 2x shadow of every order, when `paper` was told to run it. */
  readonly shadow: ShadowRunner;
}
const NO_SHADOW: ShadowRunner = { start: () => ({ done: () => undefined }), pending: () => 0, idle: () => Promise.resolve() };

/**
 * The paper trade of one PumpSwap coin: the plane's pool reads and rent, the provider's timers, the engine's ids. `index` is the
 * coin's; `twice` runs the real 2x shadow beside each order, on the plane's pool reads at P3.
 */
export function paper(w: EngineWorld, e: PaperEngine, seed: string, deps: EngineDeps = e.deps, o: { readonly index?: number; readonly twice?: boolean } = {}): Paper {
  const coin = vetWorld({ index: o.index ?? 0, venue: 'pumpswap' });
  serve(w.net, coin);
  const pool: SafetyVerdict['pool'] = Object.freeze({ id: coin.pool, venue: 'pumpswap', quoteMint: WSOL });
  const verdict: SafetyVerdict = Object.freeze({ pool, poolMinTrade: lamports(20_000_000n), newPositionP95ExitCost: lamports(125_000n), wsolHelper: false, tokenAccountBytes: 165 });
  const fees = { p75: () => microLamportsPerCu(100_000n) };
  const pools = e.data.pools;
  const entry: EntryStepDeps = { engine: deps, pools, fees, accountRent: e.data.rent, cost: { costBpsAt: () => 450 }, observe: () => undefined, ids: e.ids };
  const exit: ExitStepDeps = { engine: deps, pools, fees, overlays: createOverlaySource(deps), ids: e.ids };
  let settles = 0;
  let asked: Asked = { age: null, quoteSlot: 0n, feeds: [], reads: [], waits: [] };
  let start = 0;
  const since = (): number => w.net.clock.mono - start;
  const step = {
    engine: deps,
    redeemer: e.redeemer,
    exec: {
      pools: {
        read: async (...[want, minSlot, priority]: Parameters<typeof pools.read>) => {
          const [at, list] = [since(), asked.reads];
          const got = await pools.read(want, minSlot, priority);
          list.push({ at, minSlot, priority, node: w.chain.top() - w.chain.behind, got: got?.contextSlot ?? null });
          return got;
        },
      },
      fees,
      timers: {
        after: (ms: number, fn: () => void) => {
          asked.waits.push({ at: since(), ms });
          // the settle is the wait after S0. Its length does not tell it: after an attempt that read nothing the next wait is 1,000 ms too
          const settle = asked.feeds.length % 2 === 0;
          return w.data.timers.after(ms, () => {
            if (settle) {
              settles += 1;
              p.before(settles);
            }
            fn();
          });
        },
        timeoutSignal: w.data.timers.timeoutSignal,
      },
      mono: w.options.mono,
      slots: {
        currentSlot: () => {
          const s = e.slotFeed.currentSlot();
          asked.feeds.push({ at: since(), slot: s });
          return s;
        },
      },
    },
    decisions: { write: () => undefined },
    ids: { seedId: () => seed },
    running: new Set<string>(),
    shadow: o.twice === true ? createShadowRunner({ engine: deps, exec: { pools, fees, timers: w.data.timers, mono: w.options.mono, slots: e.slotFeed } }) : NO_SHADOW,
  } as unknown as PaperStepDeps;
  /** The feed at a slot the coming read's state is not past: the chain's next one, or its own when the node trails it. */
  const known = (): void => {
    atSlot(e, w.chain.top() + (w.chain.behind === 0n ? 1n : 0n));
  };
  const p: Paper = {
    coin,
    before: () => undefined,
    asked: () => asked,
    shadow: step.shadow,
    buy: async (age = 0) => {
      known();
      const now = deps.clock.now();
      const signal = { strategy: 'momentum', mint: coin.mint, creator: coin.creator, sizeHint: 'normal', windowStartMs: now - 60_000, confidenceBps: 7_500, inputsAsOf: age === null ? null : now - age, reasons: ['flow-up'], inputs: {} } as const;
      const out = await settled(w.net, entryStep(entry, signal, verdict));
      assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
      return { kind: 'entry', request: out.request, outcome: out.outcome };
    },
    sell: async (positionId, inputsAsOf = deps.clock.now()) => {
      known();
      const signal = { positionId, fractionBps: 10_000, urgency: 'normal', reasons: ['take-profit'], inputs: {}, inputsAsOf, origin: { kind: 'automatic', sellSimPassed: true } } as const;
      const out = await settled(w.net, exitStep(exit, signal, pool));
      assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
      return { kind: 'exit', request: out.request, outcome: out.outcome };
    },
    run: async (o) => {
      settles = 0;
      start = w.net.clock.mono;
      const { inputsAsOf } = o.request;
      asked = { age: inputsAsOf === null ? null : deps.clock.now() - inputsAsOf, quoteSlot: (o.outcome as { readonly plan: OrderPlan }).plan.quoteSlot, feeds: [], reads: [], waits: [] };
      const out = await settled(w.net, paperStep(step, o));
      assert.ok(out.kind === 'settled', show(out));
      return out;
    },
  };
  return p;
}
export const positionOf = (o: PaperOrder): string => (o.outcome as { readonly plan: { readonly positionId: string } }).plan.positionId;

// ---------------------------------------------------------------- a copy of engine.ts that tells what it makes

export type EngineFile = Pick<typeof engineFile, 'startPaperEngine' | 'startReadOnlyShadow'>;
/** `real` and its arguments; answers what the engine gets in its place. */
export type EngineSpy = (maker: string, real: (...args: unknown[]) => unknown, args: unknown[]) => unknown;
const spies = new Map<string, EngineSpy>();
/** Called by the copy's stand-in modules only. */
export function spied(id: string, maker: string, real: (...args: unknown[]) => unknown, args: unknown[]): unknown {
  const spy = spies.get(id);
  assert.ok(spy !== undefined, 'a copy that was loaded here');
  return spy(maker, real, args);
}

const SRC = new URL('../../../src/', import.meta.url).href;
const COPIES = new URL('./engine-copies-not-on-disk/', import.meta.url).href;
/** What an engine or a shadow makes, by file. */
const MAKERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'app/data-plane.ts': ['createDataPlane'],
  'app/time-guard.ts': ['createTimeGuard'],
  'app/slots.ts': ['createSlotFeed'],
  'app/faults.ts': ['createEntryLatch', 'createFaultSink'],
  'app/storage-boot.ts': ['bootStorage'],
  'app/authority.ts': ['createEngineAuthority'],
  'app/run-files.ts': ['createAnchorFile', 'createKillSentinel'],
  'app/exit-watch.ts': ['createExitWatch'],
  'app/records.ts': ['createRecords'],
});
let copies = 0;

/** A copy of app/engine.ts whose makers go through `spy`; every other import is the real module (data-plane-world.ts's way). */
export async function spiedEngine(spy: EngineSpy): Promise<EngineFile> {
  copies += 1;
  const id = `copy-${String(copies)}`;
  spies.set(id, spy);
  const root = `${COPIES}${id}/`;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(root)) {
        return { url: specifier, shortCircuit: true };
      }
      if (context.parentURL !== `${root}app/engine.ts`) {
        return nextResolve(specifier, context);
      }
      const real = nextResolve(specifier, { ...context, parentURL: `${SRC}app/engine.ts` });
      const rel = real.url.startsWith(SRC) ? real.url.slice(SRC.length) : '';
      return Object.hasOwn(MAKERS, rel) ? { url: `${root}${rel}`, shortCircuit: true } : real;
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(root)) {
        return nextLoad(url, context);
      }
      const rel = url.slice(root.length);
      if (rel === 'app/engine.ts') {
        return { ...nextLoad(`${SRC}${rel}`, context), shortCircuit: true };
      }
      const at = JSON.stringify(`${SRC}${rel}`);
      const lines = [`export * from ${at};`, `import * as real from ${at};`, `import { spied } from ${JSON.stringify(import.meta.url)};`];
      for (const maker of MAKERS[rel] ?? []) {
        lines.push(`export const ${maker} = (...args) => spied('${id}', '${maker}', real.${maker}, args);`);
      }
      return { format: 'module', source: lines.join('\n'), shortCircuit: true };
    },
  });
  try {
    return (await import(`${root}app/engine.ts`)) as EngineFile;
  } finally {
    hook.deregister();
  }
}

/** What createDataPlane was given, as its own type. */
export const planeOptions = (args: readonly unknown[]): DataPlaneOptions => args[0] as DataPlaneOptions;
