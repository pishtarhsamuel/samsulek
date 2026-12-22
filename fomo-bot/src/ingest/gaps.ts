// The gap ledger and the slot ring (PHASE3_DESIGN s.20.3; C27, P82, P103 to P105): every way a note of the stream can be
// lost, as an interval of the injected monotonic clock and of slots. Pure; no runtime import. Only ingest/notes.ts makes
// a ledger; fomo/flow.ts judges each window against the gaps (s.20.9).
//
// - A loss seen as a counter's delta or at a note happened between two drains: it covers (previous drain, this drain].
//   A counter that goes back (a new StreamClient, a bug) is one `malformed`; a number that is not a whole number from 0
//   is a TypeError before anything changes (the tick fails, s.20.2). At most one event per code and drain.
// - A state that lasts (the stream down, logs missing) is an open gap (`toMono` null) from the first drain that shows it
//   to the first that does not.
// - A new connection opens `new-generation` 15 s before the last drain that saw the old one live (the notes of the last
//   seconds before a close never arrive, VERIFIED_FACTS s.19) and closes it at the drain of its first note.
// - Slots: each drain records its tip, the newest slot the reader knows of (P103: null while neither the feed nor a note
//   names one). A gap's slots are the tips at its two ends, 150 wider on each side (the slot judgement's own bound), and
//   hold the lost note's own slot when it is known (P104). A gap's end reaches above every slot the drain's notes named,
//   the dropped ones' too, but a dropped note never lifts the start of the next gap (P120); a tip that went down leaves
//   both ends inside (P121). An unknown end is null: such a gap is never excused.
import type { StreamStats } from '../chain/ws.ts';
import type { Address, Slot } from '../core/solana.ts';

export type GapCode =
  | 'seq-jump'
  | 'new-round'
  | 'new-generation'
  | 'shed'
  | 'malformed'
  | 'late-id'
  | 'queue-dropped'
  | 'oversize'
  | 'logs-missing'
  | 'stream-down'
  | 'note-unreadable'
  | 'stale-note'
  | 'ahead-note'
  | 'note-broken'
  | 'note-truncated'
  | 'note-undecoded'
  | 'over-limit'
  | 'dedupe-overflow'
  | 'pool-unresolved'
  | 'mint-evicted';

/** Losses an audit cannot see (a double count, a leg without its mint, a mint's history gone): never excused (s.20.9). */
export const HARD_GAPS: readonly GapCode[] = Object.freeze(['dedupe-overflow', 'pool-unresolved', 'mint-evicted'] as const);

export const GAP_RULES = Object.freeze({
  /** Before the last drain that saw the old connection live (three times the loss seen before a close). */
  preCloseMs: 15_000,
  ringMs: 1_200_000,
  ringMax: 6_000,
  padSlots: 150,
});

export interface GapEvent {
  readonly code: GapCode;
  readonly fromMono: number;
  /** null: still open. */
  readonly toMono: number | null;
  readonly count: number;
  /** null: unknown (never excused). */
  readonly fromSlot: Slot | null;
  readonly toSlot: Slot | null;
  /** mint-evicted only; in memory only (D13). */
  readonly mint: Address | null;
}

export interface SlotRing {
  /** The tip of the last drain at or before monoMs; null before the first, past 20 minutes, or when it was unknown. */
  watermarkAt(monoMs: number): Slot | null;
}

export interface DrainView {
  readonly monoMs: number;
  readonly stats: StreamStats;
  /** The logs subscriptions asked for. */
  readonly asked: number;
  /** The drain's tip (P103, P120): the newest of the feed's slot, the highest accepted slot and this drain's good notes. */
  readonly watermark: Slot | null;
  /** The highest slot any note of the drain names, a dropped one's too (P120): the feed may trail the chain. */
  readonly named?: Slot | null;
}

export interface NoteSeq {
  readonly seq: number;
  readonly round: number;
  readonly generation: number;
}

export interface GapLedger {
  /** One drain: its gaps opened, closed or counted. A TypeError (a bad number, a clock gone back) changes nothing. */
  observe(d: DrainView): readonly GapEvent[];
  /** One note, after its drain was observed; `keep` false: its number is not above the last one's, drop it. */
  note(n: NoteSeq, monoMs: number): { readonly keep: boolean; readonly events: readonly GapEvent[] };
  /** A closed gap with its slots from the ring, widened to hold `slot` (the lost note's own) when given. */
  point(code: GapCode, count: number, fromMono: number, toMono: number, slot?: Slot): GapEvent;
  open(): readonly GapEvent[];
  ring(): SlotRing;
}

const PAD = BigInt(GAP_RULES.padSlots);

function whole(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new TypeError(`${what} is a whole number from 0`);
  }
  return v;
}

function finite(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError('a monotonic time is a finite number');
  }
  return v;
}

const isSlot = (v: unknown): v is Slot => typeof v === 'bigint' && v >= 0n && v < 1n << 63n;

/** The counters a loss shows in, each with its code. */
const CODE_OF = Object.freeze({
  shed: 'shed',
  malformed: 'malformed',
  nameless: 'malformed',
  late: 'late-id',
  full: 'queue-dropped',
  oversize: 'oversize',
  binary: 'oversize', // either could have been a note
} as const satisfies Record<string, GapCode>);
type Counters = Readonly<Record<keyof typeof CODE_OF, number>>;

/** Every number of the stats is checked, those no gap reads too: a bad one means the client is not what it should be. */
function countersOf({ reconnects, lastSlotAtMs, overShare, shareRecycles, dropped, logs }: StreamStats): Counters {
  if (lastSlotAtMs !== null) {
    finite(lastSlotAtMs); // a time, with fractions
  }
  whole(reconnects, 'reconnects');
  whole(overShare, 'overShare');
  whole(shareRecycles, 'shareRecycles');
  whole(dropped.unknownSub, 'dropped.unknownSub');
  whole(logs.queued, 'logs.queued');
  whole(logs.refused, 'logs.refused');
  whole(logs.rounds, 'logs.rounds');
  const malformed = whole(logs.malformed, 'logs.malformed');
  return {
    shed: whole(logs.sheds, 'logs.sheds'),
    malformed,
    // dropped.malformed holds logs.malformed too; the rest named no kind (not JSON, say), so any could have been a note
    nameless: Math.max(0, whole(dropped.malformed, 'dropped.malformed') - malformed),
    late: whole(logs.late, 'logs.late'),
    full: whole(logs.dropped, 'logs.dropped'),
    oversize: whole(dropped.oversize, 'dropped.oversize'),
    binary: whole(dropped.binary, 'dropped.binary'),
  };
}

/** A drain in the ring. */
interface Mark {
  readonly monoMs: number;
  readonly tip: Slot | null;
  /** The tip, or a higher slot a note of the drain names; null with the tip. */
  readonly top: Slot | null;
}

function createMarks(): { add(m: Mark): void; at(monoMs: number): Mark | null } {
  const marks: Mark[] = [];
  /** The oldest one kept. Those before it leave the list 256 at a time: moving all of it at every tick was most of a tick's work. */
  let first = 0;
  return {
    add: (m) => {
      marks.push(m);
      first = Math.max(first, marks.length - GAP_RULES.ringMax);
      while (m.monoMs - (marks[first]?.monoMs ?? m.monoMs) > GAP_RULES.ringMs) {
        first += 1;
      }
      if (first >= 256) {
        marks.splice(0, first);
        first = 0;
      }
    },
    at: (monoMs) => {
      const newest = marks.at(-1);
      if (newest === undefined || typeof monoMs !== 'number' || !Number.isFinite(monoMs) || newest.monoMs - monoMs > GAP_RULES.ringMs) {
        return null;
      }
      let lo = first; // where the drains after monoMs begin, by halves
      let hi = marks.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((marks[mid]?.monoMs ?? 0) <= monoMs) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      return lo > first ? (marks[lo - 1] ?? null) : null;
    },
  };
}

const below = (tip: Slot): Slot => (tip > PAD ? tip - PAD : 0n) as Slot;

/** A closed gap's slots, from the tip at its start and the drain at its end (P120, P121). */
function slotsBetween(start: Slot | null, end: Mark | null): { readonly fromSlot: Slot | null; readonly toSlot: Slot | null } {
  const tip = end?.tip ?? null;
  const top = end?.top ?? null;
  const back = start !== null && tip !== null && tip < start; // the tip went down: both ends stay inside
  return {
    fromSlot: start === null ? null : below(back ? tip : start),
    toSlot: top === null ? null : (((back && start > top ? start : top) + PAD) as Slot),
  };
}

export function createGapLedger(): GapLedger {
  const marks = createMarks();
  const view: SlotRing = Object.freeze({ watermarkAt: (monoMs: number) => marks.at(monoMs)?.tip ?? null });
  /** The open gaps, each with the tip at its start. */
  const open = new Map<GapCode, { readonly gap: GapEvent; readonly start: Slot | null }>();
  let counters: Counters | null = null;
  /** The first drain, the last one, and the one before it: a loss seen now lies in (before, now]. */
  let firstMono = 0;
  let nowMono = 0;
  let before = 0;
  let generation = 0;
  /** The last drain that saw the stream live, on any connection; null when none has. */
  let lastLive: number | null = null;
  /** While `new-generation` is open: the generation whose first note closes it. */
  let wanted = 0;
  let last: (NoteSeq & { readonly monoMs: number }) | null = null;

  const point: GapLedger['point'] = (code, count, fromMono, toMono, slot) => {
    if (whole(count, 'a count') < 1 || finite(fromMono) > finite(toMono) || (slot !== undefined && !isSlot(slot))) {
      throw new TypeError('a gap counts from 1, runs forward and holds a slot or none');
    }
    const { fromSlot, toSlot } = slotsBetween(view.watermarkAt(fromMono), marks.at(toMono));
    return Object.freeze({
      code,
      fromMono,
      toMono,
      count,
      fromSlot: slot !== undefined && fromSlot !== null && slot < fromSlot ? slot : fromSlot,
      toSlot: slot !== undefined && toSlot !== null && slot > toSlot ? slot : toSlot,
      mint: null,
    });
  };
  const begin = (code: GapCode, fromMono: number, events: GapEvent[]): void => {
    const start = view.watermarkAt(fromMono);
    const gap: GapEvent = Object.freeze({ code, fromMono, toMono: null, count: 1, fromSlot: start === null ? null : below(start), toSlot: null, mint: null });
    open.set(code, { gap, start });
    events.push(gap);
  };
  const end = (code: GapCode, monoMs: number, events: GapEvent[]): void => {
    const it = open.get(code);
    if (it !== undefined) {
      open.delete(code);
      events.push(Object.freeze({ ...it.gap, toMono: monoMs, ...slotsBetween(it.start, marks.at(monoMs)) }));
    }
  };
  const lasting = (code: GapCode, on: boolean, monoMs: number, events: GapEvent[]): void => {
    if (!on) {
      end(code, monoMs, events);
    } else if (!open.has(code)) {
      begin(code, monoMs, events);
    }
  };
  /** A new connection: open from 15 s before the old one was last seen live, until a note of `to` or later. */
  const reconnected = (to: number, events: GapEvent[]): void => {
    if (!open.has('new-generation')) {
      begin('new-generation', lastLive === null ? firstMono : lastLive - GAP_RULES.preCloseMs, events);
    }
    wanted = to;
    generation = to;
  };

  const observe = (d: DrainView): readonly GapEvent[] => {
    const { stats, watermark, named = null } = d;
    const monoMs = finite(d.monoMs);
    if (counters !== null && monoMs < nowMono) {
      throw new TypeError('the monotonic clock went back');
    }
    const asked = whole(d.asked, 'asked');
    const live = whole(stats.logs.live, 'logs.live');
    const isLive = stats.state === 'live';
    const gen = whole(stats.generation, 'generation');
    const now = countersOf(stats);
    if ((watermark !== null && !isSlot(watermark)) || (named !== null && !isSlot(named))) {
      throw new TypeError('a tip is a slot or null');
    }
    // every value is read and good: from here nothing throws
    const was = counters;
    counters = now;
    before = was === null ? monoMs : nowMono;
    nowMono = monoMs;
    marks.add({ monoMs, tip: watermark, top: watermark !== null && named !== null && named > watermark ? named : watermark });
    const events: GapEvent[] = [];
    if (was === null) {
      firstMono = monoMs;
      generation = gen;
    } else {
      const lost = new Map<GapCode, number>();
      const add = (code: GapCode, n: number): void => {
        lost.set(code, (lost.get(code) ?? 0) + n);
      };
      for (const k of Object.keys(CODE_OF) as (keyof Counters)[]) {
        const delta = now[k] - was[k];
        if (delta !== 0) {
          add(CODE_OF[k], Math.max(1, delta));
        }
        if (delta < 0) {
          add('malformed', 1); // a count that went back: another client, or a bug
        }
      }
      if (gen < generation) {
        add('malformed', 1);
        last = null; // another client: its numbers start again
      }
      if (gen !== generation) {
        reconnected(gen, events);
      }
      for (const [code, n] of lost) {
        events.push(point(code, n, before, monoMs));
      }
    }
    if (isLive) {
      lastLive = monoMs;
    }
    lasting('stream-down', !isLive, monoMs, events);
    lasting('logs-missing', isLive && live < asked, monoMs, events);
    return Object.freeze(events);
  };

  const note = (n: NoteSeq, monoMs: number): { readonly keep: boolean; readonly events: readonly GapEvent[] } => {
    const seq = whole(n.seq, 'seq');
    const round = whole(n.round, 'round');
    const gen = whole(n.generation, 'generation');
    if (counters === null || finite(monoMs) < nowMono) {
      throw new TypeError('a note comes after its drain');
    }
    const events: GapEvent[] = [];
    const lastSeq = last?.seq ?? 0; // a client counts its notes from 1
    if (seq <= lastSeq) {
      events.push(point('seq-jump', 1, before, monoMs));
      return Object.freeze({ keep: false, events: Object.freeze(events) });
    }
    if (seq > lastSeq + 1) {
      events.push(point('seq-jump', seq - lastSeq - 1, before, monoMs));
    }
    if (gen > generation) {
      reconnected(gen, events); // seen at a note before the stats showed it
    }
    if (open.has('new-generation') && gen >= wanted) {
      end('new-generation', monoMs, events);
    }
    if (last !== null && gen === last.generation && round > last.round) {
      events.push(point('new-round', 1, last.monoMs, monoMs));
    }
    last = { seq, round, generation: gen, monoMs };
    return Object.freeze({ keep: true, events: Object.freeze(events) });
  };

  return Object.freeze({
    observe,
    note,
    point,
    open: () => Object.freeze([...open.values()].map((o) => o.gap)),
    ring: () => view,
  });
}
