// Step 3i-4 (PHASE3_DESIGN s.22.5, s.22.6, s.22.11; P162, P163, C99): what the data plane does with its recorder. The wrap
// `recorded` (a pass is usable only when it is stored), alone and in the plane; a pass through a stored and a refused write
// into the real entry step and T1 on a database file; the minute sample; the hours handed over and loaded; a recorder that
// breaks its contract or is slow. The plane runs over data-plane-world.ts's fake provider, on a hand clock. Written from the
// text before the code exists (D14); the planted bugs stand in the titles ("P:"). The missing-part TypeErrors are in
// data-plane-loops.test.ts, the engine's part in engine-records.test.ts, the wrap's property in
// tests/property/app/recorded.property.test.ts.
//
// Readings of the text:
// - R472 a busy answer and 'bad-request' are not handed to the recorder at all (the diagram of s.22.5).
// - R473 the voided form is a new frozen object each time, everything else of the verdict in it as it was.
// - R474 the coins of a sample are those of the flow book (its last 15 minutes), also one with no trade in the last five.
// - R475 `hours` is called at the end of every signal step, trusted clock or not: the recorder judges the clock itself.
// - R476 "the health loop's throw would open DATA_STALE": the changes of every breaker are compared with a run whose recorder works.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buyCapsOf } from '../../../src/app/caps.ts';
import * as planeFile from '../../../src/app/data-plane.ts';
import type { DataPlaneOptions, PlaneRecords } from '../../../src/app/data-plane.ts';
import { entryStep, type EntrySignal, type EntryStepDeps } from '../../../src/app/entry-step.ts';
import { createRecords } from '../../../src/app/records.ts';
import { DEFAULT_TUNABLES } from '../../../src/config/tunables.ts';
import { microLamportsPerCu } from '../../../src/core/units.ts';
import type { BaselineBook, HourReading } from '../../../src/fomo/anchors.ts';
import { minuteRecordOf } from '../../../src/fomo/flow.ts';
import { createSafetyService, createVerdictCache, type SafetyService } from '../../../src/safety/cache.ts';
import type { VetDeps, VetRequest, VetVerdict } from '../../../src/safety/vet.ts';
import type { Db } from '../../../src/storage/sqlite.ts';
import { addr } from '../fomo/flow-fixtures.ts';
import { MONO_NOW, RENT_165, RENT_170, VERSION, WALL_NOW, mintOf, readOf, rejectOf, rules, show, vetDeps, verdictOf, world as vetWorld, type World } from '../safety/vet-fixtures.ts';
import { count, fileDb, removeDir, tamper, tempDir } from '../storage/helpers.ts';
import { HOUR_UTC, MINTS, TIMEOUT, memoryRecords, planeWorld, spiedPlane, traffic, type Knobs, type Maker, type PlaneWorld } from './data-plane-world.ts';
import { KEPT_RENT_ZERO_COST } from './entry-cost-fixtures.ts';
import { recordsWorld, type RecordsWorld } from './records-world.ts';
import { RENT, WINDOW } from './tx-world.ts';
import { T, setUpDb } from './world.ts';

const { entryVerdictOf, recorded } = planeFile;
const HOUR = 3_600_000;
const RESERVE = buyCapsOf(DEFAULT_TUNABLES, RENT).reserve;
const REQUEST = Object.freeze({ mint: mintOf(0) }) as unknown as VetRequest;

/** A service that answers `out`, and the names of what was called on it. */
function serviceOf(out: () => unknown): { readonly s: SafetyService; readonly calls: unknown[][] } {
  const calls: unknown[][] = [];
  const s = {
    vet: (r: unknown) => {
      calls.push(['vet', r]);
      return Promise.resolve(out());
    },
    voidVenue: (v: unknown) => void calls.push(['voidVenue', v]),
    voidAll: () => void calls.push(['voidAll']),
  } as SafetyService;
  return { s, calls };
}
/** A recorder whose `verdict` is this; it counts what it was given. */
function recorderOf(verdict: (v: VetVerdict) => unknown): { readonly r: PlaneRecords; readonly given: VetVerdict[] } {
  const given: VetVerdict[] = [];
  const r = {
    ...memoryRecords(),
    verdict: (v: VetVerdict) => {
      given.push(v);
      return verdict(v) as boolean;
    },
  };
  return { r, given };
}
const thrower = (): never => {
  throw new Error('a recorder that breaks its word');
};
const voidedOf = (v: VetVerdict): object => ({ ...v, verdict: 'reject', reason: 'busy', busy: 'voided', expiresAt: v.checkedAt });

describe('recorded(service, records): a pass is usable only when it is stored (P162)', () => {
  it('a pass the recorder said true of goes through as the same object, and entryVerdictOf takes it', async () => {
    const v = verdictOf();
    const { r, given } = recorderOf(() => true);
    const { s, calls } = serviceOf(() => v);
    assert.equal(await recorded(s, r).vet(REQUEST), v);
    assert.deepEqual([given.length, given[0] === v, calls], [1, true, [['vet', REQUEST]]]);
    assert.ok(entryVerdictOf(v, WALL_NOW, VERSION, RESERVE) !== null, 'so what is refused below is refused by the wrap');
  });

  it('any other answer, a throw and no recorder: the voided form, frozen, its own object, and entryVerdictOf gives null (P: a truthy answer taken; null taken for true; the pass handed on after a throw)', async () => {
    const v = verdictOf();
    for (const [what, r] of [
      ...[false, null, undefined, 0, 1, 'true', {}, Promise.resolve(true)].map((x) => [String(x), recorderOf(() => x).r] as const),
      ['a throw', recorderOf(thrower).r],
      ['no recorder', null],
    ] as const) {
      const got = await recorded(serviceOf(() => v).s, r).vet(REQUEST);
      assert.deepEqual(got, voidedOf(v), what);
      assert.ok(Object.isFrozen(got) && got !== v, what);
      assert.equal(entryVerdictOf(got as VetVerdict, WALL_NOW, VERSION, RESERVE), null, what);
    }
    assert.deepEqual(v, verdictOf(), 'the verdict in the cache is not touched');
  });

  it('a reject goes through as the same object whatever the recorder did, and is handed to it (P: a reject voided; a reject not stored)', async () => {
    for (const code of ['too-young', 'read-failed', 'internal'] as const) {
      const v = rejectOf(code);
      for (const answer of [() => true, () => false, () => null, thrower]) {
        const { r, given } = recorderOf(answer);
        assert.equal(await recorded(serviceOf(() => v).s, r).vet(REQUEST), v);
        assert.deepEqual([given.length, given[0] === v], [1, true]);
      }
      assert.equal(await recorded(serviceOf(() => v).s, null).vet(REQUEST), v);
    }
  });

  it("a busy answer and 'bad-request' go through as they are, and the recorder is not asked (R472)", async () => {
    for (const v of ['bad-request', rejectOf('too-young', { reason: 'busy', busy: 'queue-full' }), rejectOf('too-young', { reason: 'busy', busy: 'voided' })] as const) {
      for (const answer of [() => true, thrower]) {
        const { r, given } = recorderOf(answer);
        assert.equal(await recorded(serviceOf(() => v).s, r).vet(REQUEST), v);
        assert.equal(given.length, 0);
      }
    }
  });

  it('a pass from the cache is asked about each time, and becomes usable once it is stored (P: the first answer kept)', async () => {
    const v = verdictOf();
    let isUp = false;
    const it = recorded(serviceOf(() => v).s, recorderOf(() => isUp).r);
    assert.deepEqual(await it.vet(REQUEST), voidedOf(v));
    isUp = true;
    assert.equal(await it.vet(REQUEST), v);
    isUp = false;
    assert.deepEqual(await it.vet(REQUEST), voidedOf(v));
  });

  it('voidVenue and voidAll reach the service (P: a void that reaches nobody)', () => {
    for (const r of [recorderOf(() => true).r, null]) {
      const { s, calls } = serviceOf(() => 'bad-request');
      const it = recorded(s, r);
      it.voidVenue('pumpswap');
      it.voidAll();
      assert.deepEqual(calls, [['voidVenue', 'pumpswap'], ['voidAll']]);
      assert.deepEqual(Object.keys(it).sort(), ['vet', 'voidAll', 'voidVenue']);
    }
  });
});

describe("the plane's own service is the wrapped one", () => {
  /** A plane whose service answers passes (the real one never does while the kept rent is unknown, C93). */
  const passing = async (records: PlaneRecords | null): Promise<PlaneWorld> => {
    const make: Maker = await spiedPlane((maker, real, args) => (maker === 'createSafetyService' ? serviceOf(() => verdictOf()).s : real(...args)));
    return planeWorld(make, {}, (o) => ({ ...o, records }));
  };

  it('stored: the pass; refused, or no recorder: voided; and the tally counts the vets\' own passes all the same (P: the wrap forgotten; the tally outside it)', async () => {
    for (const [records, verdict] of [
      [recorderOf(() => true).r, 'pass'],
      [recorderOf(() => false).r, 'reject'],
      [null, 'reject'],
    ] as const) {
      const w = await passing(records);
      const got = await w.plane.safety.vet(REQUEST);
      assert.ok(typeof got === 'object');
      assert.deepEqual([got.verdict, got.busy], [verdict, verdict === 'pass' ? null : 'voided']);
      assert.deepEqual([w.report().vets.vets, w.report().vets.passed], [1, 1], 's.22.7: the report still counts it');
    }
  });

  it('a vet over the wire: its reject is recorded once, the same object as the caller gets', async () => {
    const w = planeWorld(planeFile);
    const v = vetWorld({ index: 0 });
    for (const [k, a] of v.chain) {
      w.chain.set(k, a);
    }
    w.plane.start();
    await w.until(20_000);
    const p = w.plane.safety.vet(v.request);
    await w.advance(1_000);
    const got = await p;
    assert.ok(typeof got === 'object' && got.verdict === 'reject', show(got));
    assert.deepEqual(w.records.verdicts.map((x) => x.v === got), [true]);
  });
});

describe('a verdict on its way to T1, with the real recorder on a database file (C99)', () => {
  const dir = tempDir('fomo-records-');
  after(() => {
    removeDir(dir);
  });
  let files = 0;
  const open = (file = path.join(dir, `db-${String((files += 1))}.sqlite`)): RecordsWorld & { readonly file: string } => ({ ...recordsWorld({ db: setUpDb(file) }), file });

  /** The real vet of one coin (the probe a stub, the kept rent 0) behind its cache and the wrap: the same service as the plane's. */
  function service(coin: World, r: PlaneRecords | null, first: () => number = () => MONO_NOW - 3_600_000): { readonly s: SafetyService; readonly calls: () => number } {
    const d = vetDeps(coin, { clocks: { mono: MONO_NOW, wall: T }, firstSeen: first });
    const { voidVenues: _v, ...rest } = d.deps;
    void _v;
    return { s: recorded(createSafetyService(rest as Omit<VetDeps, 'voidVenues'>, { snapshot: () => rules() }, createVerdictCache()), r), calls: () => d.rec.calls.length };
  }
  function stepDeps(w: RecordsWorld, coin: World): EntryStepDeps {
    let n = 0;
    const id = (p: string): string => `${p}_${(n += 1).toString(16).padStart(32, '0')}`;
    return {
      engine: w.tx.deps,
      pools: { read: () => Promise.resolve(readOf(coin)) },
      fees: { p75: () => microLamportsPerCu(100_000n) },
      accountRent: { rentFor: (bytes) => (bytes === 165 ? RENT_165 : bytes === 170 ? RENT_170 : null) },
      cost: KEPT_RENT_ZERO_COST,
      observe: () => undefined,
      ids: { positionId: () => id('ps'), orderId: () => id('or') },
    };
  }
  const signalOf = (coin: World, creator: string | null): EntrySignal =>
    Object.freeze({
      strategy: 'momentum',
      mint: coin.mint,
      creator,
      sizeHint: 'normal',
      windowStartMs: WINDOW,
      confidenceBps: 7_500,
      inputsAsOf: T - 1_000,
      reasons: Object.freeze(['flow-up']),
      inputs: Object.freeze({ netFlowLamports: 123_456n }),
    });
  const vetted = async (s: SafetyService, coin: World): Promise<VetVerdict> => {
    const v = await s.vet(coin.request);
    assert.ok(typeof v === 'object');
    return v;
  };
  const verdicts = (db: Db): readonly unknown[] => db.all('SELECT verdict FROM safety_verdicts ORDER BY id').map((r) => r['verdict']);

  it('a stored pass buys on paper; the same pass whose write was refused gives no SafetyVerdict, so nothing can be sent; stored after the pause, it buys (P: the pass handed on whatever the write did)', async () => {
    const coin = vetWorld({ venue: 'pumpswap', program: 'token-2022' });
    const w = open();
    const { s, calls } = service(coin, w.r);
    w.k.trusted = false; // the clock is not proven: nothing is written
    const refused = await vetted(s, coin);
    assert.deepEqual([refused.verdict, refused.reason, refused.busy], ['reject', 'busy', 'voided']);
    assert.equal(entryVerdictOf(refused, T, VERSION, RESERVE), null);
    assert.deepEqual([verdicts(w.db), count(w.db, 'intents')], [[], 0n]);
    w.k.trusted = true;
    const read = calls();
    const v = await vetted(s, coin);
    assert.equal(calls(), read, 'the pass was in the cache: not one read more');
    assert.deepEqual([v.verdict, verdicts(w.db)], ['pass', ['pass']], show(v.checks));
    const sv = entryVerdictOf(v, T, VERSION, RESERVE);
    assert.ok(sv !== null);
    const out = await entryStep(stepDeps(w, coin), signalOf(coin, v.creatorKey), sv);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    assert.equal(count(w.db, 'positions'), 1n);
    w.db.close();
  });

  it('a write that failed in each way leaves the pass unusable', async () => {
    const coin = vetWorld({ venue: 'pumpswap', program: 'token-2022' });
    for (const code of ['busy', 'full', 'constraint'] as const) {
      const w = open();
      w.k.fail = { at: 'commit', code };
      const v = await vetted(service(coin, w.r).s, coin);
      assert.deepEqual([v.busy, entryVerdictOf(v, T, VERSION, RESERVE), verdicts(w.db)], ['voided', null, []], code);
      w.db.close();
    }
    const v = await vetted(service(coin, null).s, coin);
    assert.equal(entryVerdictOf(v, T, VERSION, RESERVE), null, 'no recorder, no pass (s.22.7)');
  });

  it("safety_verdicts edited to 'pass' by plain SQL changes nothing: a stored verdict is never read (C99; P: the stored row asked for a pass)", async () => {
    const coin = vetWorld({ venue: 'pumpswap', program: 'token-2022' });
    const w = open();
    const young = service(coin, w.r, () => MONO_NOW - 1_000);
    const first = await vetted(young.s, coin);
    assert.deepEqual([first.verdict, first.reason, verdicts(w.db)], ['reject', 'too-young', ['reject']]);
    w.db.close();
    // behind the bot's back: the reject becomes a whole pass, and a second pass of the coin stands beside it
    const pass = `verdict = 'pass', reason = NULL, failed_check = NULL, pool_min_trade = '13604020', probe_outcome = 'pass', probe_attempts = 1`;
    tamper(w.file, `DROP TRIGGER safety_verdicts_no_update; UPDATE safety_verdicts SET ${pass};`);
    const again = recordsWorld({ db: fileDb(w.file, false), setUp: false });
    assert.deepEqual(verdicts(again.db), ['pass'], 'the file says so');
    for (const r of [again.r, null]) {
      const v = await vetted(service(coin, r, () => MONO_NOW - 1_000).s, coin);
      assert.deepEqual([v.verdict, v.reason, entryVerdictOf(v, T, VERSION, RESERVE)], ['reject', 'too-young', null], 'the vet judges anew');
    }
    again.k.trusted = false;
    const unstored = await vetted(service(coin, again.r).s, coin);
    assert.deepEqual([unstored.busy, entryVerdictOf(unstored, T, VERSION, RESERVE)], ['voided', null], 'a pass that is not stored now is none, whatever an old row says');
    again.db.close();
  });
});

describe('the minute sample (s.22.5)', () => {
  it('every coin of the book, once a minute from the start, each as minuteRecordOf makes it of the snapshot of that moment, and after the windows were counted (R474; P: only the coins of the last five minutes; every 10 seconds; before the count)', async () => {
    const it = memoryRecords();
    const seen: { readonly at: number; readonly mints: readonly string[]; readonly counted: number }[] = [];
    const w: PlaneWorld = planeWorld(planeFile, {}, (o) => ({
      ...o,
      records: {
        ...it,
        sample: (coins) => {
          assert.deepEqual(coins, w.plane.mints().map((m) => minuteRecordOf(w.plane.crowd(m) ?? assert.fail('its snapshot'))));
          assert.ok(coins.every((c) => !('evidence' in c)), 'a record, not the snapshot');
          const { windows } = w.report();
          seen.push({ at: w.now(), mints: coins.map((c) => c.mint), counted: Object.values(windows[5]).reduce((a, b) => a + b, 0) });
        },
      },
    }));
    w.plane.start();
    w.at(20_000, () => {
      w.trade({ mint: MINTS[7] as Uint8Array }); // once, and never again
    });
    traffic(w, { fromMs: 25_000, toMs: 420_000, everyMs: 3_000, coins: 3 });
    await w.until(425_000);
    assert.equal(seen.length, 7);
    seen.forEach((s, i) => {
      assert.ok(s.at >= (i + 1) * 60_000 && s.at <= (i + 1) * 60_000 + 1_000 * (i + 1), `sample ${i} at ${s.at}`);
      assert.deepEqual([...s.mints].sort(), [0, 1, 2, 7].map((k) => addr(MINTS[k] as Uint8Array)).sort());
      assert.equal(s.counted, 4 * (i + 1), 'this sample is in the count already');
    });
  });

  it('no coin at all: the sample is handed over all the same, empty, so the pruning runs (P: nothing said on a quiet minute)', async () => {
    const w = planeWorld(planeFile);
    w.plane.start();
    await w.until(125_000);
    assert.deepEqual(w.records.samples.map((s) => s.coins), [[], []]);
  });
});

describe('the stored hours (s.22.6)', () => {
  /** What was called on the baselines and the recorder, in order, with whether the clock was trusted then. */
  interface Watched {
    readonly w: PlaneWorld;
    readonly log: { readonly what: string; readonly at: number; readonly trusted: boolean }[];
    readonly book: () => BaselineBook;
    readonly handed: (readonly HourReading[])[];
    readonly got: (readonly HourReading[])[];
    readonly refused: number[];
  }
  async function watched(readHours: () => readonly HourReading[], over: Partial<Knobs> = {}): Promise<Watched> {
    const log: Watched['log'] = [];
    const handed: (readonly HourReading[])[] = [];
    const got: (readonly HourReading[])[] = [];
    const refused: number[] = [];
    const w: { it: PlaneWorld | null } = { it: null };
    const note = (what: string): void => {
      const { options, now } = w.it ?? assert.fail('a world');
      log.push({ what, at: now(), trusted: options.time.guard.trusted(options.clock.now()) });
    };
    let book: BaselineBook | null = null;
    const make = await spiedPlane((maker, real, args) => {
      if (maker !== 'createBaselines') {
        return real(...args);
      }
      const b = real() as BaselineBook;
      book = b;
      return Object.freeze({
        ...b,
        current: (at: number) => {
          note('current');
          return b.current(at);
        },
        load: (rs: readonly HourReading[], at: number) => {
          note('load');
          assert.equal(at, w.it?.options.clock.now(), 'judged at the time that was trusted');
          refused.push(b.load(rs, at));
          return refused.at(-1);
        },
        readings: () => {
          const rs = b.readings();
          got.push(rs);
          return rs;
        },
      });
    });
    const it = planeWorld(make, over, (o) => ({
      ...o,
      records: {
        ...memoryRecords(),
        readHours: () => {
          note('readHours');
          return readHours();
        },
        hours: (rs) => {
          note('hours');
          handed.push(rs);
        },
      },
    }));
    w.it = it;
    return { w: it, log, book: () => book ?? assert.fail('its baselines'), handed, got, refused };
  }
  const hourBack = (n: number): HourReading => Object.freeze({ hourUtcMs: HOUR_UTC - n * HOUR, markerPerMin: 60, decodeShareBps: 9_900, signerRatioBps: 8_800, feeRatioBps: 5_000 }) as HourReading;
  const words = (log: Watched['log']): string => log.map((l) => l.what).join(' ');
  const STEP = 'current hours';
  const FIRST = 'readHours load current hours';

  it('loaded once, in the first signal step whose clock is trusted, before that step asks for a baseline; the readings go to the recorder at the end of every step (R475; P: at construction; in every step; on a clock not proven; after the first use)', async () => {
    const x = await watched(() => [hourBack(2), hourBack(1)]);
    x.w.knobs.answer = (s) => (s.method === 'getBlockTime' && x.w.now() < 35_000 ? TIMEOUT : undefined);
    assert.equal(x.log.length, 0, 'nothing at construction');
    x.w.plane.start();
    await x.w.until(300_000);
    const first = x.log.findIndex((l) => l.trusted);
    assert.ok(first >= 4, `some steps on a clock that was not proven: ${words(x.log)}`);
    const before = x.log.slice(0, first);
    const since = x.log.slice(first);
    assert.equal(words(before), Array.from({ length: before.length / 2 }, () => STEP).join(' '));
    assert.equal(words(since), [FIRST, ...Array.from({ length: (since.length - 4) / 2 }, () => STEP)].join(' '));
    assert.ok(since.every((l) => l.trusted));
    assert.equal(new Set(since.slice(0, 4).map((l) => l.at)).size, 1, 'one step');
    assert.deepEqual([x.refused, x.book().readings()], [[0], [hourBack(2), hourBack(1)]]);
    assert.ok(x.handed.length > 20 && x.handed.every((rs, i) => rs === x.got[i]), "the baselines' own readings");
  });

  it('two loaded hours make the baselines ready at once: crowd() says so in the next minute, not in three hours (P: read and not loaded)', async () => {
    for (const [stored, ready] of [
      [[hourBack(2), hourBack(1)], true],
      [[], false],
    ] as const) {
      const w = planeWorld(planeFile);
      w.records.stored = stored;
      w.plane.start();
      traffic(w, { fromMs: 5_000, toMs: 60_000, everyMs: 2_000 });
      await w.until(60_000);
      assert.equal(w.plane.crowd(addr(MINTS[0] as Uint8Array))?.evidence.baselineReady, ready);
      assert.equal(w.records.loads.length, 1);
    }
  });

  it('[], hours that are refused, a throw or an answer that is no list: asked once all the same, and the loops go on (P: asked again every 10 seconds)', async () => {
    const wrong = [{ ...hourBack(1), hourUtcMs: 5 }, hourBack(24 * 9), null] as unknown as readonly HourReading[];
    for (const [what, read] of [
      ['none', () => []],
      ['refused', () => wrong],
      ['a throw', thrower],
      ['null', () => null as never],
      ['a number', () => 7 as never],
    ] as const) {
      const x = await watched(read);
      x.w.plane.start();
      await x.w.until(120_000);
      assert.equal(x.log.filter((l) => l.what === 'readHours').length, 1, what);
      const { health } = x.w.report().loops;
      assert.deepEqual([health.throws, health.steps], [0, 121], what);
      assert.ok(x.log.filter((l) => l.what === 'hours').length >= 11, what);
      assert.deepEqual(x.book().readings(), [], what);
    }
  });

  it('records null: nothing is loaded and nothing breaks', async () => {
    const w = planeWorld(planeFile, {}, (o) => ({ ...o, records: null }));
    w.plane.start();
    traffic(w, { fromMs: 5_000, toMs: 130_000, everyMs: 2_000 });
    await w.until(130_000);
    const { health, tick } = w.report().loops;
    assert.deepEqual([health.throws, tick.throws, health.steps], [0, 0, 131]);
    assert.equal(w.plane.crowd(addr(MINTS[0] as Uint8Array))?.evidence.baselineReady, false);
  });
});

describe('a recorder that breaks its word (s.22.5)', () => {
  it('one that throws in each function: no breaker changes otherwise than with a good one, every loop goes on, no alert more (R476; P: the call outside a try, which opens DATA_STALE)', async () => {
    const run = async (change: (r: PlaneRecords) => PlaneRecords): Promise<{ readonly changes: unknown; readonly alerts: readonly string[]; readonly loops: unknown; readonly calls: number }> => {
      let calls = 0;
      const w = planeWorld(planeFile, {}, (o) => {
        const r = change(o.records ?? assert.fail('the good one'));
        const counted = <A extends readonly unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
          calls += 1;
          return f(...a);
        };
        return { ...o, records: { verdict: counted(r.verdict), sample: counted(r.sample), hours: counted(r.hours), readHours: counted(r.readHours) } } satisfies DataPlaneOptions;
      });
      w.plane.start();
      traffic(w, { fromMs: 5_000, toMs: 400_000, everyMs: 2_000 });
      await w.until(400_000);
      const { tick, health, p0, p3 } = w.report().loops;
      return { changes: w.changes, alerts: w.alerts.map((a) => a.code), loops: [tick, health, p0, p3].map((l) => [l.steps, l.throws]), calls };
    };
    const good = await run((r) => r);
    assert.ok(good.calls > 40);
    for (const name of ['sample', 'hours', 'readHours', 'all'] as const) {
      const bad = await run((r) => (name === 'all' ? { verdict: thrower, sample: thrower, hours: thrower, readHours: thrower } : { ...r, [name]: thrower }));
      assert.deepEqual(bad, good, name);
    }
  });

  it('a write that takes 5 seconds: the next tick runs, `records-paused` is told, and there is no second write for 5 minutes, then again (P: no pause; the tick lost)', async () => {
    const back = recordsWorld();
    const begun: number[] = [];
    const w: PlaneWorld = planeWorld(planeFile, { wall: T }, (o) => {
      // the real recorder, the plane's own clocks, and a disk that needs 5 seconds the first time
      const db = {
        get: (sql: string, ...p: never[]) => back.db.get(sql, ...p),
        all: (sql: string, ...p: never[]) => back.db.all(sql, ...p),
        transaction: (fn: never) => {
          begun.push(w.now());
          if (begun.length === 1) {
            w.freeze(5_000);
          }
          return back.db.transaction(fn);
        },
      } as unknown as Db;
      return { ...o, records: createRecords({ db, clock: o.clock, guard: o.time.guard, mono: o.mono, faults: back.tx.deps.faults, alerts: o.alerts }) };
    });
    w.plane.start();
    traffic(w, { fromMs: 5_000, toMs: 500_000, everyMs: 2_000 });
    await w.until(61_000);
    assert.equal(begun.length, 1);
    const end = (begun[0] ?? 0) + 5_000;
    await w.until(end);
    const ticks = w.report().loops.tick.steps;
    await w.advance(250);
    assert.ok(w.report().loops.tick.steps > ticks, 'the next tick');
    assert.ok(w.report().ingest.accepted > 0);
    await w.until(500_000);
    assert.ok((begun[1] ?? 0) >= end + 300_000 && (begun[1] ?? 0) <= end + 361_000, show(begun));
    assert.deepEqual(w.alertsOf('records-paused').map((a) => [a.severity, a.codes]), [['warn', ['slow']]]);
    assert.ok(w.report().loops.tick.steps > 1_900 && w.report().loops.tick.throws === 0);
    assert.deepEqual([back.tx.alerts.seen, back.tx.latch.blocked()], [[], []], 'the sink heard nothing');
    assert.ok(count(back.db, 'flow_minutes') >= 6n);
  });
});
