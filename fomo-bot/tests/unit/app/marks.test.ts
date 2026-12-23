// app/marks.ts (docs/PHASE3_DESIGN.md s.24.22, step 3k-4; conditions C1, C2, C54 in part, C81): one pool read becomes a mark
// (what the position would bring now, less one exit attempt), and the book keeps the last mark and the last minute of the
// pool's SOL per position and says what is known now. markOf: each code alone, the order of its steps by two faults at once,
// the time a mark gets (its slot's age, never the receipt), the value to the lamport. The book: both clocks at their edges, the
// kept high of a drop, gaps, two positions. Then the two together, with the exit rules and with portfolio/equity.ts. Written
// before src/app/marks.ts; the numbers are worked out by hand. No database, no network. (P: ...) names the planted bug a test
// is there for. The agreement with the exit step is in tests/property/app/marks.property.test.ts. Readings:
// - R571 (the number s.24.22 gives it): EXIT_ATTEMPT is exported by app/caps.ts under its old name, 125,000 lamports.
// - R577: "a fraction" is no time for the wall clock only; the monotonic clock counts in fractions of a ms (performance.now).
// - R578: a 'none' of step 5 because of the wall clock may carry the monotonic reading or null: the text allows both. It never
//   carries a number that is not finite.
// - R579: a code the reader may not give ('toString', a number, one of this file's own such as 'unjudged') is 'error'.
// - R580: a read of null with `judged` true is what checkedRead says of it, 'bad-read' (the exit step calls the same answer
//   'pool-read-failed').
// - R581: tokens the quote refuses (above a u64) are 'overlay-error', as s.24.22 step 9 says "a throw of either".
// - R582: "the newest sample" is the one taken last, also when its seenMono is lower than an earlier one's.
// - R583: `unmarkedMs` with a mark that does not count (other tokens, a time in the future) still goes by that mark's age.
// - R584: `lastNone` and the counts outlive a gap; `keep` forgets a position's `lastNone` with the rest, never the counts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EXIT_ATTEMPT, MARK_POLICY } from '../../../src/app/caps.ts';
import * as marksFile from '../../../src/app/marks.ts';
import { MARK_RULES, NO_MARK_CODES, createMarkBook, markOf, type MarkBook, type MarkFacts, type MarkResult, type MarkSource, type MarkWant, type NoMark } from '../../../src/app/marks.ts';
import { POOL_READ_CODES, type PoolReadWhy } from '../../../src/app/pool-reader.ts';
import { slot } from '../../../src/core/solana.ts';
import { bps, lamports, tokenUnits } from '../../../src/core/units.ts';
import { NO_OVERLAY, type Overlay, type PoolRead } from '../../../src/execution/paper-model.ts';
import { exitCall, type HeldFacts } from '../../../src/exits/universal.ts';
import { valueEquity } from '../../../src/portfolio/equity.ts';
import { applyBuy, deposit, emptyLedger, openPosition, type Ledger } from '../../../src/portfolio/ledger.ts';
import type { FeeParts } from '../../../src/venues/math.ts';
import { guarded } from './guarded.ts';

const T = Date.UTC(2026, 11, 20, 12);
const M = 1_000_000; // the monotonic clock at T
const SOL = 1_000_000_000n;
const ID = `ps_${'a1'.repeat(16)}`;
const OTHER = `ps_${'b2'.repeat(16)}`;
const fp = (lp: number, protocol: number, creator: number): FeeParts => Object.freeze({ lpBps: bps(lp), protocolBps: bps(protocol), creatorBps: bps(creator) });

/** 20 SOL and 10^10 tokens at 20/5/75 or 25/5/95 bps: 400,000 tokens gross 799,968 and bring 789,968 at the worse set. */
const POOL: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: 'PoolA',
  mint: 'MintA',
  contextSlot: slot(1_000n),
  quoteReserve: lamports(20n * SOL),
  effectiveQuote: lamports(20n * SOL),
  tokenReserve: tokenUnits(10n ** 10n),
  fees: Object.freeze({ near: [fp(20, 5, 75), fp(25, 5, 95)], all: [fp(20, 5, 75), fp(25, 5, 95)] }),
  feeConfigSlot: slot(995n),
  curve: null,
});
/** 40 SOL and 7.98 x 10^14 tokens, virtual; 95 and 30 bps: 2 x 10^12 tokens gross 100,000,000 and bring 98,750,000. */
const CURVE: PoolRead = Object.freeze({
  ...POOL,
  venue: 'pump-curve',
  pool: 'CurveA',
  quoteReserve: lamports(10n * SOL),
  effectiveQuote: null,
  tokenReserve: tokenUnits(500_000_000_000_000n),
  fees: Object.freeze({ near: [fp(0, 95, 30)], all: [fp(0, 95, 30)] }),
  curve: Object.freeze({ virtualQuote: lamports(40n * SOL), virtualToken: tokenUnits(798_000_000_000_000n), realToken: tokenUnits(500_000_000_000_000n), complete: false }),
});
const DONE: PoolRead = Object.freeze({ ...CURVE, curve: Object.freeze({ ...CURVE.curve!, complete: true }) });

type Loose<X> = { readonly [K in keyof X]?: unknown };
/** What the fakes answer; 'throw' throws. */
interface World {
  slot: unknown;
  now: unknown;
  mono: unknown;
  held: unknown;
  overlay: unknown;
  readonly asked: string[];
}
function world(over: Loose<World> = {}): { readonly w: World; readonly s: MarkSource } {
  const w: World = { slot: 1_000n, now: T, mono: M, held: { status: 'open', tokenUnits: 400_000n }, overlay: NO_OVERLAY, ...over, asked: [] };
  const answer = (what: 'slot' | 'now' | 'mono' | 'held' | 'overlay', said = what as string) => {
    w.asked.push(said);
    if (w[what] === 'throw') {
      throw new Error(`${what} is broken`);
    }
    return w[what] as never;
  };
  const s: MarkSource = {
    slots: { currentSlot: () => answer('slot') },
    clock: guarded({ now: () => answer('now') }),
    mono: { nowMs: () => answer('mono') },
    position: (id) => answer('held', `held ${id}`),
    overlays: { overlayOf: (id, pool) => answer('overlay', `overlay ${id} ${pool}`) },
  };
  return { w, s };
}
const wantOf = (read: PoolRead, over: Loose<MarkWant> = {}): MarkWant => ({ positionId: ID, target: { venue: read.venue, pool: read.pool, mint: read.mint }, sells: true, ...over }) as MarkWant;
const judged = (read: unknown): PoolReadWhy => ({ read, judged: true }) as PoolReadWhy;
/** One read through markOf: the read's own target unless another want is given. */
const markFor = (over: Loose<World> = {}, read: PoolRead = POOL, want: Loose<MarkWant> = {}): MarkResult => markOf(world(over).s, wantOf(read, want), judged(read));
const codeOf = (r: MarkResult): NoMark | 'a mark' => (r.kind === 'none' ? r.code : 'a mark');
/** The mark, or a failed test. */
function marked(r: MarkResult): Extract<MarkResult, { kind: 'mark' }> {
  assert.equal(codeOf(r), 'a mark');
  return r as Extract<MarkResult, { kind: 'mark' }>;
}

describe('the marks file', () => {
  it('exports the mark, the book, their rule and the codes only; the window is one minute', () => {
    assert.deepEqual(Object.keys(marksFile).sort(), ['MARK_RULES', 'NO_MARK_CODES', 'createMarkBook', 'markOf']);
    assert.deepEqual({ ...MARK_RULES }, { windowMs: 60_000 });
    assert.ok(Object.isFrozen(MARK_RULES));
    assert.equal(EXIT_ATTEMPT, 125_000n, 'R571');
  });

  it('names the reader\'s 17 codes and its own 11, each once', () => {
    const own = ['unjudged', 'wrong-read', 'bad-read', 'slot-unknown', 'ahead', 'no-time', 'position-error', 'position-moved', 'cannot-sell', 'overlay-error', 'no-quote'];
    assert.deepEqual([...NO_MARK_CODES].sort(), [...POOL_READ_CODES, ...own].sort());
    assert.equal(new Set(NO_MARK_CODES).size, 28);
    assert.ok(Object.isFrozen(NO_MARK_CODES));
  });
});

describe('markOf: a good read is a mark', () => {
  it('a pool: the sale\'s SOL after the venue fee, less one exit attempt; the tokens held; the pool\'s own SOL', () => {
    const r = marked(markFor());
    // gross floor(20 SOL x 400,000 / (10^10 + 400,000)) = 799,968; at 25/5/95 bps the parts 2,000 + 400 + 7,600 leave 789,968
    assert.deepEqual({ ...r.mark }, { value: 664_968n, tokenUnits: 400_000n, at: T });
    assert.deepEqual({ ...r.reserve }, { pool: 'PoolA', quoteReserve: 20n * SOL, seenMono: M });
    assert.equal(r.mono, M);
    assert.ok(Object.isFrozen(r.mark));
  });

  it('a curve: the same, on the curve\'s own rule (P: the venue fee taken twice)', () => {
    const r = marked(markFor({ held: { status: 'open', tokenUnits: 2_000_000_000_000n } }, CURVE));
    // gross 2 x 10^12 x 40 SOL / (8 x 10^14) = 100,000,000; 950,000 and 300,000 off: 98,750,000; less 125,000
    assert.equal(r.mark.value, 98_625_000n);
    assert.deepEqual({ ...r.reserve }, { pool: 'CurveA', quoteReserve: 10n * SOL, seenMono: M });
  });

  it('asks everything once: the slot, both clocks, this position, and its own trades in the pool of the read', () => {
    const { w, s } = world();
    marked(markOf(s, wantOf(POOL), judged(POOL)));
    assert.deepEqual([...w.asked].sort(), ['held ' + ID, 'mono', 'now', 'overlay ' + ID + ' PoolA', 'slot']);
    assert.ok(w.asked.indexOf('slot') < w.asked.indexOf('now'), 'the slot before the clocks');
  });

  it('a sale that brings one below, exactly and one above 125,000 lamports is worth 0, 0 and 1 (P: the fee twice; a value below 0)', () => {
    // a pool with as much SOL as tokens after the sale pays exactly the tokens sold; 20/5/75 bps take 253 + 64 + 947 = 1,264
    const flat = (sold: bigint): PoolRead => ({ ...POOL, tokenReserve: tokenUnits(20n * SOL - sold), fees: { near: [fp(20, 5, 75)], all: [fp(20, 5, 75)] } });
    const valueOf = (sold: bigint): bigint => marked(markFor({ held: { status: 'open', tokenUnits: sold } }, flat(sold))).mark.value;
    assert.deepEqual([valueOf(126_263n), valueOf(126_264n), valueOf(126_265n)], [0n, 0n, 1n]);
    assert.equal(valueOf(1n), 0n, 'dust');
  });

  it('our own trades move the quote, not the pool\'s SOL that is handed on (P: without the overlay)', () => {
    // 20,049,000,000 and 10^10 - 400,000: gross 801,960, less 2,005 + 401 + 7,619
    const overlay: Overlay = { quoteAdded: 49_000_000n, quoteRemoved: 0n, tokensRemoved: 400_000n, tokensAdded: 0n };
    const r = marked(markFor({ overlay }));
    assert.equal(r.mark.value, 666_935n);
    assert.equal(r.reserve.quoteReserve, 20n * SOL);
  });

  it('a position sold in part is quoted for what it holds when the read is back (P: the tokens from before the read)', () => {
    const { w, s } = world();
    assert.equal(marked(markOf(s, wantOf(POOL), judged(POOL))).mark.tokenUnits, 400_000n);
    w.held = { status: 'open', tokenUnits: 200_000n };
    w.overlay = { quoteAdded: 0n, quoteRemoved: 0n, tokensRemoved: 0n, tokensAdded: 200_000n };
    const { mark } = marked(markOf(s, wantOf(POOL), judged(POOL)));
    // gross floor(20 SOL x 200,000 / (10^10 + 400,000)) = 399,984; less 1,000 + 200 + 3,800 (each rounded up): 394,984
    assert.deepEqual({ ...mark }, { value: 269_984n, tokenUnits: 200_000n, at: T });
  });
});

describe('markOf: a mark is as old as its slot, on both clocks (P213)', () => {
  const aged = (feed: bigint, over: Loose<World> = {}): [number, number, number] => {
    const r = marked(markFor({ slot: feed, ...over }));
    return [r.mark.at, r.reserve.seenMono, r.mono];
  };

  it('ten slots behind the feed is 4,000 ms old, on both clocks; the receipt is handed on beside it (P: the receipt; 400 as another number)', () => {
    assert.deepEqual(aged(1_000n), [T, M, M]);
    assert.deepEqual(aged(1_001n), [T - 400, M - 400, M]);
    assert.deepEqual(aged(1_010n), [T - 4_000, M - 4_000, M]);
  });

  it('the feed\'s slot is the one after the read came back (P: the slot read before the feed moved)', () => {
    const { w, s } = world();
    marked(markOf(s, wantOf(POOL), judged(POOL)));
    w.slot = 1_010n;
    assert.equal(marked(markOf(s, wantOf(POOL), judged(POOL))).mark.at, T - 4_000);
  });

  it('a read from above the feed\'s slot is no mark, one at it is', () => {
    assert.equal(codeOf(markFor({ slot: 999n })), 'ahead');
    assert.equal(codeOf(markFor({ slot: 1_000n })), 'a mark');
  });

  it('a mark is never from before 1970; the monotonic time may be below 0; both stay exact numbers', () => {
    assert.deepEqual(aged(1_010n, { now: 3_999 }), [0, M - 4_000, M]);
    assert.deepEqual(aged(1_010n, { mono: 1_000.5 }), [T - 4_000, -2_999.5, 1_000.5]); // R577
    const [at, seenMono] = aged((1n << 63n) - 1n);
    assert.equal(at, 0);
    assert.ok(Number.isFinite(seenMono) && seenMono < -1e18);
  });
});

describe('markOf: each reason why there is no mark', () => {
  const none = (r: MarkResult): { code: string; reserve: unknown; mono: number | null } => {
    assert.equal(r.kind, 'none');
    const n = r as Extract<MarkResult, { kind: 'none' }>;
    return { code: n.code, reserve: n.reserve === null ? null : { ...n.reserve }, mono: n.mono };
  };
  const seen = { pool: 'PoolA', quoteReserve: 20n * SOL, seenMono: M - 400 };

  it('the reader\'s own reason is handed on, every one of them; an answer nobody knows is an error', () => {
    for (const code of POOL_READ_CODES) {
      assert.deepEqual(none(markOf(world().s, wantOf(POOL), { code })), { code, reserve: null, mono: null });
    }
    for (const r of [{ code: 'toString' }, { code: 'constructor' }, { code: '' }, { code: 5 }, { code: undefined }, null, undefined, 5, 'read-failed'] as unknown[]) {
      assert.deepEqual(none(markOf(world().s, wantOf(POOL), r as PoolReadWhy)), { code: 'error', reserve: null, mono: null }, 'R579');
    }
  });

  it('a read that was not judged against the feed is no mark: false, missing, and true written as text (P: any truthy value; C2, C81)', () => {
    for (const r of [{ read: POOL, judged: false }, { read: POOL }, { read: POOL, judged: 'true' }, { read: POOL, judged: 1 }, { read: POOL, judged: null }]) {
      assert.deepEqual(none(markOf(world().s, wantOf(POOL), r as unknown as PoolReadWhy)), { code: 'unjudged', reserve: null, mono: null });
    }
  });

  it('a read of another pool, mint or venue is a wrong read; a malformed one a bad read', () => {
    const wrong = { code: 'wrong-read', reserve: null, mono: null };
    assert.deepEqual(none(markFor({}, POOL, { target: { venue: 'pumpswap', pool: 'PoolB', mint: 'MintA' } })), wrong);
    assert.deepEqual(none(markFor({}, POOL, { target: { venue: 'pumpswap', pool: 'PoolA', mint: 'MintB' } })), wrong);
    assert.deepEqual(none(markFor({}, POOL, { target: { venue: 'pump-curve', pool: 'PoolA', mint: 'MintA' } })), wrong);
    for (const read of [{ ...POOL, quoteReserve: -1n }, { ...POOL, contextSlot: 1_000 }, { ...POOL, curve: CURVE.curve }, null, 5]) {
      assert.deepEqual(none(markOf(world().s, wantOf(POOL), judged(read))), { code: 'bad-read', reserve: null, mono: null }, 'R580');
    }
  });

  it('a feed without a slot, or one that throws, is slot-unknown; a read ahead of it is refused; the clocks are not asked', () => {
    for (const s of [null, undefined, 1_010, '1010', 'throw']) {
      assert.deepEqual(none(markFor({ slot: s })), { code: 'slot-unknown', reserve: null, mono: null }, String(s));
    }
    assert.deepEqual(none(markFor({ slot: 999n })), { code: 'ahead', reserve: null, mono: null });
  });

  it('a wall clock that throws or gives no timestamp is no time', () => {
    for (const now of ['throw', NaN, Infinity, T + 0.5, -1, 7_258_118_400_001, null, String(T)]) {
      const got = none(markFor({ now }));
      assert.deepEqual([got.code, got.reserve], ['no-time', null], String(now));
      assert.ok(got.mono === null || got.mono === M, 'R578');
    }
    assert.equal(codeOf(markFor({ now: 7_258_118_400_000 })), 'a mark', '2200 itself is a time');
  });

  it('a monotonic clock that throws or gives no finite number is no time either', () => {
    for (const mono of ['throw', NaN, Infinity, -Infinity, null, undefined, '5', 5n]) {
      assert.deepEqual(none(markFor({ mono })), { code: 'no-time', reserve: null, mono: null }, String(mono));
    }
  });

  it('a position that cannot be read, is no longer open or holds nothing gives no mark, but the pool\'s SOL (P214; P: the reserve left out)', () => {
    const at = { slot: 1_001n };
    assert.deepEqual(none(markFor({ ...at, held: 'throw' })), { code: 'position-error', reserve: seen, mono: M });
    for (const status of ['opening', 'exiting', 'closed', 'stuck', undefined]) {
      assert.deepEqual(none(markFor({ ...at, held: { status, tokenUnits: 400_000n } })), { code: 'position-moved', reserve: seen, mono: M }, String(status));
    }
    assert.deepEqual(none(markFor({ ...at, held: { status: 'open', tokenUnits: 0n } })), { code: 'position-moved', reserve: seen, mono: M });
  });

  it('a coin that the held probe could not sell gives no mark, but the pool\'s SOL; only true counts', () => {
    for (const sells of [false, undefined, null, 'true', 1]) {
      assert.deepEqual(none(markFor({ slot: 1_001n }, POOL, { sells })), { code: 'cannot-sell', reserve: seen, mono: M }, String(sells));
    }
  });

  it('our own trades that cannot be read, or that the quote refuses, are an overlay error, with the pool\'s SOL', () => {
    for (const overlay of ['throw', null, { ...NO_OVERLAY, quoteAdded: -1n }, { ...NO_OVERLAY, tokensAdded: 5 }]) {
      assert.deepEqual(none(markFor({ slot: 1_001n, overlay })), { code: 'overlay-error', reserve: seen, mono: M });
    }
    assert.deepEqual(none(markFor({ slot: 1_001n, held: { status: 'open', tokenUnits: 1n << 64n } })), { code: 'overlay-error', reserve: seen, mono: M }, 'R581');
  });

  it('a pool that cannot pay the sale has no quote; its little SOL is handed on, so the drop is seen (P214)', () => {
    const drained: PoolRead = { ...POOL, quoteReserve: lamports(799_967n) };
    assert.deepEqual(none(markFor({}, drained)), { code: 'no-quote', reserve: { pool: 'PoolA', quoteReserve: 799_967n, seenMono: M }, mono: M });
    assert.equal(marked(markFor({}, { ...POOL, quoteReserve: lamports(799_968n) })).mark.value, 664_968n, 'at exactly the sale it pays');
  });

  it('a finished curve is curve-complete, not no-quote, whether its SOL is still there or gone; that SOL never counts: a move is no drop (P: one code for both; the SOL handed on)', () => {
    for (const quoteReserve of [10n * SOL, 1n]) {
      const read = { ...DONE, quoteReserve: lamports(quoteReserve) };
      assert.deepEqual(none(markFor({ held: { status: 'open', tokenUnits: 2_000_000_000_000n } }, read)), { code: 'curve-complete', reserve: null, mono: null });
    }
  });
});

describe('markOf: the order of its steps', () => {
  it('of any two faults the earlier step\'s is told, and the pool\'s SOL is there from the position on (P: two steps swapped)', () => {
    interface Fault {
      readonly code: string;
      readonly world?: Loose<World>;
      readonly want?: Loose<MarkWant>;
      readonly answer?: Loose<{ read: PoolRead; judged: boolean }>;
      readonly read?: Loose<PoolRead>;
    }
    const steps: readonly Fault[] = [
      { code: 'unjudged', answer: { judged: false } },
      { code: 'wrong-read', want: { target: { venue: 'pumpswap', pool: 'PoolB', mint: 'MintA' } } },
      { code: 'slot-unknown', world: { slot: null } },
      { code: 'no-time', world: { now: NaN } },
      { code: 'position-error', world: { held: 'throw' } },
      { code: 'cannot-sell', want: { sells: false } },
      { code: 'overlay-error', world: { overlay: 'throw' } },
      { code: 'no-quote', read: { quoteReserve: 1n } },
    ];
    const both = (a: Fault, b: Fault): string => {
      const read = { ...POOL, ...a.read, ...b.read } as PoolRead;
      const { s } = world({ ...a.world, ...b.world });
      const r = markOf(s, wantOf(POOL, { ...a.want, ...b.want }), { read, judged: true, ...a.answer, ...b.answer } as PoolReadWhy);
      assert.equal(r.reserve === null, steps.findIndex((x) => x.code === codeOf(r)) < 4, `the pool's SOL with ${codeOf(r)}`);
      return codeOf(r);
    };
    let pairs = 0;
    steps.forEach((first, i) => {
      for (const later of steps.slice(i)) {
        assert.equal(both(first, later), first.code, `${first.code} before ${later.code}`);
        pairs += 1;
      }
    });
    assert.equal(pairs, 36);
  });

  it('the steps that cannot fail in the same way twice: ahead before the clocks, position-moved before cannot-sell, a bad read before the slot', () => {
    assert.equal(codeOf(markFor({ slot: 999n, now: 'throw' })), 'ahead');
    assert.equal(codeOf(markFor({ held: { status: 'closed', tokenUnits: 0n } }, POOL, { sells: false })), 'position-moved');
    assert.equal(codeOf(markOf(world({ slot: 'throw' }).s, wantOf(POOL), judged({ ...POOL, tokenReserve: -1n }))), 'bad-read');
    assert.equal(codeOf(markFor({ slot: 'throw', now: 'throw', held: 'throw', overlay: 'throw' }, DONE)), 'curve-complete', 'a finished curve is known from the read alone');
    assert.equal(codeOf(markOf(world().s, wantOf(DONE), { read: DONE, judged: false })), 'unjudged', 'but only from a judged one');
    assert.equal(codeOf(markOf(world({ slot: 'throw', now: 'throw' }).s, wantOf(POOL), { code: 'timeout' })), 'timeout');
  });

  it('never throws, whatever the parts answer', () => {
    const junk = [null, undefined, NaN, -1, {}, [], 'x', 5n, 'throw'];
    for (const what of ['slot', 'now', 'mono', 'held', 'overlay'] as const) {
      for (const v of junk) {
        assert.doesNotThrow(() => markFor({ [what]: v }), `${what} ${String(v)}`);
      }
    }
  });
});

// ---------------------------------------------------------------- the book

const HELD = 400_000n;
interface Taken {
  readonly value?: bigint;
  readonly tokens?: bigint;
  readonly at?: number;
  readonly seen?: number;
  readonly sol?: bigint;
  readonly pool?: string;
}
/** A mark received at the monotonic time `mono`, by default taken at that very moment (T is the wall clock at M). */
const markAt = (mono: number, o: Taken = {}): MarkResult => {
  const { value = 30_000_000n, tokens = HELD, at = T + (mono - M), seen = mono, sol = 100n * SOL, pool = 'PoolA' } = o;
  return { kind: 'mark', mark: { value: lamports(value), tokenUnits: tokenUnits(tokens), at }, reserve: { pool, quoteReserve: sol, seenMono: seen }, mono };
};
/** No mark, but the pool's SOL. */
const onlySol = (mono: number, sol: bigint, pool = 'PoolA', seen = mono): MarkResult => ({ kind: 'none', code: 'no-quote', reserve: { pool, quoteReserve: sol, seenMono: seen }, mono });
const FAILED: MarkResult = { kind: 'none', code: 'timeout', reserve: null, mono: null };
/** The facts at the monotonic time `mono`, the wall clock going with it; the position first seen at M unless said. */
const at = (b: MarkBook, mono: number, o: { id?: string; tokens?: bigint; now?: number | null; since?: number } = {}): MarkFacts =>
  b.facts(o.id ?? ID, { tokenUnits: o.tokens ?? HELD, now: o.now === undefined ? T + (mono - M) : o.now, mono, since: o.since ?? M });
const bookWith = (...results: readonly MarkResult[]): MarkBook => {
  const b = createMarkBook();
  for (const r of results) {
    b.took(ID, r);
  }
  return b;
};
const sols = (f: MarkFacts): [bigint | null, bigint | null] => [f.reserveNow, f.reserveHigh60s];
const LOW = 60n * SOL;
const HIGH = 100n * SOL;

describe('the book: when a value counts (P212)', () => {
  it('a fresh mark of the tokens held is the value, with its time', () => {
    assert.deepEqual({ ...at(bookWith(markAt(M)), M + 5_000) }, { value: 30_000_000n, markAt: T, unmarkedMs: 5_000, reserveNow: HIGH, reserveHigh60s: HIGH, lastNone: null });
  });

  it('at 60,000 ms it still counts, at 60,001 not, on the wall clock alone and on the monotonic clock alone (P: one clock only)', () => {
    const b = bookWith(markAt(M));
    const value = (wall: number, mono: number): [bigint | null, number | null] => {
      const f = at(b, M + mono, { now: T + wall });
      return [f.value, f.markAt];
    };
    assert.deepEqual(value(60_000, 60_000), [30_000_000n, T]);
    assert.deepEqual(value(60_001, 0), [null, null]);
    assert.deepEqual(value(0, 60_001), [null, null]);
    assert.deepEqual(value(60_001, 60_001), [null, null]);
  });

  it('a mark of other tokens than the position holds now does not count, more or fewer (P)', () => {
    const b = bookWith(markAt(M));
    assert.equal(at(b, M, { tokens: HELD - 1n }).value, null);
    assert.equal(at(b, M, { tokens: HELD + 1n }).value, null);
    assert.equal(at(b, M + 20_000, { tokens: HELD - 1n }).unmarkedMs, 20_000, 'R583');
    assert.equal(at(b, M).value, 30_000_000n);
  });

  it('a mark one ms in the future does not count (P)', () => {
    const b = bookWith(markAt(M));
    assert.deepEqual([at(b, M, { now: T - 1 }).value, at(b, M, { now: T - 1 }).markAt], [null, null]);
    assert.equal(at(b, M, { now: T }).value, 30_000_000n);
  });

  it('without a wall time there is no value; the pool\'s SOL and the unmarked time are still known', () => {
    const b = bookWith(markAt(M));
    for (const now of [null, NaN, T + 0.5, 7_258_118_400_001]) {
      assert.deepEqual({ ...at(b, M + 1_000, { now }) }, { value: null, markAt: null, unmarkedMs: 1_000, reserveNow: HIGH, reserveHigh60s: HIGH, lastNone: null });
    }
  });

  it('without a monotonic time, or without `since`, nothing is known and the time without a mark is endless', () => {
    const b = bookWith(markAt(M));
    for (const over of [{ mono: NaN }, { mono: Infinity }, { since: NaN }, { since: -Infinity }]) {
      const f = b.facts(ID, { tokenUnits: HELD, now: T, mono: M, since: M, ...over });
      assert.deepEqual({ ...f }, { value: null, markAt: null, unmarkedMs: Infinity, reserveNow: null, reserveHigh60s: null, lastNone: null });
    }
  });

  it('a value of 0 is a value', () => {
    assert.equal(at(bookWith(markAt(M, { value: 0n })), M).value, 0n);
  });

  it('a position nobody told of has no mark and no pool; its unmarked time goes from `since`', () => {
    assert.deepEqual({ ...at(createMarkBook(), M + 7_000) }, { value: null, markAt: null, unmarkedMs: 7_000, reserveNow: null, reserveHigh60s: null, lastNone: null });
  });
});

describe('the book: what an answer changes', () => {
  it('a later failure keeps the mark and says why; the next mark clears the reason (P: a failure drops the mark)', () => {
    const b = bookWith(markAt(M), FAILED);
    assert.deepEqual([at(b, M + 5_000).value, at(b, M + 5_000).lastNone, at(b, M + 5_000).unmarkedMs], [30_000_000n, 'timeout', 5_000]);
    b.took(ID, markAt(M + 6_000, { value: 31_000_000n }));
    assert.deepEqual([at(b, M + 6_000).value, at(b, M + 6_000).lastNone, at(b, M + 6_000).unmarkedMs], [31_000_000n, null, 0]);
  });

  it('a newer mark with an earlier time replaces the older one (P: the later time wins)', () => {
    const b = bookWith(markAt(M), markAt(M + 1_000, { value: 29_000_000n, at: T - 4_000, seen: M - 4_000 }));
    const f = at(b, M + 1_000);
    assert.deepEqual([f.value, f.markAt, f.unmarkedMs], [29_000_000n, T - 4_000, 1_000], 'the unmarked time goes from `since`, the later one');
    assert.equal(at(b, M + 1_000, { since: 0 }).unmarkedMs, 5_000);
  });

  it('the unmarked time goes from the later of `since` and the mark (P: one of the two alone)', () => {
    const b = bookWith(markAt(M + 10_000));
    assert.equal(at(b, M + 30_000, { since: M }).unmarkedMs, 20_000);
    assert.equal(at(b, M + 30_000, { since: M + 25_000 }).unmarkedMs, 5_000);
    assert.equal(at(b, M + 9_000, { since: M }).unmarkedMs, 0, 'never below 0');
  });

  it('counts every mark and every reason, across positions', () => {
    const b = bookWith(markAt(M), FAILED, FAILED, onlySol(M + 1, LOW));
    b.took(OTHER, markAt(M));
    b.gap(true);
    b.keep(new Set());
    const { marks, none } = b.counts();
    assert.equal(marks, 2);
    assert.deepEqual({ ...none }, { ...Object.fromEntries(NO_MARK_CODES.map((c) => [c, 0])), timeout: 2, 'no-quote': 1 }, 'R584');
  });

  it('marks() is a new map of the last marks, old ones too; changing it changes nothing', () => {
    const b = bookWith(markAt(M), FAILED);
    b.took(OTHER, FAILED);
    const got = b.marks() as Map<string, unknown>;
    assert.deepEqual([...got.keys()], [ID], 'a position without a mark is not in it');
    assert.deepEqual({ ...(got.get(ID) as object) }, { value: 30_000_000n, tokenUnits: HELD, at: T });
    got.clear();
    assert.equal(b.marks().size, 1);
    assert.equal(at(b, M).value, 30_000_000n);
  });

  it('two positions never mix: marks, reasons, the pool\'s SOL and kept highs (P: one record for all)', () => {
    const b = bookWith(markAt(M), onlySol(M + 5_000, LOW));
    b.took(OTHER, markAt(M + 5_000, { value: 7n, sol: 50n * SOL, pool: 'PoolB' }));
    assert.deepEqual({ ...at(b, M + 5_000) }, { value: 30_000_000n, markAt: T, unmarkedMs: 5_000, reserveNow: LOW, reserveHigh60s: HIGH, lastNone: 'no-quote' });
    assert.deepEqual({ ...at(b, M + 5_000, { id: OTHER }) }, { value: 7n, markAt: T + 5_000, unmarkedMs: 0, reserveNow: 50n * SOL, reserveHigh60s: 50n * SOL, lastNone: null });
    // the same pool too: two positions of one coin's pool are still two records
    b.took(OTHER, onlySol(M + 6_000, 40n * SOL));
    assert.deepEqual(sols(at(b, M + 6_000)), [LOW, HIGH]);
    assert.deepEqual(sols(at(b, M + 6_000, { id: OTHER })), [40n * SOL, 40n * SOL]);
  });

  it('keep forgets every position it does not name, and nothing of those it names', () => {
    const b = bookWith(markAt(M), onlySol(M + 5_000, LOW));
    b.took(OTHER, markAt(M));
    b.took(OTHER, FAILED);
    b.keep(new Set([ID, 'ps_nobody']));
    assert.deepEqual([...b.marks().keys()], [ID]);
    assert.deepEqual(sols(at(b, M + 5_000)), [LOW, HIGH]);
    assert.deepEqual({ ...at(b, M + 5_000, { id: OTHER }) }, { value: null, markAt: null, unmarkedMs: 5_000, reserveNow: null, reserveHigh60s: null, lastNone: null }, 'R584');
  });
});

describe('the book: the pool\'s SOL over the last minute', () => {
  const dropped = (f: MarkFacts): boolean => exitCall({ ...FACTS, reserveNow: f.reserveNow, reserveHigh60s: f.reserveHigh60s }, SETTINGS)?.reason === 'liquidity-drop';

  it('a sample counts at 60,000 ms and not at 60,001, for the high and for the last one (P)', () => {
    const b = bookWith(onlySol(M, 80n * SOL), onlySol(M + 30_000, 70n * SOL));
    assert.deepEqual(sols(at(b, M + 60_000)), [70n * SOL, 80n * SOL]);
    assert.deepEqual(sols(at(b, M + 60_001)), [70n * SOL, 70n * SOL]);
    assert.deepEqual(sols(at(b, M + 90_000)), [70n * SOL, 70n * SOL]);
    assert.deepEqual(sols(at(b, M + 90_001)), [null, null], 'no high without a last one');
  });

  it('the high is of the minute before the read, by the reads\' own times (P: the receipt)', () => {
    const b = bookWith(onlySol(M, HIGH, 'PoolA', M - 50_000), onlySol(M + 10_000, LOW, 'PoolA', M + 10_000));
    assert.deepEqual(sols(at(b, M + 10_000)), [LOW, HIGH], '60,000 ms after the high');
    const late = bookWith(onlySol(M, HIGH, 'PoolA', M - 50_000), onlySol(M + 10_001, LOW));
    assert.deepEqual(sols(at(late, M + 10_001)), [LOW, LOW]);
  });

  it('the last sample is the one taken last, also with an earlier time (R582)', () => {
    const b = bookWith(onlySol(M, 80n * SOL), onlySol(M + 1_000, 90n * SOL, 'PoolA', M - 4_000));
    assert.deepEqual(sols(at(b, M + 1_000)), [90n * SOL, 90n * SOL]);
  });

  it('a mark\'s own SOL counts like the SOL of a read without a mark (P214)', () => {
    assert.deepEqual(sols(at(bookWith(markAt(M), onlySol(M + 5_000, LOW)), M + 5_000)), [LOW, HIGH]);
    assert.deepEqual(sols(at(bookWith(onlySol(M, HIGH), markAt(M + 5_000, { sol: LOW })), M + 5_000)), [LOW, HIGH]);
  });

  it('a drop that was seen is still a drop after 90 s of the low level without a sale (P215; P: the window alone)', () => {
    const b = bookWith(onlySol(M, HIGH));
    for (let t = 5_000; t <= 95_000; t += 5_000) {
      b.took(ID, onlySol(M + t, LOW));
      const f = at(b, M + t);
      assert.deepEqual(sols(f), [LOW, HIGH], `${t} ms`);
      assert.ok(dropped(f));
    }
    assert.deepEqual(sols(at(b, M + 95_000 + 4_999)), [LOW, HIGH], 'between two reads too');
  });

  it('the kept high outlives a silence of over a minute', () => {
    const b = bookWith(onlySol(M, HIGH), onlySol(M + 5_000, LOW));
    assert.deepEqual(sols(at(b, M + 70_000)), [null, null]);
    b.took(ID, onlySol(M + 70_000, LOW));
    assert.deepEqual(sols(at(b, M + 70_000)), [LOW, HIGH]);
  });

  it('back at exactly 70% of the kept high it is over; one lamport below it is not (P: kept until all is back)', () => {
    const start = (): MarkBook => bookWith(onlySol(M, HIGH), onlySol(M + 5_000, LOW), onlySol(M + 62_000, LOW));
    const back = start();
    back.took(ID, onlySol(M + 66_000, 70n * SOL));
    assert.deepEqual(sols(at(back, M + 66_000)), [70n * SOL, 70n * SOL]);
    back.took(ID, onlySol(M + 67_000, 69n * SOL));
    assert.equal(dropped(at(back, M + 67_000)), false, 'the old high is gone');
    const short = start();
    short.took(ID, onlySol(M + 66_000, 70n * SOL - 1n));
    assert.deepEqual(sols(at(short, M + 66_000)), [70n * SOL - 1n, HIGH]);
    assert.ok(dropped(at(short, M + 66_000)));
  });

  it('a fall in small steps is judged against the highest of the minute, and a higher high takes the kept one\'s place', () => {
    const b = bookWith(onlySol(M, HIGH), onlySol(M + 20_000, 85n * SOL), onlySol(M + 40_000, 71n * SOL));
    assert.equal(dropped(at(b, M + 40_000)), false);
    b.took(ID, onlySol(M + 60_000, 69n * SOL));
    assert.deepEqual(sols(at(b, M + 60_000)), [69n * SOL, HIGH]);
    b.took(ID, onlySol(M + 61_000, 200n * SOL));
    b.took(ID, onlySol(M + 62_000, 100n * SOL));
    assert.deepEqual(sols(at(b, M + 62_000)), [100n * SOL, 200n * SOL]);
  });

  it('another pool begins again: no drop from the old one\'s SOL, nor from its kept high (P216; P)', () => {
    const plain = bookWith(onlySol(M, HIGH, 'CurveA'), onlySol(M + 5_000, 30n * SOL, 'PoolA'));
    assert.deepEqual(sols(at(plain, M + 5_000)), [30n * SOL, 30n * SOL]);
    const kept = bookWith(onlySol(M, HIGH, 'CurveA'), onlySol(M + 5_000, LOW, 'CurveA'), onlySol(M + 6_000, 30n * SOL, 'PoolA'));
    assert.deepEqual(sols(at(kept, M + 6_000)), [30n * SOL, 30n * SOL]);
    kept.took(ID, onlySol(M + 7_000, LOW, 'CurveA'));
    assert.deepEqual(sols(at(kept, M + 7_000)), [LOW, LOW], 'and nothing of it comes back');
  });
});

describe('the book: a gap', () => {
  it('a plain gap clears the SOL and the kept highs of every position, and keeps marks, reasons and times (P: the marks too; P: the kept highs left)', () => {
    const b = bookWith(markAt(M), onlySol(M + 5_000, LOW));
    b.took(OTHER, markAt(M));
    b.gap(false);
    assert.deepEqual({ ...at(b, M + 5_000) }, { value: 30_000_000n, markAt: T, unmarkedMs: 5_000, reserveNow: null, reserveHigh60s: null, lastNone: 'no-quote' });
    assert.deepEqual(sols(at(b, M + 5_000, { id: OTHER })), [null, null]);
    assert.equal(b.marks().size, 2);
    b.took(ID, onlySol(M + 12_000, LOW));
    assert.deepEqual(sols(at(b, M + 12_000)), [LOW, LOW], 'no high from before the gap');
  });

  it('a graced gap drops the marks as well: unknown, with the time without a mark from the gap\'s end (P219; P: the marks left)', () => {
    const b = bookWith(markAt(M), onlySol(M + 5_000, LOW));
    b.took(OTHER, markAt(M));
    b.gap(true);
    assert.equal(b.marks().size, 0);
    assert.deepEqual({ ...at(b, M + 10_000, { since: M + 8_000 }) }, { value: null, markAt: null, unmarkedMs: 2_000, reserveNow: null, reserveHigh60s: null, lastNone: 'no-quote' }, 'R584');
    b.took(ID, onlySol(M + 12_000, LOW));
    assert.deepEqual(sols(at(b, M + 12_000)), [LOW, LOW]);
    b.took(ID, markAt(M + 13_000));
    assert.equal(at(b, M + 13_000).value, 30_000_000n, 'and the next mark counts again');
  });
});

// ---------------------------------------------------------------- the parts together

const SETTINGS = Object.freeze({ hardStopBps: 3_500, timeStopMin: 30, timeStopMinGainBps: 1_000 });
const FACTS: HeldFacts = Object.freeze({
  status: 'open',
  costBasis: 30_000_000n,
  openedAt: T,
  now: T,
  watchedMs: 0,
  value: 30_000_000n,
  unmarkedMs: 0,
  reserveNow: null,
  reserveHigh60s: null,
  owner: null,
});
/** What the exit loop will ask: the book's facts, judged. */
const judge = (b: MarkBook, mono: number, since: number, costBasis = 700_000n): string | null => {
  const { value, unmarkedMs, reserveNow, reserveHigh60s } = at(b, mono, { since });
  return exitCall({ ...FACTS, costBasis, value, unmarkedMs, reserveNow, reserveHigh60s, now: T + (mono - M) }, SETTINGS)?.reason ?? null;
};

describe('the parts together', () => {
  it('a mark 50 s old at its receipt: the rule for no mark fires 10,001 ms later (P: the receipt as its time)', () => {
    const b = createMarkBook();
    b.took(ID, markFor({ slot: 1_125n })); // 125 slots of 400 ms
    assert.deepEqual([at(b, M, { since: 0 }).unmarkedMs, judge(b, M, 0)], [50_000, null]);
    assert.deepEqual([at(b, M + 10_000, { since: 0 }).value, judge(b, M + 10_000, 0)], [664_968n, null]);
    assert.deepEqual([at(b, M + 10_001, { since: 0 }).value, judge(b, M + 10_001, 0)], [null, 'marks-stale']);
  });

  it('a pool emptied so far that the sale has no quote is an emergency at the first read (P214)', () => {
    const b = createMarkBook();
    b.took(ID, markFor());
    b.took(ID, markFor({ now: T + 5_000, mono: M + 5_000 }, { ...POOL, quoteReserve: lamports(799_967n) }));
    assert.deepEqual([at(b, M + 5_000).lastNone, judge(b, M + 5_000, M)], ['no-quote', 'liquidity-drop']);
  });

  it('a mark worth 0 is a known total loss, not an unknown value (P: 0 read as unknown)', () => {
    const b = createMarkBook();
    b.took(ID, markFor({ held: { status: 'open', tokenUnits: 50n } }));
    const f = at(b, M, { tokens: 50n });
    assert.equal(f.value, 0n);
    assert.equal(exitCall({ ...FACTS, value: f.value }, SETTINGS)?.reason, 'hard-stop');
  });

  const book = (): Ledger => {
    const l = openPosition(deposit(emptyLedger('paper'), lamports(550_000_000n), T - 60_000), { id: ID, mint: 'MintA', strategy: 'momentum', openedAt: T - 60_000 });
    return applyBuy(l, {
      orderId: 'o1',
      positionId: ID,
      landed: true,
      quoteIn: lamports(30_000_000n),
      venueFee: lamports(375_000n),
      tokensOut: tokenUnits(HELD),
      networkFee: lamports(15_000n),
      tip: lamports(0n),
      rentPaid: lamports(0n),
      at: T - 60_000,
    });
  };

  it('equity takes the mark at 30,000 ms of its own time and not at 30,001: its slot\'s age counts there too', () => {
    const b = createMarkBook();
    b.took(ID, markFor({ slot: 1_010n })); // at = T - 4,000
    const fresh = valueEquity(book(), b.marks(), T + 26_000, MARK_POLICY);
    assert.deepEqual([fresh.sol, fresh.positionsValue, fresh.equity], [519_985_000n, 664_968n, 520_649_968n]);
    assert.equal(valueEquity(book(), b.marks(), T + 26_001, MARK_POLICY).equity, null);
  });

  it('a dead feed is worth 0 for the stops after 5 minutes; after a graced gap it is unknown, not 0 (P219; P)', () => {
    const b = bookWith(markAt(M));
    const later = T + 360_000;
    assert.equal(valueEquity(book(), b.marks(), later, MARK_POLICY).stopEquity, 519_985_000n);
    b.gap(false);
    assert.equal(valueEquity(book(), b.marks(), later, MARK_POLICY).stopEquity, 519_985_000n, 'a plain gap changes nothing here');
    b.gap(true);
    const v = valueEquity(book(), b.marks(), later, MARK_POLICY);
    assert.deepEqual([v.equity, v.stopEquity], [null, null]);
  });
});
