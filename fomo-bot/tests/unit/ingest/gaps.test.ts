// ingest/gaps.ts (step 3g-4, first half; PHASE3_DESIGN s.20.1's gaps block, s.20.3 with P103, P104 and P107, s.20.9 for
// how a window reads gaps, s.20.19's 3g-4 list): the gap ledger and the slot ring. Written from the design before any
// code (D14). The reader's side (slot judgement, dedupe, legs, pools, P106, the merging of events) is notes.test.ts,
// the second half. Stats come from stream-fixtures.ts; one test drives the real stream client (chain/ws.ts).
//
// Planted bugs (s.20.19, "P:"), each named in the test that catches it: a delta read as the total; the interval as
// [this, this]; binary not counted with oversize; no 50 s margin; the close's drain used instead of the last live one;
// a new-generation gap never closed; a state's gap closed one drain late; a seq jump of 3 counted 3; the next drain's tip
// read; no pad; the tip before the drain used (P103); the last known tip kept at an unknown one; a lost note's own slot
// not held (P104); a second drop opening a second gap or moving the start; an old generation's queued note closing the
// gap; the old seq kept when the generation goes back; a refused call that changed something first (P107).
//
// Readings of points the design leaves open (the main session answers them; R1 to R39 are other files'):
// - R40 the whole-number check covers `asked` and every count of StreamStats, those the ledger never compares too ("a
//   non-finite or non-integer stat is a tick throw"). `lastSlotAtMs` is a time, not a count: null or any finite number.
//   P107's words taken literally would refuse every production drain, since systemMono is performance.now() (fractions).
// - R41 a counter that goes back is "a delta of 1" of its own code and 1 more in `malformed`; `logs.malformed` going back
//   is therefore 2. Its new, lower value is the next drain's base.
// - R42 the counters compared are the six the table reads (sheds, malformed, late, dropped, oversize, binary) and the
//   generation. The other fields rising is no gap; whether one of them going back is `malformed` too is not pinned. Nor is
//   `dropped.malformed` rising alone (a message that is not JSON: it could have been a note; see the report).
// - R43 a connection's seq counts from 1 (chain/ws.ts), so the process's first note with seq s is a jump of s - 1.
// - R44 a dropped note (seq at or below the last) changes nothing: not the last seq, round, generation or drain, and it
//   closes no gap.
// - R45 a note of a generation the stats have not shown yet makes the new-generation gap and closes it; whether its open
//   form is handed out first is not pinned. The next drain showing that generation opens no second gap.
// - R46 a generation that goes back is a new connection, so it opens a new-generation gap too (or keeps the open one),
//   and "the newest the stats have shown" starts again at the lower number: else its notes could never close the gap.
// - R47 an open logs-missing closes at the drain that shows the stream down, where stream-down opens; back live without
//   its logs, the two swap again. No instant between is outside both.
// - R48 lastLive is the last drain with state 'live', whatever its generation. A kept-open gap is not handed out again and
//   its count stays 1.
// - R49 `point` refuses (TypeError) a count that is no whole number from 1, times that are not finite or run backwards,
//   and a slot that is no slot: a NaN time would touch no window. It stores nothing. An unknown side stays null even when
//   the note's slot is known (never excused).
// - R50 `note` refuses a monoMs that is not finite or is below the last drain's, and any note before the first drain.
// - R51 watermarkAt after the newest drain is the newest tip; NaN is null; of two drains in one millisecond, the later.
// - R52 the fromSlot of a gap closed more than 20 minutes after its start is not pinned (kept, or null: both fail closed).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as gapsFile from '../../../src/ingest/gaps.ts';
import {
  GAP_RULES,
  HARD_GAPS,
  createGapLedger,
  type DrainView,
  type GapCode,
  type GapEvent,
  type GapLedger,
  type NoteSeq,
  type SlotRing,
} from '../../../src/ingest/gaps.ts';
import { slot, type Address, type Slot } from '../../../src/core/solana.ts';
import type { StreamState, StreamStats } from '../../../src/chain/ws.ts';
import { COUNT_PATHS, LIVE_STATS, fakeStream, fieldOf, stats, statsWith, type StatsOver, type StatsPath } from './stream-fixtures.ts';

// ---------------------------------------------------------------- the types (s.20.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type WantCode =
  | 'seq-jump' | 'new-round' | 'new-generation' | 'shed' | 'malformed' | 'late-id' | 'queue-dropped' | 'oversize' | 'logs-missing'
  | 'stream-down' | 'note-unreadable' | 'stale-note' | 'ahead-note' | 'note-broken' | 'note-truncated' | 'dedupe-overflow'
  | 'pool-unresolved' | 'mint-evicted' | 'note-undecoded' | 'over-limit'; // the last two: step 3h-1 (s.21.8) and s.21.20 (P147), soft: HARD_GAPS stays as it was
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<GapCode, WantCode>,
  true satisfies Same<
    GapEvent,
    { readonly code: GapCode; readonly fromMono: number; readonly toMono: number | null; readonly count: number; readonly fromSlot: Slot | null; readonly toSlot: Slot | null; readonly mint: Address | null }
  >,
  true satisfies Same<ReturnType<GapLedger['ring']>, SlotRing>,
];
const CODES: readonly GapCode[] = [
  'seq-jump', 'new-round', 'new-generation', 'shed', 'malformed', 'late-id', 'queue-dropped', 'oversize', 'logs-missing', 'stream-down', 'note-unreadable',
  'stale-note', 'ahead-note', 'note-broken', 'note-truncated', 'note-undecoded', 'over-limit', 'dedupe-overflow', 'pool-unresolved', 'mint-evicted',
];

// ---------------------------------------------------------------- the rig: a ledger whose every answer is checked

const T0 = 1_000_000;
const MIN = 60_000;
const TIP0 = 385_000_000n;
/** The tip a drain at m records unless a test gives another: one slot more every 250 ms, so no two drains share one. */
const tipAt = (m: number): Slot => slot(TIP0 + BigInt(Math.floor((m - T0) / 250)));

const FIELDS = ['code', 'count', 'fromMono', 'fromSlot', 'mint', 'toMono', 'toSlot'];
function checked<T extends GapEvent>(e: T): T {
  assert.ok(Object.isFrozen(e), 'the event is frozen');
  assert.deepEqual(Object.keys(e).sort(), FIELDS, 'exactly the seven fields');
  assert.ok(CODES.includes(e.code), `a code of the table, got ${e.code}`);
  assert.ok(Number.isSafeInteger(e.count) && e.count >= 1, `a count from 1, got ${String(e.count)}`);
  assert.ok(Number.isFinite(e.fromMono) && (e.toMono === null || e.toMono >= e.fromMono), 'an interval that runs forward');
  assert.ok(e.toMono !== null || e.toSlot === null, "an open gap's toSlot is null");
  return e;
}
function checkedList(list: readonly GapEvent[]): readonly GapEvent[] {
  assert.ok(Array.isArray(list) && Object.isFrozen(list), 'the list is a frozen array');
  return list.map((e) => checked(e));
}

interface Given {
  readonly asked?: number;
  readonly tip?: Slot | null;
}

class Rig {
  readonly ledger: GapLedger = createGapLedger();
  /** The last drain's time and stats: a drain changes only what it names. */
  m = T0;
  stats: StreamStats = LIVE_STATS;
  asked = 1;

  drain(m: number, over: StatsOver = {}, o: Given = {}): readonly GapEvent[] {
    this.m = m;
    this.stats = stats(over, this.stats);
    this.asked = o.asked ?? this.asked;
    const d: DrainView = { monoMs: m, stats: this.stats, asked: this.asked, watermark: o.tip === undefined ? tipAt(m) : o.tip };
    return checkedList(this.ledger.observe(d));
  }

  /** Quiet drains every `step` ms from `from` to `to`, both ends included; none may hand out anything. */
  quiet(from: number, to: number, step = 1_000): this {
    for (let m = from; m <= to; m += step) {
      assert.deepEqual(this.drain(m), [], `a quiet drain at ${String(m)}`);
    }
    return this;
  }

  /** A note in the last drain, by default of its generation and round 1. */
  note(seq: number, o: Partial<NoteSeq> = {}): { readonly keep: boolean; readonly events: readonly GapEvent[] } {
    const r = this.ledger.note({ seq, round: 1, generation: this.stats.generation, ...o }, this.m);
    assert.ok(Object.isFrozen(r), "note's answer is frozen");
    assert.deepEqual(Object.keys(r).sort(), ['events', 'keep']);
    return { keep: r.keep, events: checkedList(r.events) };
  }

  open(): readonly GapEvent[] {
    const list = checkedList(this.ledger.open());
    assert.ok(list.every((e) => e.toMono === null), 'open() lists open gaps only');
    assert.equal(new Set(list.map((e) => e.code)).size, list.length, 'at most one open gap per code');
    return list;
  }

  at(m: number): Slot | null {
    const ring = this.ledger.ring();
    assert.ok(Object.isFrozen(ring), 'the ring is frozen');
    return ring.watermarkAt(m);
  }
}

/** Live from T0 with a quiet drain every second up to `last` (T0 + 30 s unless given), the notes 1 to `notes` in the last. */
function liveRig(last = T0 + 30_000, notes = 0): Rig {
  const r = new Rig().quiet(T0, last);
  for (let seq = 1; seq <= notes; seq += 1) {
    assert.deepEqual(r.note(seq), { keep: true, events: [] });
  }
  return r;
}

/** The event wanted: slots 150 below the tip at `from` and 150 above the tip at `to`, unless given. */
function gap(code: GapCode, from: number, to: number | null, count = 1, slots: { readonly from?: bigint | null; readonly to?: bigint | null } = {}): GapEvent {
  const fromSlot = slots.from === undefined ? tipAt(from) - 150n : slots.from;
  const toSlot = slots.to === undefined ? (to === null ? null : tipAt(to) + 150n) : slots.to;
  return { code, fromMono: from, toMono: to, count, fromSlot: fromSlot as Slot | null, toSlot: toSlot as Slot | null, mint: null };
}
const order = (a: GapEvent, b: GapEvent): number => CODES.indexOf(a.code) - CODES.indexOf(b.code);
/** The same events, whatever the order of different codes (the design fixes none). */
function same(got: readonly GapEvent[], want: readonly GapEvent[], label?: string): void {
  const [a, b] = [[...got].sort(order), [...want].sort(order)];
  if (label === undefined) {
    assert.deepEqual(a, b);
  } else {
    assert.deepEqual(a, b, label);
  }
}
const of = (list: readonly GapEvent[], code: GapCode): readonly GapEvent[] => list.filter((e) => e.code === code);

// what chain/ws.ts shows at each step of a drop: the generation rises at the close and again at the new connection
const closed = (generation: number): StatsOver => ({ state: 'backoff', generation, 'logs.live': 0 });
const connecting = (generation: number): StatsOver => ({ state: 'connecting', generation, 'logs.live': 0 });
const up = (generation: number, rounds: number): StatsOver => ({ state: 'live', generation, 'logs.live': 1, 'logs.rounds': rounds });

const NOT_LIVE: readonly StreamState[] = ['idle', 'connecting', 'subscribing', 'backoff', 'stopped'];

/** Each counter of the table, with its code. */
const COUNTERS: readonly (readonly [StatsPath, GapCode])[] = [
  ['logs.sheds', 'shed'],
  ['logs.malformed', 'malformed'],
  ['logs.late', 'late-id'],
  ['logs.dropped', 'queue-dropped'],
  ['dropped.oversize', 'oversize'],
  ['dropped.binary', 'oversize'],
];
const at = (path: StatsPath, n: number): StatsOver => ({ [path]: n }) as StatsOver;

// ---------------------------------------------------------------- the module and the fixture

describe('ingest/gaps.ts: the module (s.20.1)', () => {
  it('exports createGapLedger, GAP_RULES and HARD_GAPS and nothing else at run time', () => {
    assert.deepEqual(Object.keys(gapsFile).sort(), ['GAP_RULES', 'HARD_GAPS', 'createGapLedger']);
    assert.equal(TYPES_PINNED.length, 3);
  });

  it('GAP_RULES is exactly 50,000 ms before the close, 20 minutes and 6,000 drains of ring, 150 slots of pad, frozen', () => {
    assert.deepEqual({ ...GAP_RULES }, { preCloseMs: 50_000, ringMs: 1_200_000, ringMax: 6_000, padSlots: 150 });
    assert.ok(Object.isFrozen(GAP_RULES));
  });

  it('HARD_GAPS is exactly dedupe-overflow, pool-unresolved and mint-evicted, frozen: no other gap is hard, none of these is excusable', () => {
    assert.deepEqual([...HARD_GAPS].sort(), ['dedupe-overflow', 'mint-evicted', 'pool-unresolved']);
    assert.ok(Object.isFrozen(HARD_GAPS));
  });

  it('a ledger is frozen, two ledgers share nothing, and a new one has no open gap and an empty ring', () => {
    const a = new Rig();
    assert.ok(Object.isFrozen(a.ledger));
    assert.deepEqual(a.open(), []);
    assert.equal(a.at(T0), null);
    a.drain(T0, { state: 'backoff' });
    a.note(1);
    const b = new Rig();
    assert.deepEqual(b.open(), []);
    assert.equal(b.at(T0), null);
    assert.deepEqual(b.drain(T0), []);
    assert.equal(a.open().length, 1);
  });

  it("the fixture's live defaults are the real client's stats once it is live with its logs mapped", () => {
    const s = fakeStream(T0);
    s.client.start();
    s.up();
    s.slot(TIP0);
    assert.deepEqual(stats(), s.client.stats());
    assert.deepEqual(stats({ logs: { sheds: 2 }, 'dropped.binary': 1, state: 'backoff' }), { ...LIVE_STATS, state: 'backoff', dropped: { ...LIVE_STATS.dropped, binary: 1 }, logs: { ...LIVE_STATS.logs, sheds: 2 } });
    for (const path of COUNT_PATHS) {
      assert.equal(typeof fieldOf(s.client.stats(), path), 'number', path);
      assert.equal(fieldOf(stats(at(path, 41)), path), 41, path);
    }
    assert.throws(() => stats({ 'logs.shed': 1 } as StatsOver), /no field/);
    assert.throws(() => stats({ 'logs.sheds': 1, logs: { sheds: 2 } }), /twice/);
  });
});

// ---------------------------------------------------------------- the first drain

describe('the first drain has no previous (s.20.3)', () => {
  it('live, whatever its counters and generation already are: nothing; they are only the base of the next drain', () => {
    const r = new Rig();
    const old: StatsOver = {
      generation: 9, 'logs.rounds': 4, 'logs.sheds': 3, 'logs.malformed': 5, 'logs.late': 6, 'logs.dropped': 7, 'dropped.oversize': 8, 'dropped.binary': 2, 'dropped.malformed': 5,
    };
    assert.deepEqual(r.drain(T0, old), []);
    assert.deepEqual(r.open(), []);
    assert.deepEqual(r.drain(T0 + 1_000), [], 'the same stats again');
    same(r.drain(T0 + 2_000, { 'logs.sheds': 4 }), [gap('shed', T0 + 1_000, T0 + 2_000)]);
  });

  it('not live: stream-down opens at that very drain, in each of the five states that are not live', () => {
    for (const state of NOT_LIVE) {
      const r = new Rig();
      const want = [gap('stream-down', T0, null)];
      same(r.drain(T0, { state, 'logs.live': 0 }), want, state);
      same(r.open(), want, state);
    }
  });

  it('live with its logs not mapped yet: logs-missing opens at that drain', () => {
    const r = new Rig();
    const want = [gap('logs-missing', T0, null)];
    same(r.drain(T0, { 'logs.live': 0 }), want);
    same(r.open(), want);
  });

  it('a note of the first drain that is a loss covers [this, this]: the previous drain is the drain itself (P107; R43)', () => {
    const r = new Rig();
    r.drain(T0);
    const n = r.note(3);
    assert.equal(n.keep, true);
    same(n.events, [gap('seq-jump', T0, T0, 2)]);
  });
});

// ---------------------------------------------------------------- the counters

describe('the counters: each a gap of its delta over (the previous drain, this one] (s.20.3)', () => {
  for (const [path, code] of COUNTERS) {
    it(`${path} -> ${code}: the delta, never the total (P), from the previous drain, never [this, this] (P); once`, () => {
      const r = new Rig();
      r.drain(T0, at(path, 5));
      assert.deepEqual(r.drain(T0 + 1_000), []);
      same(r.drain(T0 + 2_000, at(path, 8)), [gap(code, T0 + 1_000, T0 + 2_000, 3)]);
      assert.deepEqual(r.open(), [], 'closed when it is made');
      assert.deepEqual(r.drain(T0 + 3_000), [], 'not again while the counter stands');
      same(r.drain(T0 + 4_500, at(path, 9)), [gap(code, T0 + 3_000, T0 + 4_500, 1)], 'against the last value, over the last interval');
    });
  }

  it('oversize and binary are one event, their deltas added (P: binary not counted with oversize)', () => {
    const r = liveRig(T0 + 1_000);
    same(r.drain(T0 + 2_000, { 'dropped.oversize': 2, 'dropped.binary': 3 }), [gap('oversize', T0 + 1_000, T0 + 2_000, 5)]);
    same(r.drain(T0 + 3_000, { 'dropped.oversize': 3, 'dropped.binary': 4 }), [gap('oversize', T0 + 2_000, T0 + 3_000, 2)]);
  });

  it('every counter at once: one event per code, each with its own count', () => {
    const r = liveRig(T0 + 1_000);
    const over: StatsOver = { 'logs.sheds': 1, 'logs.malformed': 2, 'dropped.malformed': 2, 'logs.late': 3, 'logs.dropped': 4, 'dropped.oversize': 5, 'dropped.binary': 6 };
    const [a, b] = [T0 + 1_000, T0 + 2_000];
    same(r.drain(b, over), [gap('shed', a, b, 1), gap('malformed', a, b, 2), gap('late-id', a, b, 3), gap('queue-dropped', a, b, 4), gap('oversize', a, b, 11)]);
  });

  it('what the design does not list is no gap when it rises: unknownSub (health only), reconnects, overShare, shareRecycles, queued, refused, rounds, the last slot time (R42)', () => {
    const r = liveRig(T0 + 1_000);
    for (const [i, path] of (['dropped.unknownSub', 'reconnects', 'overShare', 'shareRecycles', 'logs.queued', 'logs.refused', 'logs.rounds'] as const).entries()) {
      assert.deepEqual(r.drain(T0 + 2_000 + i * 1_000, at(path, 40)), [], path);
    }
    assert.deepEqual(r.drain(T0 + 20_000, { lastSlotAtMs: T0 + 19_999.25, 'logs.shedding': true }), [], 'a fraction of a millisecond is a time');
    assert.deepEqual(r.drain(T0 + 21_000, { lastSlotAtMs: null }), []);
    assert.deepEqual(r.open(), []);
  });

  it('the stats are read at the call: an object the caller changes later is compared by its old numbers', () => {
    const r = new Rig();
    const logs = { ...LIVE_STATS.logs };
    const own = { ...LIVE_STATS, logs };
    const view = (monoMs: number): DrainView => ({ monoMs, stats: own, asked: 1, watermark: tipAt(monoMs) });
    assert.deepEqual(r.ledger.observe(view(T0)), []);
    logs.sheds = 2;
    same(checkedList(r.ledger.observe(view(T0 + 1_000))), [gap('shed', T0, T0 + 1_000, 2)]);
  });
});

describe('a counter that goes back (s.20.3, P107)', () => {
  for (const [path, code] of COUNTERS) {
    it(`${path} going back is a malformed gap over (the previous drain, this one], and its lower value the new base`, () => {
      const r = new Rig();
      r.drain(T0, at(path, 5));
      const got = r.drain(T0 + 1_000, at(path, 2));
      const malformed = of(got, 'malformed');
      assert.equal(malformed.length, 1, 'one event per code and drain');
      same(malformed, [gap('malformed', T0, T0 + 1_000, code === 'malformed' ? (malformed[0]?.count ?? 0) : 1)]);
      assert.deepEqual(r.drain(T0 + 2_000), [], 'the lower value again: nothing');
      same(r.drain(T0 + 3_000, at(path, 3)), [gap(code, T0 + 2_000, T0 + 3_000, 1)], 'one more than the lower value (P: the old total kept)');
    });

    it(`R41: ${path} going back is also read as a delta of 1 of its own code`, () => {
      const r = new Rig();
      r.drain(T0, at(path, 5));
      const got = r.drain(T0 + 1_000, at(path, 0));
      const [a, b] = [T0, T0 + 1_000];
      same(got, code === 'malformed' ? [gap('malformed', a, b, 2)] : [gap(code, a, b, 1), gap('malformed', a, b, 1)]);
    });
  }

  it('is added to the malformed notes of the same drain, in one event (P107: its count the sum)', () => {
    const r = new Rig();
    r.drain(T0, { 'logs.late': 9, 'logs.sheds': 9 });
    const got = r.drain(T0 + 1_000, { 'logs.late': 1, 'logs.sheds': 1, 'logs.malformed': 4, 'dropped.malformed': 4 });
    same(of(got, 'malformed'), [gap('malformed', T0, T0 + 1_000, 6)]);
  });
});

// ---------------------------------------------------------------- the states that last

describe('stream-down and logs-missing: open from the first drain that shows them to the first that does not (s.20.3)', () => {
  it('stream-down opens at the first drain that is not live and closes at the first live one, not one later (P); handed out once each way', () => {
    for (const state of NOT_LIVE) {
      const r = liveRig(T0 + 2_000);
      const [a, b] = [T0 + 3_000, T0 + 7_000];
      same(r.drain(a, { state, 'logs.live': 0 }), [gap('stream-down', a, null)], state);
      assert.deepEqual(r.drain(T0 + 4_000), [], 'still down: nothing new');
      assert.deepEqual(r.drain(T0 + 5_000, { state: 'connecting' }), [], 'another state that is not live is the same gap');
      assert.deepEqual(r.drain(T0 + 6_000, { state: 'subscribing' }), []);
      same(r.open(), [gap('stream-down', a, null)]);
      same(r.drain(b, { state: 'live', 'logs.live': 1 }), [gap('stream-down', a, b)], state);
      assert.deepEqual(r.open(), []);
      assert.deepEqual(r.drain(T0 + 8_000), []);
      same(r.drain(T0 + 9_000, { state, 'logs.live': 0 }), [gap('stream-down', T0 + 9_000, null)], 'and again, from its own first drain');
    }
  });

  it('logs-missing opens at the first live drain with fewer logs than asked and closes at the first with as many, not one later (P)', () => {
    const r = liveRig(T0 + 2_000);
    const [a, b] = [T0 + 3_000, T0 + 5_000];
    same(r.drain(a, { 'logs.live': 0 }), [gap('logs-missing', a, null)]);
    assert.deepEqual(r.drain(T0 + 4_000), []);
    same(r.open(), [gap('logs-missing', a, null)]);
    same(r.drain(b, { 'logs.live': 1 }), [gap('logs-missing', a, b)]);
    assert.deepEqual(r.open(), []);
    assert.deepEqual(r.drain(T0 + 6_000), []);
  });

  it('is judged against `asked`: one of two mapped is missing, none asked never is, and a change of `asked` opens or closes it', () => {
    const r = new Rig();
    assert.deepEqual(r.drain(T0, { 'logs.live': 0 }, { asked: 0 }), []);
    assert.deepEqual(r.drain(T0 + 1_000, { 'logs.live': 1 }, { asked: 0 }), [], 'more than asked is not missing');
    same(r.drain(T0 + 2_000, {}, { asked: 2 }), [gap('logs-missing', T0 + 2_000, null)]);
    same(r.drain(T0 + 3_000, { 'logs.live': 2 }), [gap('logs-missing', T0 + 2_000, T0 + 3_000)]);
    same(r.drain(T0 + 4_000, { 'logs.live': 1 }), [gap('logs-missing', T0 + 4_000, null)]);
    same(r.drain(T0 + 5_000, {}, { asked: 1 }), [gap('logs-missing', T0 + 4_000, T0 + 5_000)]);
  });

  it('not live, the logs are never judged: stream-down alone (chain/ws.ts shows 0 logs then)', () => {
    const r = liveRig(T0 + 1_000);
    same(r.drain(T0 + 2_000, { state: 'subscribing', 'logs.live': 0 }), [gap('stream-down', T0 + 2_000, null)]);
    same(r.open(), [gap('stream-down', T0 + 2_000, null)]);
  });

  it('R47: an open logs-missing closes at the drain that shows the stream down, where stream-down opens; back live without logs they swap again', () => {
    const r = liveRig(T0 + 2_000);
    const [a, b, c, d] = [T0 + 3_000, T0 + 5_000, T0 + 8_000, T0 + 9_000];
    r.drain(a, { 'logs.live': 0 });
    same(r.drain(b, { state: 'backoff' }), [gap('logs-missing', a, b), gap('stream-down', b, null)]);
    same(r.open(), [gap('stream-down', b, null)]);
    same(r.drain(c, { state: 'live' }), [gap('stream-down', b, c), gap('logs-missing', c, null)]);
    same(r.drain(d, { 'logs.live': 1 }), [gap('logs-missing', c, d)]);
    assert.deepEqual(r.open(), []);
  });

  it('a shed: its own gap over the interval, and logs-missing from that drain until the logs are back', () => {
    const r = liveRig(T0 + 2_000, 2);
    const [p, a, b] = [T0 + 2_000, T0 + 3_000, T0 + 303_000];
    same(r.drain(a, { 'logs.sheds': 1, 'logs.live': 0, 'logs.shedding': true }), [gap('shed', p, a), gap('logs-missing', a, null)]);
    r.quiet(a + 1_000, b - 1_000);
    same(r.drain(b, { 'logs.live': 1, 'logs.shedding': false, 'logs.rounds': 2 }), [gap('logs-missing', a, b)]);
    const n = r.note(3, { round: 2 });
    assert.equal(n.keep, true);
    same(n.events, [gap('new-round', p, b)], 'from the last note of the old round');
  });
});

// ---------------------------------------------------------------- new-generation

/** GAP_RULES.preCloseMs, as a number of its own (P316). */
const BACK = 50_000;

describe('new-generation: from 50 s before the last live drain to the first note of the new connection (s.20.3, P107)', () => {
  const L = T0 + 80_000; // the last live drain
  const START = L - BACK;

  it('opens at the first drain after the close, from the last live drain less exactly 50,000 ms (P: no margin; the close\'s drain used), and closes at the first note, with its drain (P: never closed)', () => {
    const r = liveRig(L, 3);
    const open = gap('new-generation', START, null);
    same(r.drain(L + 1_000, closed(2)), [open, gap('stream-down', L + 1_000, null)]);
    same(r.open(), [open, gap('stream-down', L + 1_000, null)]);
    assert.deepEqual(r.drain(L + 2_000, connecting(3)), [], 'the generation rises again at the new connection: the same gap');
    assert.deepEqual(r.drain(L + 3_000, { state: 'subscribing' }), []);
    same(r.drain(L + 4_000, up(3, 2)), [gap('stream-down', L + 1_000, L + 4_000)], 'live again, no note yet: still open');
    assert.deepEqual(r.drain(L + 5_000), []);
    same(r.open(), [open]);
    r.drain(L + 6_000);
    const n = r.note(4, { round: 2 });
    assert.deepEqual([n.keep, n.events], [true, [gap('new-generation', START, L + 6_000)]]);
    assert.deepEqual(r.open(), []);
    assert.deepEqual(r.note(5, { round: 2 }), { keep: true, events: [] }, 'once');
    assert.deepEqual(r.drain(L + 7_000), []);
  });

  it('a drop and a return between two drains: from the previous drain, not from this one, though this one is live too; its own notes close it', () => {
    const r = liveRig(L, 1);
    same(r.drain(L + 1_000, up(3, 2)), [gap('new-generation', START, null)]);
    const n = r.note(2, { round: 2 });
    assert.deepEqual([n.keep, n.events], [true, [gap('new-generation', START, L + 1_000)]]);
  });

  it('a last live drain in the first 50 s: the start is still 50,000 ms before it, before the ring, so its slot is unknown', () => {
    const r = liveRig(T0 + 4_000, 1);
    const at0 = T0 + 4_000 - BACK;
    same(of(r.drain(T0 + 5_000, closed(2)), 'new-generation'), [gap('new-generation', at0, null, 1, { from: null })]);
    r.drain(T0 + 6_000, up(3, 2));
    same(r.note(2, { round: 2 }).events, [gap('new-generation', at0, T0 + 6_000, 1, { from: null })]);
  });

  it('a stream never seen live: from the process\'s first drain', () => {
    const r = new Rig();
    same(r.drain(T0, connecting(1)), [gap('stream-down', T0, null)], 'the first drain knows no older generation');
    r.drain(T0 + 1_000, { state: 'subscribing' });
    same(r.drain(T0 + 2_000, closed(2)), [gap('new-generation', T0, null)]);
    same(r.drain(T0 + 3_000, up(3, 1)), [gap('stream-down', T0, T0 + 3_000)]);
    same(r.note(1).events, [gap('new-generation', T0, T0 + 3_000)]);
    const idle = new Rig();
    idle.drain(T0, { state: 'idle', generation: 0, 'logs.live': 0, 'logs.rounds': 0 });
    same(idle.drain(T0 + 1_000, connecting(1)), [gap('new-generation', T0, null)], 'started after the first drain');
  });

  it('a note of the old generation still in the queue is kept and never closes it (P)', () => {
    const r = liveRig(L, 1);
    r.drain(L + 1_000, closed(2));
    assert.deepEqual(r.note(2, { generation: 1 }), { keep: true, events: [] });
    r.drain(L + 2_000, up(3, 2));
    assert.deepEqual(r.note(3, { generation: 1 }), { keep: true, events: [] });
    assert.deepEqual(r.note(4, { generation: 2 }), { keep: true, events: [] }, 'older than the newest the stats have shown');
    same(r.open(), [gap('new-generation', START, null)]);
    same(r.note(5, { round: 2 }).events, [gap('new-generation', START, L + 2_000)]);
  });

  it('a second drop before any note keeps the one gap open from its first start (P: a second gap, or a later start), its count 1 (R48)', () => {
    const r = liveRig(L, 1);
    const open = gap('new-generation', START, null);
    r.drain(L + 1_000, closed(2));
    same(r.drain(L + 2_000, up(3, 2)), [gap('stream-down', L + 1_000, L + 2_000)]);
    r.quiet(L + 3_000, L + 40_000); // live long enough that a start from this connection would be later
    same(r.drain(L + 41_000, closed(4)), [gap('stream-down', L + 41_000, null)], 'nothing new-generation');
    same(r.open(), [open, gap('stream-down', L + 41_000, null)]);
    assert.deepEqual(r.note(2, { generation: 3, round: 2 }), { keep: true, events: [] }, 'the second connection\'s late note: older than the newest generation');
    r.drain(L + 42_000, up(5, 3));
    same(r.note(3, { round: 3 }).events, [gap('new-generation', START, L + 42_000)]);
    assert.deepEqual(r.open(), []);
  });

  it('after its close, the next drop is a new gap from the new last live drain', () => {
    const r = liveRig(L, 1);
    r.drain(L + 1_000, up(3, 2));
    r.note(2, { round: 2 });
    r.quiet(L + 2_000, L + 60_000);
    same(of(r.drain(L + 61_000, closed(4)), 'new-generation'), [gap('new-generation', L + 60_000 - BACK, null)]);
  });

  it('R48: a connection that came and went between two drains was never seen live: from the last drain that saw any generation live', () => {
    const r = liveRig(L, 1);
    r.drain(L + 1_000, closed(2));
    r.drain(L + 2_000, connecting(3));
    assert.deepEqual(r.drain(L + 3_000, closed(4)), []);
    assert.deepEqual(r.note(2, { generation: 3, round: 2 }), { keep: true, events: [] }, 'a note of a connection already gone');
    same(of(r.open(), 'new-generation'), [gap('new-generation', START, null)]);
  });

  it('P103: after an outage of 1,000 slots the gap\'s toSlot is above every slot of the drain that ends it (P: the tip before the drain)', () => {
    const r = liveRig(L, 1);
    const old = tipAt(L);
    r.drain(L + 1_000, closed(2), { tip: old });
    r.drain(L + 399_000, connecting(3), { tip: old });
    const fresh = slot(old + 1_000n);
    r.drain(L + 400_000, up(3, 2), { tip: fresh });
    const [e] = r.note(2, { round: 2 }).events;
    assert.deepEqual(e, gap('new-generation', START, L + 400_000, 1, { to: fresh + 150n }));
  });

  it('an outage longer than the ring still closes, with the slot of its end (R52: the slot of its start is not pinned)', () => {
    const r = liveRig(L, 1);
    r.drain(L + 1_000, closed(2));
    r.quiet(L + 60_000, L + 25 * MIN, MIN);
    const end = L + 26 * MIN;
    r.drain(end, up(3, 2));
    const [e] = r.note(2, { round: 2 }).events;
    assert.deepEqual([e?.code, e?.fromMono, e?.toMono, e?.count, e?.toSlot], ['new-generation', START, end, 1, tipAt(end) + 150n]);
    assert.ok(e?.fromSlot === null || e?.fromSlot === tipAt(START) - 150n);
  });

  it('R45: a note of a generation the stats have not shown: the gap is made and closed by that note, and the next drain opens no second one', () => {
    const r = liveRig(L, 1);
    r.drain(L + 1_000);
    const n = r.note(2, { generation: 3, round: 2 });
    assert.equal(n.keep, true);
    // the last live drain is this one: the stats still showed the old generation live
    const [last, first] = [n.events.at(-1), n.events.length > 1 ? n.events[0] : undefined];
    assert.deepEqual(last, gap('new-generation', L + 1_000 - BACK, L + 1_000));
    assert.ok(n.events.length <= 2);
    if (first !== undefined) {
      assert.deepEqual(first, gap('new-generation', L + 1_000 - BACK, null), 'the open form, before the close');
    }
    assert.deepEqual(r.open(), []);
    assert.deepEqual(r.drain(L + 2_000, up(3, 2)), []);
  });
});

describe('a generation that goes back: one malformed and a new connection (P107)', () => {
  const L = T0 + 80_000;

  it('its seq and round start again: its notes are kept from seq 1, none of them a jump or a new round (P: the old seq kept, so every later note dropped)', () => {
    const r = new Rig();
    r.stats = stats({ generation: 7, 'logs.rounds': 4 });
    r.quiet(T0, L);
    for (let seq = 1; seq <= 5; seq += 1) {
      r.note(seq, { round: 4 });
    }
    const got = r.drain(L + 1_000, { generation: 1, 'logs.rounds': 1 });
    same(got, [gap('malformed', L, L + 1_000), gap('new-generation', L - BACK, null)], 'R46: a new connection, so the notes of the old one\'s end may be lost');
    const first = r.note(1);
    assert.deepEqual([first.keep, first.events], [true, [gap('new-generation', L - BACK, L + 1_000)]]);
    assert.deepEqual(r.note(2), { keep: true, events: [] });
    assert.deepEqual(r.drain(L + 2_000), [], 'the lower generation is the base now');
    assert.deepEqual(r.note(3), { keep: true, events: [] });
    same(r.note(3).events, [gap('seq-jump', L + 1_000, L + 2_000)], 'and the seq rules run on');
    same(of(r.drain(L + 3_000, closed(2)), 'new-generation'), [gap('new-generation', L + 2_000 - BACK, null)], 'its own next drop is seen');
  });

  it('a whole new client (every counter back at 0): one malformed event, and its notes are kept', () => {
    const r = new Rig();
    r.stats = stats({ generation: 7, 'logs.rounds': 4, 'logs.sheds': 1, 'logs.malformed': 2, 'dropped.malformed': 2, 'logs.late': 3, 'logs.dropped': 4, 'dropped.oversize': 5, 'dropped.binary': 6 });
    r.quiet(T0, L);
    r.note(1, { round: 4 });
    const got = r.drain(L + 1_000, { ...LIVE_STATS });
    assert.equal(of(got, 'malformed').length, 1);
    same(of(got, 'new-generation'), [gap('new-generation', L - BACK, null)]);
    assert.equal(r.note(1).keep, true);
    assert.deepEqual(r.note(2), { keep: true, events: [] });
    assert.deepEqual(r.open(), []);
  });

  it('R46: with a new-generation gap already open: the one gap, from its first start, closed by the lower generation\'s first note', () => {
    const r = liveRig(L, 4);
    r.drain(L + 1_000, closed(8));
    same(r.drain(L + 2_000, connecting(1)), [gap('malformed', L + 1_000, L + 2_000)]);
    r.drain(L + 3_000, up(1, 1));
    same(r.open(), [gap('new-generation', L - BACK, null)]);
    same(r.note(1).events, [gap('new-generation', L - BACK, L + 3_000)]);
  });
});

// ---------------------------------------------------------------- seq and round

describe('note: seq and round (s.20.3)', () => {
  const [A, B, C] = [T0 + 1_000, T0 + 2_000, T0 + 3_000];
  /** The notes 1 to 10 in the drain at A, then quiet drains at B and C. */
  const tenThen = (): Rig => {
    const r = liveRig(A, 10);
    r.drain(B);
    r.drain(C);
    return r;
  };

  it('the next number is kept and is nothing; a jump of 3 is count 2 (P: 3), kept, from the previous drain, not from the last note\'s', () => {
    assert.deepEqual(tenThen().note(11), { keep: true, events: [] });
    const r = tenThen();
    const n = r.note(13);
    assert.deepEqual([n.keep, n.events], [true, [gap('seq-jump', B, C, 2)]]);
    assert.deepEqual(r.note(14), { keep: true, events: [] }, 'the jump moved the last number');
    same(r.note(16).events, [gap('seq-jump', B, C, 1)]);
    assert.deepEqual(r.open(), []);
  });

  it('a seq at the last or below it: dropped, one seq-jump of count 1, and the last number stays (R44)', () => {
    for (const seq of [10, 9, 1]) {
      const r = tenThen();
      const n = r.note(seq);
      assert.deepEqual([n.keep, n.events], [false, [gap('seq-jump', B, C, 1)]], `seq ${String(seq)}`);
      assert.deepEqual(r.note(11), { keep: true, events: [] }, 'the next in order is no jump');
    }
  });

  it('a whole drain played twice: every note of the second play is dropped, each with its own gap', () => {
    const r = tenThen();
    for (let seq = 1; seq <= 10; seq += 1) {
      const n = r.note(seq);
      assert.deepEqual([n.keep, n.events], [false, [gap('seq-jump', B, C, 1)]]);
    }
    assert.deepEqual(r.note(11), { keep: true, events: [] });
  });

  it('R43: seq counts from 1, so a first note with a higher number is a jump over the drain it came in', () => {
    const r = new Rig();
    r.drain(A);
    r.drain(B);
    const n = r.note(4);
    assert.deepEqual([n.keep, n.events], [true, [gap('seq-jump', A, B, 3)]]);
    assert.deepEqual(r.note(5), { keep: true, events: [] });
  });

  it('a new round of the same generation: count 1 whatever the step, from the last note\'s drain (not the previous one), kept', () => {
    for (const round of [2, 5]) {
      const r = tenThen();
      const n = r.note(11, { round });
      assert.deepEqual([n.keep, n.events], [true, [gap('new-round', A, C)]], `round ${String(round)}`);
      assert.deepEqual(r.note(12, { round }), { keep: true, events: [] }, 'once');
      assert.deepEqual(r.open(), []);
    }
  });

  it('a new round of a new generation is no new-round: the new-generation gap has it; nor is the first note\'s round', () => {
    const r = tenThen();
    r.drain(T0 + 4_000, up(3, 2));
    assert.deepEqual(r.note(11, { round: 2 }).events.map((e) => e.code), ['new-generation']);
    const first = new Rig();
    first.drain(T0);
    assert.deepEqual(first.note(1, { round: 6 }), { keep: true, events: [] });
  });

  it('a jump and a new round at one note are two events, and with a new generation the jump stands beside the close', () => {
    const r = tenThen();
    same(r.note(14, { round: 2 }).events, [gap('seq-jump', B, C, 3), gap('new-round', A, C)]);
    const g = tenThen();
    g.drain(T0 + 4_000, up(3, 2));
    same(g.note(12, { round: 2 }).events, [gap('seq-jump', C, T0 + 4_000, 1), gap('new-generation', C - BACK, T0 + 4_000, 1, { from: null })]);
  });

  it('R44: a dropped note counts for nothing: its round and generation are not recorded, its drain is not the last note\'s, and it closes no gap', () => {
    const r = tenThen();
    assert.equal(r.note(10, { round: 3 }).keep, false);
    same(r.note(11, { round: 2 }).events, [gap('new-round', A, C)], 'round 2 is new after round 1, from the last kept note');
    const g = liveRig(T0 + 80_000, 10);
    g.drain(T0 + 81_000, up(3, 2));
    assert.deepEqual(g.note(10, { round: 2 }), { keep: false, events: [gap('seq-jump', T0 + 80_000, T0 + 81_000, 1)] });
    same(g.open(), [gap('new-generation', T0 + 30_000, null)]);
    same(g.note(11, { round: 2 }).events, [gap('new-generation', T0 + 30_000, T0 + 81_000)]);
  });
});

// ---------------------------------------------------------------- refusals change nothing (P107)

const BAD: readonly unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 1.5, '1', 1n, null, undefined, true, {}];
const name = (v: unknown): string => (typeof v === 'bigint' ? `${v}n` : typeof v === 'string' ? `'${v}'` : String(v));

/** A ledger with history: notes, a counter past 0, logs-missing open. */
function used(): Rig {
  const r = liveRig(T0 + 30_000, 5);
  r.drain(T0 + 31_000, { 'logs.live': 0, 'logs.sheds': 1 });
  return r;
}
/** Everything a ledger answers next: what is open, the ring, a good drain with a loss, a drop, and notes of both. */
function answers(r: Rig): unknown {
  const ring = (): unknown => [T0 - 1, T0, r.m - 1, r.m, r.m + 250, r.m + 1_000].map((m) => r.at(m));
  const before = [r.open(), ring()];
  const m = r.m;
  return [
    before,
    r.drain(m + 1_000, { 'logs.live': 1, 'logs.sheds': fieldOf(r.stats, 'logs.sheds') as number + 1, 'logs.rounds': 2 }),
    r.note(6, { round: 2 }),
    r.drain(m + 2_000, closed(r.stats.generation + 1)),
    r.note(8, { round: 2, generation: r.stats.generation - 1 }),
    r.drain(m + 3_000, up(r.stats.generation + 1, 3)),
    r.note(9, { round: 3 }),
    r.open(),
    ring(),
  ];
}
/** The bad call is a TypeError, and the ledger then answers as its twin that never saw it. */
function refused(make: () => Rig, bad: (l: GapLedger, r: Rig) => unknown, label: string): void {
  const [r, twin] = [make(), make()];
  assert.throws(() => bad(r.ledger, r), TypeError, label);
  assert.deepEqual(answers(r), answers(twin), `${label}: the ledger is as before the call`);
}
/** A drain in which everything changed, so whatever a refused call kept would show. */
const changed = (r: Rig): { monoMs: number; stats: StreamStats; asked: number; watermark: Slot | null } => ({
  monoMs: r.m + 500,
  stats: stats(
    { state: 'backoff', generation: 6, reconnects: 3, 'logs.live': 0, 'logs.rounds': 9, 'logs.sheds': 9, 'logs.malformed': 9, 'dropped.malformed': 9, 'logs.late': 9, 'logs.dropped': 9, 'dropped.oversize': 9, 'dropped.binary': 9 },
    r.stats,
  ),
  asked: 3,
  watermark: slot(TIP0 + 90_000n),
});
const fresh = (): Rig => new Rig();

describe('a bad value is a TypeError and the ledger is as before the call (P107; s.20.3)', () => {
  const READ: readonly StatsPath[] = ['generation', 'logs.live', 'logs.sheds', 'logs.malformed', 'logs.late', 'logs.dropped', 'dropped.oversize', 'dropped.binary'];

  it('the changed drain itself is good: it answers differently, so the twin check can see a half-applied one', () => {
    const [r, twin] = [used(), used()];
    r.ledger.observe(changed(r));
    r.m += 500;
    assert.notDeepEqual(answers(r), answers(twin));
  });

  for (const path of READ) {
    it(`observe: ${path} that is no whole number from 0 (NaN, infinite, negative, a fraction, another type)`, () => {
      for (const v of BAD) {
        refused(used, (l, r) => l.observe({ ...changed(r), stats: statsWith(path, v, changed(r).stats) }), `${path} ${name(v)}`);
      }
      refused(fresh, (l) => l.observe({ monoMs: T0, stats: statsWith(path, Number.NaN), asked: 1, watermark: null }), `the first drain, ${path} NaN`);
    });
  }

  it('R40: every other count of the stats is checked too, though no gap reads it', () => {
    const others = COUNT_PATHS.filter((p) => !READ.includes(p));
    assert.equal(others.length, 8);
    for (const path of others) {
      for (const v of BAD) {
        refused(used, (l, r) => l.observe({ ...changed(r), stats: statsWith(path, v, changed(r).stats) }), `${path} ${name(v)}`);
      }
    }
  });

  it('R40: lastSlotAtMs is a time: null, 0 and a fraction are good (performance.now() gives fractions), a value that is no finite number is refused', () => {
    for (const good of [null, 0, 1_234.567_8, T0]) {
      const r = used();
      r.ledger.observe({ monoMs: r.m + 500.5, stats: statsWith('lastSlotAtMs', good, r.stats), asked: 1, watermark: null });
    }
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1', 1n, undefined]) {
      refused(used, (l, r) => l.observe({ ...changed(r), stats: statsWith('lastSlotAtMs', v, changed(r).stats) }), `lastSlotAtMs ${name(v)}`);
    }
  });

  it('observe: `asked` that is no whole number from 0', () => {
    for (const v of BAD) {
      refused(used, (l, r) => l.observe({ ...changed(r), asked: v as number }), `asked ${name(v)}`);
    }
  });

  it('observe: a monoMs that is not finite, or below the last drain\'s; the same millisecond and a fraction are good', () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '2000000', 2_000_000n, null, undefined]) {
      refused(used, (l, r) => l.observe({ ...changed(r), monoMs: v as number }), `monoMs ${name(v)}`);
      refused(fresh, (l, r) => l.observe({ ...changed(r), monoMs: v as number }), `the first drain, monoMs ${name(v)}`);
    }
    refused(used, (l, r) => l.observe({ ...changed(r), monoMs: r.m - 1 }), 'one millisecond back');
    refused(used, (l, r) => l.observe({ ...changed(r), monoMs: r.m - 0.25 }), 'a quarter of a millisecond back');
    const r = liveRig(T0 + 1_000);
    same(r.drain(T0 + 1_000, { 'logs.late': 2 }), [gap('late-id', T0 + 1_000, T0 + 1_000, 2)]);
    same(r.drain(T0 + 1_000.25, { 'logs.late': 3 }), [gap('late-id', T0 + 1_000, T0 + 1_000.25, 1)]);
  });

  it('observe: a tip that is no slot (a number, a negative bigint, past 2^63 - 1, text, undefined)', () => {
    for (const v of [385_000_000, -1n, 1n << 63n, '385000000', undefined, Number.NaN, true]) {
      refused(used, (l, r) => l.observe({ ...changed(r), watermark: v as Slot }), `tip ${name(v)}`);
      refused(fresh, (l, r) => l.observe({ ...changed(r), watermark: v as Slot }), `the first drain, tip ${name(v)}`);
    }
  });

  it('observe: the next good drain after a refused one covers from the last good drain', () => {
    const r = liveRig(T0 + 1_000);
    assert.throws(() => r.ledger.observe({ monoMs: T0 + 2_000, stats: stats({ 'logs.sheds': Number.NaN }), asked: 1, watermark: tipAt(T0 + 2_000) }), TypeError);
    same(r.drain(T0 + 3_000, { 'logs.sheds': 2 }), [gap('shed', T0 + 1_000, T0 + 3_000, 2)]);
    assert.equal(r.at(T0 + 2_500), tipAt(T0 + 1_000), 'the refused drain is not in the ring');
  });

  for (const key of ['seq', 'round', 'generation'] as const) {
    it(`note: ${key} that is no whole number from 0`, () => {
      for (const v of BAD) {
        refused(used, (l, r) => l.note({ seq: 40, round: 7, generation: 9, [key]: v } as NoteSeq, r.m), `${key} ${name(v)}`);
      }
      const first = (): Rig => {
        const r = new Rig();
        r.drain(T0);
        return r;
      };
      refused(first, (l, r) => l.note({ seq: 40, round: 7, generation: 9, [key]: Number.NaN } as NoteSeq, r.m), `the first note, ${key} NaN`);
    });
  }

  it('R50: note: a monoMs that is not finite or below the last drain\'s, and any note before the first drain', () => {
    const n: NoteSeq = { seq: 40, round: 7, generation: 9 };
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '2000000', null, undefined]) {
      refused(used, (l) => l.note(n, v as number), `monoMs ${name(v)}`);
    }
    refused(used, (l, r) => l.note(n, r.m - 1), 'before the drain it came in');
    refused(fresh, (l) => l.note(n, T0), 'no drain yet');
  });
});

// ---------------------------------------------------------------- the slot ring and the gaps' slots

describe('the slot ring: watermarkAt (s.20.3, P103)', () => {
  it('is the tip of the last drain at or before the moment: at a drain, between two (P: the next drain\'s), null before the first, the newest after the last (R51)', () => {
    const r = new Rig();
    assert.equal(r.at(T0), null, 'no drain yet');
    r.drain(T0, {}, { tip: slot(500n) });
    r.drain(T0 + 1_000, {}, { tip: slot(700n) });
    r.drain(T0 + 2_000, {}, { tip: slot(900n) });
    const want: readonly (readonly [number, bigint | null])[] = [
      [T0 - 0.5, null],
      [T0, 500n],
      [T0 + 0.5, 500n],
      [T0 + 999, 500n],
      [T0 + 1_000, 700n],
      [T0 + 1_999, 700n],
      [T0 + 2_000, 900n],
      [T0 + 2_001, 900n],
      [T0 + 60_000, 900n],
      [Number.NaN, null],
      [Number.NEGATIVE_INFINITY, null],
    ];
    for (const [m, tip] of want) {
      assert.equal(r.at(m), tip, String(m));
    }
  });

  it('R51: two drains in one millisecond: the later one\'s tip', () => {
    const r = new Rig();
    r.drain(T0, {}, { tip: slot(500n) });
    r.drain(T0, {}, { tip: slot(501n) });
    assert.equal(r.at(T0), 501n);
    r.drain(T0, {}, { tip: null });
    assert.equal(r.at(T0), null);
  });

  it('a drain exactly 20 minutes before the newest is still known, one millisecond older is not', () => {
    const [a, b] = [T0, T0 + 10_000];
    const r = new Rig();
    r.drain(a, {}, { tip: slot(500n) });
    r.drain(b, {}, { tip: slot(700n) });
    r.drain(a + 20 * MIN, {}, { tip: slot(5_000n) });
    assert.deepEqual([r.at(a - 1), r.at(a), r.at(b - 1), r.at(b)], [null, 500n, 500n, 700n]);
    r.drain(a + 20 * MIN + 1, {}, { tip: slot(5_001n) });
    assert.deepEqual([r.at(a), r.at(a + 1), r.at(b - 1), r.at(b)], [null, null, null, 700n], 'between the old drain and the next one kept: unknown, never the later tip');
    r.drain(b + 20 * MIN + 1, {}, { tip: slot(5_100n) });
    assert.deepEqual([r.at(b), r.at(a + 20 * MIN - 1), r.at(a + 20 * MIN)], [null, null, 5_000n]);
  });

  it('an hour of drains, 5 s apart: at each one the last 20 minutes are known and nothing older (old drains leave the list many at a time: none twice)', () => {
    const r = new Rig();
    const tip = (i: number): Slot => slot(1_000n + BigInt(i));
    for (let i = 0; i <= 720; i += 1) {
      r.drain(T0 + i * 5_000, {}, { tip: tip(i) });
      const oldest = Math.max(0, i - 240);
      assert.deepEqual([r.at(r.m), r.at(T0 + oldest * 5_000), r.at(T0 + oldest * 5_000 - 1)], [tip(i), tip(oldest), null], String(i));
    }
  });

  it('6,000 drains are kept, and the 6,001st ends the first', () => {
    const r = new Rig();
    const tip = (i: number): Slot => slot(1_000n + BigInt(i));
    for (let i = 0; i < 6_000; i += 1) {
      r.drain(T0 + i * 100, {}, { tip: tip(i) });
    }
    assert.deepEqual([r.at(T0), r.at(T0 + 100), r.at(r.m)], [tip(0), tip(1), tip(5_999)]);
    r.drain(T0 + 6_000 * 100, {}, { tip: tip(6_000) });
    assert.deepEqual([r.at(T0), r.at(T0 + 99), r.at(T0 + 100), r.at(r.m)], [null, null, tip(1), tip(6_000)]);
  });

  it('a drain with an unknown tip is null until the next drain (P: the last known one kept), and its gaps\' side is null, never excused', () => {
    const r = new Rig();
    const [a, b, c, d] = [T0, T0 + 1_000, T0 + 2_000, T0 + 3_000];
    r.drain(a, {}, { tip: slot(500n) });
    same(r.drain(b, { 'logs.late': 1 }, { tip: null }), [gap('late-id', a, b, 1, { from: 350n, to: null })]);
    same(r.drain(c, { 'logs.late': 2 }, { tip: slot(900n) }), [gap('late-id', b, c, 1, { from: null, to: 1_050n })]);
    same(r.drain(d, { 'logs.late': 3 }, { tip: slot(901n) }), [gap('late-id', c, d, 1, { from: 750n, to: 1_051n })]);
    assert.deepEqual([r.at(a), r.at(b - 1), r.at(b), r.at(c - 1), r.at(c)], [500n, 500n, null, null, 900n]);
  });

  it('records each drain\'s tip as given, a lower one too (never the highest so far)', () => {
    const r = new Rig();
    r.drain(T0, {}, { tip: slot(900n) });
    r.drain(T0 + 1_000, {}, { tip: slot(700n) });
    assert.deepEqual([r.at(T0), r.at(T0 + 1_000)], [900n, 700n]);
  });

  it('a restart starts with an empty ring: nothing before the new process\'s first drain is known', () => {
    const before = liveRig();
    assert.notEqual(before.at(T0 + 20_000), null);
    const after = new Rig();
    after.drain(T0 + 31_000);
    assert.deepEqual([after.at(T0 + 20_000), after.at(T0 + 30_999), after.at(T0 + 31_000)], [null, null, tipAt(T0 + 31_000)]);
  });
});

describe('a gap\'s slots: 150 below the tip at its start, 150 above the tip at its end (P: no pad)', () => {
  it('the floor is 0', () => {
    for (const [tip, from] of [[0n, 0n], [149n, 0n], [150n, 0n], [151n, 1n]] as const) {
      const r = new Rig();
      r.drain(T0, {}, { tip: slot(tip) });
      same(r.drain(T0 + 1_000, { 'logs.late': 1 }, { tip: slot(tip) }), [gap('late-id', T0, T0 + 1_000, 1, { from, to: tip + 150n })], `tip ${tip}`);
    }
  });

  it('the start reads the tip at the start and the end this drain\'s own tip (P103), however far apart', () => {
    const r = new Rig();
    r.drain(T0, {}, { tip: slot(10_000n) });
    same(r.drain(T0 + 1_000, { 'logs.late': 1 }, { tip: slot(99_000n) }), [gap('late-id', T0, T0 + 1_000, 1, { from: 9_850n, to: 99_150n })]);
  });
});

// ---------------------------------------------------------------- point (P104)

describe('point: a gap the reader or the flow book makes (s.20.1, P104)', () => {
  const [A, B] = [T0 + 10_000, T0 + 11_000];
  const point = (r: Rig, ...a: Parameters<GapLedger['point']>): GapEvent => checked(r.ledger.point(...a));

  it('any code of the table over its interval, the slots from the ring, the mint null; it opens and changes nothing', () => {
    const [r, twin] = [used(), used()];
    for (const [i, code] of CODES.entries()) {
      assert.deepEqual(point(r, code, i + 1, A, B), gap(code, A, B, i + 1));
    }
    assert.deepEqual(point(r, 'pool-unresolved', 4, A + 500, B), gap('pool-unresolved', A + 500, B, 4, { from: tipAt(A) - 150n }), 'a leg\'s own moment, between two drains');
    assert.deepEqual(point(r, 'note-broken', 1, B, B), gap('note-broken', B, B), 'one moment');
    assert.deepEqual(point(r, 'mint-evicted', 1, T0 - 900_000, B), gap('mint-evicted', T0 - 900_000, B, 1, { from: null }), 'from before the ring: unknown');
    assert.deepEqual(answers(r), answers(twin));
  });

  it('a stale note below the interval widens it down to its slot, an ahead note above it up to its slot (P each: not widened)', () => {
    const r = liveRig();
    const [lo, hi] = [tipAt(A) - 150n, tipAt(B) + 150n];
    for (const code of ['stale-note', 'ahead-note', 'note-broken', 'note-truncated', 'note-undecoded', 'over-limit', 'note-unreadable'] as const) {
      assert.deepEqual(point(r, code, 1, A, B, slot(lo - 1n)), gap(code, A, B, 1, { from: lo - 1n }), 'one below');
      assert.deepEqual(point(r, code, 1, A, B, slot(3n)), gap(code, A, B, 1, { from: 3n }), 'far below');
      assert.deepEqual(point(r, code, 1, A, B, slot(hi + 1n)), gap(code, A, B, 1, { to: hi + 1n }), 'one above');
      assert.deepEqual(point(r, code, 1, A, B, slot(hi + 9_999n)), gap(code, A, B, 1, { to: hi + 9_999n }), 'far above');
      for (const inside of [lo, lo + 1n, tipAt(A), hi - 1n, hi]) {
        assert.deepEqual(point(r, code, 1, A, B, slot(inside)), gap(code, A, B), 'inside: the padded interval, never narrower');
      }
    }
    assert.deepEqual(point(r, 'stale-note', 1, A, B, slot(0n)), gap('stale-note', A, B, 1, { from: 0n }), 'slot 0 is a slot');
  });

  it('R49: an unknown side stays unknown though the note\'s slot is known; the known side still holds the slot', () => {
    const r = new Rig();
    r.drain(T0, {}, { tip: slot(5_000n) });
    r.drain(T0 + 1_000, {}, { tip: null });
    r.drain(T0 + 2_000, {}, { tip: slot(6_000n) });
    const [a, b, c] = [T0, T0 + 1_000, T0 + 2_000];
    assert.deepEqual(point(r, 'ahead-note', 1, a, b, slot(9_000n)), gap('ahead-note', a, b, 1, { from: 4_850n, to: null }));
    assert.deepEqual(point(r, 'stale-note', 1, a, b, slot(100n)), gap('stale-note', a, b, 1, { from: 100n, to: null }));
    assert.deepEqual(point(r, 'stale-note', 1, b, c, slot(100n)), gap('stale-note', b, c, 1, { from: null, to: 6_150n }));
    assert.deepEqual(point(r, 'ahead-note', 1, b, c, slot(9_000n)), gap('ahead-note', b, c, 1, { from: null, to: 9_000n }));
    assert.deepEqual(point(r, 'ahead-note', 1, b, b, slot(9_000n)), gap('ahead-note', b, b, 1, { from: null, to: null }));
  });

  it('R49: a count that is no whole number from 1, times that are not finite or run backwards, a slot that is no slot: a TypeError, nothing changed', () => {
    for (const v of [...BAD.filter((x) => x !== undefined), 0]) {
      refused(used, (l) => l.point('note-broken', v as number, A, B), `count ${name(v)}`);
    }
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1', null]) {
      refused(used, (l) => l.point('note-broken', 1, v as number, B), `fromMono ${name(v)}`);
      refused(used, (l) => l.point('note-broken', 1, A, v as number), `toMono ${name(v)}`);
    }
    refused(used, (l) => l.point('note-broken', 1, B, B - 1), 'an end before its start');
    for (const v of [5, -1n, 1n << 63n, '5', Number.NaN]) {
      refused(used, (l) => l.point('note-broken', 1, A, B, v as Slot), `slot ${name(v)}`);
    }
  });
});

// ---------------------------------------------------------------- open()

describe('open(): the gaps open now, one per code at most (s.20.1)', () => {
  it('lists each while it is open, as it was handed out, and drops it at its close', () => {
    const r = liveRig(T0 + 30_000, 1);
    assert.deepEqual(r.open(), []);
    const made = r.drain(T0 + 31_000, closed(2));
    same(r.open(), made);
    const swapped = r.drain(T0 + 32_000, { ...up(3, 2), 'logs.live': 0 });
    const missing = of(swapped, 'logs-missing');
    assert.equal(missing.length, 1);
    same(r.open(), [...of(made, 'new-generation'), ...missing]);
    r.drain(T0 + 33_000, { 'logs.live': 1, 'logs.sheds': 1, 'logs.late': 5 });
    same(r.open(), of(made, 'new-generation'), 'a loss is closed when it is made: never listed');
    const list = r.ledger.open();
    r.note(2, { round: 2 });
    assert.deepEqual(r.open(), []);
    assert.equal(list.length, 1, 'a list handed out earlier does not change');
  });
});

// ---------------------------------------------------------------- the real stream client

describe('over the real stream client (chain/ws.ts): what it raises, and when', () => {
  it('a start, a malformed note, a drop, the return, a shed and the logs back: each loss is its gap and nothing else is', () => {
    const s = fakeStream(T0);
    const r = new Rig();
    let chain = TIP0;
    let n = 0;
    /** `ms` later, one drain as 3h makes it (notes first, then stats): the ledger's answers, the notes' last. */
    const tick = (ms = 0): readonly GapEvent[] => {
      s.advance(ms);
      chain = tipAt(s.now());
      const notes = s.client.drainLogs(500);
      const out = [...r.drain(s.now(), s.client.stats())];
      for (const note of notes) {
        const got = r.note(note.seq, note);
        assert.equal(got.keep, true, 'no note of the real client is dropped');
        out.push(...got.events);
      }
      return out;
    };
    const send = (): void => {
      n += 1;
      s.note(chain, n);
    };

    same(tick(), [gap('stream-down', T0, null)], 'idle, not started');
    s.client.start();
    same(tick(250), [gap('new-generation', T0, null)], 'connecting is generation 1; never live, so from the first drain');
    s.up();
    send();
    const live = T0 + 500;
    same(tick(250), [gap('stream-down', T0, live), gap('new-generation', T0, live)]);

    s.slot(chain);
    send();
    s.badNote();
    send();
    const lost = live + 250;
    same(tick(250), [gap('malformed', live, lost, 1), gap('seq-jump', live, lost, 1)], 'the malformed note took a number');

    for (let i = 0; i < 20; i += 1) {
      s.slot(chain);
      send();
      assert.deepEqual(tick(1_000), []);
    }
    const last = s.now();
    send(); // still queued when the socket closes
    s.close();
    assert.equal(s.client.stats().generation, 2, 'raised at the close itself');
    const down = last + 250;
    same(tick(250), [gap('stream-down', down, null), gap('new-generation', last - BACK, null, 1, { from: r.at(last - BACK) === null ? null : (r.at(last - BACK) ?? 0n) - 150n })], 'its queued note is read and closes nothing');
    assert.deepEqual(tick(750), []);
    assert.deepEqual([s.client.state(), s.client.stats().generation], ['connecting', 3], 'raised again at the new connection');
    s.up();
    same(tick(250), [gap('stream-down', down, down + 1_000)]);
    assert.deepEqual(r.open().map((e) => e.code), ['new-generation'], 'live and mapped, no note yet');
    s.slot(chain);
    send();
    const back = tick(250);
    assert.deepEqual(back.map((e) => [e.code, e.fromMono, e.toMono]), [['new-generation', last - BACK, down + 1_250]]);

    const before = s.now();
    s.share(true);
    s.slot(chain); // charged over the share: the logs are shed, this socket stays
    s.share(false);
    const shed = before + 250;
    same(tick(250), [gap('shed', before, shed), gap('logs-missing', shed, null)]);
    s.note(chain, 9_999); // the shed id's late note: never read, only counted
    same(tick(250), [gap('late-id', shed, shed + 250)]);
    while (s.client.stats().logs.shedding) {
      s.slot(chain);
      assert.deepEqual(tick(1_000), []);
    }
    s.logsAck();
    send();
    const again = s.now();
    same(tick(), [gap('logs-missing', shed, again), gap('new-round', before, again)]);
    assert.deepEqual(r.open(), []);

    s.binary(); // ends the socket: the message itself may have been a note
    const codes = tick(250).map((e) => e.code).sort();
    assert.deepEqual(codes, ['new-generation', 'oversize', 'stream-down']);
  });
});

// ---------------------------------------------------------------- main session (P119): a message no one can name

describe('P119: a message the client could not read at all may have been a note, so it is `malformed` too', () => {
  it('dropped.malformed beyond logs.malformed counts; what both hold counts once', () => {
    const r = new Rig();
    r.drain(T0, { 'logs.malformed': 1, 'dropped.malformed': 3 });
    same(r.drain(T0 + 1_000, { 'dropped.malformed': 5 }), [gap('malformed', T0, T0 + 1_000, 2)], 'unnamed ones alone');
    same(r.drain(T0 + 2_000, { 'logs.malformed': 2, 'dropped.malformed': 6 }), [gap('malformed', T0 + 1_000, T0 + 2_000, 1)], 'a malformed note is in both counters');
    same(r.drain(T0 + 3_000, { 'logs.malformed': 3, 'dropped.malformed': 9 }), [gap('malformed', T0 + 2_000, T0 + 3_000, 3)], 'one note and two unnamed');
    assert.deepEqual(r.drain(T0 + 4_000), []);
    same(of(r.drain(T0 + 5_000, { 'dropped.malformed': 8 }), 'malformed'), [gap('malformed', T0 + 4_000, T0 + 5_000, 2)], 'going back is a delta of 1 and 1 more (R41)');
  });

  it('a note cut off on the wire, through the real client: one malformed gap, though no number was taken', () => {
    const s = fakeStream(T0);
    const r = new Rig();
    s.client.start();
    s.up();
    s.note(TIP0, 1);
    r.drain(s.now(), s.client.stats());
    assert.deepEqual(s.client.drainLogs(500).map((n) => r.note(n.seq, n)), [{ keep: true, events: [] }]);
    s.advance(250);
    s.raw('{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":38');
    s.note(TIP0, 2);
    assert.equal(s.client.stats().logs.malformed, 0, 'the client could not say what it was');
    same(r.drain(s.now(), s.client.stats()), [gap('malformed', T0, T0 + 250, 1)]);
    assert.deepEqual(s.client.drainLogs(500).map((n) => r.note(n.seq, n)), [{ keep: true, events: [] }], 'the next note is no jump: only the counter shows the loss');
  });
});

// ---------------------------------------------------------------- 3g-4b (P120, P121): dropped notes, a tip that goes down

describe('P120 and P121: what a drain\'s notes name, and a tip that goes down', () => {
  const [A, B, C] = [T0, T0 + 1_000, T0 + 2_000];
  type Named = { readonly tip: bigint | null; readonly named?: bigint | null };
  /** A drain at `m` with this tip and `named` (left out of the view when not given). */
  function drain(r: Rig, m: number, v: Named, over: StatsOver = {}): readonly GapEvent[] {
    r.m = m;
    r.stats = stats(over, r.stats);
    const view: DrainView = { monoMs: m, stats: r.stats, asked: 1, watermark: v.tip as Slot | null, ...(v.named === undefined ? {} : { named: v.named as Slot | null }) };
    return checkedList(r.ledger.observe(view));
  }
  /** Three drains at A, B and C, each of the last two with one late id: the gaps [A, B] and [B, C]. */
  function two(a: Named, b: Named, c: Named): readonly GapEvent[] {
    const r = new Rig();
    assert.deepEqual(drain(r, A, a), []);
    return [...drain(r, B, b, { 'logs.late': 1 }), ...drain(r, C, c, { 'logs.late': 2 })];
  }
  const slots = (list: readonly GapEvent[]): unknown => list.map((e) => [e.fromSlot, e.toSlot]);

  it('P120: the gap that ends at the drain reaches 150 above what a note of it names (P: the tip alone); the next gap starts from the tip alone (P: raised), and ends at its own drain\'s', () => {
    assert.deepEqual(slots(two({ tip: 10_000n }, { tip: 10_010n, named: 90_000n }, { tip: 10_020n })), [[9_850n, 90_150n], [9_860n, 10_170n]]);
    assert.deepEqual(slots(two({ tip: 10_000n, named: 90_000n }, { tip: 10_010n }, { tip: 10_020n })), [[9_850n, 10_160n], [9_860n, 10_170n]], 'named at its start only: nothing of it');
  });

  it('a `named` at or below the tip, null or left out is the tip alone', () => {
    for (const named of [10_010n, 10_009n, 0n, null, undefined]) {
      const b: Named = named === undefined ? { tip: 10_010n } : { tip: 10_010n, named };
      assert.deepEqual(slots(two({ tip: 10_000n }, b, { tip: 10_020n })), [[9_850n, 10_160n], [9_860n, 10_170n]], `named ${String(named)}`);
    }
  });

  it('watermarkAt answers the tip, never what was named', () => {
    const r = new Rig();
    drain(r, A, { tip: 10_000n, named: 90_000n });
    drain(r, B, { tip: null, named: 90_000n });
    assert.deepEqual([r.at(A), r.at(A + 500), r.at(B)], [10_000n, 10_000n, null]);
  });

  it('while the tip is unknown the end is unknown too, whatever is named; an unknown start stays unknown beside a named end', () => {
    assert.deepEqual(slots(two({ tip: 10_000n }, { tip: null, named: 90_000n }, { tip: 10_020n, named: 80_000n })), [[9_850n, null], [null, 80_150n]]);
  });

  it('every maker of a gap reads it: a counter, a note\'s jump and new round, the close of stream-down and of new-generation, and point', () => {
    const r = liveRig(T0 + 80_000, 1);
    const L = r.m;
    const from = (m: number): bigint => (r.at(m) ?? 0n) - 150n;
    const n1 = { tip: tipAt(L + 1_000), named: 390_000_000n };
    same(drain(r, L + 1_000, n1, { 'logs.sheds': 1 }), [gap('shed', L, L + 1_000, 1, { to: 390_000_150n })]);
    same(r.note(4, { round: 2 }).events, [gap('seq-jump', L, L + 1_000, 2, { to: 390_000_150n }), gap('new-round', L, L + 1_000, 1, { to: 390_000_150n })]);
    assert.deepEqual(checked(r.ledger.point('ahead-note', 1, L, L + 1_000, slot(389_000_000n))), gap('ahead-note', L, L + 1_000, 1, { to: 390_000_150n }));
    const down = drain(r, L + 2_000, { tip: tipAt(L + 2_000), named: 391_000_000n }, closed(2));
    same(down, [gap('stream-down', L + 2_000, null), gap('new-generation', L + 1_000 - BACK, null)], 'an open gap has no end, and its start is the tip\'s');
    same(drain(r, L + 3_000, { tip: tipAt(L + 3_000), named: 392_000_000n }, up(3, 3)), [gap('stream-down', L + 2_000, L + 3_000, 1, { from: from(L + 2_000), to: 392_000_150n })]);
    same(r.note(5, { round: 3 }).events, [gap('new-generation', L + 1_000 - BACK, L + 3_000, 1, { to: 392_000_150n })]);
  });

  it('R133: a gap that ends between two drains takes the tip and what was named at the last one', () => {
    const r = new Rig();
    drain(r, A, { tip: 10_000n });
    drain(r, B, { tip: 10_010n, named: 90_000n });
    const e = checked(r.ledger.point('pool-unresolved', 1, A, B + 500));
    assert.deepEqual([e.fromSlot, e.toSlot], [9_850n, 90_150n]);
    drain(r, C, { tip: 10_020n });
    const f = checked(r.ledger.point('pool-unresolved', 1, B, C + 500));
    assert.deepEqual([f.fromSlot, f.toSlot], [9_860n, 10_170n], 'the next drain\'s end is its own');
  });

  it('P121: over a tip that went down a gap holds both ends, never one that runs backwards (P: each end from its own drain)', () => {
    const cases: readonly (readonly [string, Named, Named, readonly [bigint, bigint]])[] = [
      ['300 slots down: the two pads just meet', { tip: 10_000n }, { tip: 9_700n }, [9_550n, 10_150n]],
      ['far down', { tip: 10_000n }, { tip: 2_000n }, [1_850n, 10_150n]],
      ['one slot down', { tip: 10_000n }, { tip: 9_999n }, [9_849n, 10_150n]],
      ['down to the floor', { tip: 10_000n }, { tip: 149n }, [0n, 10_150n]],
      ['down, with a note naming more than the start', { tip: 10_000n }, { tip: 9_000n, named: 11_000n }, [8_850n, 11_150n]],
      ['down, with a note naming something between', { tip: 10_000n }, { tip: 9_000n, named: 9_500n }, [8_850n, 10_150n]],
      ['the same tip', { tip: 10_000n }, { tip: 10_000n }, [9_850n, 10_150n]],
    ];
    for (const [label, a, b, want] of cases) {
      const [e, next] = two(a, b, { tip: 20_000n });
      assert.deepEqual([e?.fromSlot, e?.toSlot], want, label);
      assert.deepEqual([next?.fromSlot, next?.toSlot], [(b.tip ?? 0n) > 150n ? (b.tip ?? 0n) - 150n : 0n, 20_150n], `${label}: the next gap starts at the lower tip`);
    }
  });

  it('P121: a gap that was open while the tip went down holds the lower end too; a note\'s own slot still widens the interval (P104)', () => {
    const r = new Rig();
    drain(r, A, { tip: 10_000n }, { state: 'backoff', 'logs.live': 0 });
    same(r.open(), [gap('stream-down', A, null, 1, { from: 9_850n })]);
    same(drain(r, B, { tip: 9_000n }, { state: 'live', 'logs.live': 1 }), [gap('stream-down', A, B, 1, { from: 8_850n, to: 10_150n })]);
    const point = (s?: bigint): unknown => {
      const e = checked(s === undefined ? r.ledger.point('stale-note', 1, A, B) : r.ledger.point('stale-note', 1, A, B, slot(s)));
      return [e.fromSlot, e.toSlot];
    };
    assert.deepEqual([point(), point(8_849n), point(10_151n), point(9_500n)], [[8_850n, 10_150n], [8_849n, 10_150n], [8_850n, 10_151n], [8_850n, 10_150n]]);
  });

  it('the highest slot there is, as the tip or named, throws nothing: the end holds it', () => {
    const top = (1n << 63n) - 1n;
    for (const v of [{ tip: 10_010n, named: top }, { tip: top }, { tip: top, named: top }]) {
      const [e] = two({ tip: 10_000n }, v, { tip: 10_020n });
      assert.ok(e !== undefined && e.toSlot !== null && e.toSlot >= top);
    }
  });

  it('a `named` that is no slot is a TypeError and changes nothing (P107)', () => {
    for (const v of [5, -1n, 1n << 63n, '5', Number.NaN, {}, true]) {
      refused(used, (l, r) => l.observe({ ...changed(r), named: v as Slot }), `named ${name(v)}`);
    }
  });
});

// Added by the main session after the first planted-bug run on the real code (a mutant that forgot the time lived on).
describe('R48, over two drops: the last live drain is remembered after a new connection', () => {
  it('a second new connection with no live drain between still opens 50 s before the last live one (P: from the first drain)', () => {
    const r = liveRig(T0 + 80_000); // live up to L
    const L = r.m;
    same(r.note(1, { generation: 2 }).events.filter((e) => e.toMono !== null), [gap('new-generation', L - BACK, L)], 'the first drop, seen at a note and closed by it');
    same(r.drain(L + 1_000, connecting(2)), [gap('stream-down', L + 1_000, null)]);
    same(r.drain(L + 2_000, connecting(3)), [gap('new-generation', L - BACK, null)]);
  });
});
