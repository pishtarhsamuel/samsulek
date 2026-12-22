// Property tests of ingest/gaps.ts (step 3g-4, first half; PHASE3_DESIGN s.20.3 with P103, P104, P107 and P119 to P121).
// Written from the design before any code (D14); the readings R40 to R52 are in tests/unit/ingest/gaps.test.ts's header. A
// failure prints the seed and the shrunk case.
// (1) Random drains and notes, stats that need not be a real client's (counters and generations going back, any state),
//     tips that rise, fall and are unknown, `named` above, below, null or absent: every interval runs forward, in time and
//     in slots; every loss (a counter's change, a seq jump, a dropped note, a new round, a generation that changed, the time
//     not live, the time without its logs) lies inside one gap; at most one open gap per code and exactly the ones handed
//     out and not yet closed; the slots of every gap, `point`'s too, are the ring's, both ends held (P121), the end
//     reaching above `named` (P120), with their pads; the same input, the same answers.
// (2) The real stream client (chain/ws.ts) driven at random by a node that sends notes, breaks them, cuts them off on the
//     wire (P119), goes silent up to 14 s before it closes, sheds and returns, over a feed that may trail: every note that
//     never reached the reader lies inside a gap by its moment, and by its slot when that gap knows both of its slots;
//     every note that did is kept.
// (3) watermarkAt against a brute-force search of every recorded drain (20 minutes, 6,000 drains, unknown tips): the tip
//     alone, never `named` (P120).
// (4) Refused calls put between good ones change no later answer.
// - R53 (a reading, for the main session): a `named` that is neither absent, null nor a slot is a TypeError, as a tip is.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { StreamState, StreamStats } from '../../../src/chain/ws.ts';
import { slot, type Slot } from '../../../src/core/solana.ts';
import { createGapLedger, type DrainView, type GapCode, type GapEvent, type GapLedger, type NoteSeq } from '../../../src/ingest/gaps.ts';
import { COUNT_PATHS, fakeStream, stats, statsWith, type StatsPath } from '../../unit/ingest/stream-fixtures.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md: 1,000 cases per property (this file's process only)

const T0 = 1_000_000;
const TIP0 = 385_000_000n;
const RING_MS = 1_200_000;
const RING_MAX = 6_000;
const PAD = 150n;
const PRE_CLOSE = 15_000;

// ---------------------------------------------------------------- the reference ring: every drain, searched each time

interface Recorded {
  readonly m: number;
  readonly tip: bigint | null;
  readonly named: bigint | null;
}
class RefRing {
  readonly all: Recorded[] = [];
  /** The last drain at or before m, of the drains still kept. */
  private drainAt(m: number): Recorded | null {
    const newest = this.all.at(-1);
    if (newest === undefined) {
      return null;
    }
    const kept = this.all.slice(-RING_MAX).filter((p) => p.m >= newest.m - RING_MS);
    return kept.findLast((p) => p.m <= m) ?? null;
  }
  at(m: number): bigint | null {
    return this.drainAt(m)?.tip ?? null;
  }
  /** The slots of a gap that ended at `to`, `start` being the tip at its start: both ends held, `named` at the end. */
  slots(start: bigint | null, to: number): readonly [bigint | null, bigint | null] {
    const end = this.drainAt(to);
    const tip = end?.tip ?? null;
    const tips = [start, tip].filter((x) => x !== null);
    const lowest = tips.reduce((a, b) => (b < a ? b : a), tips[0] ?? 0n);
    const highest = [...tips, end?.named ?? 0n].reduce((a, b) => (b > a ? b : a), 0n);
    return [start === null ? null : below(lowest), tip === null ? null : highest + PAD];
  }
}
const below = (tip: bigint): bigint => (tip > PAD ? tip - PAD : 0n);
const slotOf = (v: bigint | null): Slot | null => (v === null ? null : slot(v));

/** A drain with its tip and, when it is not absent, `named`. */
function view(monoMs: number, s: StreamStats, asked: number, tip: bigint | null, named: bigint | null | undefined): DrainView {
  return { monoMs, stats: s, asked, watermark: slotOf(tip), ...(named === undefined ? {} : { named: slotOf(named) }) };
}

/** A ledger whose every answer is checked and kept, beside the reference ring. */
class Watch {
  readonly ledger: GapLedger = createGapLedger();
  readonly ring = new RefRing();
  readonly closed: GapEvent[] = [];
  readonly open = new Map<GapCode, GapEvent>();
  readonly transcript: unknown[] = [];
  /** The tip at the start of each open gap when it opened (R52). */
  private readonly startTips = new Map<GapCode, bigint | null>();
  /** What the slots met, to know that the generator reached it. */
  readonly met = new Set<string>();

  observe(d: DrainView): readonly GapEvent[] {
    const events = this.ledger.observe(d);
    this.ring.all.push({ m: d.monoMs, tip: d.watermark, named: d.named ?? null });
    assert.equal(new Set(events.map((e: GapEvent) => e.code)).size, events.length, 'one event per code and drain');
    return this.take(events, events);
  }

  note(n: NoteSeq, m: number): { readonly keep: boolean; readonly events: readonly GapEvent[] } {
    const r = this.ledger.note(n, m);
    assert.ok(Object.isFrozen(r));
    this.take(r.events, r);
    return r;
  }

  /** A gap the reader makes, for a note of slot `own` when that is known (P104): the ring's slots, widened to hold it. */
  point(from: number, to: number, own: bigint | undefined): void {
    const e = own === undefined ? this.ledger.point('note-broken', 1, from, to) : this.ledger.point('note-broken', 1, from, to, slot(own));
    assert.ok(Object.isFrozen(e));
    const [lo, hi] = this.ring.slots(this.ring.at(from), to);
    const want = [lo !== null && own !== undefined && own < lo ? own : lo, hi !== null && own !== undefined && own > hi ? own : hi];
    assert.deepEqual([e.fromMono, e.toMono, e.fromSlot, e.toSlot], [from, to, ...want]);
    this.forward(e);
    this.transcript.push(e);
  }

  /** No gap runs backwards in slots: an audit that covers none of it could excuse it (P121). */
  private forward(e: GapEvent): void {
    assert.ok(e.fromSlot === null || e.toSlot === null || e.fromSlot <= e.toSlot, `${e.code} runs backwards: [${String(e.fromSlot)}, ${String(e.toSlot)}]`);
    const end = this.ring.all.at(-1);
    const start = this.ring.at(e.fromMono);
    if (end === undefined || end.m !== e.toMono) {
      return;
    }
    if (end.tip === null) {
      this.met.add(end.named === null ? 'an unknown tip' : 'named with an unknown tip');
      return;
    }
    if (start !== null && end.tip < start) {
      this.met.add(end.named !== null && end.named > start ? 'a tip that fell under named' : 'a tip that fell');
    }
    if (end.named !== null) {
      this.met.add(end.named > end.tip ? 'named above the tip' : 'named not above the tip');
    }
  }

  private take(events: readonly GapEvent[], answer: unknown): readonly GapEvent[] {
    assert.ok(Object.isFrozen(events));
    for (const e of events) {
      assert.ok(Object.isFrozen(e));
      assert.ok(Number.isSafeInteger(e.count) && e.count >= 1, `a count from 1: ${String(e.count)}`);
      assert.ok(Number.isFinite(e.fromMono) && (e.toMono === null || e.fromMono <= e.toMono), 'fromMono <= toMono');
      assert.equal(e.mint, null);
      const was = this.open.get(e.code);
      if (e.toMono === null) {
        assert.equal(was, undefined, `a second open ${e.code}`);
        const start = this.ring.at(e.fromMono);
        assert.deepEqual([e.fromSlot, e.toSlot], [start === null ? null : below(start), null], 'an open gap has no end yet: its start alone');
        this.startTips.set(e.code, start);
        this.open.set(e.code, e);
        continue;
      }
      const starts = [this.ring.at(e.fromMono)];
      if (was !== undefined) {
        assert.deepEqual([e.fromMono, e.count], [was.fromMono, was.count], `${e.code} closes as it opened`);
        this.open.delete(e.code);
        // R52: the tip at the start of a gap that outlived the ring is not pinned (unknown, or as it was at the opening)
        starts.push(this.startTips.get(e.code) ?? null);
      }
      const end = e.toMono;
      const wanted = starts.map((start) => this.ring.slots(start, end));
      const got = `${e.code} [${String(e.fromSlot)}, ${String(e.toSlot)}], wanted ${wanted.map((x) => `[${x.map(String).join(', ')}]`).join(' or ')}`;
      assert.ok(wanted.some(([from]) => from === e.fromSlot), got);
      assert.ok(wanted.some(([, to]) => to === e.toSlot), got);
      this.forward(e);
      this.closed.push(e);
    }
    const byCode = (a: GapEvent, b: GapEvent): number => (a.code < b.code ? -1 : 1);
    const open = this.ledger.open();
    assert.ok(Object.isFrozen(open));
    assert.deepEqual([...open].sort(byCode), [...this.open.values()].sort(byCode), 'open() is what was handed out open and not closed since');
    this.transcript.push(answer, open);
    return events;
  }

  /** The gaps whose interval holds [from, to]. */
  holding(from: number, to: number): readonly GapEvent[] {
    return [...this.closed, ...this.open.values()].filter((g) => g.fromMono <= from && (g.toMono === null || g.toMono >= to));
  }
}

// ---------------------------------------------------------------- (1) random drains and notes

interface NoteStep {
  readonly seq: number;
  readonly round: number;
  readonly old: boolean;
}
interface Step {
  readonly dt: number;
  readonly state: StreamState;
  readonly generation: number;
  /** The change of each counter, in COUNTERS' order; below 0 it goes back (to 0 at least). */
  readonly deltas: readonly number[];
  readonly live: number;
  readonly asked: number;
  readonly tip: bigint | null;
  /** The highest slot a note of the drain names, against the tip (TIP0 when that is unknown); null: none; undefined: absent. */
  readonly named: number | null | undefined;
  readonly notes: readonly NoteStep[];
  /** A gap the reader makes at this drain: its start and end this long ago, and its note's own slot. */
  readonly point: { readonly back: readonly [number, number]; readonly own: bigint | undefined };
}
/** `dropped.malformed` last: its change is that of the messages it holds beyond logs.malformed (P119). */
const COUNTERS: readonly StatsPath[] = ['logs.sheds', 'logs.malformed', 'logs.late', 'logs.dropped', 'dropped.oversize', 'dropped.binary', 'dropped.malformed'];
const often = <T>(likely: T, weight: number, rare: fc.Arbitrary<T>): fc.Arbitrary<T> => fc.oneof({ weight, arbitrary: fc.constant(likely) }, { weight: 1, arbitrary: rare });

const dtArb = fc.oneof({ weight: 6, arbitrary: fc.constantFrom(250, 250.25, 1_000) }, { weight: 2, arbitrary: fc.integer({ min: 0, max: 20_000 }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 1_500_000 }) });
const tipArb = fc.oneof({ weight: 1, arbitrary: fc.constant(null) }, { weight: 5, arbitrary: fc.bigInt({ min: 0n, max: 400n }) }, { weight: 5, arbitrary: fc.bigInt({ min: TIP0, max: TIP0 + 5_000n }) });
const noteArb: fc.Arbitrary<NoteStep> = fc.record({ seq: often(1, 5, fc.integer({ min: -3, max: 6 })), round: often(0, 6, fc.integer({ min: 0, max: 2 })), old: often(false, 5, fc.constant(true)) });
const namedArb = fc.oneof({ weight: 1, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: fc.constant(null) }, { weight: 3, arbitrary: fc.integer({ min: -600, max: 6_000 }) });
const backArb = fc.oneof(fc.constantFrom(0, 250, 1_000), fc.integer({ min: 0, max: 60_000 }));
const pointArb = fc.record({ back: fc.tuple(backArb, backArb), own: fc.option(tipArb.map((t) => t ?? 0n), { nil: undefined }) });
const stepArb: fc.Arbitrary<Step> = fc.record({
  dt: dtArb,
  state: often<StreamState>('live', 4, fc.constantFrom('idle', 'connecting', 'subscribing', 'backoff', 'stopped')),
  generation: often(0, 6, fc.integer({ min: -3, max: 3 })),
  deltas: fc.array(often(0, 6, fc.integer({ min: -4, max: 5 })), { minLength: COUNTERS.length, maxLength: COUNTERS.length }),
  live: often(1, 4, fc.integer({ min: 0, max: 2 })),
  asked: often(1, 8, fc.integer({ min: 0, max: 2 })),
  tip: tipArb,
  named: namedArb,
  notes: fc.array(noteArb, { maxLength: 4 }),
  point: pointArb,
});

interface Loss {
  readonly why: string;
  readonly from: number;
  readonly to: number;
}

/** Between two good calls: called with the ledger, the next drain and the next note, to break in (property 4). */
type Between = (l: GapLedger, next: DrainView, note: NoteSeq) => void;

/** Plays the steps; with the losses each drain and note showed. */
function play(steps: readonly Step[], between: Between = () => undefined): { readonly w: Watch; readonly losses: readonly Loss[] } {
  const w = new Watch();
  const losses: Loss[] = [];
  let m = T0;
  let prev = T0;
  let first = true;
  let s: StreamStats = stats({ generation: 3 });
  let lastLive: number | null = null;
  let since: { readonly why: string; readonly m: number } | null = null;
  // the note rules as the design states them: seq counts from 1 and again from 1 after a generation that went back
  let last: { readonly seq: number; readonly round: number; readonly generation: number; readonly m: number } | null = null;
  for (const step of steps) {
    m += step.dt;
    const before = s;
    const generation = Math.max(0, before.generation + step.generation);
    s = stats({ state: step.state, generation, 'logs.live': step.live }, s);
    const moved: number[] = [];
    for (const [i, path] of COUNTERS.entries()) {
      const [part, key] = path.split('.') as ['logs', 'sheds'];
      // a malformed note is in both malformed counters (chain/ws.ts): what only dropped.malformed holds moves on its own
      const held = (of: StreamStats): number => (path === 'dropped.malformed' ? of.logs.malformed : 0);
      const old = before[part][key] - held(before);
      const now = Math.max(0, old + (step.deltas[i] ?? 0));
      s = statsWith(path, now + held(s), s);
      moved.push(now - old);
    }
    const named = typeof step.named === 'number' ? (step.tip ?? TIP0) + BigInt(step.named) : step.named;
    const d = view(m, s, step.asked, step.tip, typeof named === 'bigint' && named < 0n ? 0n : named);
    between(w.ledger, d, { seq: (last?.seq ?? 0) + 3, round: 9, generation: generation + 1 });
    const events = w.observe(d);
    prev = first ? m : prev;
    if (!first) {
      for (const [i, n] of moved.entries()) {
        if (n !== 0) {
          losses.push({ why: `${COUNTERS[i] ?? ''} moved by ${n}`, from: prev, to: m });
        }
      }
      if (moved.every((n) => n >= 0) && step.generation >= 0) {
        const [sheds = 0, malformed = 0, late = 0, queue = 0, oversize = 0, binary = 0, unread = 0] = moved;
        const counted = events.filter((e) => e.toMono !== null && !['stream-down', 'logs-missing'].includes(e.code)).map((e) => [e.code, e.fromMono, e.toMono, e.count]);
        const want = [['shed', sheds], ['malformed', malformed + unread], ['late-id', late], ['queue-dropped', queue], ['oversize', oversize + binary]].filter(([, n]) => n !== 0).map(([c, n]) => [c, prev, m, n]);
        assert.deepEqual(counted.sort(), want.sort(), 'each delta is one event of its code and count over the interval');
      }
      if (generation !== before.generation) {
        const begin = w.ring.all[0]?.m ?? T0; // nothing before the process's first drain is judged
        losses.push({ why: 'another generation', from: lastLive === null ? begin : Math.max(begin, lastLive - PRE_CLOSE), to: m });
      }
      if (since !== null) {
        losses.push({ why: since.why, from: since.m, to: m });
      }
      if (generation < before.generation) {
        last = null;
      }
    }
    const live = step.state === 'live';
    assert.equal(w.open.has('stream-down'), !live, 'stream-down is open exactly while not live');
    assert.equal(w.open.has('logs-missing'), live && step.live < step.asked, 'logs-missing is open exactly while live with fewer logs than asked');
    since = !live ? { why: 'not live', m } : step.live < step.asked ? { why: 'logs missing', m } : null;
    lastLive = live ? m : lastLive;

    for (const n of step.notes) {
      const seq = Math.max(0, (last?.seq ?? 0) + n.seq);
      const note: NoteSeq = { seq, round: (last?.round ?? 1) + n.round, generation: n.old ? Math.max(0, generation - 1) : generation };
      const r = w.note(note, m);
      const at: number = last?.seq ?? 0;
      assert.equal(r.keep, seq > at, `seq ${seq} after ${at}`);
      if (!r.keep) {
        losses.push({ why: 'a dropped note', from: prev, to: m });
        continue;
      }
      if (seq > at + 1) {
        losses.push({ why: 'a seq jump', from: prev, to: m });
        assert.deepEqual(r.events.filter((e) => e.code === 'seq-jump').map((e) => [e.fromMono, e.toMono, e.count]), [[prev, m, seq - at - 1]]);
      }
      if (last !== null && last.generation === note.generation && note.round > last.round) {
        losses.push({ why: 'a new round', from: last.m, to: m });
      }
      if (note.generation === generation) {
        assert.ok(!w.open.has('new-generation'), 'a note of the newest generation leaves no new-generation gap open');
      }
      last = { ...note, m };
    }
    const [a, b] = step.point.back;
    w.point(m - Math.max(a, b), m - Math.min(a, b), step.point.own);
    w.point(prev, m, step.point.own);
    prev = m;
    first = false;
  }
  return { w, losses };
}

const show = (gaps: readonly GapEvent[]): string => gaps.map((g) => `${g.code} [${g.fromMono}, ${String(g.toMono)}]`).join(', ');

describe('the gap ledger: random drains and notes (s.20.3)', () => {
  it('intervals run forward in time and in slots, one open gap per code at most, every loss lies inside a gap, the slots hold both ends and `named` with their pads, and the same input gives the same answers', () => {
    const seen = new Set<string>();
    const met = new Set<string>();
    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 25 }), (steps) => {
        const { w, losses } = play(steps);
        for (const loss of losses) {
          seen.add(loss.why.replace(/ by .*/, ''));
          assert.ok(w.holding(loss.from, loss.to).length > 0, `${loss.why} over [${loss.from}, ${loss.to}] is in no gap of ${show([...w.closed, ...w.open.values()])}`);
        }
        for (const what of w.met) {
          met.add(what);
        }
        assert.deepEqual(play(steps).w.transcript, w.transcript);
      }),
    );
    assert.deepEqual(
      [...met].sort(),
      ['a tip that fell', 'a tip that fell under named', 'an unknown tip', 'named above the tip', 'named not above the tip', 'named with an unknown tip'],
      'the generator reached every case of a gap\'s slots',
    );
    // the generator reached every kind of loss (else the property would hold for nothing)
    assert.deepEqual(
      [...seen].sort(),
      [...COUNTERS.map((c) => `${c} moved`), 'a dropped note', 'a new round', 'a seq jump', 'another generation', 'logs missing', 'not live'].sort(),
    );
  });
});

// ---------------------------------------------------------------- (2) the real stream client

const chainAt = (t: number): bigint => TIP0 + BigInt(Math.floor((t - T0) / 400));

/** A logs note cut off on the wire: no JSON, so the client counts it in dropped.malformed alone (P119). */
const CUT = '{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":38';

type Act = 'drain' | 'trailing' | 'blind' | 'note' | 'bad' | 'cut' | 'slot' | 'up' | 'open' | 'slot-ack' | 'logs-ack' | 'close' | 'binary' | 'silent' | 'over' | 'under' | 'calm';
const actArb: fc.Arbitrary<Act> = fc.oneof(
  { weight: 10, arbitrary: fc.constant<Act>('drain') },
  { weight: 12, arbitrary: fc.constant<Act>('note') },
  { weight: 6, arbitrary: fc.constant<Act>('up') },
  { weight: 3, arbitrary: fc.constantFrom<Act>('trailing', 'bad', 'cut') },
  { weight: 1, arbitrary: fc.constantFrom<Act>('blind', 'slot', 'open', 'slot-ack', 'logs-ack') },
  { weight: 3, arbitrary: fc.constantFrom<Act>('close', 'binary', 'silent', 'over', 'under', 'calm') },
);
const opArb = fc.record({ act: actArb, dt: fc.oneof({ weight: 5, arbitrary: fc.integer({ min: 0, max: 900 }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 9_000 }) }), silence: fc.integer({ min: 0, max: 14_000 }), lag: fc.bigInt({ min: 0n, max: PAD }) });

describe('the gap ledger over the real stream client (chain/ws.ts)', () => {
  it('every note that never reached the reader lies inside a gap, by its moment and by its slot; every note that did is kept', () => {
    const reached = { lost: 0, kept: 0, silent: 0, cut: 0, fell: 0, shed: 0, drops: 0 };
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 5, maxLength: 60 }), (ops) => {
        const s = fakeStream(T0);
        const w = new Watch();
        const lost: { readonly t: number; readonly slot: bigint; readonly why: string }[] = [];
        let n = 0;
        /** The node has gone silent on this generation and closes at `until`. */
        let silent: { readonly generation: number; readonly until: number } | null = null;
        const st = (): StreamStats => s.client.stats();
        const pass = (ms: number): void => {
          const end = s.now() + ms;
          if (silent !== null && silent.generation === st().generation && silent.until <= end) {
            s.advance(Math.max(0, silent.until - s.now()));
            if (silent.generation === st().generation) {
              s.close();
            }
            silent = null;
          }
          s.advance(end - s.now());
          if (silent !== null && silent.generation !== st().generation) {
            silent = null;
          }
        };
        /** A drain as the reader makes it: the feed `lag` slots behind the chain (null: unknown), raised by the drain's notes. */
        const drain = (lag: bigint | null = 0n): void => {
          const notes = s.client.drainLogs(500);
          const m = s.now();
          const named = notes.reduce<bigint | null>((a, x) => (a === null || x.slot > a ? x.slot : a), null);
          const feed = lag === null ? null : chainAt(m) - lag;
          w.observe(view(m, st(), 1, feed !== null && named !== null && named > feed ? named : feed, named));
          for (const note of notes) {
            assert.equal(w.note(note, m).keep, true, 'a note the client handed out is never dropped');
            reached.kept += 1;
          }
        };
        const beat = (): void => {
          if (st().state === 'live') {
            s.slot(chainAt(s.now()));
          }
        };
        /** A note on the chain: the node sends it unless it has gone silent; it reaches the client's queue, or it is lost. */
        const happen = (): void => {
          beat();
          const queued = st().logs.queued;
          if (silent === null && st().state === 'live' && st().logs.live === 1) {
            n += 1;
            s.note(chainAt(s.now()), n);
          }
          if (st().logs.queued === queued) {
            lost.push({ t: s.now(), slot: chainAt(s.now()), why: silent === null ? st().state : 'silent' });
            reached.silent += silent === null ? 0 : 1;
          }
        };
        drain(); // the process's first drain; what came before it is no one's to know (P105)
        s.client.start();
        for (const op of ops) {
          pass(op.dt);
          const now = st();
          switch (op.act) {
            case 'drain':
            case 'trailing':
            case 'blind':
              beat();
              drain(op.act === 'drain' ? 0n : op.act === 'trailing' ? op.lag : null);
              break;
            case 'note':
              happen();
              break;
            case 'bad':
              if (now.state === 'live' && now.logs.live === 1) {
                s.badNote();
              }
              lost.push({ t: s.now(), slot: chainAt(s.now()), why: 'malformed' });
              break;
            case 'cut':
              if (now.state === 'live') {
                s.raw(CUT);
                reached.cut += 1;
              }
              lost.push({ t: s.now(), slot: chainAt(s.now()), why: 'cut off' });
              break;
            case 'slot':
              beat();
              break;
            case 'up':
              if (now.state === 'connecting') {
                s.open();
                s.slotAck();
              }
              if (st().state === 'live' && st().logs.live === 0 && !st().logs.shedding) {
                s.logsAck();
              }
              break;
            case 'open':
              s.open();
              break;
            case 'slot-ack':
              if (now.state === 'subscribing') {
                s.slotAck();
              }
              break;
            case 'logs-ack':
              if (now.state === 'live' && now.logs.live === 0 && !now.logs.shedding) {
                s.logsAck();
              }
              break;
            case 'close':
              s.close();
              break;
            case 'binary':
              s.binary();
              break;
            case 'silent':
              if (silent === null && now.state === 'live') {
                silent = { generation: now.generation, until: s.now() + op.silence };
                // notes all through the silence and just after its close, with a drain between some of them
                for (let i = 0; i < 6; i += 1) {
                  happen();
                  pass(Math.ceil(op.silence / 4));
                  if (i % 2 === 1) {
                    drain();
                  }
                }
              }
              break;
            case 'over':
            case 'under':
              s.share(op.act === 'over');
              beat();
              break;
            case 'calm': // the logs come back after 5 minutes under the share
              s.share(false);
              for (let i = 0; i < 301 && st().logs.shedding && st().state === 'live'; i += 1) {
                beat();
                pass(1_000);
              }
              beat();
              break;
          }
        }
        pass(14_000); // a silence that is still on ends in its close
        drain();
        reached.lost += lost.length;
        reached.fell += [...w.met].filter((what) => what.startsWith('a tip that fell')).length;
        reached.shed += st().logs.sheds;
        reached.drops += st().reconnects;
        for (const l of lost) {
          const holding = w.holding(l.t, l.t);
          assert.ok(holding.length > 0, `a note lost at ${l.t} (${l.why}) is in no gap of ${show([...w.closed, ...w.open.values()])}`);
          for (const g of holding) {
            assert.ok((g.fromSlot === null || g.fromSlot <= l.slot) && (g.toSlot === null || g.toSlot >= l.slot), `slot ${l.slot} lost at ${l.t} is outside ${g.code}'s [${String(g.fromSlot)}, ${String(g.toSlot)}]`);
          }
        }
      }),
    );
    // each is over 100 in every run seen; far fewer means the generator broke, not bad luck
    for (const [what, count] of Object.entries(reached)) {
      assert.ok(count > 20, `the generator reached ${what} only ${count} times`);
    }
  });
});

// ---------------------------------------------------------------- (3) the ring

const quietDrain = (m: number, tip: bigint | null, named?: bigint | null): DrainView => view(m, stats(), 1, tip, named);

describe('watermarkAt against a search of every recorded drain (s.20.3)', () => {
  it('random drains (up to 25 minutes apart, unknown and falling tips, any `named`): equal at every drain, beside it, at the 20-minute edge, before, between and after', () => {
    const dt = fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 0, max: 2_000 }) }, { weight: 3, arbitrary: fc.integer({ min: 0, max: 700_000 }) }, { weight: 1, arbitrary: fc.constantFrom(0, 599_999, 600_000, 600_001, 1_199_999, 1_200_000, 1_200_001, 1_500_000) });
    fc.assert(
      fc.property(fc.array(fc.tuple(dt, tipArb, fc.option(tipArb, { nil: undefined })), { minLength: 1, maxLength: 30 }), fc.array(fc.integer({ min: -5_000, max: 3_000_000 }), { maxLength: 20 }), (drains, probes) => {
        const ledger = createGapLedger();
        const ref = new RefRing();
        let m = T0;
        for (const [ms, tip, named] of drains) {
          m += ms;
          ledger.observe(quietDrain(m, tip, named));
          ref.all.push({ m, tip, named: named ?? null });
          const ring = ledger.ring();
          const moments = [...ref.all.flatMap((p) => [p.m - 1, p.m - 0.5, p.m, p.m + 0.5, p.m + 1]), ...[-1, 0, 1].map((x) => m - RING_MS + x), ...probes.map((x) => m - x)];
          for (const at of moments) {
            assert.equal(ring.watermarkAt(at), ref.at(at), `at ${at}, the newest drain at ${m}`);
          }
        }
      }),
    );
  });

  it('past 6,000 drains within 20 minutes: the oldest go first, whatever their spacing', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 190 }), { minLength: 1, maxLength: 20 }), fc.integer({ min: 5_990, max: 6_400 }), (spacing, count) => {
        const ledger = createGapLedger();
        const ref = new RefRing();
        let m = T0;
        for (let i = 0; i < count; i += 1) {
          m += spacing[i % spacing.length] ?? 1;
          const tip = TIP0 + BigInt(i);
          ledger.observe(quietDrain(m, tip));
          ref.all.push({ m, tip, named: null });
        }
        const ring = ledger.ring();
        for (const i of [0, 1, count - 6_001, count - 6_000, count - 5_999, count - 1]) {
          const at = ref.all[i]?.m ?? T0;
          for (const x of [at - 1, at, at + 1]) {
            assert.equal(ring.watermarkAt(x), ref.at(x), `drain ${i} of ${count}, at ${x}`);
          }
        }
      }),
      { numRuns: 15 },
    );
  });
});

// ---------------------------------------------------------------- (4) refused calls

describe('refused calls between good ones (P107)', () => {
  it('each is a TypeError, and every later answer is the one the ledger would have given without it', () => {
    const value = fc.constantFrom<unknown>(Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5, '3', 3n, null, undefined);
    const bad = fc.oneof(
      fc.record({ kind: fc.constant('count' as const), path: fc.constantFrom(...COUNT_PATHS), v: value }),
      fc.record({ kind: fc.constant('asked' as const), v: value }),
      fc.record({ kind: fc.constant('time' as const), v: fc.constantFrom<unknown>(Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, null, '9') }),
      fc.record({ kind: fc.constant('tip' as const), v: fc.constantFrom<unknown>(-1n, 1n << 63n, 5, '5', undefined) }),
      fc.record({ kind: fc.constant('named' as const), v: fc.constantFrom<unknown>(-1n, 1n << 63n, 5, '5', Number.NaN) }), // R53
      fc.record({ kind: fc.constant('note' as const), key: fc.constantFrom('seq' as const, 'round' as const, 'generation' as const), v: value }),
    );
    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 15 }), fc.array(fc.option(bad, { nil: null }), { minLength: 1, maxLength: 15 }), (steps, bads) => {
        let i = 0;
        const between: Between = (l, d, n) => {
          const b = bads[i % bads.length] ?? null;
          i += 1;
          if (b === null) {
            return;
          }
          // the next drain itself with one value broken: whatever is kept of it would show in the next answers
          const call = (): unknown => {
            switch (b.kind) {
              case 'count':
                return l.observe({ ...d, stats: statsWith(b.path, b.v, stats({ 'logs.sheds': 99, state: 'backoff' }, d.stats)) });
              case 'asked':
                return l.observe({ ...d, asked: b.v as number });
              case 'time':
                return l.observe({ ...d, monoMs: b.v as number });
              case 'tip':
                return l.observe({ ...d, watermark: b.v as Slot });
              case 'named':
                return l.observe({ ...d, named: b.v as Slot });
              case 'note':
                return l.note({ ...n, [b.key]: b.v }, d.monoMs);
            }
          };
          assert.throws(call, TypeError);
        };
        assert.deepEqual(play(steps, between).w.transcript, play(steps).w.transcript);
      }),
    );
  });
});
