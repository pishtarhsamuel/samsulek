// Step 3h-6 (PHASE3_DESIGN s.21.2, s.21.5, s.21.12's 3h-6 list; C13, C21, C52, C91): the engine and its data plane.
// The engine makes one data plane after its authority, on its own clock, guard, slot feed and latch, and does not start it.
// Its rent and its breakers go to the deps, the caller's breakers beside them. A clock that steps stops the very next buy and
// the next attempt of a buy that runs. Nothing of the plane stops an exit. Everything below runs the real engine and the real
// plane over the fake provider of data-plane-world.ts, on a hand clock. Written before the code (D14).
//
// Planted bugs in mind (P):
//  wiring: P1 the plane made before the boot or the authority; P2 a second time guard or slot feed for it; P3 a latch of its
//    own; P4 openPositions a constant, or a throw of it let through breakers(); P5 the settings read once; P6 the plane
//    started by the engine; P7 a throw of createDataPlane that leaves the database open, or sends no alert or two, or wraps
//    the error; P8 `data` or `log` checked after the boot, or not at all.
//  close(): P9 the database closed first; P10 the plane never stopped.
//  C13: P11 the verdict kept from the last loop's step (in the plane or in the joined list); P12 the list read when the engine
//    starts; P13 2,000 ms refused.
//  breakers: P14 the option in place of the plane's; P15 the plane's alone; P16 merged by name, or ended ones dropped; P17 a
//    throw or a non-list read as "none"; P18 a throw that drops the plane's own.
//  exits: P19 a breaker, the latch or the plane's running asked on the way of an exit; P20 a P0 pool read behind the loops.
//
// Readings (R310 and R311 are in engine.test.ts):
// - R312 The slot feed counts a slot's age on the guarded wall clock, so a step of 2,001 ms also makes the last slot older
//   than its 2,000 ms: the very next approveBuyTx then ends as the error 'slot-unknown' before it reaches the breakers. "Refuses at
//   stage 'blocked' with 'breaker:clock'" is therefore asked right after the chain's next slot came in, with no step of any loop in
//   between; without that slot the test only asks that nothing is approved. (A hole of the design's text: see the report.)
// - R313 "No row written": none in approvals, orders and positions, and no token id drawn. The refusal itself is recorded as
//   every refusal of T1 is: one intent and one decision.
// - R314 A step back is a step: 2,000 ms back does not refuse and 2,001 does. The ledger's money check is written anew after a step
//   back (one from the future is no money check: 'day-state-stale').
// - R315 A wrong part of `data`: an endpoint without its three texts (id, httpUrl, wsUrl), a transport without post, a socket that is
//   no function, timers without after or timeoutSignal.
// - R316 "No list" is anything that is no array. A list with a wrong entry is passed on as it is ("nothing dropped"): T1 refuses
//   such an entry by itself, and the test only asks that no buy passes.
// - R317 openPositions: an open and an exiting position count, a closed one does not. (An opening one is not asked about.) What
//   health does with it is seen from outside: 'slot-one-channel' is told only while a position is held.
// - R318 An exit needs a known slot (T1, exit-step.ts), whatever the plane does. "The data plane stopped" is therefore tested with the
//   slot reported by hand. The plane's pool reader still answers after stop(): the exit's quote and its fills come from there.
// - R319 "Granted in the 10 s after each kind of P0 job": one read at P0 a second, from the first good cluster check (before it the read
//   client answers nobody, C7) until ten seconds after the last kind of job was first asked, and around the hourly check; each
//   answered, with no P0 denial in the report.
// - R320 After close() the plane sends nothing by itself and holds no timer. A read the caller began before may still end; that is the
//   caller's (nothing of it touches the closed database).
// - R321 The entry and the exit step compare the pool's slot with the feed's slot of before the read. The other provider may tell
//   of a slot before the read's node answers at it, so `paper` reports the chain's next slot before either step.
// - R322 (gone with P156, PHASE3_DESIGN s.21.21) The paper executor counted the inputs' age in its read floor and never waited it, so
//   on a chain with real slots an order whose inputs were 200 ms old or more never landed (C121). `paper` stamped its inputs at
//   the decision for that reason; now it takes any age, and the tests at "P156" below hold that every age lands.
// - R397 The node of the reads trails the chain by 0, 4 to 6, 9 or 23 slots there, 23 being the most an entry or exit quote may trail
//   the feed. The other provider never trails: its polls tell a slot every 1.7 s, and `everySlot` gives the slot feed every one.
//   Without it S1 is not above S0 whenever no poll ended in the settle, and such an attempt is 'read-failed' (C191).
// - R398 The real pool reader answers a state below the floor with null and counts it as 'below-min', so over the plane such an
//   attempt is stored as 'read-failed', not 'read-early'. (For C123: the two names do not tell the two causes apart.)
// - R402 "The feed is read three times": the executor asks it at those moments and at no other, so an order of n attempts asks 1 + 2 n
//   times (an attempt that is not waited for, item 8, asks nothing). `paper` tells a settle from a wait by that, and `heldTo` reads A, S0 and S1 off that list.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import fc from 'fast-check';
import { approveBuyTx, approveExitTx, type EngineDeps, type EntryOutcome, type ExitRequest } from '../../../src/app/approve-tx.ts';
import type { DataPlane, DataPlaneOptions } from '../../../src/app/data-plane.ts';
import { startPaperEngine, type PaperEngine, type PaperEngineOptions } from '../../../src/app/engine.ts';
import { LATCH_REASONS } from '../../../src/app/faults.ts';
import { ANCHOR_FILE } from '../../../src/app/run-files.ts';
import { rentFormula } from '../../../src/chain/decode.ts';
import type { ChainTimeReading } from '../../../src/chain/time.ts';
import { GROUP_RULES } from '../../../src/chain/ws-group.ts';
import { nextVersion, type ConfigVersion } from '../../../src/config/changes.ts';
import { decodeTunables, type TunablePath, type Tunables } from '../../../src/config/tunables.ts';
import { slot } from '../../../src/core/solana.ts';
import { BREAKER_NAMES, type BreakerScope, type BreakerState } from '../../../src/risk/blocks.ts';
import { readPosition } from '../../../src/storage/repo-book.ts';
import { readConfigHistory } from '../../../src/storage/repo-config.ts';
import { writeOwnerConfig } from '../../../src/storage/repo-owner.ts';
import { attemptsOf, readFill } from '../../../src/storage/repo-settle.ts';
import { readShadowFill } from '../../../src/storage/repo-shadow.ts';
import { tunablesWith, world as vetWorld, type World as Coin } from '../safety/vet-fixtures.ts';
import { count } from '../storage/helpers.ts';
import { TIMEOUT, isPoll, slotAt, status } from './data-plane-world.ts';
import {
  FAILS,
  LANDS,
  POSIX,
  atSlot,
  buyNow,
  closed,
  engineWorld,
  everySlot,
  healthy,
  moneyCheck,
  nextSlot,
  paper,
  planeOptions,
  positionOf,
  serve,
  settled,
  show,
  spiedEngine,
  stepWall,
  withEngine,
  type Asked,
  type EngineFile,
  type EngineWorld,
} from './engine-world.ts';
import { EXIT_MARKET, SMALL_MARKET, SMALL_PLAN, boughtPosition, exitRequest, openPosition } from './tx-world.ts';
import { T } from './world.ts';

// ---------------------------------------------------------------- shared

type Fn = (w: EngineWorld, e: PaperEngine) => void | Promise<void>;
interface RunOptions {
  readonly w?: EngineWorld;
  readonly over?: Partial<PaperEngineOptions>;
  readonly file?: EngineFile;
}

/** An engine that was started, whose plane was not; closed after `fn`. */
async function engineOf(fn: Fn, o: RunOptions = {}): Promise<void> {
  await withEngine(o.w ?? engineWorld(), async (w) => {
    const e = (o.file ?? { startPaperEngine }).startPaperEngine({ ...w.options, ...o.over });
    w.join(e.data);
    try {
      await fn(w, e);
    } finally {
      e.close();
    }
  });
}
/** The same after ten healthy minutes. */
const onHealthy = (fn: Fn, o: RunOptions = {}): Promise<void> =>
  engineOf(async (w, e) => {
    await healthy(w, e);
    await fn(w, e);
  }, o);

const TABLES = ['approvals', 'orders', 'positions', 'intents', 'risk_decisions'] as const;
const rowsOf = (e: PaperEngine): Record<(typeof TABLES)[number], bigint> => Object.fromEntries(TABLES.map((t) => [t, count(e.deps.db, t)])) as Record<(typeof TABLES)[number], bigint>;
/** kind, stage and reasons of a refusal; kind and code of anything else. */
const said = (o: EntryOutcome): readonly unknown[] => (o.kind === 'refused' ? [o.kind, o.stage, o.reasons] : o.kind === 'error' ? [o.kind, o.code] : [o.kind]);
const approvedBuy = (o: EntryOutcome, why = ''): void => {
  assert.equal(o.kind, 'approved', `${why} ${show(o)}`);
};
/** The one position that is open. */
const readOpen = (e: PaperEngine): string => String(e.deps.db.get("SELECT id FROM positions WHERE status = 'open'")?.['id']);
/** The position closed by hand, as a settled exit leaves it. */
const gone = (e: PaperEngine, id: string): void => {
  e.deps.db.transaction((tx) => tx.run("UPDATE positions SET status = 'closed', token_units = '0', cost_basis = 0, closed_at = ? WHERE id = ?", BigInt(T), id));
};
const OTHER = { positionId: 'ps_new2', mint: 'MintB' } as const;
const ALL = Object.freeze({ kind: 'all' }) as BreakerScope;
const open = (name: BreakerState['name'], scope: BreakerScope = ALL): BreakerState => Object.freeze({ name, scope, until: null });
const namesOf = (e: PaperEngine): readonly string[] => e.deps.breakers.breakers().map((b) => b.name);

/** One of the caller's breaker sources, whose list the test changes. */
function moreBreakers(): { list: unknown; asked: number; readonly source: PaperEngineOptions['breakers'] } {
  const m = {
    list: [] as unknown,
    asked: 0,
    source: {
      breakers: (): readonly BreakerState[] => {
        m.asked += 1;
        if (m.list instanceof Error) {
          throw m.list;
        }
        return m.list as readonly BreakerState[];
      },
    },
  };
  return m;
}

/**
 * A slot every 214 ms, as mainnet has them. Tests in which a paper order must fill run on it: at the provider's own 400 ms none
 * fills any more, as P156's floor counts a slot every 250 ms since the run's start.
 */
const PACE = 214;
const paced = (): EngineWorld => engineWorld(undefined, 1, { slotMs: PACE });
/** Moves the clocks on until the chain is `ms` into a slot. */
const intoSlot = async (w: EngineWorld, ms: number): Promise<void> => {
  const { slotMs } = w.chain;
  await w.net.advance((ms - (w.net.now() % slotMs) + slotMs) % slotMs);
};

// ---------------------------------------------------------------- the wiring

describe('the data plane of the engine: made, not started (s.21.2, s.21.5)', { skip: !POSIX }, () => {
  it('no request, no socket and no timer before start(), for as long as it takes; entries are off meanwhile; start() then asks for the cluster first (P: started by the engine)', async () => {
    await engineOf(async (w, e) => {
      const quiet = (): readonly number[] => [w.net.sent.length, w.net.sockets.length, w.net.timers()];
      assert.deepEqual(quiet(), [0, 0, 0]);
      await w.net.advance(700_000);
      assert.deepEqual(quiet(), [0, 0, 0], 'nor in the next twelve minutes');
      assert.equal(e.data.report().runMs, 0);
      assert.ok(namesOf(e).includes('DATA_STALE'), show(namesOf(e)));
      moneyCheck(e);
      atSlot(e);
      assert.equal(e.deps.rent.wsolHelperRent(), null);
      const o = approveBuyTx(e.deps, buyNow(e));
      assert.deepEqual(said(o), ['error', 'error:rent-unknown'], 'and nothing is bought by an engine whose plane never ran');
      e.data.start();
      await w.net.advance(5_000);
      assert.deepEqual([w.net.sent[0]?.method, w.net.sockets.length], ['getGenesisHash', GROUP_RULES.feeds]);
    });
  });

  it("it gets the engine's one clock, guard and slot feed, the boot's latch, and the caller's clocks, alerts and log; made once, after the authority, with the database open (P: before it; a second guard or feed; a latch of its own)", async () => {
    const made: { readonly maker: string; readonly out: unknown }[] = [];
    const seen: { o: DataPlaneOptions | null; keys: number; rows: bigint } = { o: null, keys: -1, rows: -1n };
    const w = engineWorld();
    const file = await spiedEngine((maker, real, args) => {
      if (maker === 'createDataPlane') {
        seen.o = planeOptions(args);
        seen.keys = w.rng.keys.length;
        seen.rows = count((made.find((m) => m.maker === 'bootStorage')?.out as { readonly db: PaperEngine['deps']['db'] }).db, 'config_versions');
      }
      const out = real(...args);
      made.push({ maker, out });
      return out;
    });
    await engineOf(
      (_w, e) => {
        const order = made.map((m) => m.maker);
        const times = (maker: string): number => order.filter((m) => m === maker).length;
        assert.deepEqual([times('createDataPlane'), times('createTimeGuard'), times('createSlotFeed'), times('createEntryLatch')], [1, 1, 1, 0]);
        assert.ok(order.indexOf('bootStorage') < order.indexOf('createEngineAuthority') && order.indexOf('createEngineAuthority') < order.indexOf('createDataPlane'), order.join());
        assert.deepEqual([seen.keys, seen.rows], [1, 1n], 'the key drawn, the database read');
        const o = seen.o;
        assert.ok(o !== null);
        const guard = made.find((m) => m.maker === 'createTimeGuard')?.out as { readonly clock: unknown; readonly guard: unknown };
        assert.deepEqual([o.clock === e.deps.clock, o.clock === guard.clock, o.time.guard === e.time.guard, o.rawWall === w.options.wall, o.mono === w.options.mono], [true, true, true, true, true]);
        // the rest from outside: what the plane says arrives at the engine's own parts
        const now = o.clock.now();
        const reading: ChainTimeReading = { kind: 'time', slot: slot(1_005n), blockTimeMs: now - 61_000, wallAtMs: now, monoAtMs: w.options.mono.nowMs() };
        o.time.note(reading);
        assert.equal(e.time.guard.verdict(now), 'chain-suspect');
        o.slotFeed.report('stream', 1_005n);
        o.slotFeed.report('http', 1_005n);
        assert.deepEqual([e.slotFeed.currentSlot(), o.slotFeed.currentSlot()], [1_005n, 1_005n]);
        const before = w.alerts.seen.length;
        o.alerts.alert({ code: 'told-by-the-plane', severity: 'info' });
        assert.deepEqual(w.alerts.seen.slice(before).map((a) => a.code), ['told-by-the-plane']);
        o.log.change({ breaker: 'CLOCK', venue: null, to: 'open', why: 'told-by-the-plane' });
        assert.equal(w.net.changes.at(-1)?.what, 'CLOCK open told-by-the-plane');
        o.latch.set('bug');
        assert.deepEqual(e.deps.latch.blocked(), ['bug']);
        const draws = Array.from({ length: 64 }, () => o.random.unitInterval());
        assert.ok(draws.every((d) => d >= 0 && d < 1) && new Set(draws).size > 60, 'real draws in [0, 1)');
      },
      { w, file },
    );
  });

  it('its tags are of this run alone: the same user has another tag in the next engine (D13, A12; P: a fixed key)', async () => {
    const tags: string[] = [];
    const file = await spiedEngine((maker, real, args) => {
      if (maker === 'createDataPlane') {
        tags.push(planeOptions(args).tagger.tag('user', new Uint8Array(32).fill(5)));
      }
      return real(...args);
    });
    await engineOf(() => undefined, { file });
    await engineOf(() => undefined, { file });
    assert.equal(tags.length, 2);
    assert.notEqual(tags[0], tags[1]);
  });

  it("the plane's rent is the deps' rent: null until the chain gave it, then the chain's (item 2)", async () => {
    await onHealthy((_w, e) => {
      assert.equal(e.deps.rent, e.data.rent);
      assert.equal(e.deps.rent.wsolHelperRent(), rentFormula(165));
    });
  });

  it('every change of a breaker goes to the log the caller gave (P: the log of nobody)', async () => {
    await onHealthy((w) => {
      const what = w.net.changes.map((c) => c.what.split(' ').slice(0, 2).join(' '));
      for (const name of ['DATA_STALE', 'RPC_ERRORS', 'CLUSTER', 'CLOCK']) {
        assert.ok(what.includes(`${name} quiet`) && what.includes(`${name} closed`), `${name}: ${what.join()}`);
      }
    });
  });

  it('openPositions is asked of the database: an open and an exiting position count, a closed one does not; closed or broken, nothing leaves breakers() (P: a constant; a throw let through)', async () => {
    const seen: { o: DataPlaneOptions | null } = { o: null };
    const file = await spiedEngine((maker, real, args) => {
      if (maker === 'createDataPlane') {
        seen.o = planeOptions(args);
      }
      return real(...args);
    });
    await engineOf(
      (_w, e) => {
        const o = seen.o;
        assert.ok(o !== null);
        assert.equal(o.openPositions(), 0);
        openPosition(e.deps.db, 'ps_a', 'MintA');
        openPosition(e.deps.db, 'ps_b', 'MintB');
        assert.equal(o.openPositions(), 2);
        e.deps.db.transaction((tx) => tx.run("UPDATE positions SET status = 'exiting' WHERE id = 'ps_a'"));
        assert.equal(o.openPositions(), 2);
        gone(e, 'ps_a');
        assert.equal(o.openPositions(), 1);
        e.close();
        const list = e.deps.breakers.breakers();
        assert.ok(list.some((b) => b.name === 'DATA_STALE' && b.until === null), 'closed: entries stay off');
      },
      { file },
    );
  });

  it("and what health tells of it: one channel left is told only while a position is held (C52), and a database that broke under a running plane is 'some may be held'", async () => {
    // no getSlot gets an answer, a clock try's neither (P299): the stream is the one channel, and no alert for nobody's position
    const run = async (prepare: (e: PaperEngine) => void): Promise<readonly string[]> => {
      let codes: readonly string[] = [];
      await engineOf(async (w, e) => {
        prepare(e);
        w.net.knobs.answer = (s) => (s.method === 'getSlot' ? TIMEOUT : undefined);
        e.data.start();
        await w.net.until(45_000);
        codes = w.alerts.seen.filter((a) => a.code === 'slot-one-channel').map((a) => a.severity);
        assert.ok(e.deps.breakers.breakers().length > 0);
        assert.deepEqual(w.fatal, []);
      });
      return codes;
    };
    assert.deepEqual(await run(() => undefined), []);
    assert.deepEqual(await run((e) => openPosition(e.deps.db, 'ps_a')), ['warn']);
    assert.deepEqual(await run((e) => e.deps.db.close()), ['warn'], 'the database closed under it: read as held, never as none');
  });
});

describe('the settings in force are the database\'s (item 4, C91)', { skip: !POSIX }, () => {
  /** The owner's command, as owner-tx.ts writes it. */
  const change = (e: PaperEngine, values: Tunables): void => {
    const active = readConfigHistory(e.deps.db).at(-1);
    assert.ok(active !== undefined);
    const last: ConfigVersion = { id: active.id, createdAt: active.createdAt, author: active.author, values: decodeTunables(active.valuesJson), changed: active.changed as readonly TunablePath[], undoTo: active.undoTo };
    const now = e.deps.clock.now();
    e.deps.db.transaction((tx) => writeOwnerConfig(tx, now, 'owner-telegram', 'owner:set', { version: nextVersion(last, values, 'owner', now), pending: [], cancelled: [] }));
  };
  const vet = async (w: EngineWorld, e: PaperEngine, coin: Coin) => {
    const v = await settled(w.net, e.data.safety.vet(coin.request));
    assert.ok(v !== 'bad-request');
    return v;
  };

  it('a new settings row empties the vet cache within 10 s, and the way back does too; no row, no change (P: read once at the start; the version of the start kept)', async () => {
    await engineOf(async (w, e) => {
      const coin = vetWorld({ index: 0 });
      serve(w.net, coin);
      e.data.start();
      await w.net.until(25_000);
      const first = await vet(w, e, coin);
      await w.net.advance(21_000);
      assert.equal(await vet(w, e, coin), first, 'two looks at the same row leave it');
      change(e, tunablesWith({ risk: { tokenAgeMs: 600_000 } }));
      await w.net.advance(10_100);
      const second = await vet(w, e, coin);
      assert.notEqual(second, first);
      assert.notEqual(second.ruleVersion, first.ruleVersion, 'and judges by the new row');
      change(e, tunablesWith({}));
      await w.net.advance(10_100);
      const third = await vet(w, e, coin);
      assert.equal(third.ruleVersion, first.ruleVersion);
      assert.notEqual(third, first, 'the old verdict under the same version is gone too');
    });
  });
});

describe('a start that fails at the plane (item 3)', { skip: !POSIX }, () => {
  it('createDataPlane throws: the same error comes through, the database is closed, one alert; the folder starts again after it (P: left open; wrapped; no alert or two)', async () => {
    const boom = new TypeError('no data plane today');
    let boots: { readonly db: PaperEngine['deps']['db'] } | null = null;
    const file = await spiedEngine((maker, real, args) => {
      if (maker === 'createDataPlane') {
        throw boom;
      }
      const out = real(...args);
      if (maker === 'bootStorage') {
        boots = out as { readonly db: PaperEngine['deps']['db'] };
      }
      return out;
    });
    await withEngine(engineWorld(), (w) => {
      assert.throws(() => file.startPaperEngine(w.options), (err: unknown) => err === boom);
      closed(w);
      const db = (boots as { readonly db: PaperEngine['deps']['db'] } | null)?.db;
      assert.ok(db !== undefined);
      assert.throws(() => db.get('SELECT 1 AS one'), 'its own handle is closed');
      assert.deepEqual(w.alerts.seen.filter((a) => a.code === 'engine-start-failed'), [{ code: 'engine-start-failed', severity: 'fatal' }]);
      assert.deepEqual(w.fatal, []);
      const e = startPaperEngine(w.options);
      e.close();
    });
  });

  it('a part of `data` that is missing or wrong, or no log: a TypeError before the boot; no key drawn, no alert, no file touched (item 1; R315; P: found out by the plane, after the boot)', async () => {
    const good = engineWorld();
    const { endpoint, transport, feed, timers } = good.data;
    const { after, timeoutSignal } = timers;
    const data = (over: Record<string, unknown>): Record<string, unknown> => ({ data: { ...good.data, ...over } });
    const without = (key: string): Record<string, unknown> => ({ data: Object.fromEntries(Object.entries(good.data).filter(([k]) => k !== key)) });
    const cases: readonly (readonly [string, Record<string, unknown>])[] = [
      ['data undefined', { data: undefined }],
      ['data null', { data: null }],
      ['data a text', { data: 'mainnet' }],
      ['data empty', { data: {} }],
      ...['endpoint', 'transport', 'feed', 'timers'].flatMap((k) => [[`no ${k}`, without(k)], [`${k} null`, data({ [k]: null })], [`${k} a text`, data({ [k]: 'x' })]] as const),
      ['an endpoint without its texts', data({ endpoint: {} })],
      ['an endpoint without an id', data({ endpoint: { ...endpoint, id: undefined } })],
      ['an endpoint without its web address', data({ endpoint: { ...endpoint, httpUrl: 7 } })],
      ['an endpoint without its stream address', data({ endpoint: { ...endpoint, wsUrl: '' } })],
      ['a transport without post', data({ transport: { get: transport.post } })],
      ...['endpoint', 'transport', 'socket'].flatMap((k) => [[`a feed without its ${k}`, data({ feed: { ...feed, [k]: undefined } })], [`a feed whose ${k} is null`, data({ feed: { ...feed, [k]: null } })]] as const),
      ['a feed of the same provider', data({ feed: { ...feed, endpoint } })],
      ['a feed without its stream address', data({ feed: { ...feed, endpoint: { ...feed.endpoint, wsUrl: '' } } })],
      ['a feed whose transport has no post', data({ feed: { ...feed, transport: { get: feed.transport.post } } })],
      ['a feed whose socket is an object', data({ feed: { ...feed, socket: { socket: feed.socket } } })],
      ['timers without after', data({ timers: { timeoutSignal } })],
      ['timers without timeoutSignal', data({ timers: { after } })],
      ['no log', { log: undefined }],
      ['log null', { log: null }],
      ['log a function', { log: () => undefined }],
      ['log.change no function', { log: { change: true } }],
    ];
    try {
      const files = (): string => JSON.stringify(readdirSync(good.dir, { recursive: true, encoding: 'utf8' }).sort());
      const bytes = readFileSync(good.file);
      const before = files();
      for (const [name, over] of cases) {
        assert.throws(() => startPaperEngine({ ...good.options, ...over } as unknown as PaperEngineOptions), TypeError, name);
        assert.deepEqual([good.rng.keys.length, good.alerts.seen, files() === before], [0, [], true], name);
      }
      assert.ok(readFileSync(good.file).equals(bytes), 'the database is the same to the byte');
      assert.ok(!before.includes(ANCHOR_FILE));
      assert.deepEqual([good.net.sent.length, good.net.sockets.length, good.net.timers()], [0, 0, 0]);
      startPaperEngine(good.options).close(); // the same world is a good one
    } finally {
      await withEngine(good, () => undefined);
    }
  });
});

describe('close(): the plane first, then the database', { skip: !POSIX }, () => {
  it('stop() is called while the database still answers, once it is closed after; twice is harmless (P: the database first; the plane never stopped)', async () => {
    const told: string[] = [];
    let db: PaperEngine['deps']['db'] | null = null;
    const file = await spiedEngine((maker, real, args) => {
      const out = real(...args);
      if (maker === 'bootStorage') {
        db = (out as { readonly db: PaperEngine['deps']['db'] }).db;
      }
      if (maker !== 'createDataPlane') {
        return out;
      }
      const plane = out as DataPlane;
      return Object.freeze({
        ...plane,
        stop: (): void => {
          let answers = false;
          try {
            answers = db?.get('SELECT 1 AS one') !== null;
          } catch {
            // closed already
          }
          told.push(answers ? 'stop, the database open' : 'stop, the database closed');
          plane.stop();
        },
      });
    });
    const w = engineWorld();
    await withEngine(w, async () => {
      const e = file.startPaperEngine(w.options);
      e.data.start();
      await w.net.advance(20_000);
      assert.deepEqual([told, w.net.timers() > 0], [[], true]);
      e.close();
      assert.equal(told[0], 'stop, the database open');
      closed(w);
      assert.throws(() => e.deps.db.get('SELECT 1 AS one'));
      e.close();
      assert.ok(told.slice(1).every((t) => t.startsWith('stop')), 'a second close says no more than stop');
    });
  });

  it('closed in the middle of its work: no timer, the socket ended, not one request more; the answers still on their way change nothing and nothing throws (P: only the database closed)', async () => {
    const w = engineWorld();
    await withEngine(w, async () => {
      const e = startPaperEngine(w.options);
      e.data.start();
      await w.net.until(60_000);
      w.net.knobs.answer = () => 'hang';
      await w.net.advance(90_000);
      assert.ok(w.net.hanging() > 0, 'a request on its way');
      const sent = w.net.sent.length;
      e.close();
      /** Every count but the breakers' times, which run up to the moment of the call. */
      const counts = (): string => {
        const { health, ...rest } = e.data.report();
        return show([rest, health.events]);
      };
      const report = counts();
      const alerts = w.alerts.seen.length;
      assert.equal(w.net.timers(), 0);
      assert.ok(w.net.sockets.every((s) => s.terminatedAt !== null));
      w.net.release();
      await w.net.advance(120_000);
      assert.deepEqual([w.net.sent.length, w.net.timers(), counts(), w.alerts.seen.length], [sent, 0, report, alerts]);
      closed(w);
    });
  });
});

// ---------------------------------------------------------------- C13

describe('C13 (hard): a clock that steps stops the very next buy', { skip: !POSIX }, () => {
  it("healthy: approved. The wall clock 2,001 ms on, the monotonic one where it was: the very next approveBuyTx refuses at 'blocked' with 'breaker:clock' alone; no token, no approval, no order, no position (P: the verdict of the last step kept; the list of the start)", async () => {
    await onHealthy((w, e) => {
      approvedBuy(approveBuyTx(e.deps, buyNow(e)));
      const next = buyNow(e, OTHER);
      const before = rowsOf(e);
      const issued = w.issued.length;
      const steps = show(e.data.report().loops);
      stepWall(w, e, 2_001);
      assert.deepEqual(said(approveBuyTx(e.deps, next)), ['refused', 'blocked', ['breaker:clock']]);
      assert.equal(show(e.data.report().loops), steps, 'no loop ran in between');
      assert.deepEqual(rowsOf(e), { ...before, intents: before.intents + 1n, risk_decisions: before.risk_decisions + 1n }, 'the refusal is recorded, nothing else (R313)');
      assert.equal(w.issued.length, issued, 'no token');
    });
  });

  it('2,000 ms does not refuse, on or back; 2,001 back does (R314; P: 2,000 refused)', async () => {
    for (const [ms, kind] of [[2_000, 'approved'], [-2_000, 'approved'], [-2_001, 'refused']] as const) {
      await onHealthy((w, e) => {
        approvedBuy(approveBuyTx(e.deps, buyNow(e)));
        stepWall(w, e, ms);
        moneyCheck(e);
        const o = approveBuyTx(e.deps, buyNow(e, OTHER));
        assert.equal(o.kind, kind, `${String(ms)}: ${show(o)}`);
        assert.ok(o.kind !== 'refused' || o.reasons.includes('breaker:clock'), show(o));
      });
    }
  });

  it('no step beyond 2,000 ms passes, on or back, at once or after the next slot (R312)', async () => {
    for (const ms of [2_001, 2_500, 9_999, 10_001, 60_000, 86_400_000, -2_001, -10_001, -3_600_000]) {
      await onHealthy((w, e) => {
        const [a, b] = [buyNow(e), buyNow(e, OTHER)];
        w.net.clock.wallShift += ms;
        assert.notEqual(approveBuyTx(e.deps, a).kind, 'approved', `${String(ms)}, at once`);
        atSlot(e, slotAt(w.net.clock.mono) + 1n);
        moneyCheck(e);
        assert.notEqual(approveBuyTx(e.deps, b).kind, 'approved', `${String(ms)}, after the next slot`);
        assert.ok(namesOf(e).includes('CLOCK'), String(ms));
        assert.deepEqual([w.issued.length, count(e.deps.db, 'approvals')], [0, 0n]);
      });
    }
  });

  it('and it stays off while the plane goes on, with one line in the log', async () => {
    await onHealthy(async (w, e) => {
      const from = w.net.changes.length;
      stepWall(w, e, 2_001);
      await w.net.advance(20_000);
      moneyCheck(e);
      const o = approveBuyTx(e.deps, buyNow(e));
      assert.ok(o.kind === 'refused' && o.reasons.includes('breaker:clock'), show(o));
      assert.equal(w.net.changes.slice(from).filter((c) => c.what.startsWith('CLOCK open')).length, 1);
    });
  });
});

describe('C13: the buy gate, at the second attempt of a buy that runs', { skip: !POSIX }, () => {
  it("the clock steps 2,001 ms after attempt 1: attempt 2 is 'gate-closed', it costs nothing and nothing follows; after 2,000 ms all three are made (P: the gate on a kept verdict)", async () => {
    const outcomes = async (ms: number): Promise<readonly (readonly [string, boolean])[]> => {
      let list: readonly (readonly [string, boolean])[] = [];
      await onHealthy(
        async (w, e) => {
          const p = paper(w, e, FAILS);
          const order = await p.buy();
          p.before = (n) => {
            if (n === 2) {
              stepWall(w, e, ms);
            }
          };
          const out = await p.run(order);
          assert.deepEqual([out.fill, out.status], ['failed', 'closed']);
          list = attemptsOf(e.deps.db, out.orderId).map((a) => [a.outcome, a.baseFee > 0n]);
        },
        { w: paced() }, // P156: at 400 ms a slot no attempt is priced, so none would be a 'rolled-fail'
      );
      return list;
    };
    const failed = ['rolled-fail', true] as const;
    assert.deepEqual(await outcomes(2_000), [failed, failed, failed]);
    assert.deepEqual(await outcomes(2_001), [failed, ['gate-closed', false]]);
  });
});

// ---------------------------------------------------------------- the exits

/** The sell of an open position quoted at the feed's slot. */
function exitNow(e: PaperEngine, deps: EngineDeps, positionId: string, mint: string): ExitRequest {
  const feed = e.slotFeed.currentSlot();
  assert.ok(feed !== null);
  const at = slot(feed - 5n);
  const quote = Object.freeze({ ...EXIT_MARKET.quote, slot: at, feeConfigSlot: slot(at - 5n) });
  return exitRequest(deps, positionId, { market: { ...EXIT_MARKET, quote } }, { mint, tokenAccount: `AtaOf${mint}`, quoteSlot: at, feeConfigSlot: slot(at - 5n) });
}
const EVERY: readonly BreakerState[] = Object.freeze(BREAKER_NAMES.map((n) => open(n)));

describe('nothing of the plane stops an exit (s.21.5, invariant 21)', { skip: !POSIX }, () => {
  it('approved with every breaker open, a source that throws, a stepped clock, KILL, the latch and the plane stopped, one after the other and then all at once; the breakers are never asked (P: a breaker or the latch on the way of an exit)', async () => {
    const more = moreBreakers();
    await onHealthy(
      (w, e) => {
        let n = 0;
        let asked = 0;
        const blind: EngineDeps = Object.freeze({
          ...e.deps,
          breakers: {
            breakers: (): never => {
              asked += 1;
              throw new Error('no breakers');
            },
          },
        });
        const leaves = (what: string, deps: EngineDeps = e.deps): void => {
          n += 1;
          const [id, mint] = [`ps_x${String(n)}`, `MintX${String(n)}`];
          boughtPosition(e.deps.db, id, mint);
          atSlot(e, slotAt(w.net.clock.mono) + BigInt(n));
          const calls = more.asked;
          const o = approveExitTx(deps, exitNow(e, deps, id, mint));
          gone(e, id); // four may be active
          assert.equal(o.kind, 'approved', `${what}: ${show(o)}`);
          assert.equal(more.asked, calls, `${what}: no breaker asked`);
        };
        leaves('healthy');
        more.list = EVERY;
        leaves('every breaker open');
        leaves('a source that throws', blind);
        stepWall(w, e, 2_001);
        leaves('the clock stepped');
        e.deps.latch.markKill();
        leaves('KILL seen');
        LATCH_REASONS.forEach((r) => e.deps.latch.set(r));
        leaves('the latch, every reason');
        e.data.stop();
        leaves('the plane stopped');
        leaves('all at once', blind);
        assert.equal(asked, 0);
        assert.notEqual(approveBuyTx(e.deps, buyNow(e)).kind, 'approved', 'while no buy passes');
      },
      { over: { breakers: more.source } },
    );
  });

  it("a whole exit lands so: quoted and filled through the stopped plane's pool reader, at P0, the position closed and booked (R318)", async () => {
    const more = moreBreakers();
    await onHealthy(
      async (w, e) => {
        const p = paper(w, e, LANDS);
        const bought = await p.buy();
        assert.deepEqual([(await p.run(bought)).status], ['open']);
        const id = positionOf(bought);
        more.list = EVERY;
        LATCH_REASONS.forEach((r) => e.deps.latch.set(r));
        e.deps.latch.markKill();
        stepWall(w, e, 2_001);
        e.data.stop();
        const slots = (): void => {
          nextSlot(w, e);
          w.net.at(w.net.now() + 1_000, slots);
        };
        slots();
        const blind: EngineDeps = Object.freeze({ ...e.deps, breakers: { breakers: (): never => assert.fail('an exit asked for the breakers') } });
        const q = paper(w, e, LANDS, blind);
        const out = await q.run(await q.sell(id));
        assert.deepEqual([out.fill, out.status], ['landed', 'closed']);
        assert.equal(readPosition(e.deps.db, id).tokenUnits, 0n);
      },
      { w: paced(), over: { breakers: more.source } }, // P156: at 400 ms a slot neither the buy nor the sell would fill
    );
  });

  it('a P0 pool read is granted in the moment of each kind of P0 job and in the ten seconds after it, while the P3 loop holds a request (P: the pool reads behind the loops, or under their cap)', async () => {
    await engineOf(async (w, e) => {
      const coin = vetWorld({ index: 1, venue: 'pumpswap' });
      serve(w.net, coin);
      w.net.knobs.answer = (s) => (s.method === 'getSignaturesForAddress' ? 'hang' : undefined);
      const jobs = ['getGenesisHash', 'getSlot', 'getBlockTime', 'getMinimumBalanceForRentExemption'] as const;
      /** When each kind was first asked, in ms since the start; null: not yet. */
      const firsts = (): readonly (number | null)[] => jobs.map((job) => (w.net.asked(job)[0] === undefined ? null : (w.net.asked(job)[0]?.at ?? 0) - (w.net.clock.mono - w.net.now())));
      const reads: number[] = [];
      let held = 0;
      const readOnce = async (): Promise<void> => {
        const at = w.net.now();
        const got = await settled(w.net, e.data.pools.read({ venue: 'pumpswap', pool: coin.pool, mint: coin.mint }, slot(0n), 'P0'), 900);
        assert.ok(got !== null, `the read at ${String(at)}, the jobs at ${show(firsts())}`);
        reads.push(at);
        held += w.net.hanging() > 0 ? 1 : 0;
        await w.net.until(at + 1_000);
      };
      e.data.start();
      await w.net.advance(1_000); // no read is answered before the first good cluster check (C7)
      while (!firsts().every((at) => at !== null && w.net.now() >= at + 11_000)) {
        assert.ok(w.net.now() < 180_000, `every kind of job comes in the first three minutes: ${show(firsts())}`);
        await readOnce();
      }
      for (const [i, at] of firsts().entries()) {
        assert.ok(reads.filter((r) => at !== null && r >= at - 1_000 && r <= at + 10_000).length >= 10, `ten reads around ${String(jobs[i])}`);
      }
      // and around the hourly check of the cluster, which asks again while the bot holds what it holds
      await w.net.until(3_590_000);
      const checks = w.net.asked('getGenesisHash').length;
      for (let i = 0; i < 40; i += 1) {
        await readOnce();
      }
      assert.ok(w.net.asked('getGenesisHash').length > checks, 'the hourly check came');
      assert.ok(held >= 40, 'the P3 loop held a request meanwhile');
      assert.equal(e.data.report().chain.denied.P0, 0);
    });
  });
});

// ---------------------------------------------------------------- P156: paper orders on a chain with real slots

/**
 * P156's items 1 to 5 over one real run at 1x and the default 2,000 ms, whose reads are short. The feed is asked at the start (A), when
 * the wait of attempt n ends (S0, at 2,000 n) and 1,000 ms later (S1). With the three known and S1 above S0 the read goes at S1's moment,
 * at F = max(Q + 5 n, A + 8 n, S0, S1 - 5), and brings a state exactly when the node had got that far by the end of the read;
 * without them no read goes. Gives, attempt by attempt, whether a state came.
 */
function heldTo(a: Asked): readonly boolean[] {
  const [first, ...rest] = a.feeds;
  assert.ok(first !== undefined && first.at === 0 && rest.length > 0 && rest.length % 2 === 0, show(a));
  const reads = [...a.reads];
  const came: boolean[] = [];
  for (let i = 0; 2 * i < rest.length; i += 1) {
    const n = i + 1;
    const [s0, s1] = [rest[2 * i], rest[2 * i + 1]];
    assert.ok(s0 !== undefined && s1 !== undefined);
    assert.deepEqual([s0.at, s1.at], [2_000 * n, 2_000 * n + 1_000], show(a));
    if (first.slot === null || s0.slot === null || s1.slot === null || s1.slot <= s0.slot) {
      came.push(false);
      continue;
    }
    const floor: bigint = [a.quoteSlot + 5n * BigInt(n), first.slot + 8n * BigInt(n), s0.slot, s1.slot - 5n].reduce((x, y) => (y > x ? y : x));
    const r = reads.shift();
    assert.ok(r !== undefined, `attempt ${String(n)} read nothing: ${show(a)}`);
    assert.deepEqual([r.at, r.minSlot], [s1.at, floor], show(a));
    assert.deepEqual(r.got, r.node >= floor ? r.node : null, show(a));
    came.push(r.got !== null);
  }
  assert.deepEqual(reads, [], `a read that no attempt accounts for: ${show(a)}`);
  return came;
}

describe('P156: a paper order over the plane, on a chain with real slots (s.21.21; C121)', { skip: !POSIX }, () => {
  it('214 ms a slot: a buy and its sell land at their first attempt whatever the age of their inputs, unknown too (P: the floor of L, which is never waited: C121)', async () => {
    // it said so of 400 ms a slot before; such a chain is no longer believed, see the next test
    for (const age of [0, 200, 400, 800, 1_000, null]) {
      await onHealthy(
        async (w, e) => {
          const p = paper(w, e, LANDS);
          const bought = await p.buy(age);
          assert.deepEqual([(await p.run(bought)).status, heldTo(p.asked())], ['open', [true]], `a buy, ${String(age)}`);
          assert.ok(age === null ? p.asked().age === null : (p.asked().age ?? -1) >= age);
          const sold = await p.sell(positionOf(bought), age === null ? null : e.deps.clock.now() - age);
          const out = await p.run(sold);
          assert.deepEqual([out.fill, out.status, heldTo(p.asked())], ['landed', 'closed', [true]], `a sell, ${String(age)}`);
          assert.deepEqual(p.asked().reads.map((r) => r.priority), ['P0']);
        },
        { w: paced() },
      );
    }
  });

  it('400 ms a slot: a buy decided as a slot begins does not fill, with a node at the tip and whatever the age of its inputs; it pays its three attempts (P: the slots since the start left out, or counted at 400 ms)', async () => {
    // A is told as the slot N begins, a slot ahead as another node may be: N + 1. The run begins 250 ms later and attempt n's read ends 2,000 n +
    // 1,040 ms after that: 3,290, 5,290 and 7,290 ms, 8, 13 and 18 slots on. The node answers N + 8, + 13 and + 18 where A + 8 n is
    // N + 9, + 17 and + 25. (Later in a slot attempt 1 can just make it.) The sale on such a chain is case B in paper-exec.test.ts.
    await onHealthy(async (w, e) => {
      everySlot(w, e);
      for (const [i, age] of [0, 1_000, null].entries()) {
        const p = paper(w, e, LANDS, e.deps, { index: i + 1 });
        await intoSlot(w, 0);
        const out = await p.run(await p.buy(age));
        assert.deepEqual([out.fill, out.status, heldTo(p.asked())], ['failed', 'closed', [false, false, false]], String(age));
        assert.deepEqual(p.asked().reads.map((r) => r.minSlot - r.node), [1n, 4n, 7n], `the slots it was short of, ${String(age)}`);
        assert.ok(attemptsOf(e.deps.db, out.orderId).every((a) => a.outcome === 'read-failed' && a.baseFee > 0n && a.priorityFee > 0n));
        moneyCheck(e);
      }
    });
  });

  it('214 ms a slot, a node that does not trail: both land, on a state of the end of their wait or later; the 2x shadow beside them waits its D too and lands no earlier (P: the shadow at twice the real wait)', async () => {
    await onHealthy(
      async (w, e) => {
        everySlot(w, e);
        const p = paper(w, e, LANDS, e.deps, { twice: true });
        for (const side of ['buy', 'sell'] as const) {
          const order: Awaited<ReturnType<typeof p.buy>> = side === 'buy' ? await p.buy(1_000) : await p.sell(readOpen(e), e.deps.clock.now() - 1_000);
          const began = w.net.clock.mono;
          const topAt = (ms: number): bigint => w.chain.top() - BigInt(Math.floor((w.net.clock.mono - began) / PACE)) + BigInt(Math.floor(ms / PACE));
          const out = await p.run(order);
          assert.deepEqual([out.fill, heldTo(p.asked())], ['landed', [true]], side);
          const real = readFill(e.deps.db, out.orderId);
          assert.ok(real !== null && real.fillSlot !== null);
          // the chain, reckoned back from now, was at most one slot past this at 2,000 ms: the state is no older
          assert.ok(real.fillSlot >= topAt(2_000) - 1n, `${String(real.fillSlot)} and ${String(topAt(2_000))}`);
          await settled(w.net, p.shadow.idle());
          const twice = readShadowFill(e.deps.db, out.orderId);
          assert.ok(twice !== null && twice.fillSlot !== null, side);
          const age = BigInt(p.asked().age ?? 0);
          assert.deepEqual([twice.status, BigInt(twice.latencyMs)], ['landed', 2n * (age + 2_000n)]);
          // w = D + 4,000 ms, and a settle of 1,000 more: at least (D + 4,000) / 214 slots after the start, less the one that had begun
          assert.ok(twice.fillSlot >= topAt(Number(age) + 4_000) - 1n, `${String(twice.fillSlot)} and ${String(topAt(Number(age) + 4_000))}`);
          assert.ok(twice.fillSlot > real.fillSlot && twice.outAmount <= real.outAmount);
        }
      },
      { w: paced() },
    );
  });

  it('214 ms a slot, a node 4, 5 or 6 slots behind a slot feed that is told every one: priced, by turns, and never, as the 1,040 ms from S0 to the end of the read are 4 or 5 slots (P: a floor a slot too low or too high)', async () => {
    // F is S0 here, the slot that runs at w. With f the ms it had run by then, the read ends 1,040 ms later, 5 slots on when f >= 5 x 214 -
    // 1,040 = 30, else 4. The three waits begin 2,000 ms apart, 74 ms further into a slot each time (2,000 = 9 x 214 + 74). The
    // run starts 150 ms into a slot: f is 224 - 214 = 10, then 84, then 158. So the node answers at S0 + 4, + 5, + 5 less its lag.
    // (A lag of 3 was the edge with a settle of 500 ms.)
    const lags: readonly (readonly [bigint, readonly bigint[]])[] = [
      [4n, [0n, 1n, 1n]],
      [5n, [-1n, 0n, 0n]],
      [6n, [-2n, -1n, -1n]],
    ];
    for (const [lag, past] of lags) {
      await onHealthy(
        async (w, e) => {
          everySlot(w, e);
          w.chain.behind = lag;
          await w.net.advance(2_000);
          moneyCheck(e);
          const p = paper(w, e, FAILS);
          const order = await p.buy(1_000);
          await intoSlot(w, 150);
          const out = await p.run(order);
          assert.equal(out.fill, 'failed');
          const why = `${String(lag)} behind`;
          assert.deepEqual(heldTo(p.asked()), past.map((x) => x >= 0n), why);
          const waited = [1, 3, 5].map((i) => p.asked().feeds[i]?.slot ?? -1n);
          assert.deepEqual(p.asked().reads.map((r) => [r.minSlot, r.node - r.minSlot]), waited.map((s0, i) => [s0, past[i]]), why);
          assert.deepEqual(attemptsOf(e.deps.db, out.orderId).map((a) => [a.outcome, a.readSlot]), p.asked().reads.map((r) => (r.got === null ? ['read-failed', null] : ['rolled-fail', r.got])), why);
        },
        { w: paced() },
      );
    }
  });

  it('214 ms a slot, a node 9 slots behind, and both providers\' slots silent from 300 ms after a sale began: refused, silent for good or back with one old slot; the position is kept, and sells once both are well (P: the floor of S0 alone, which filled it 1.3 s too early)', async () => {
    // A was told 250 ms before the run (the exit step's own time), S0 is the slot told at 300 ms: 550 ms later, A + 2 or A + 3. Silent for
    // good, it is 2,700 ms old by S1's moment and so unknown (the feed keeps a slot for 2,000 ms): no read; and attempt 2 has no slot
    // at its window. With one old slot at 2,500 ms S1 is S0 + 1 and the read goes, at A + 8: it ends 3,290 ms after A was told, 15 or
    // 16 slots on, so the node answers with A + 6 or A + 7, which S0 alone would have taken. That answer is the feed's newest slot (its
    // HTTP channel) at S0 and S1 of attempt 2: no new one in the settle, so no read, but its fees; attempt 3 has no slot at its window.
    for (const back of [false, true]) {
      await onHealthy(
        async (w, e) => {
          const p = paper(w, e, LANDS);
          const bought = await p.buy();
          assert.equal((await p.run(bought)).status, 'open');
          const id = positionOf(bought);
          const held = readPosition(e.deps.db, id).tokenUnits;
          w.chain.behind = 9n;
          await w.net.advance(6_000);
          const order = await p.sell(id);
          w.net.knobs.answer = (s) => (isPoll(s) ? TIMEOUT : undefined);
          w.net.knobs.tipAnswer = () => TIMEOUT;
          const start = w.net.now();
          let last = 0n;
          w.net.at(start + 300, () => {
            last = w.chain.top();
            e.slotFeed.report('http-2', last);
          });
          if (back) {
            w.net.at(start + 2_500, () => {
              e.slotFeed.report('http-2', last + 1n);
            });
          }
          const out = await p.run(order);
          const { feeds, reads } = p.asked();
          assert.deepEqual(heldTo(p.asked()), back ? [false, false, false] : [false, false], show(p.asked()));
          assert.deepEqual(feeds.slice(1, 3).map((x) => x.slot), [last, back ? last + 1n : null], show(p.asked()));
          assert.equal(reads.length, back ? 1 : 0);
          if (back) {
            const [r] = reads;
            assert.ok(r !== undefined && r.node > last && r.node < r.minSlot && r.minSlot === (feeds[0]?.slot ?? 0n) + 8n, show(p.asked()));
            assert.deepEqual(feeds.slice(3, 5).map((x) => x.slot), [r.node, r.node], 'attempt 2 saw no slot but the refused answer');
          }
          const lost = ['read-failed', true] as const;
          assert.deepEqual(attemptsOf(e.deps.db, out.orderId).map((a) => [a.outcome, a.baseFee > 0n]), [lost, ...(back ? [lost] : []), ['window-passed', false]]);
          assert.deepEqual([out.fill, out.status, readPosition(e.deps.db, id).tokenUnits], ['expired', 'open', held]);
          w.net.knobs.answer = () => undefined;
          w.net.knobs.tipAnswer = () => undefined;
          w.chain.behind = 0n;
          await w.net.advance(30_000);
          assert.deepEqual([(await p.run(await p.sell(id))).status, readPosition(e.deps.db, id).tokenUnits], ['closed', 0n]);
        },
        { w: paced() },
      );
    }
  });

  it('214 ms a slot, a node 23 slots behind: no buy and no sell lands, whatever the age of their inputs; each pays its three attempts; the position is kept, and sells once the node has caught up (P: C121, a fill with a state of before the decision)', async () => {
    await onHealthy(
      async (w, e) => {
        everySlot(w, e);
        const trail = async (slots: bigint): Promise<void> => {
          w.chain.behind = slots;
          await w.net.advance(6_000); // 23 slots are 4,922 ms: the node is past what it told before
          moneyCheck(e);
          assert.deepEqual(namesOf(e), ['FOMO_SIGNAL'], 'nothing of health sees a node that trails so');
        };
        const all = [false, false, false];
        await trail(23n);
        for (const [i, age] of [0, 1_000, null].entries()) {
          const p = paper(w, e, LANDS, e.deps, { index: i + 1 });
          const out = await p.run(await p.buy(age));
          assert.deepEqual([out.fill, out.status, heldTo(p.asked())], ['failed', 'closed', all], `a buy, ${String(age)}`);
          const [first] = p.asked().reads;
          assert.ok(first !== undefined && first.node >= p.asked().quoteSlot + 5n, 'its state had passed the floor of the quote alone');
          assert.ok(attemptsOf(e.deps.db, out.orderId).every((a) => a.outcome === 'read-failed' && a.baseFee > 0n && a.priorityFee > 0n));
          moneyCheck(e);
        }
        assert.ok((e.data.report().pools.refused['below-min'] ?? 0) >= 9);
        await trail(0n);
        const p = paper(w, e, LANDS);
        const bought = await p.buy(1_000);
        assert.equal((await p.run(bought)).status, 'open');
        const id = positionOf(bought);
        const held = readPosition(e.deps.db, id).tokenUnits;
        await trail(23n);
        for (const asOf of [e.deps.clock.now(), e.deps.clock.now() - 1_000, null]) {
          const out = await p.run(await p.sell(id, asOf));
          assert.deepEqual([out.fill, out.status, heldTo(p.asked())], ['failed', 'open', all], `a sell, ${String(asOf)}`);
          assert.equal(readPosition(e.deps.db, id).tokenUnits, held);
        }
        await trail(0n);
        assert.deepEqual([(await p.run(await p.sell(id))).status, readPosition(e.deps.db, id).tokenUnits], ['closed', 0n]);
      },
      { w: paced() },
    );
  });

  it('both providers go away as a sell begins to wait: no slot when the wait has ended, so no read and no fill; the position is kept, and sells after they are back (P: the read sent all the same)', async () => {
    await onHealthy(
      async (w, e) => {
        const p = paper(w, e, LANDS);
        const bought = await p.buy();
        assert.equal((await p.run(bought)).status, 'open');
        const order = await p.sell(positionOf(bought));
        w.net.knobs.answer = () => TIMEOUT;
        w.net.knobs.tipAnswer = () => TIMEOUT;
        w.net.knobs.refuseSockets = true;
        w.net.drop();
        const out = await p.run(order);
        assert.deepEqual([out.fill, out.status, p.asked().reads], ['expired', 'open', []]);
        assert.deepEqual(attemptsOf(e.deps.db, out.orderId).map((a) => [a.outcome, a.baseFee > 0n]), [['read-failed', true], ['window-passed', false]]);
        w.net.knobs.answer = () => undefined;
        w.net.knobs.tipAnswer = () => undefined;
        w.net.knobs.refuseSockets = false;
        await w.net.advance(120_000);
        assert.equal((await p.run(await p.sell(positionOf(bought)))).status, 'closed');
      },
      { w: paced() },
    );
  });
});

// ---------------------------------------------------------------- the joined breakers

describe("the caller's breakers beside the plane's (item 2)", { skip: !POSIX }, () => {
  it("both lists, the plane's first, each entry as it was given; asked anew at every call (P: one in place of the other; merged by name; kept from the start)", async () => {
    const more = moreBreakers();
    await engineOf(
      (_w, e) => {
        const own = e.data.breakers.breakers();
        assert.ok(own.length >= 5, 'the five of the start');
        assert.deepEqual(e.deps.breakers.breakers(), own);
        const telegram = open('CLUSTER');
        const over: BreakerState = Object.freeze({ name: 'DATA_STALE', scope: ALL, until: e.deps.clock.now() - 1 });
        more.list = [telegram, over, telegram];
        const list = e.deps.breakers.breakers();
        assert.deepEqual(list, [...own, telegram, over, telegram], 'nothing merged, nothing dropped');
        assert.ok(list.slice(own.length).every((b, i) => b === (more.list as readonly BreakerState[])[i]));
        more.list = [];
        assert.deepEqual(e.deps.breakers.breakers(), own, 'and gone again when the caller says so');
      },
      { over: { breakers: more.source } },
    );
  });

  it('any list of the caller comes after the plane\'s, whole and in order (property)', async () => {
    const more = moreBreakers();
    const scope = fc.oneof(
      fc.constant<BreakerScope>({ kind: 'all' }),
      fc.constant<BreakerScope>({ kind: 'live' }),
      fc.constantFrom('momentum' as const, 'crowdflow' as const).map((strategy): BreakerScope => ({ kind: 'strategy', strategy })),
      fc.constantFrom('MintA', 'MintB').map((mint): BreakerScope => ({ kind: 'mint', mint })),
      fc.constantFrom('pumpswap', 'pump-curve').map((venue) => ({ kind: 'venue', venue }) as BreakerScope),
    );
    const state = fc.record({ name: fc.constantFrom(...BREAKER_NAMES), scope, until: fc.oneof(fc.constant(null), fc.integer({ min: T - 100_000, max: T + 100_000 })) });
    await engineOf(
      (_w, e) => {
        fc.assert(
          fc.property(fc.array(state, { maxLength: 12 }), (list) => {
            more.list = list;
            assert.deepEqual(e.deps.breakers.breakers(), [...e.data.breakers.breakers(), ...list]);
          }),
          { numRuns: 200 },
        );
      },
      { over: { breakers: more.source } },
    );
  });

  it("on a healthy plane the caller's alone stops a buy, by its name; an ended one, or one of another scope, does not (P: the plane's alone)", async () => {
    const more = moreBreakers();
    await onHealthy(
      (_w, e) => {
        const now = e.deps.clock.now();
        const buy = (i: number): EntryOutcome => approveBuyTx(e.deps, buyNow(e, { positionId: `ps_n${String(i)}`, mint: 'MintB', windowStartMs: now - 60_000 - i }));
        more.list = [open('TG_AUTH' as BreakerState['name'])].filter((b) => BREAKER_NAMES.includes(b.name));
        BREAKER_NAMES.forEach((name, i) => {
          more.list = [open(name)];
          assert.deepEqual(said(buy(i)), ['refused', 'blocked', [`breaker:${name.toLowerCase()}`]], name);
        });
        more.list = [{ name: 'RPC_ERRORS', scope: ALL, until: now + 1 }];
        assert.deepEqual(said(buy(100)), ['refused', 'blocked', ['breaker:rpc_errors']], 'in its quiet time');
        more.list = [
          { name: 'RPC_ERRORS', scope: ALL, until: now },
          open('DECODE', { kind: 'mint', mint: 'MintZ' }),
          open('VENUE_CHANGED', { kind: 'venue', venue: 'raydium-cpmm' } as BreakerScope),
        ];
        approvedBuy(buy(101));
      },
      { over: { breakers: more.source } },
    );
  });

  it("the plane's own stops a buy whatever the caller says (P: the option in its place)", async () => {
    const more = moreBreakers();
    await onHealthy(
      async (w, e) => {
        w.net.knobs.answer = () => status(500);
        await w.net.advance(400_000);
        moneyCheck(e);
        assert.ok(namesOf(e).includes('RPC_ERRORS'), show(namesOf(e)));
        const o = approveBuyTx(e.deps, buyNow(e));
        assert.ok(o.kind === 'refused' && o.stage === 'blocked' && o.reasons.includes('breaker:rpc_errors'), show(o));
      },
      { over: { breakers: more.source } },
    );
  });

  it("the same name on both sides, one over and one open, either way round: two entries, the buy refused (P: merged by name, the first or the last kept)", async () => {
    const more = moreBreakers();
    await onHealthy(
      async (w, e) => {
        const stale = (): readonly BreakerState[] => e.deps.breakers.breakers().filter((b) => b.name === 'DATA_STALE');
        const refused = (i: number): void => {
          moneyCheck(e);
          assert.deepEqual(said(approveBuyTx(e.deps, buyNow(e, { positionId: `ps_n${String(i)}` }))), ['refused', 'blocked', ['breaker:data_stale']]);
        };
        // the stream's slots stop for 5 s: the plane's own opens, and is open for 60 s of good slots after
        w.net.knobs.slots = false;
        await w.net.advance(5_000);
        w.net.knobs.slots = true;
        await w.net.advance(10_000);
        more.list = [{ name: 'DATA_STALE', scope: ALL, until: e.deps.clock.now() - 1 }];
        assert.deepEqual(stale().map((b) => b.until === null), [true, false], "the plane's open, the caller's over");
        refused(1);
        // its quiet time runs: the plane's has an end now, the caller's has none
        more.list = [open('DATA_STALE')];
        await w.net.advance(70_000);
        assert.deepEqual(stale().map((b) => b.until === null), [false, true], "the plane's on its way out, the caller's open");
        refused(2);
      },
      { over: { breakers: more.source } },
    );
  });

  it('a source that throws, or gives no list: the plane\'s list and one DATA_STALE on everything, at every call; back to the list once it gives one (P: read as none; the plane\'s own lost; the throw let through)', async () => {
    const more = moreBreakers();
    await onHealthy(
      (_w, e) => {
        const own = e.data.breakers.breakers();
        const blind = { name: 'DATA_STALE', scope: { kind: 'all' }, until: null };
        const wrong: readonly unknown[] = [new Error('the source broke'), undefined, null, 'none', 0, {}, { length: 0 }, new Set(), Promise.resolve([])];
        wrong.forEach((list, i) => {
          more.list = list;
          assert.deepEqual(e.deps.breakers.breakers(), [...own, blind], show(i));
          assert.deepEqual(said(approveBuyTx(e.deps, buyNow(e, { positionId: `ps_n${String(i)}`, windowStartMs: T - 60_000 - i }))), ['refused', 'blocked', ['breaker:data_stale']], show(i));
        });
        more.list = [];
        assert.deepEqual(e.deps.breakers.breakers(), own);
        approvedBuy(approveBuyTx(e.deps, buyNow(e)));
      },
      { over: { breakers: more.source } },
    );
  });

  it('a wrong entry in its list never lets a buy through (R316; P: dropped)', async () => {
    const more = moreBreakers();
    await onHealthy(
      (w, e) => {
        const wrong: readonly unknown[] = [null, 7, {}, { name: 'NOT_A_BREAKER', scope: ALL, until: null }, { name: 'DATA_STALE', scope: {}, until: null }, { name: 'DATA_STALE', scope: ALL, until: 'later' }];
        wrong.forEach((entry, i) => {
          more.list = [entry];
          assert.equal(e.deps.breakers.breakers().at(-1), entry);
          assert.notEqual(approveBuyTx(e.deps, buyNow(e, { positionId: `ps_n${String(i)}`, windowStartMs: T - 60_000 - i })).kind, 'approved', show(entry));
        });
        assert.equal(w.issued.length, 0);
      },
      { over: { breakers: more.source } },
    );
  });
});

// ---------------------------------------------------------------- the trouble a run meets

describe('outages, repeats and restarts', { skip: !POSIX }, () => {
  it('both providers go away under a healthy engine (HTTP and stream): no buy passes from the next slot that is missing on, a held position still sells, and ten minutes after they are back a buy passes again', async () => {
    await onHealthy(async (w, e) => {
      boughtPosition(e.deps.db, 'ps_held', 'MintH');
      w.net.knobs.answer = () => TIMEOUT;
      w.net.knobs.tipAnswer = () => TIMEOUT;
      w.net.knobs.refuseSockets = true;
      w.net.drop();
      await w.net.advance(3_000);
      moneyCheck(e);
      assert.equal(e.slotFeed.currentSlot(), null);
      for (let i = 0; i < 30; i += 1) {
        await w.net.advance(2_000);
        assert.ok(namesOf(e).includes('DATA_STALE'), String(i));
      }
      atSlot(e, slotAt(w.net.clock.mono));
      const at = e.slotFeed.currentSlot();
      if (at !== null) {
        assert.equal(approveExitTx(e.deps, exitNow(e, e.deps, 'ps_held', 'MintH')).kind, 'approved');
        moneyCheck(e);
        assert.notEqual(approveBuyTx(e.deps, buyNow(e)).kind, 'approved');
      }
      gone(e, 'ps_held'); // it has no mark here, so the equity would be unknown
      w.net.knobs.answer = () => undefined;
      w.net.knobs.tipAnswer = () => undefined;
      w.net.knobs.refuseSockets = false;
      await w.net.advance(1_500_000);
      moneyCheck(e);
      assert.deepEqual(namesOf(e), ['FOMO_SIGNAL']);
      // a small buy: the held position's own buy took 15,000 lamports of the 0.55 SOL, and the usual one is a tenth of it exactly
      const { quotedOut } = SMALL_MARKET;
      const { quote } = buyNow(e).market;
      approvedBuy(approveBuyTx(e.deps, buyNow(e, { windowStartMs: e.deps.clock.now() - 60_000, market: { ...SMALL_MARKET, quote, quotedOut } }, SMALL_PLAN)));
    });
  });

  it('the same buy asked twice, and the same slot told a hundred times, change nothing: one approval', async () => {
    await onHealthy((w, e) => {
      const req = buyNow(e);
      const at = e.slotFeed.currentSlot();
      assert.ok(at !== null);
      for (let i = 0; i < 100; i += 1) {
        atSlot(e, at);
      }
      approvedBuy(approveBuyTx(e.deps, req));
      assert.equal(approveBuyTx(e.deps, req).kind, 'duplicate');
      assert.deepEqual([w.issued.length, count(e.deps.db, 'approvals'), count(e.deps.db, 'positions')], [1, 1n, 1n]);
    });
  });

  it('stopped with a buy approved and never run, then started again on the same database: the new plane knows nothing (no request before its start, every breaker of a start, no rent), so no buy passes on the health of the run before; the held position sells', async () => {
    const w = engineWorld();
    await withEngine(w, async () => {
      const one = startPaperEngine(w.options);
      await healthy(w, one);
      approvedBuy(approveBuyTx(one.deps, buyNow(one)));
      boughtPosition(one.deps.db, 'ps_held', 'MintH');
      const sent = w.net.sent.length;
      one.close();
      const two = startPaperEngine(w.options);
      try {
        w.join(two.data);
        assert.deepEqual([w.net.sent.length, w.net.timers()], [sent, 0]);
        assert.notEqual(two.data, one.data);
        assert.equal(two.deps.rent.wsolHelperRent(), null);
        for (const name of ['DATA_STALE', 'RPC_ERRORS', 'CLUSTER', 'CLOCK', 'FOMO_SIGNAL']) {
          assert.ok(namesOf(two).includes(name), name);
        }
        atSlot(two, slotAt(w.net.clock.mono));
        moneyCheck(two);
        assert.notEqual(approveBuyTx(two.deps, buyNow(two, OTHER)).kind, 'approved');
        assert.equal(approveExitTx(two.deps, exitNow(two, two.deps, 'ps_held', 'MintH')).kind, 'approved');
      } finally {
        two.close();
      }
    });
  });
});
