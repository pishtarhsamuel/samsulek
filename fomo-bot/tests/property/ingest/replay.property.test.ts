// The replay of step 3g-7 (PHASE3_DESIGN s.2.3 item 3, s.20.15's replay sets, s.20.19): synthetic recordings of FOMO's
// stream through the real createIngest, createFlowBook and FirstSeenBook on one hand clock (tests/unit/ingest/
// replay-fixtures.ts), with 3h's five-second pool read. Written before the code (D14). fast-check prints the seed of a
// recording that fails. Synthetic keys only (D13).
// - The same receive times and snapshot moments at 1x (a drain every 250 ms) and at 10x (every 2,500 ms) give deep-equal
//   snapshots; what depends on the cadence is named below and shown, never left out in silence.
// - Every note twice, and notes shuffled, give deep-equal snapshots.
// - The snapshots are also the right ones: the slow reference of s.20.8 (flow-window-fixtures.ts) over legs worked out
//   from the recording's parts, not by the code. Without this two wrong replays could agree.
// Changed for review R4 part 1 (s.21.20): the recordings hold trades of foreign pools (P148), and what a window left out is
// compared too (P149).
// Planted bugs (s.20.19): dedupe off; a median that depends on the order; and, beside them, windows cut on the slot in
// place of the receive time, a pool leg released at the read's time, `late` judged against the slot before the drain.
//
// Readings, for the main session to answer (R150 and R151 are tests/unit/app/data-plane.test.ts's):
// - R152 what the design makes depend on the cadence. (a) A note's receive time IS its drain's time: LogsNote carries
//   none, tick hands one monoMs to all it drains (s.20.1, s.20.2 step 8). So "the same receive times" means: each note
//   arrives where both loops drain. For notes that arrive anywhere, a 10x replay equals, to the last field, the 1x
//   replay of the recording whose notes each arrive at their 10x drain. (b) firstSeenMono is that time too: at 10x it is
//   up to one drain later, never earlier (the coin looks younger: fail closed). (c) The slot ring holds one tip a drain
//   and a point gap starts at the previous drain, so at 10x a gap reaches further back, in time and in slots: a window
//   may be less often complete at 10x, never more often.
// - R153 "shuffled within 20 slots gives identical snapshots" (s.2.3 item 3) cannot hold as written beside `late`
//   (s.20.2 step 5): a note more than 10 slots under the highest slot already accepted is late, counted in `lateTrades`
//   and left out of the acceleration, so which notes are late depends on the order they came in. The two are kept apart:
//   within 10 slots every field is identical; within 20 slots every field but `lateTrades` and `accelerationBps` is, and
//   those two are what the reference gives for the order in which the notes came.
// - R154 a shuffled note takes another note's place, so its receive time moves. The shuffles stay inside one drain at 10x
//   (nothing moves: every field identical) and inside one 5 s span at 1x (no window edge between them: every field but
//   firstSeenMono identical).
// - R155 each note twice means a second delivery with its own seq on the same connection, up to 20 s after the first (no
//   copy is stale). A copy that comes over a new connection brings that connection's gap with it: 3g-4's tests.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Address } from '../../../src/core/solana.ts';
import type { CrowdFlowSnapshot, FlowWindow } from '../../../src/fomo/flow.ts';
import { context, inOrder, refSnapshot, textOf } from '../../unit/fomo/flow-window-fixtures.ts';
import {
  SPAN,
  T0,
  TICK,
  TICK_10X,
  behindBy,
  doubled,
  drainOf,
  lossy,
  model,
  onDrainsOf,
  record,
  replay,
  shuffled,
  totalOf,
  type Recording,
  type Replay,
} from '../../unit/ingest/replay-fixtures.ts';

const MIN = 60_000;
type Snaps = ReadonlyMap<string, CrowdFlowSnapshot>;
/** Drops the fields of `what` from a snapshot (and from its windows), to compare the rest. */
type Strip = (s: CrowdFlowSnapshot) => unknown;
const whole: Strip = (s) => s;
const butFirstSeen: Strip = ({ firstSeenMono: _first, ...rest }) => rest;
const butLate: Strip = ({ accelerationBps: _acceleration, ...rest }) => ({ ...rest, windows: rest.windows.map(({ lateTrades: _late, ...w }: FlowWindow) => w) });

/** The same moments and mints, and the same snapshot for each, but for what `strip` drops. */
function same(got: Snaps, want: Snaps, what: string, strip: Strip = whole): void {
  assert.deepEqual([...got.keys()].sort(), [...want.keys()].sort(), `${what}: the same mints at the same moments`);
  for (const [k, w] of want) {
    const a = strip(inOrder(got.get(k) as CrowdFlowSnapshot) as CrowdFlowSnapshot);
    const b = strip(inOrder(w) as CrowdFlowSnapshot);
    if (textOf(a) !== textOf(b)) {
      assert.deepEqual(a, b, `${what}: ${k}`);
      assert.fail(`${what}: ${k}: equal by deepEqual, not as text`);
    }
  }
}
const windowsOf = (s: Snaps): FlowWindow[] => [...s.values()].flatMap((x: CrowdFlowSnapshot) => [...x.windows]);
/** Snapshot moments: every 45 s, and the last four 5 s beats. */
function moments(rec: Recording): number[] {
  const out: number[] = [];
  for (let m = rec.from + 45_000; m <= rec.to; m += 45_000) {
    out.push(m);
  }
  return [...new Set([...out, ...[3, 2, 1, 0].map((k: number) => rec.to - k * SPAN)])];
}
const at = (rec: Recording, tick: number): Replay => replay(rec, { tick, moments: moments(rec) });
/** Every snapshot against the slow reference over the recording's own legs. */
function right(r: Replay, rec: Recording, tick: number, when: readonly number[]): number {
  const m = model(rec, tick);
  let checked = 0;
  for (const [k, s] of r.snaps) {
    const [moment = '', mint = ''] = k.split(' ');
    if (!when.includes(Number(moment))) {
      continue;
    }
    const legs = m.legs.filter((l) => l.mint === mint && l.monoMs <= Number(moment));
    const outs = m.outs.filter((l) => l.mint === mint && l.monoMs <= Number(moment));
    const want = refSnapshot(legs, [], mint as Address, Number(moment), context({ ring: m.ring, firstSeenMono: m.firstSeen.get(mint as Address) ?? null }), outs);
    assert.deepEqual(inOrder(s), want, `the reference at ${k}`);
    checked += 1;
  }
  return checked;
}
const seedArb = fc.integer({ min: 1, max: 2 ** 31 - 1 });
/** A failing recording is its seed: there is nothing to shrink. */
const RUNS = { numRuns: 3, endOnFailure: true } as const;

describe('replay at 1x and 10x (s.2.3 item 3, R152)', () => {
  it('the same receive times and moments give deep-equal snapshots, and the right ones: a 10x replay is, field for field, the 1x replay of the notes arriving at their 10x drains', () => {
    const seen = { complete: 0, moving: 0, median: 0, late: 0, unsized: 0, left: 0, foreign: 0 };
    fc.assert(
      fc.property(seedArb, (seed: number) => {
        const free = record(seed, { late: 0.03 });
        const met = onDrainsOf(free, TICK_10X);
        const slow = at(met, TICK);
        const fast = at(met, TICK_10X);
        same(fast.snaps, slow.snaps, '10x against 1x');
        same(at(free, TICK_10X).snaps, fast.snaps, 'free arrivals at 10x');
        assert.deepEqual([slow.reader.gaps, fast.reader.gaps], [[], []], 'nothing was lost');
        assert.ok(right(slow, met, TICK, [met.to - MIN, met.to]) > 0 || right(slow, met, TICK, [met.to]) > 0);
        const ws = windowsOf(slow.snaps);
        seen.complete += ws.filter((w: FlowWindow) => w.why === 'gap-free').length;
        seen.moving += [...slow.snaps.values()].filter((s: CrowdFlowSnapshot) => s.accelerationBps !== null).length;
        seen.median += ws.filter((w: FlowWindow) => w.medianBuyLamports !== null && w.buys > 2).length;
        seen.late += ws.filter((w: FlowWindow) => w.lateTrades > 0).length;
        seen.unsized += ws.filter((w: FlowWindow) => w.unsizedLegs > 0).length;
        seen.left += ws.filter((w: FlowWindow) => w.leftOutLegs > 0).length;
        seen.foreign += totalOf(slow, (c) => c.legs.foreign);
      }),
      RUNS,
    );
    assert.ok(Object.values(seen).every((n: number) => n > 20), `the recordings exercise it: ${JSON.stringify(seen)}`);
  });

  it('notes that arrive between two 1x drains: every field is the same but firstSeenMono, which at 10x is less than one 10x drain later and never earlier (R152 b)', () => {
    let later = 0;
    fc.assert(
      fc.property(seedArb, (seed: number) => {
        const rec = record(seed, { arrivals: 'first-half', late: 0.03 });
        const slow = at(rec, TICK);
        const fast = at(rec, TICK_10X);
        same(fast.snaps, slow.snaps, '10x against 1x', butFirstSeen);
        for (const [k, s] of slow.snaps) {
          const by = (fast.snaps.get(k)?.firstSeenMono ?? NaN) - (s.firstSeenMono ?? NaN);
          assert.ok(by >= 0 && by < TICK_10X, `${k}: seen ${String(by)} ms later at 10x`);
          later += by > 0 ? 1 : 0;
        }
        right(slow, rec, TICK, [rec.to]);
        right(fast, rec, TICK_10X, [rec.to]);
      }),
      RUNS,
    );
    assert.ok(later > 20, 'the difference is there to see');
  });

  it('with losses, a dropped connection, failed pool reads and audits, every number is the same, and no window complete at 10x is incomplete at 1x (R152 c)', () => {
    const seen = { audited: 0, pending: 0, gaps: 0 };
    const facts: Strip = (s) => ({ ...s, accelerationBps: null, windows: s.windows.map(({ complete: _c, why: _w, coverageBps: _b, ...w }: FlowWindow) => w) });
    fc.assert(
      fc.property(seedArb, (seed: number) => {
        // the sure loss, at 5:48, is alone in the last five minutes, and its slots (150 to each side) end before those the 8:00
        // audit judges (up to 160 behind its tip: 6:56)
        const losses = { share: 0.005, until: T0 + 3 * MIN, sureAt: T0 + 6 * MIN - 12_400, dropAt: T0 + 2 * MIN, seed };
        const rec = onDrainsOf(lossy(record(seed, { minutes: 8, perSecond: 3, coins: 150 }), losses), TICK_10X);
        // no pool answers before 0:50, nor from 4:00 to 4:35: legs wait at the 0:45 snapshot, none for the 60 s that would drop it
        const o = { moments: moments(rec), audits: true, poolsFail: (m: number): boolean => m < T0 + 50_000 || (m > T0 + 4 * MIN && m < T0 + 4 * MIN + 35_000) };
        const slow = replay(rec, { ...o, tick: TICK });
        const fast = replay(rec, { ...o, tick: TICK_10X });
        same(fast.snaps, slow.snaps, '10x against 1x', facts);
        for (const [k, s] of slow.snaps) {
          s.windows.forEach((w: FlowWindow, i: number) => {
            const f = fast.snaps.get(k)?.windows[i] as FlowWindow;
            assert.ok(w.complete || !f.complete, `${k}, ${String(w.minutes)} min: complete at 10x only (${f.why}, ${w.why})`);
            seen.audited += w.why === 'audited' ? 1 : 0;
            seen.pending += w.why === 'pending' ? 1 : 0;
          });
        }
        seen.gaps += new Set(slow.reader.gaps.map((g) => g.code)).size;
      }),
      RUNS,
    );
    assert.ok(seen.audited > 0 && seen.pending > 0 && seen.gaps >= 9, `losses excused by an audit, waiting legs, and at least three kinds of gap each time: ${JSON.stringify(seen)}`);
  });

  it('the ring is per drain: between two 10x drains it answers the older tip, never a newer one, so a gap reaches further back at 10x (R152 c)', () => {
    const rec = record(7, { minutes: 2 });
    const [slow, fast] = [TICK, TICK_10X].map((tick: number) => replay(rec, { tick, moments: [] }).reader.ingest.ledger().ring());
    let older = 0;
    for (let m = rec.from; m <= rec.to; m += TICK) {
      const [a, b] = [slow?.watermarkAt(m) ?? null, fast?.watermarkAt(m) ?? null];
      assert.ok(a !== null && b !== null && b <= a, `at ${String(m)}`);
      older += b < a ? 1 : 0;
      if (m % TICK_10X === 0) {
        assert.equal(a, b, `the same tip where both drain (${String(m)})`);
      }
    }
    assert.ok(older > 100);
  });

  it('at the live load (4 notes/s, about 146 legs a minute, 331 mints in 15 minutes) for 17 minutes: 15-minute windows complete, the same at both cadences and the right ones', () => {
    const rec = onDrainsOf(record(2_026, { minutes: 17, perSecond: 4, coins: 350, users: 600 }), TICK_10X);
    const when = [rec.to - 5 * MIN, rec.to];
    const slow = replay(rec, { tick: TICK, moments: when });
    const fast = replay(rec, { tick: TICK_10X, moments: when });
    same(fast.snaps, slow.snaps, '10x against 1x');
    const last = [...slow.snaps.values()].filter((s: CrowdFlowSnapshot) => s.atMono === rec.to);
    assert.ok(last.every((s: CrowdFlowSnapshot) => s.windows.every((w: FlowWindow) => w.complete && w.why === 'gap-free')));
    assert.ok(last.length > 250 && last.length < 450, `${String(last.length)} mints at the end`);
    const perMinute = totalOf(slow, (c) => c.legs.total) / 17;
    assert.ok(perMinute > 110 && perMinute < 190, `${String(perMinute)} legs a minute`);
    assert.equal(right(slow, rec, TICK, [rec.to]), last.length);
    assert.equal(slow.reader.ingest.oldestPendingMono(), null);
  });
});

describe('replay with every note twice, and shuffled (s.2.3 item 3)', () => {
  it('every note twice, the copy at once or up to 20 s later, gives deep-equal snapshots and no gap (R155; P: dedupe off)', () => {
    fc.assert(
      fc.property(seedArb, fc.constantFrom(0, 400, 20_000), (seed: number, delay: number) => {
        const rec = record(seed, { late: 0.03 });
        const once = at(rec, TICK);
        const twice = at(doubled(rec, delay, seed), TICK);
        same(twice.snaps, once.snaps, `twice, ${String(delay)} ms apart`);
        assert.equal(totalOf(twice, (c) => c.duplicates), rec.received.length, 'each copy is a duplicate');
        assert.equal(totalOf(twice, (c) => c.accepted), rec.received.length);
        assert.equal(totalOf(once, (c) => c.duplicates), 0);
        assert.deepEqual(twice.reader.gaps, [], 'a copy is no gap');
      }),
      RUNS,
    );
  });

  it('shuffled within 10 slots: every field is identical where one drain holds the shuffle (10x), every one but firstSeenMono at 1x (R153, R154; P: an order-dependent median)', () => {
    let moved = 0;
    fc.assert(
      fc.property(seedArb, (seed: number) => {
        const rec = record(seed, { arrivals: 'first-half', perSecond: 2.5, coins: 12 });
        const mixed = shuffled(rec, 10, seed);
        moved += mixed.received.filter((r, i: number) => r.note.signature !== rec.received[i]?.note.signature).length;
        assert.equal(behindBy(mixed, 10), 0, 'no note is late');
        same(at(mixed, TICK_10X).snaps, at(rec, TICK_10X).snaps, 'shuffled, one drain');
        same(at(mixed, TICK).snaps, at(rec, TICK).snaps, 'shuffled, across drains', butFirstSeen);
      }),
      RUNS,
    );
    assert.ok(moved > 300, `${String(moved)} notes changed places`);
  });

  it('shuffled within 20 slots: every field but lateTrades and accelerationBps is identical, and those two are the reference\'s for the order the notes came in (R153)', () => {
    let late = 0;
    let differ = 0;
    fc.assert(
      fc.property(seedArb, (seed: number) => {
        const rec = record(seed, { arrivals: 'first-half', perSecond: 2.5, coins: 12 });
        const mixed = shuffled(rec, 20, seed);
        late += behindBy(mixed, 10);
        const [base, got] = [at(rec, TICK_10X), at(mixed, TICK_10X)];
        same(got.snaps, base.snaps, 'shuffled within 20 slots', butLate);
        assert.ok(right(got, mixed, TICK_10X, moments(rec).slice(-3)) > 0);
        differ += [...base.snaps].filter(([k, s]) => textOf(s) !== textOf(got.snaps.get(k))).length;
        assert.equal(totalOf(got, (c) => c.late), behindBy(mixed, 10), 'late is judged note by note');
      }),
      RUNS,
    );
    assert.ok(late > 20 && differ > 20, `the two do differ, as R153 says: ${String(late)} late notes, ${String(differ)} snapshots`);
  });

  it('the comparison sees one leg: a recording without one of its trades gives other snapshots (a control)', () => {
    const rec = record(11, {});
    const i = rec.received.findIndex((r) => r.at > rec.to - 3 * MIN && r.legs.some((l) => l.out === null && l.pool === null));
    const less: Recording = { ...rec, received: rec.received.map((r, k: number) => (k === i ? { ...r, note: { ...r.note, err: 'AccountInUse' } } : r)) as Recording['received'] };
    assert.throws(() => same(at(less, TICK).snaps, at(rec, TICK).snaps, 'one trade less'), assert.AssertionError);
    assert.equal(drainOf(T0 + 1, TICK), T0 + TICK);
  });
});
