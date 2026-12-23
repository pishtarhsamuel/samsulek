// Review R5 part 1, risk 1 (PHASE3_DESIGN s.22.14, P172), through the whole data plane: with the hours of the life before
// loaded, the baselines are ready in the first minute, but the marker rate is judged only after 10 minutes and `rate-low`
// did not live through the restart. `rate-unproven` must say so. The plane runs over data-plane-world.ts's fake provider on a
// hand clock; the machine itself is tested in tests/unit/fomo/anchors.test.ts. Written from the text before the code (D14).
//
// While FOMO_SIGNAL_RULES.dropRateMeasured is false `open` says nothing (it is always true), so every claim here is about the
// reasons of each signal step: with 'drops-unmeasured' gone (C110) the signal is open exactly while another reason is there.
//
// Planted bugs ("P:" in the titles): the reason closed from the start; closed after 10 minutes whatever the rate; closed
// under 70%; asked of `ready` or of no baseline; open again later; counted by P144.
// Reading of the text:
// - R504 a restart is a new plane whose recorder gives the hours the last one handed over; nothing else goes across.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FOMO } from '../../../src/fomo/addresses.ts';
import type { FomoSignal, FomoSignalReason, HourReading, MinuteCounts, SignalInput } from '../../../src/fomo/anchors.ts';
import { addr } from '../fomo/flow-fixtures.ts';
import { HOUR_UTC, MINTS, TIMEOUT, heard, isPage, planeWorld, spiedPlane, traffic, type Knobs, type PlaneWorld } from './data-plane-world.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const UNPROVEN: readonly FomoSignalReason[] = ['rate-unproven', 'drops-unmeasured'];
const LOW: readonly FomoSignalReason[] = ['rate-low', 'rate-unproven', 'drops-unmeasured'];
const PROVEN: readonly FomoSignalReason[] = ['drops-unmeasured'];

interface Step {
  /** After the start of the plane's world. */
  readonly at: number;
  readonly reasons: readonly FomoSignalReason[];
  readonly input: SignalInput;
}
interface Life {
  readonly w: PlaneWorld;
  readonly steps: Step[];
  /** What each minute said to P144. */
  readonly counted: boolean[];
}
/** A plane that starts with these hours stored; every step of its signal is kept. */
async function life(stored: readonly HourReading[], knobs: Partial<Knobs> & { readonly wall?: number } = {}): Promise<Life> {
  const steps: Step[] = [];
  const counted: boolean[] = [];
  const at = { now: (): number => 0 };
  const make = await spiedPlane((maker, real, args) => {
    const out = real(...args);
    if (maker === 'createBaselines') {
      return heard(out as { minute(...a: unknown[]): void }, { minute: (_utc, m) => void counted.push((m as MinuteCounts).signalOpen) });
    }
    if (maker !== 'createFomoSignal') {
      return out;
    }
    const machine = out as { step(i: SignalInput): FomoSignal };
    return Object.freeze({
      step: (i: SignalInput): FomoSignal => {
        const s = machine.step(i);
        steps.push({ at: at.now(), reasons: s.reasons, input: i });
        return s;
      },
    });
  });
  const w = planeWorld(make, knobs);
  at.now = w.now;
  w.records.stored = stored;
  return { w, steps, counted };
}
/** Two hours of 60 marker notes a minute. */
const HOURS: readonly HourReading[] = Object.freeze(
  [2, 1].map((n) => Object.freeze({ hourUtcMs: HOUR_UTC - n * HOUR, markerPerMin: 60, decodeShareBps: 9_900, signerRatioBps: 8_800, feeRatioBps: 5_000 }) as HourReading),
);
/** The pages of the two other anchors do not come: no ratio, so nothing but the rate can open a reason. */
const noRatios: Partial<Knobs> = { answer: (s) => (isPage(s, FOMO.signer) || isPage(s, FOMO.feeAccount) ? TIMEOUT : undefined) };
/** A trade every `everyMs`: against 60 a minute, 5,000 is 20%, 2,000 is 50%, 1,000 is 100%. */
const trades = (l: Life, fromMs: number, toMs: number, everyMs: number): void => {
  traffic(l.w, { fromMs, toMs, everyMs });
};
const ready = (l: Life): boolean | undefined => l.w.plane.crowd(addr(MINTS[0] as Uint8Array))?.evidence.baselineReady;
/** The steps after which other reasons stood than after the one before, with their times. */
const turns = (steps: readonly Step[]): readonly (readonly [number, readonly FomoSignalReason[]])[] =>
  steps.flatMap((s, i) => (i > 0 && String(steps[i - 1]?.reasons) === String(s.reasons) ? [] : [[s.at, s.reasons] as const]));

describe('a start with the hours of the life before (P172, risk 1)', () => {
  it("the review's case (a), the rate at 20%: open from the first step, although the baselines are ready in the first minute, and still open when rate-low opens beside it (P: closed from the start, so ten minutes with no reason but the unmeasured drops)", async () => {
    const l = await life(HOURS, noRatios);
    l.w.plane.start();
    trades(l, 1_000, 30 * MIN, 5_000);
    await l.w.until(MIN);
    assert.equal(ready(l), true, 'crowd flow does not wait for the baselines: this is the hole');
    await l.w.until(30 * MIN);
    const seen = turns(l.steps);
    const first = l.steps[0]?.at ?? assert.fail('a step');
    assert.deepEqual(seen, [
      [first, UNPROVEN],
      [first + 10 * MIN, LOW],
    ]);
    assert.ok(l.steps.length > 170, `${String(l.steps.length)} steps`);
    assert.ok(l.steps.every((s) => s.at < MIN || s.input.baselines.markerPerMin === 60), 'loaded in the first minute, once the clock is trusted');
    assert.ok(l.w.open().includes('FOMO_SIGNAL'));
    assert.deepEqual(l.w.report().signal['rate-unproven'], { opened: 1, openMs: (l.steps.at(-1)?.at ?? 0) - first });
  });

  it("the review's case (b), the rate at 50%: rate-low never opens, and this reason stays for as long as the rate does; at 70% it goes, in that step (P: closed after 10 minutes; closed at 30%)", async () => {
    const l = await life(HOURS, noRatios);
    l.w.plane.start();
    trades(l, 1_000, 40 * MIN, 2_000);
    trades(l, 40 * MIN + 1_000, 60 * MIN, 1_000);
    await l.w.until(40 * MIN);
    assert.equal(ready(l), true);
    assert.deepEqual(turns(l.steps), [[l.steps[0]?.at, UNPROVEN]], 'forty minutes, one answer');
    await l.w.until(60 * MIN);
    const [, gone, more] = turns(l.steps);
    assert.deepEqual([gone?.[1], more], [PROVEN, undefined]);
    // 30 notes a minute and then 60: 70% of 60 when 4 of the 10 minutes are at 60
    assert.ok(Math.abs((gone?.[0] ?? 0) - 44 * MIN) <= 20_000, `gone at ${String(gone?.[0])}`);
  });

  it('a normal rate: open for the 10 minutes in which nothing is judged, then gone, and never back: not at 50%, not at 20%, not while the stream says nothing (P: open again)', async () => {
    const l = await life(HOURS, noRatios);
    l.w.plane.start();
    trades(l, 1_000, 15 * MIN, 1_000);
    trades(l, 15 * MIN + 1_000, 30 * MIN, 2_000);
    trades(l, 30 * MIN + 1_000, 45 * MIN, 5_000);
    await l.w.until(65 * MIN);
    const first = l.steps[0]?.at ?? assert.fail('a step');
    const [a, b, ...rest] = turns(l.steps);
    assert.deepEqual([a, b], [[first, UNPROVEN], [first + 10 * MIN, PROVEN]]);
    assert.ok(rest.length >= 2 && rest.every(([, r]) => !r.includes('rate-unproven')), JSON.stringify(rest));
    assert.ok(rest.some(([, r]) => r.includes('rate-low')) && rest.some(([, r]) => r.includes('marker-silent')), 'the two others do the rest');
    assert.deepEqual(l.w.report().signal['rate-unproven'], { opened: 1, openMs: 10 * MIN });
  });

  it('no stored hour: open however good the rate is, and the baselines are not ready either (P: no baseline taken for a good one)', async () => {
    const l = await life([], noRatios);
    l.w.plane.start();
    trades(l, 1_000, 25 * MIN, 1_000);
    await l.w.until(25 * MIN);
    assert.equal(ready(l), false);
    assert.deepEqual(turns(l.steps), [[l.steps[0]?.at, UNPROVEN]]);
  });
});

describe('a new bot learns its first baseline while the reason is open (P172 with P144), and carries it over a restart', () => {
  it('two hours teach two readings, the reason goes in the first step that has them; the rate falls to 20%, and the next life is open from its first step (P: counted by P144, so no hour ever teaches and it never closes)', async () => {
    const one = await life([], { wall: HOUR_UTC });
    one.w.plane.start();
    trades(one, 1_000, 2 * HOUR + 5 * MIN, 1_500);
    trades(one, 2 * HOUR + 5 * MIN + 5_000, 2 * HOUR + 30 * MIN, 7_500);
    await one.w.until(2 * HOUR - MIN);
    assert.equal(ready(one), false, 'one reading is no baseline');
    assert.deepEqual(turns(one.steps), [[one.steps[0]?.at, UNPROVEN]], 'open all the time, and alone');
    assert.ok(one.counted.length > 115 && one.counted.every((x) => !x), 'and no minute of it is held against the hour');
    await one.w.until(2 * HOUR + 5 * MIN);
    assert.equal(ready(one), true);
    const learned = one.w.records.given.at(-1)?.rs ?? assert.fail('the hours handed over');
    assert.deepEqual(learned.map((r) => [r.hourUtcMs, r.markerPerMin]), [[HOUR_UTC, 40], [HOUR_UTC + HOUR, 40]]);
    const known = one.steps.find((s) => s.input.baselines.markerPerMin !== null)?.at ?? assert.fail('a step with a baseline');
    assert.ok(known >= 2 * HOUR && known <= 2 * HOUR + 20_000);
    assert.deepEqual(turns(one.steps).slice(1), [[known, PROVEN]], 'in that very step: the rate was judged long ago');

    // 8 a minute against 40: rate-low in this life, and this reason stays closed. With the marker's own rate the ratios move
    // too, which would open `ratio-moved`; the two other pages stay away from here on, so that the rate is alone
    one.w.knobs.answer = noRatios.answer ?? assert.fail('an answer');
    await one.w.until(2 * HOUR + 30 * MIN);
    assert.deepEqual(one.steps.at(-1)?.reasons, ['rate-low', 'drops-unmeasured']);
    assert.ok(one.counted.at(-2), 'a rate that is really low does count');

    const two = await life(one.w.records.given.at(-1)?.rs ?? [], { ...noRatios, wall: HOUR_UTC + 2 * HOUR + 31 * MIN });
    two.w.plane.start();
    trades(two, 1_000, 12 * MIN, 7_500);
    await two.w.until(MIN);
    assert.equal(ready(two), true);
    await two.w.until(12 * MIN);
    const first = two.steps[0]?.at ?? assert.fail('a step');
    assert.deepEqual(turns(two.steps), [[first, UNPROVEN], [first + 10 * MIN, LOW]], 'the restart forgot rate-low, not that the rate is unproven');
  });
});
