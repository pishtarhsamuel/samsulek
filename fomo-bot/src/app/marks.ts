// The marks of the open positions (docs/PHASE3_DESIGN.md s.24.8 and s.24.22; step 3k-4): what a position would bring if all
// of it were sold now, from one pool read, and what the last minute of reads says. markOf turns one read into a mark or a
// reason; the book keeps the last mark and the pool's SOL of the last minute per position, in memory only (a restart begins
// without any). Nothing here reads the chain, writes, alerts or sends: the exit loop does (3k-5).
// - A mark is exactOut's quote for the tokens held after the read, with our own overlay, less one exit attempt at the hard
//   fees; exactOut is already after the venue fee (P210, P211).
// - It is as old as its slot, on both clocks: never as young as its receipt (P213). A value counts for 60 s (P212).
// - The SOL of every judged read counts, with or without a quote: pulled liquidity often leaves none (P214). A drop that was
//   seen is kept until the SOL is back, the pool is another one, or a gap (P215, P216). A finished curve's SOL never counts.
// - Marks that are old stay in marks(): portfolio/equity.ts alone judges their age for the equity and the stops.
import { HARD_CAPS } from '../config/caps.ts';
import type { MonoClock } from '../core/clock.ts';
import { isTimestamp } from '../core/time.ts';
import { lamports } from '../core/units.ts';
import { PAPER_RULES, checkedRead, exactOut, type ReadTarget } from '../execution/paper-model.ts';
import { liquidityDropped } from '../exits/universal.ts';
import type { Mark } from '../portfolio/equity.ts';
import type { SlotSource } from '../risk/approval.ts';
import type { StoredPosition } from '../storage/repo-book.ts';
import type { MarkReader } from './approve-tx.ts';
import { EXIT_ATTEMPT } from './caps.ts';
import type { OverlaySource } from './exit-step.ts';
import type { PoolReadCode, PoolReadWhy } from './pool-reader.ts';
import type { Clock } from './slots.ts';

export type NoMark =
  | PoolReadCode
  | 'unjudged'
  | 'wrong-read'
  | 'bad-read'
  | 'slot-unknown'
  | 'ahead'
  | 'no-time'
  | 'position-error'
  | 'position-moved'
  | 'cannot-sell'
  | 'overlay-error'
  | 'no-quote';

/** The reader's reasons (a Record of its type, as all of them below: one missing here does not compile). */
const READER_CODES: Readonly<Record<PoolReadCode, true>> = {
  'venue-unsupported': true,
  missing: true,
  newer: true,
  malformed: true,
  'quote-not-sol': true,
  'fee-unexpected': true,
  'not-canonical': true,
  'wrong-mint': true,
  'curve-complete': true,
  'venue-disabled': true,
  'read-failed': true,
  timeout: true,
  'below-min': true,
  'slot-back': true,
  'no-context': true,
  'bad-input': true,
  error: true,
};
const CODE_SET: Readonly<Record<NoMark, true>> = {
  ...READER_CODES,
  unjudged: true,
  'wrong-read': true,
  'bad-read': true,
  'slot-unknown': true,
  ahead: true,
  'no-time': true,
  'position-error': true,
  'position-moved': true,
  'cannot-sell': true,
  'overlay-error': true,
  'no-quote': true,
};
export const NO_MARK_CODES: readonly NoMark[] = Object.freeze(Object.keys(CODE_SET) as NoMark[]);
const isReaderCode = (v: unknown): v is PoolReadCode => typeof v === 'string' && Object.hasOwn(READER_CODES, v);

/** The pool's own SOL, as the chain has it (without our overlay), and when it was so. */
export interface ReserveSeen {
  readonly pool: string;
  readonly quoteReserve: bigint;
  readonly seenMono: number;
}

/** `mono`: when the read was judged; null when that clock was not asked yet or gave nothing. */
export type MarkResult =
  | { readonly kind: 'mark'; readonly mark: Mark; readonly reserve: ReserveSeen; readonly mono: number }
  | { readonly kind: 'none'; readonly code: NoMark; readonly reserve: ReserveSeen | null; readonly mono: number | null };

export interface MarkSource {
  readonly slots: SlotSource;
  readonly clock: Clock;
  readonly mono: MonoClock;
  readonly position: (id: string) => Pick<StoredPosition, 'status' | 'tokenUnits'>;
  readonly overlays: OverlaySource;
}

export interface MarkWant {
  readonly positionId: string;
  readonly target: ReadTarget;
  /** false: the held probe said that it cannot be sold. */
  readonly sells: boolean;
}

/** What an outside call gives, or null for a throw. */
function given<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null; // the caller has a reason of its own for "nothing"
  }
}

const none = (code: NoMark, reserve: ReserveSeen | null = null, mono: number | null = null): MarkResult => Object.freeze({ kind: 'none', code, reserve, mono });

/** The answer's parts, each read once: a code, or a read with its `judged`. */
function answerOf(r: unknown): { readonly code: NoMark } | { readonly read: unknown; readonly judged: unknown } {
  if (typeof r !== 'object' || r === null) {
    return { code: 'error' };
  }
  const { code, read, judged } = r as Readonly<Record<string, unknown>>;
  return 'code' in r ? { code: isReaderCode(code) ? code : 'error' } : { read, judged };
}

/** One read as a mark, or why not. Called once, in the same turn the read came back; never throws. */
export function markOf(s: MarkSource, w: MarkWant, r: PoolReadWhy): MarkResult {
  const answer = given(() => answerOf(r)) ?? { code: 'error' as const };
  if ('code' in answer) {
    return none(answer.code);
  }
  if (answer.judged !== true) {
    return none('unjudged'); // C2, C81: a read the slot feed could not judge
  }
  const read = checkedRead(answer.read, w.target);
  if (typeof read === 'string') {
    return none(read);
  }
  if (read.curve?.complete === true) {
    return none('curve-complete'); // its SOL leaves for the new pool: that is a move, not pulled liquidity
  }
  const slot = given(() => s.slots.currentSlot()) as unknown;
  if (typeof slot !== 'bigint') {
    return none('slot-unknown');
  }
  if (slot < read.contextSlot) {
    return none('ahead');
  }
  const now = given(() => s.clock.now()) as unknown;
  const monoNow = given(() => s.mono.nowMs()) as unknown;
  const mono = typeof monoNow === 'number' && Number.isFinite(monoNow) ? monoNow : null;
  if (!isTimestamp(now) || mono === null) {
    return none('no-time', null, mono);
  }
  const age = Number((slot - read.contextSlot) * BigInt(PAPER_RULES.slotMs));
  const reserve: ReserveSeen = Object.freeze({ pool: read.pool, quoteReserve: read.quoteReserve, seenMono: mono - age });

  const held = given(() => {
    const { status, tokenUnits } = s.position(w.positionId);
    return { status, tokenUnits };
  });
  if (held === null) {
    return none('position-error', reserve, mono);
  }
  if (held.status !== 'open' || typeof held.tokenUnits !== 'bigint' || held.tokenUnits <= 0n) {
    return none('position-moved', reserve, mono);
  }
  if (w.sells !== true) {
    return none('cannot-sell', reserve, mono);
  }
  const out = given(() => exactOut('sell', held.tokenUnits, read, s.overlays.overlayOf(w.positionId, read.pool)));
  if (out === null) {
    return none('overlay-error', reserve, mono);
  }
  if (typeof out === 'string') {
    return none('no-quote', reserve, mono); // 'bad-reserves': a finished curve never gets here
  }
  const value = lamports(out > EXIT_ATTEMPT ? out - EXIT_ATTEMPT : 0n); // 0 is known, not unknown: the hard stop fires on it
  const mark: Mark = Object.freeze({ value, tokenUnits: held.tokenUnits, at: Math.max(0, now - age) });
  return Object.freeze({ kind: 'mark', mark, reserve, mono });
}

// ---------------------------------------------------------------- the book

/** The "1 min" of ARCHITECTURE s.12. */
export const MARK_RULES = Object.freeze({ windowMs: 60_000 });

export interface MarkFacts {
  readonly value: bigint | null;
  /** The mark's `at` while its value counts, else null: the loop's `inputsAsOf` (C46). */
  readonly markAt: number | null;
  readonly unmarkedMs: number;
  readonly reserveNow: bigint | null;
  readonly reserveHigh60s: bigint | null;
  /** Why the last try gave no mark; null after a mark, and before any try. */
  readonly lastNone: NoMark | null;
}

export interface MarkBook extends MarkReader {
  took(positionId: string, r: MarkResult): void;
  /** `since`: the monotonic time the loop first saw the position, or the end of the last graced gap (P196). */
  facts(positionId: string, at: { readonly tokenUnits: bigint; readonly now: number | null; readonly mono: number; readonly since: number }): MarkFacts;
  /** After a gap in our own time: every high is forgotten, and with a graced one every mark too (P219). */
  gap(marksToo: boolean): void;
  /** Forgets every other position. */
  keep(positionIds: ReadonlySet<string>): void;
  counts(): { readonly marks: number; readonly none: Readonly<Record<NoMark, number>> };
}

interface Entry {
  last: { readonly mark: Mark; readonly seenMono: number } | null;
  lastNone: NoMark | null;
  /** The samples of one pool, in the order they were taken. */
  pool: string | null;
  samples: ReserveSeen[];
  /** The high that showed a drop, until the SOL is back (P215). */
  kept: bigint | null;
}

const highOf = (samples: readonly ReserveSeen[], kept: bigint | null): bigint | null =>
  samples.reduce<bigint | null>((most, x) => (most === null || x.quoteReserve > most ? x.quoteReserve : most), kept);

export function createMarkBook(): MarkBook {
  const entries = new Map<string, Entry>();
  const misses = Object.fromEntries(NO_MARK_CODES.map((c) => [c, 0])) as Record<NoMark, number>;
  let marked = 0;

  const forgetHigh = (e: Entry): void => {
    e.pool = null;
    e.samples = [];
    e.kept = null;
  };
  const sample = (e: Entry, r: ReserveSeen, mono: number): void => {
    if (e.pool !== r.pool) {
      forgetHigh(e);
      e.pool = r.pool;
    }
    e.samples = [...e.samples.filter((x) => x.seenMono >= mono - MARK_RULES.windowMs), r];
    const high = highOf(e.samples, e.kept);
    e.kept = liquidityDropped(r.quoteReserve, high) ? high : null;
  };

  return Object.freeze({
    took: (positionId: string, r: MarkResult): void => {
      const e = entries.get(positionId) ?? { last: null, lastNone: null, pool: null, samples: [], kept: null };
      entries.set(positionId, e);
      if (r.reserve !== null) {
        sample(e, r.reserve, r.mono ?? r.reserve.seenMono);
      }
      if (r.kind === 'mark') {
        e.last = { mark: r.mark, seenMono: r.reserve.seenMono };
        e.lastNone = null;
        marked += 1;
      } else {
        e.lastNone = r.code;
        misses[r.code] += 1;
      }
    },
    facts: (positionId: string, { tokenUnits, now, mono, since }: Parameters<MarkBook['facts']>[1]): MarkFacts => {
      const e = entries.get(positionId);
      const lastNone = e?.lastNone ?? null;
      if (!Number.isFinite(mono) || !Number.isFinite(since)) {
        return Object.freeze({ value: null, markAt: null, unmarkedMs: Number.POSITIVE_INFINITY, reserveNow: null, reserveHigh60s: null, lastNone });
      }
      const last = e?.last ?? null;
      const most = HARD_CAPS.markProtectiveMs;
      const counts =
        last !== null && last.mark.tokenUnits === tokenUnits && isTimestamp(now) && last.mark.at <= now && now - last.mark.at <= most && mono - last.seenMono <= most;
      const inWindow = (x: ReserveSeen): boolean => x.seenMono >= mono - MARK_RULES.windowMs;
      const newest = e?.samples.at(-1);
      const seen = e !== undefined && newest !== undefined && inWindow(newest);
      return Object.freeze({
        value: counts ? last.mark.value : null,
        markAt: counts ? last.mark.at : null,
        unmarkedMs: Math.max(0, mono - Math.max(since, last?.seenMono ?? since)),
        reserveNow: seen ? newest.quoteReserve : null,
        reserveHigh60s: seen ? highOf(e.samples.filter(inWindow), e.kept) : null,
        lastNone,
      });
    },
    gap: (marksToo: boolean): void => {
      for (const e of entries.values()) {
        forgetHigh(e);
        e.last = marksToo ? null : e.last;
      }
    },
    keep: (positionIds: ReadonlySet<string>): void => {
      for (const id of entries.keys()) {
        if (!positionIds.has(id)) {
          entries.delete(id);
        }
      }
    },
    marks: (): ReadonlyMap<string, Mark> => new Map([...entries].flatMap(([id, e]) => (e.last === null ? [] : [[id, e.last.mark] as const]))),
    counts: () => Object.freeze({ marks: marked, none: Object.freeze({ ...misses }) }),
  });
}
