// Step 3h-6 (PHASE3_DESIGN s.21.9, s.21.12's 3h-6 list; C115, P74, D13): the read-only shadow. startReadOnlyShadow starts the
// data plane with nothing that could place an order, vets a few coins of the stream, and reports numbers and fixed codes.
// - The schedule (the looks, the first three coins, 240 s, 60 s, the curve and then the pool, maxVets) runs on a stand-in for
//   the plane: a copy of app/engine.ts whose createDataPlane answers a plane of this file, whose coins and verdicts are scripted.
// - What goes over the wire, the report, its leak scan, stop() and the files run on the real plane over the fake provider of
//   data-plane-world.ts. A hand clock, no network, no key. Written before the code (D14).
//
// Planted bugs in mind (P):
// - the schedule: P1 a look every 10 s, or only while something is due; P2 four coins at once, or the first three too made to wait;
//   P3 239 s or 59 s; P4 the 60 s counted for each vet call, so that a pool waits; P5 the pool vetted for any reject, or for every
//   coin; P6 the pool of another quote; P7 a coin vetted again when it comes back, or after its vet threw.
// - maxVets: P8 the coins counted, not the calls; P9 0 taken as "no limit"; P10 41, 1.5 or '3' rounded or let through.
// - a throw: P11 the looks end, or the throw is lost without its alert, or leaves the process an unhandled rejection.
// - stop(): P12 the looks alone stopped; P13 a vet on its way that goes on reading, or starts its pool's vet; P14 report() throws.
// - the report: P15 the alerts by severity, or each code once; P16 a coin, a tag or a slot in it.
// - what it is made of: P17 a database, a run file, an authority or a file made; P18 the object with a plane, a redeemer or an
//   issuer on it; P19 a second time guard or slot feed; P20 settings or open positions other than given.
//
// Readings (R310 to R322 are in engine.test.ts and engine-data.test.ts):
// - R323 The looks are at 1,000, 2,000, ... ms after the start; one at the start itself is as good. A coin is known from the first look
//   that saw it.
// - R324 "At most one coin per 60,000 ms, known for at least 240,000 ms": the first look at which both hold takes it. With several
//   due, which of them goes first is not asked. The 60 s run from the start of the last coin's vet.
// - R325 The first three in the order the plane names them; seen in one look they are vetted from that look on (the safety service
//   queues them), all at once or one after the other.
// - R326 A pool's vet belongs to its coin: it follows the curve's answer at once and starts no 60 s of its own.
// - R327 "A look that throws": the plane's list of coins that throws, and a vet that throws or rejects, each time it happens. (The real
//   plane does neither; the shadow must not stop for it.)
// - R328 A coin whose vet threw had its vet: it is not asked again. A verdict 'busy' ends a coin too (the plane empties its cache at
//   its first look at the settings, 10 s after the start, and a vet that runs just then answers 'busy').
// - R329 Once maxVets calls were made nothing more is vetted, not even the pool of a coin whose curve was the last call.
// - R330 The report's `alerts` has a key for each code that came, none at 0. The plane's own limiter stands before the sink: a code comes
//   once in ten minutes at most, however often its cause does.
// Changed for review R4 part 2 (s.21.21, P154), before its code: the shadow remembers 20,000 coins. Planted bugs: 19,999 or 20,001;
// the oldest forgotten for a new one; a coin it does not know taken as known since 0, or since this look; the looks ended, or no
// coin vetted any more, once it is full; a known coin that comes back refused.
// - R374 The 20,000 are the first ones that the plane named, the vetted ones among them, in this run; none is ever forgotten.
// - R381 "The shadow then vets the canonical pool, once" (P157; R378 to R380 are in pools.test.ts): one vet of the curve and one of the
//   pool, however long the coin trades; the reads are those of a finished curve that still has its reserves.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, realpathSync } from 'node:fs';
import fc from 'fast-check';
import type { DataPlane, DataPlaneOptions } from '../../../src/app/data-plane.ts';
import { startReadOnlyShadow, type ShadowOptions, type ShadowRun } from '../../../src/app/engine.ts';
import { SLOT_FEED_DEFAULTS } from '../../../src/app/slots.ts';
import { GROUP_RULES } from '../../../src/chain/ws-group.ts';
import { DEFAULT_TUNABLES } from '../../../src/config/tunables.ts';
import { assertNoAddress, assertNoSecrets } from '../../../src/core/redact.ts';
import type { Address } from '../../../src/core/solana.ts';
import type { VetRequest } from '../../../src/safety/vet.ts';
import { canonicalPoolPda, curvePda } from '../../../src/venues/pda.ts';
import { WSOL } from '../../../src/venues/programs.ts';
import { addr, synth } from '../fomo/flow-fixtures.ts';
import { leaksIn } from '../ingest/leak-scan.ts';
import { EMPTIED, type CurveOpts } from '../ingest/pool-fixtures.ts';
import { bytesOf, deepFrozen, rejectOf, world as vetWorld } from '../safety/vet-fixtures.ts';
import { removeDir, tempDir } from '../storage/helpers.ts';
import { MINTS, TIMEOUT, keysAsked, status, tagLike, traffic, type Knobs, type PlaneWorld } from './data-plane-world.ts';
import { planeOptions, provider, serve, show, spiedEngine, type EngineFile, type Provider } from './engine-world.ts';

// ---------------------------------------------------------------- shared

const SECOND = 1_000;
const COINS: readonly Address[] = MINTS.map((m) => addr(m)); // once: the looks ask for them thousands of times
const mint = (i: number): Address => COINS[i] as Address;
const options = (p: Provider, over: Partial<Record<keyof ShadowOptions, unknown>> = {}): ShadowOptions =>
  ({ data: p.data, wall: p.net.options.rawWall, mono: p.net.options.mono, slotOptions: { ...SLOT_FEED_DEFAULTS }, tunables: DEFAULT_TUNABLES, maxVets: 40, ...over }) as ShadowOptions;
/** Nothing asked, no socket, no timer. */
const idle = (net: PlaneWorld): void => {
  assert.deepEqual([net.sent.length, net.sockets.length, net.timers()], [0, 0, 0]);
};

// ---------------------------------------------------------------- the schedule, on a scripted plane

interface Call {
  /** ms since the start. */
  readonly at: number;
  readonly r: VetRequest;
}
interface Script {
  /** The coins the plane names at a moment (ms since the start), in its order. */
  coins: (at: number) => readonly Address[];
  /** What a vet answers; the n-th call, from 1. */
  answer: (r: VetRequest, n: number) => unknown;
}
interface ScriptedRun {
  readonly p: Provider;
  readonly run: ShadowRun;
  readonly calls: readonly Call[];
  readonly looks: readonly number[];
  readonly started: { starts: number; stops: number };
  until(ms: number): Promise<void>;
  alerts(): Readonly<Record<string, number>>;
}

const TOO_YOUNG = rejectOf('too-young');
const COMPLETE = rejectOf('too-young', { reason: 'curve-complete' });
const file: { readonly engine: EngineFile; plane: ((o: DataPlaneOptions) => DataPlane) | null } = {
  engine: await spiedEngine((maker, real, args) => (maker === 'createDataPlane' && file.plane !== null ? file.plane(planeOptions(args)) : real(...args))),
  plane: null,
};

/** A shadow whose plane has these coins and answers; its timers are the only ones there are. */
function scripted(s: Script, maxVets = 40): ScriptedRun {
  const p = provider();
  const calls: Call[] = [];
  const looks: number[] = [];
  const started = { starts: 0, stops: 0 };
  file.plane = () =>
    ({
      start: () => {
        started.starts += 1;
      },
      stop: () => {
        started.stops += 1;
      },
      safety: {
        vet: (r: VetRequest) => {
          calls.push({ at: p.net.now(), r });
          return s.answer(r, calls.length);
        },
        voidVenue: () => undefined,
        voidAll: () => undefined,
      },
      mints: () => {
        looks.push(p.net.now());
        return s.coins(p.net.now());
      },
      report: () => ({}),
    }) as unknown as DataPlane;
  let run: ShadowRun;
  try {
    run = file.engine.startReadOnlyShadow(options(p, { maxVets }));
  } finally {
    file.plane = null;
  }
  return { p, run, calls, looks, started, until: (ms) => p.net.until(ms), alerts: () => run.report().alerts };
}
/** Each coin with the moment the stream first shows it. */
const shown =
  (...list: readonly (readonly [number, number])[]) =>
  (at: number): readonly Address[] =>
    list.filter(([, from]) => from <= at).map(([i]) => mint(i));
const young = (): Promise<unknown> => Promise.resolve(TOO_YOUNG);
const timesOf = (r: ScriptedRun): readonly (readonly [number, string])[] => r.calls.map((c) => [c.at, `${String(COINS.indexOf(c.r.mint))}:${c.r.venue}`]);
const curveOf = (m: Address): VetRequest => ({ mint: m, venue: 'pump-curve', pool: curvePda(m), priority: 'P1', feature: 'safety' });
const poolOf = (m: Address): VetRequest => ({ mint: m, venue: 'pumpswap', pool: canonicalPoolPda(m, WSOL), priority: 'P1', feature: 'safety' });

describe('the shadow: when it vets (item 5)', () => {
  it('the plane is started at once, once; a look every 1,000 ms, whether anything is due or not (P1)', async () => {
    const r = scripted({ coins: () => [], answer: young });
    assert.deepEqual(r.started, { starts: 1, stops: 0 });
    await r.until(120_000);
    const looks = r.looks.filter((at) => at > 0);
    assert.deepEqual(looks, Array.from({ length: 120 }, (_v, i) => (i + 1) * SECOND));
    assert.deepEqual([r.started, r.calls], [{ starts: 1, stops: 0 }, []]);
    r.run.stop();
  });

  it('the first three coins the stream shows are vetted by the look that sees them; the fourth is not, though it came with them (P2)', async () => {
    const r = scripted({ coins: shown([0, 500], [1, 500], [2, 500], [3, 500], [4, 500]), answer: young });
    await r.until(200_000);
    assert.deepEqual(timesOf(r), [[1_000, '0:pump-curve'], [1_000, '1:pump-curve'], [1_000, '2:pump-curve']]);
    r.run.stop();
    const one = scripted({ coins: shown([5, 999], [6, 7_001], [7, 130_000], [8, 130_001]), answer: young });
    await one.until(300_000);
    assert.deepEqual(timesOf(one), [[1_000, '5:pump-curve'], [8_000, '6:pump-curve'], [130_000, '7:pump-curve']], 'each at its own look, however late');
    one.run.stop();
  });

  it('(main session, after the planted-bug run) three over the looks, not three a look: two, then two more at once, and only one of those is vetted', async () => {
    const r = scripted({ coins: shown([0, 500], [1, 500], [2, 1_500], [3, 1_500]), answer: young });
    await r.until(120_000);
    assert.deepEqual(r.calls.map((c) => [c.at, COINS.indexOf(c.r.mint)]), [[1_000, 0], [1_000, 1], [2_000, 2]]);
  });

  it('the fourth once this run has known it for 240,000 ms, not a look sooner, counted from the look that saw it (P3; R323)', async () => {
    const r = scripted({ coins: shown([0, 1], [1, 1], [2, 1], [3, 9_999]), answer: young });
    await r.until(249_999);
    assert.equal(r.calls.length, 3);
    await r.until(250_000);
    assert.deepEqual(timesOf(r).slice(3), [[250_000, '3:pump-curve']]);
    r.run.stop();
    const late = scripted({ coins: shown([0, 1], [1, 1], [2, 1], [3, 10_001]), answer: young });
    await late.until(400_000);
    assert.deepEqual(timesOf(late).slice(3), [[251_000, '3:pump-curve']]);
    late.run.stop();
  });

  it('then one coin per 60,000 ms at most, each once it may go (P3; R324)', async () => {
    const r = scripted({ coins: shown([0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [6, 150_000]), answer: young });
    await r.until(1_200_000);
    assert.deepEqual(timesOf(r).slice(3).map(([at]) => at), [241_000, 301_000, 361_000, 421_000]);
    assert.equal(new Set(timesOf(r).map(([, what]) => what)).size, 7, 'each once');
    r.run.stop();
    // one that is known long enough only after the 60 s are over goes at its own time
    const gap = scripted({ coins: shown([0, 1], [1, 1], [2, 1], [3, 1], [4, 299_999]), answer: young });
    await gap.until(700_000);
    assert.deepEqual(timesOf(gap).slice(3), [[241_000, '3:pump-curve'], [540_000, '4:pump-curve']]);
    gap.run.stop();
  });

  it("the curve first, at curvePda; the canonical wSOL pool right after it, and only for the reason 'curve-complete' (P4, P5, P6; R326)", async () => {
    const complete = new Set([mint(1), mint(3)]);
    const r = scripted({ coins: shown([0, 1], [1, 1], [2, 1], [3, 1], [4, 1]), answer: (q) => Promise.resolve(q.venue === 'pump-curve' && complete.has(q.mint) ? COMPLETE : TOO_YOUNG) });
    await r.until(400_000);
    assert.deepEqual([...r.calls].filter((c) => c.at === 1_000).map((c) => c.r).sort((a, b) => (show(a) < show(b) ? -1 : 1)), [curveOf(mint(0)), curveOf(mint(1)), curveOf(mint(2)), poolOf(mint(1))].sort((a, b) => (show(a) < show(b) ? -1 : 1)));
    const of1 = r.calls.filter((c) => c.r.mint === mint(1)).map((c) => c.r.venue);
    assert.deepEqual(of1, ['pump-curve', 'pumpswap']);
    const later = r.calls.filter((c) => c.at > 1_000);
    assert.equal(later.length, 3);
    const of3 = later.filter((c) => c.r.mint === mint(3));
    assert.deepEqual(of3.map((c) => c.r), [curveOf(mint(3)), poolOf(mint(3))]);
    assert.equal(of3[0]?.at, of3[1]?.at, 'no 60 s between the two');
    assert.deepEqual([...new Set(later.map((c) => c.at))], [241_000, 301_000]);
    r.run.stop();
    // a pool that answers 'curve-complete' too starts nothing, and no other answer brings a pool
    const others: readonly unknown[] = [TOO_YOUNG, rejectOf('internal'), rejectOf('read-failed'), rejectOf('too-young', { verdict: 'pass', reason: null }), rejectOf('too-young', { reason: 'busy', busy: 'voided' }), 'bad-request'];
    const none = scripted({ coins: shown(...others.map((_o, i) => [i, 1] as const)), answer: (_q, n) => Promise.resolve(others[n - 1]) });
    await none.until(700_000);
    assert.deepEqual([none.calls.length, none.calls.filter((c) => c.r.venue !== 'pump-curve').length, none.alerts()], [others.length, 0, {}]);
    none.run.stop();
    const both = scripted({ coins: shown([0, 1]), answer: () => Promise.resolve(COMPLETE) });
    await both.until(700_000);
    assert.deepEqual(both.calls.map((c) => c.r.venue), ['pump-curve', 'pumpswap']);
    both.run.stop();
  });

  it('a coin is vetted once: traded on, gone and back, for an hour (P7)', async () => {
    const r = scripted({ coins: (at) => (Math.floor(at / 100_000) % 2 === 0 ? [mint(0), mint(1)] : [mint(1), mint(2), mint(3)]), answer: young });
    await r.until(3_600_000);
    assert.equal(r.calls.length, 4);
    assert.equal(new Set(r.calls.map((c) => c.r.mint)).size, 4);
    r.run.stop();
  });

  it('it knows 20,000 coins (P154): the 20,000th is vetted once it has been known for 4 minutes, and one of the first that comes back; the 20,001st never is, however long it trades, and it holds none up (R374)', async () => {
    const crowd = Array.from({ length: 20_002 }, (_v, i) => addr(synth('shadow-crowd', i)));
    const [last, over, more] = crowd.slice(19_999) as [Address, Address, Address];
    const back = crowd[7] as Address;
    // ten looks with 2,000 coins each, as many as the plane names at most; then the 20,001st and the 20,002nd, named first
    const r = scripted({
      coins: (at) => (at <= 10_000 ? crowd.slice(Math.max(0, at / SECOND - 1) * 2_000, (at / SECOND) * 2_000) : at < 500_000 ? [over, more, last] : [more, over, back, last]),
      answer: young,
    });
    await r.until(249_000);
    assert.deepEqual(r.calls.map((c) => [c.at, crowd.indexOf(c.r.mint)]), [[1_000, 0], [1_000, 1], [1_000, 2]], 'the first three as ever');
    await r.until(499_000);
    assert.deepEqual(r.calls.slice(3).map((c) => [c.at, c.r]), [[250_000, curveOf(last)]], 'known since 10,000 ms');
    await r.until(3_600_000);
    assert.deepEqual(r.calls.slice(4).map((c) => [c.at, c.r]), [[500_000, curveOf(back)]], 'the eighth coin of the run is still known; the two it does not know are never vetted');
    assert.deepEqual([r.looks.filter((at) => at > 0).length, r.alerts()], [3_600, {}], 'the looks go on, and nothing is told');
    r.run.stop();
  });

  it('a slow vet holds no look up, and its pool follows whenever its answer comes', async () => {
    let done: (v: unknown) => void = () => undefined;
    const r = scripted({ coins: shown([0, 1]), answer: (_q, n) => (n === 1 ? new Promise((resolve) => (done = resolve)) : Promise.resolve(TOO_YOUNG)) });
    await r.until(90_000);
    assert.deepEqual([r.calls.length, r.looks.filter((at) => at > 0).length], [1, 90]);
    done(COMPLETE);
    await r.until(91_000);
    assert.deepEqual(r.calls.map((c) => c.r), [curveOf(mint(0)), poolOf(mint(0))]);
    r.run.stop();
  });
});

describe('the shadow: its rules over random streams (property)', () => {
  it('whatever comes when, and whatever a vet says: no more calls than maxVets; a coin one curve, and one pool only at once after a complete curve; the first three by the look that saw them; the others known for 240 s and 60 s apart', async () => {
    const arrival = fc.record({ from: fc.integer({ min: 1, max: 700_000 }), complete: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(arrival, { maxLength: 14 }), fc.integer({ min: 0, max: 16 }), async (list, max) => {
        const of = (m: Address): { readonly from: number; readonly complete: boolean } => list[COINS.indexOf(m)] as { readonly from: number; readonly complete: boolean };
        const seenAt = (m: Address): number => Math.ceil(of(m).from / SECOND) * SECOND;
        const r = scripted({ coins: shown(...list.map((a, i) => [i, a.from] as const)), answer: (q) => Promise.resolve(q.venue === 'pump-curve' && of(q.mint).complete ? COMPLETE : TOO_YOUNG) }, max);
        await r.until(1_200_000);
        r.run.stop();
        assert.ok(r.calls.length <= max);
        const curves = r.calls.filter((c) => c.r.venue === 'pump-curve');
        assert.equal(new Set(curves.map((c) => c.r.mint)).size, curves.length, 'a coin once');
        assert.equal(new Set(r.calls.map((c) => `${c.r.mint} ${c.r.venue}`)).size, r.calls.length, 'a pool once');
        for (const c of r.calls) {
          assert.deepEqual(c.r, c.r.venue === 'pump-curve' ? curveOf(c.r.mint) : poolOf(c.r.mint));
          assert.ok(c.r.venue === 'pump-curve' || (of(c.r.mint).complete && curves.some((d) => d.r.mint === c.r.mint && d.at === c.at)), 'a pool at once after its complete curve');
        }
        for (const [i, c] of curves.entries()) {
          if (i < 3) {
            assert.equal(c.at, seenAt(c.r.mint));
          } else {
            assert.ok(c.at - seenAt(c.r.mint) >= 240_000, `known for ${String(c.at - seenAt(c.r.mint))} ms`);
            assert.ok(i === 3 || c.at - (curves[i - 1]?.at ?? 0) >= 60_000, 'a minute apart');
          }
        }
        assert.ok(curves.length >= Math.min(list.length, 3, Math.ceil(max / 2)), 'and what may go goes');
      }),
      { numRuns: 60 },
    );
  });
});

describe('the shadow: maxVets counts every vet call (item 5)', () => {
  const many = shown(...COINS.map((_m, i) => [i, 1] as const));

  it('0: no vet at all, whatever comes; 1, 2 and 4: so many calls and no more, a pool\'s included (P8, P9; R329)', async () => {
    for (const max of [0, 1, 2, 3, 4, 5]) {
      const r = scripted({ coins: many, answer: () => Promise.resolve(COMPLETE) }, max);
      await r.until(900_000);
      assert.equal(r.calls.length, max, `maxVets ${String(max)}`);
      assert.ok(max < 4 || r.calls.some((c) => c.r.venue === 'pumpswap'), 'pools among them');
      assert.equal(new Set(r.calls.map((c) => `${c.r.mint} ${c.r.venue}`)).size, max);
      r.run.stop();
    }
  });

  it('40: three at once and one a minute, forty calls in all, the 41st never', async () => {
    const r = scripted({ coins: many, answer: (_q, n) => Promise.resolve(n === 1 ? COMPLETE : TOO_YOUNG) }, 40);
    await r.until(241_000 + 35 * 60_000 - 1);
    assert.equal(r.calls.length, 39);
    await r.until(241_000 + 35 * 60_000);
    assert.equal(r.calls.length, 40);
    await r.until(3_600_000);
    assert.equal(r.calls.length, 40);
    r.run.stop();
  });

  it("41, -1, 1.5, NaN and '3' (and other things that are no whole number of 0 to 40), or a missing part: a TypeError, nothing started (P10)", () => {
    const good = provider();
    const { endpoint, transport, feed, timers } = good.data;
    const wrong: readonly (readonly [string, Partial<Record<keyof ShadowOptions, unknown>>])[] = [
      ...[41, -1, 1.5, Number.NaN, '3', Number.POSITIVE_INFINITY, 40n, null, undefined, true].map((v) => [`maxVets ${String(v)}`, { maxVets: v }] as const),
      ['no data', { data: undefined }],
      ['no endpoint', { data: { transport, feed, timers } }],
      ['no transport', { data: { endpoint, feed, timers } }],
      ['no feed', { data: { endpoint, transport, timers } }],
      ['a feed of the same provider', { data: { endpoint, transport, feed: { ...feed, endpoint }, timers } }],
      ['no timers', { data: { endpoint, transport, feed } }],
      ['no wall clock', { wall: undefined }],
      ['no monotonic clock', { mono: {} }],
      ['a slot feed of no age', { slotOptions: { ...SLOT_FEED_DEFAULTS, maxAgeMs: 0 } }],
    ];
    for (const [what, over] of wrong) {
      assert.throws(() => startReadOnlyShadow(options(good, over)), TypeError, what);
      idle(good.net);
    }
    for (const maxVets of [0, 40]) {
      const p = provider();
      startReadOnlyShadow(options(p, { maxVets })).stop();
    }
  });
});

describe("the shadow: a look that throws (item 5; R327)", () => {
  it("the alert 'shadow-vet-failed' each time, the looks go on, and what comes after is vetted (P11)", async () => {
    let broken = true;
    const r = scripted({
      coins: (at) => {
        if (broken && at > 0) {
          throw new Error('no coins today');
        }
        return at > 0 ? [mint(0)] : [];
      },
      answer: young,
    });
    await r.until(3_000);
    assert.deepEqual([r.alerts(), r.calls.length], [{ 'shadow-vet-failed': 3 }, 0]);
    broken = false;
    await r.until(4_000);
    assert.deepEqual([r.alerts(), timesOf(r)], [{ 'shadow-vet-failed': 3 }, [[4_000, '0:pump-curve']]]);
    r.run.stop();
  });

  it('a vet that throws, or rejects, on the curve or on the pool: the same alert, its coin is not asked again, the others are (P7, P11; R328)', async () => {
    const boom = new Error('the vet broke');
    const r = scripted({
      coins: shown([0, 1], [1, 1], [2, 1], [3, 1]),
      answer: (q) => {
        if (q.mint === mint(0)) {
          throw boom;
        }
        if (q.mint === mint(1)) {
          return Promise.reject(boom);
        }
        return q.mint === mint(2) && q.venue === 'pumpswap' ? Promise.reject(boom) : Promise.resolve(q.mint === mint(2) ? COMPLETE : TOO_YOUNG);
      },
    });
    await r.until(600_000);
    assert.deepEqual(r.alerts(), { 'shadow-vet-failed': 3 });
    assert.deepEqual([...r.calls].map((c) => `${c.r.mint} ${c.r.venue}`).sort(), [`${mint(0)} pump-curve`, `${mint(1)} pump-curve`, `${mint(2)} pump-curve`, `${mint(2)} pumpswap`, `${mint(3)} pump-curve`].sort());
    assert.equal(r.looks.filter((at) => at > 0).length, 600);
    r.run.stop();
  });
});

describe('the shadow: stop() (item 5)', () => {
  it('after it the plane\'s two transports answer `shutdown` and ask nobody, the feed\'s as the reads\' (P13; P: the second provider still asked)', async () => {
    const p = provider();
    const given: DataPlaneOptions[] = [];
    file.plane = (o) => {
      given.push(o);
      return { start: () => undefined, stop: () => undefined, safety: {}, mints: () => [], report: () => ({}) } as unknown as DataPlane;
    };
    let run: ShadowRun;
    try {
      run = file.engine.startReadOnlyShadow(options(p, { maxVets: 1 }));
    } finally {
      file.plane = null;
    }
    const { transport, feed } = given[0] ?? assert.fail('the plane was made');
    const ask = { bodyText: '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"confirmed"}]}', timeoutMs: 5_000, maxBytes: 65_536 };
    run.stop();
    for (const t of [transport, feed.transport]) {
      assert.deepEqual(await t.post(ask), { kind: 'shutdown', bytes: 0 });
    }
  });

  it('the plane stopped, no timer left, no look and no vet after it; an answer that comes late starts no pool; report() still answers; twice is harmless (P12, P13, P14)', async () => {
    let done: (v: unknown) => void = () => undefined;
    const r = scripted({ coins: shown([0, 1], [1, 6_000]), answer: () => new Promise((resolve) => (done = resolve)) });
    await r.until(5_500);
    assert.equal(r.calls.length, 1);
    r.run.stop();
    const looks = r.looks.length;
    assert.deepEqual([r.started.stops, r.p.net.timers()], [1, 0]);
    done(COMPLETE);
    await r.until(1_000_000);
    r.run.stop();
    assert.deepEqual([r.calls.length, r.looks.length, r.p.net.timers()], [1, looks, 0]);
    assert.deepEqual(r.run.report().alerts, {});
  });

  it('a vet that fails after stop() changes nothing: no alert, no unhandled rejection', async () => {
    let fail: (e: unknown) => void = () => undefined;
    const r = scripted({ coins: shown([0, 1]), answer: () => new Promise((_resolve, reject) => (fail = reject)) });
    await r.until(2_000);
    r.run.stop();
    const before = show(r.run.report());
    fail(new Error('late'));
    await r.until(10_000);
    assert.equal(show(r.run.report()), before);
  });
});

// ---------------------------------------------------------------- the real plane

/** A real shadow over the fake provider, with coins whose accounts are there: a curve, a complete curve with its pool, a newer curve. */
function real(knobs: Partial<Knobs> = {}, over: Partial<Record<keyof ShadowOptions, unknown>> = {}) {
  const p = provider(knobs);
  const coins = [vetWorld({ index: 0 }), vetWorld({ index: 1, curve: { complete: 1 } }), vetWorld({ index: 2, curveLen: 207 })];
  const pool = vetWorld({ index: 1, venue: 'pumpswap' });
  for (const c of [pool, ...coins]) {
    serve(p.net, c);
    p.net.secrets.push({ what: 'mint', bytes: bytesOf(c.mint) }, { what: 'pool', bytes: bytesOf(c.pool) });
  }
  const run = startReadOnlyShadow(options(p, over));
  /** Each coin traded once at `ms`. */
  const show3 = (ms: number): void => {
    p.net.at(ms, () => {
      for (const c of coins) {
        p.net.trade({ mint: bytesOf(c.mint) });
      }
    });
  };
  return { p, net: p.net, run, coins, pool, show3 };
}

describe('the shadow on the real plane: it reads, it counts, it keeps nothing', () => {
  it("vets the stream's coins over the wire: each curve, and the pool of the complete one alone; no simulation, no transaction; the report has the plane's numbers", async () => {
    const { net, run, coins, pool, show3 } = real();
    show3(20_000);
    traffic(net, { fromMs: 25_000, toMs: 80_000, everyMs: 700, coins: 9 });
    await net.until(90_000);
    const asked = net.sent.flatMap((s) => keysAsked(s));
    for (const c of coins) {
      assert.ok(asked.includes(curvePda(c.mint)), 'its curve was read');
    }
    assert.ok(asked.includes(pool.pool), 'the pool of the coin whose curve is complete');
    assert.deepEqual([coins[0], coins[2]].map((c) => asked.includes(canonicalPoolPda((c as { readonly mint: Address }).mint, WSOL))), [false, false]);
    assert.deepEqual([...new Set(net.sent.map((s) => s.method))].filter((m) => /simulate|getTransaction|send/i.test(m)), []);
    const r = run.report();
    assert.deepEqual([r.data.vets.vets, r.data.vets.passed, r.data.chain.simulations], [4, 0, 0]);
    assert.ok(r.data.runMs === 90_000 && r.data.firstSeen >= 12 && r.data.stream.bytes > 0, show(r.data.stream));
    assert.ok(net.sockets.every((s) => s.sent.every((m) => /slotSubscribe|blockSubscribe/.test(m))));
    run.stop();
  });

  it('an emptied, finished curve (P157), as pump.fun leaves it: the canonical pool is vetted right after it, once, with the reads and the codes of a finished curve that has its reserves (R381)', async () => {
    /** One coin of that curve, traded for ten minutes: the vets, their codes, and what was asked of the coin's two addresses, in order. */
    const seen = async (curve: NonNullable<CurveOpts['curve']>): Promise<{ readonly vets: number; readonly codes: Readonly<Record<string, number>>; readonly asked: readonly string[] }> => {
      const p = provider();
      const coin = vetWorld({ index: 1, curve });
      const pool = vetWorld({ index: 1, venue: 'pumpswap' });
      serve(p.net, pool);
      serve(p.net, coin);
      const run = startReadOnlyShadow(options(p));
      for (let at = 20_000; at < 600_000; at += 45_000) {
        p.net.at(at, () => {
          p.net.trade({ mint: bytesOf(coin.mint) });
        });
      }
      await p.net.until(600_000);
      const { vets } = run.report().data;
      run.stop();
      const asked = p.net.sent.flatMap((s) => keysAsked(s)).filter((k) => k === coin.pool || k === pool.pool);
      return { vets: vets.vets, codes: vets.codes, asked: asked.map((k) => (k === pool.pool ? 'pool' : 'curve')) };
    };
    const full = await seen({ complete: 1 });
    assert.deepEqual([full.vets, full.codes['curve-complete'], full.asked[0], full.asked.filter((k) => k === 'curve').length], [2, 1, 'curve', 1], show(full));
    assert.ok(full.asked.includes('pool'));
    assert.deepEqual(await seen(EMPTIED), full);
    // a curve that is only empty is a broken one: no pool is asked for
    const broken = await seen({ ...EMPTIED, complete: 0 });
    assert.deepEqual([broken.vets, broken.codes, broken.asked], [1, { 'venue-unsupported:malformed': 1 }, ['curve']]);
  });

  it('its report holds no coin, pool, user, signature, tag or secret, with coins vetted, trouble met and alerts counted (D13; P16)', async () => {
    const { net, run, coins, show3 } = real();
    show3(12_500);
    traffic(net, { fromMs: 14_000, toMs: 200_000, everyMs: 900, coins: 12 });
    net.at(100_000, () => {
      net.drop();
    });
    let n = 0;
    net.at(120_000, () => {
      net.knobs.answer = (s) => {
        n += 1;
        if (n % 3 === 0) {
          throw new Error(`a message that names ${String(coins[0]?.mint)}`);
        }
        return n % 3 === 1 ? TIMEOUT : status(403);
      };
    });
    await net.until(420_000);
    const r = run.report();
    assert.ok(r.data.vets.vets >= 4 && Object.keys(r.alerts).length >= 1, show([r.data.vets, r.alerts]));
    assertNoAddress(r, [], 'the report');
    assertNoSecrets(JSON.stringify(r), 'the report');
    assert.deepEqual(leaksIn(r, net.secrets, net.tags), []);
    assert.deepEqual(tagLike(JSON.stringify(r)).filter((t) => !/^get[A-Z][A-Za-z]+$/.test(t)), []);
    run.stop();
    assert.deepEqual(leaksIn(run.report(), net.secrets, net.tags), []);
  });

  it('it has stop and report and nothing else, frozen, the report frozen in depth (P18)', async () => {
    const { net, run } = real();
    await net.until(5_000);
    assert.deepEqual(Object.keys(run).sort(), ['report', 'stop']);
    assert.deepEqual(Reflect.ownKeys(run).length, 2);
    assert.ok(Object.isFrozen(run));
    const r = run.report();
    assert.deepEqual(Object.keys(r).sort(), ['alerts', 'data']);
    assert.ok(deepFrozen(r));
    run.stop();
  });

  it('it makes no database, no run file and no authority, and no file at all: an empty folder it runs in stays empty (P17)', async () => {
    const made: string[] = [];
    const spy = await spiedEngine((maker, make, args) => {
      made.push(maker);
      return make(...args);
    });
    const home = process.cwd();
    const dir = realpathSync(tempDir('fomo-shadow-'));
    try {
      process.chdir(dir);
      const p = provider();
      const coin = vetWorld({ index: 0 });
      serve(p.net, coin);
      const run = spy.startReadOnlyShadow(options(p));
      p.net.at(15_000, () => {
        p.net.trade({ mint: bytesOf(coin.mint) });
      });
      await p.net.until(60_000);
      assert.equal(run.report().data.vets.vets, 1);
      run.stop();
      assert.deepEqual(readdirSync(dir), []);
      for (const maker of ['bootStorage', 'createEngineAuthority', 'createAnchorFile', 'createKillSentinel', 'createExitWatch', 'createRecords']) {
        assert.ok(!made.includes(maker), maker);
      }
      assert.deepEqual(['createDataPlane', 'createTimeGuard', 'createSlotFeed'].map((m) => made.filter((x) => x === m).length), [1, 1, 1], 'one guard and one feed (P19)');
    } finally {
      process.chdir(home);
      removeDir(dir);
    }
  });

  it("the plane gets the settings and the clocks given, no open position, and one guard: a wall clock that steps opens CLOCK (P19, P20)", async () => {
    const seen: { o: DataPlaneOptions | null } = { o: null };
    const spy = await spiedEngine((maker, make, args) => {
      if (maker === 'createDataPlane') {
        seen.o = planeOptions(args);
      }
      return make(...args);
    });
    const p = provider();
    const run = spy.startReadOnlyShadow(options(p));
    const o = seen.o;
    assert.ok(o !== null);
    assert.equal(o.records, null, 'nothing is stored, and no pass is usable (s.22.7)');
    assert.deepEqual([o.tunables() === DEFAULT_TUNABLES, o.openPositions(), o.rawWall === p.net.options.rawWall, o.mono === p.net.options.mono], [true, 0, true, true]);
    await p.net.until(400_000);
    const clock = (): number => run.report().data.health.breakers.clock.openMs;
    const before = clock();
    await p.net.advance(5_000);
    assert.equal(clock(), before, 'closed since the first reading');
    p.net.clock.wallShift += 2_001;
    await p.net.advance(5_000);
    assert.ok(clock() >= before + 4_000, `${String(before)} to ${String(clock())}`);
    run.stop();
  });

  it('alerts: a count by code, as the sink got them (item 6; P15)', async () => {
    const { net, run } = real();
    assert.deepEqual(run.report().alerts, {});
    await net.until(30_000);
    assert.deepEqual(run.report().alerts, {}, 'nothing to tell of a good start');
    net.knobs.answer = () => status(403);
    await net.until(700_000);
    const first = run.report().alerts;
    assert.equal(first['chain-blocked'], 1, show(first));
    assert.ok(Object.values(first).every((v) => Number.isInteger(v) && v >= 1));
    run.stop();
    // two of one code and one of another, straight at the sink the plane was given
    const seen: { o: DataPlaneOptions | null } = { o: null };
    const spy = await spiedEngine((maker, make, args) => {
      if (maker === 'createDataPlane') {
        seen.o = planeOptions(args);
      }
      return make(...args);
    });
    const p = provider();
    const two = spy.startReadOnlyShadow(options(p));
    seen.o?.alerts.alert({ code: 'chain-429', severity: 'info' });
    seen.o?.alerts.alert({ code: 'chain-429', severity: 'warn', codes: ['getSlot'] });
    seen.o?.alerts.alert({ code: 'health-bug', severity: 'bug' });
    assert.deepEqual(two.report().alerts, { 'chain-429': 2, 'health-bug': 1 });
    two.stop();
  });

  it('stopped with a vet on the wire and two waiting: no timer, every socket closed, not one request more, and the answer that comes late changes no count (P12, P13)', async () => {
    const { net, run, show3 } = real();
    show3(15_500);
    await net.until(14_000);
    net.knobs.answer = (s) => (s.method === 'getMultipleAccounts' ? 'hang' : undefined);
    await net.until(17_000);
    assert.ok(net.hanging() > 0, 'a vet waits for its first answer');
    const sent = net.sent.length;
    run.stop();
    assert.deepEqual([net.timers(), net.sockets.every((s) => s.terminatedAt !== null)], [0, true]);
    const counts = (): string => {
      const { data, alerts } = run.report();
      const { health, ...rest } = data;
      return show([rest, health.events, alerts]);
    };
    const before = counts();
    net.knobs.answer = () => undefined;
    net.release();
    await net.advance(900_000);
    assert.deepEqual([net.sent.length, net.sockets.length, net.timers()], [sent, GROUP_RULES.feeds, 0]);
    assert.equal(counts(), before);
    run.stop();
    assert.equal(counts(), before);
  });
});

describe('the shadow in trouble', () => {
  it('a provider that never answers and takes no socket: ten minutes of looks, no vet, no throw, and a report that says so', async () => {
    const { net, run } = real({ answer: () => TIMEOUT, refuseSockets: true });
    await net.until(600_000);
    const r = run.report();
    assert.deepEqual([r.data.vets.vets, r.data.runMs, r.alerts['shadow-vet-failed']], [0, 600_000, undefined]);
    assert.ok(r.data.chain.read.failed > 0);
    run.stop();
    assert.equal(net.timers(), 0);
  });

  it('the same trade told twenty times over, and a stream that drops and comes back, bring one vet of the coin', async () => {
    const { net, run, coins } = real();
    const bytes = bytesOf((coins[0] as { readonly mint: Address }).mint);
    net.at(15_500, () => {
      const it = net.trade({ mint: bytes });
      for (let i = 0; i < 20; i += 1) {
        net.trade({ mint: bytes, again: it });
      }
    });
    net.at(60_000, () => {
      net.drop();
    });
    net.at(90_000, () => {
      net.trade({ mint: bytes });
    });
    await net.until(500_000);
    assert.equal(run.report().data.vets.vets, 1);
    run.stop();
  });

  it('two shadows one after the other share nothing: the second starts from nothing', async () => {
    const one = real();
    one.show3(15_500);
    await one.net.until(40_000);
    const first = one.run.report().data.vets.vets;
    one.run.stop();
    const two = real();
    await two.net.until(5_000);
    const r = two.run.report();
    assert.deepEqual([first, r.data.vets.vets, r.data.runMs, r.data.firstSeen], [4, 0, 5_000, 0]);
    two.run.stop();
  });
});
