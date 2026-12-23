// ingest/notes.ts (step 3g-4, second half; PHASE3_DESIGN s.20.1's notes block, s.20.2 with P98, P103, P104, P106 and
// P107, s.20.5's L1 to L11, s.20.7 with P108 and P109, s.20.11, s.20.12 with P110, s.20.19's 3g-4 list): the note reader.
// Written from the design before any code (D14). It drives the real createIngest over the real ledger, parser, trade
// builder and tagger, with a flow sink and a `see` that record (notes-fixtures.ts, which also checks on every call that
// the counts are frozen whole numbers only and that `expire` is each tick's last call). Synthetic keys only (D13).
//
// Planted bugs (s.20.19, "P:"), each named in the test that catches it: `>=` at the ahead bound; H used when F is known;
// F alone, or the lower of the two, for stale; late off by one; a generation's H kept; dedupe by lines; no expiry; the
// overflow test inverted; the tick ends at a throwing note; `delivered` per generation; a failed note's legs handed out;
// a multi-hop, zero-fee or size-less leg in a window; a pool leg released at now; an unreadable pool kept pending; 60 s
// off by one; the quote read from the event; FIFO; no bound on the waiting; the newest given as the oldest; the tip
// before the drain; a lost note's slot not held; 100 events for 100 broken notes; what a thrown tick dropped forgotten;
// a dropped note or a copy raising the tip; a gap that ends at the tip alone; a tip that went down (P120, P121).
//
// Readings of points the design leaves open (the main session accepted R120 to R132; R1 to R119 are other files'):
// - R120 is settled as P120 and P121: only good notes raise the tip, every slot a note names lifts the end of a gap that
//   ends at its drain, and a gap over a tip that went down holds both ends.
// - R121 each note is in exactly one of accepted, duplicates, ahead, stale and unreadable, or was dropped by the ledger
//   (then only in `notes`). A throw anywhere, in `see` and `flow.add` too, makes the note unreadable and nothing else,
//   and `delivered` never says 'counted' for it: a leg may be lost, so the audit must miss it.
// - R122 the steps' order holds: a copy that has become stale is `stale` with its gap, not a duplicate; a duplicate does
//   not make its entry younger; a second copy of an uncounted note is a duplicate and the note stays uncounted.
// - R123 an entry whose slot is exactly F - 150 also makes `dedupe-overflow`. The text says "above"; but a note at
//   F - 150 is not stale, so its duplicate would still be accepted and counted twice with no gap.
// - R124 the counts are of one call, never totals. In P106's next tick the dropped notes are in `unreadable` only;
//   `notes` stays this drain's own.
// - R125 `markerNotes` = accepted notes with `sub` 0 (STREAM_LOGS holds the marker alone), failed and broken ones too.
// - R126 `failedWithEvents` = failed notes of family 'pump' (a trade event in a venue frame, decoded or not).
// - R127 `legs.total` and the leg flags count a leg once, at its note. `pending`, `resolved` and `unresolved` are the legs
//   that began to wait, were released and were dropped in this call: a cache hit is none of them. `nonSol` counts a leg
//   when its quote becomes known: a curve leg or a cached pool's at its note, a waiting one at its release.
// - R128 a gap made by learnPools reaches the flow book before learnPools returns: else a snapshot before the next tick
//   would see neither a waiting leg nor a gap and call the window complete.
// - R129 a throw of `flow.gap` comes out of the tick (3h must open DATA_STALE). Gaps the book took are not sent again;
//   the one that threw comes with the next tick, which also reports "at least 1" of P106.
// - R130 an answer for a pool nothing waits for is never a gap. A `monoMs` of learnPools that is not finite is a TypeError
//   and the legs still wait. A throw of `flow.add` during a release loses no leg silently (it waits, or a gap holds it).
// - R131 a truncated note's decoded legs go out (P84); the note stays uncounted and has its gap.
// - R132 the legs handed to the book are frozen, exactly the ten fields of FlowLeg.
// - R133 a gap that ends between two drains (learnPools) takes the tip and `named` of the last drain, so it is never the
//   narrower for it (gaps.test.ts pins the ledger's half).
// - R134 a note is good by its slot and its signature alone: broken, truncated, failed or with lines the parser refuses, it
//   raises the tip as any other; one whose signature cannot be read does not.
// Step 3h-1 (s.21.8 (ii), P131) adds the gap `note-undecoded`. Three assertions here changed with it, no count did: the
// shapes 'an event outside the lists' and 'a trade event cut short' have that gap where they had none, and so do those
// two notes of the mixed drain. The rule's own tests are note-undecoded.test.ts's.
// Changed for review R4 part 1 (s.21.20), before its code. P146: note-undecoded.test.ts. P147: at most 100 notes a drain and
// 200 legs a tick; the 5,000 waiting legs come in many drains now. P148: only a coin's canonical pool counts. P149: a leg kept
// out of the windows is told to the flow book. Planted bugs for it: the limit looked at after the note is parsed; > for >=
// at 200; the legs counted over the reader's life, or only those handed out; a skipped note 'counted', forgotten, or its
// slot not judged; a gap a note; `note-undecoded` beside it; canonical by the index alone, by the creator alone, by the
// PDA of the quote mint, or only judged at the answer and not from the cache; a foreign leg stamped as first seen, or
// left out by name; WSOL as a coin; a left-out leg told at the time of its release; 'other' for one that is unsized too.
// - R357: a note over the 32 trades was read: it is `accepted` with its family, router and DECODE (1 and 0). One a full tick
//   did not parse is in `notes` and `overLimit` only (R121's list has a sixth place), its slot is good as any (R134).
// - R358: a foreign leg is in `total` and `foreign`; its note is 'counted': nothing of it was lost. Whether `resolved` counts
//   a foreign leg that waited is not said, and not pinned.
// - R359: the legs of a tick are all that were built, in a window or not: curve, waiting, foreign and left-out ones.
// - R360: a throw of `flow.leftOut` is as one of `flow.add` (R121).
// - R366 (P147, "Added while building", charsPerTick): every note handed to the parser adds its whole text, a broken, cut,
//   failed one or one over the 32 trades too; one that is a copy, ahead, stale, without a signature or skipped adds none.
//   What a note adds that the parser refuses with a throw is not pinned. Planted bugs: > for >=; the crossing note skipped;
//   the text summed before the judgement or the dedupe; summed over the reader's life; only of notes with a trade.
// Changed for review R4 part 2 (s.21.21, P153), before its code: 25 pools a read, not 100. Planted bugs for it: 24 or 26; > for
// >=; pools counted by their legs; the 26th lost, or named while the first are out.
// Not pinned: more than 100 notes in one tick; whether a skipped note counts as `late`; whether a note that throws after step 5 moves H and W; whether a note the
// ledger drops for its old seq raises the tip (its slot passes the judgement, so at most by 150); the order of `see` against
// `add` and of different gap codes; whether learnPools merges two pools' gaps of one interval.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { untrustedText } from '../../../src/chain/decode.ts';
import type { LogsNote, StreamStats } from '../../../src/chain/ws.ts';
import { base58Of } from '../../../src/core/encode.ts';
import type { Address, Signature, Slot } from '../../../src/core/solana.ts';
import type { Tag, TagDomain, Tagger } from '../../../src/core/tags.ts';
import { FirstSeenBook } from '../../../src/fomo/first-seen.ts';
import type { FlowLeg, FlowSink, LeftOut } from '../../../src/fomo/flow.ts';
import { HARD_GAPS, type GapEvent, type GapLedger } from '../../../src/ingest/gaps.ts';
import { NOTE_RULES, createIngest, type Ingest, type IngestCounts, type IngestDeps } from '../../../src/ingest/notes.ts';
import * as notesFile from '../../../src/ingest/notes.ts';
import { poolAuthorityPda } from '../../../src/venues/pda.ts';
import { PROGRAMS, WSOL } from '../../../src/venues/programs.ts';
import {
  CPMM_SWAP,
  DFLOW_LINE,
  DFLOW_TWO_PART,
  ERR_6001,
  LAUNCHLAB_TRADE,
  MULTI_HOP,
  MULTI_HOP_SHAPES,
  ZERO32,
  accClose,
  accInit,
  addr,
  curveTrade,
  foreignEvent,
  frame,
  hopMint,
  hopPool,
  knownEvent,
  logLine,
  note,
  noteLines,
  otherProgram,
  poolTrade,
  synth,
  synthOffCurve,
  synthSig,
  topLevel,
  tradeEvent,
  venueFrame,
  type NoteItem,
  type NoteSpec,
} from '../fomo/flow-fixtures.ts';
import { buildSwapPool } from '../venues/layouts.ts';
import {
  BASE,
  LAM,
  NO_COUNTS,
  Rig,
  T0,
  TAGGER,
  TOK,
  USER,
  WSOL_KEY,
  canonicalCreator,
  counts,
  countsOver,
  curveBuy,
  curveLeg,
  feedAt,
  foreign,
  gap,
  liveRig,
  mintKey,
  mintOf,
  ofCode,
  poolAnswer,
  poolBuy,
  poolBuyLeg,
  poolKey,
  poolOf,
  poolSell,
  poolSellLeg,
  sameGaps,
  tagOf,
  userKey,
  userTag,
  type Did,
  type Foreign,
  type PoolAnswer,
} from './notes-fixtures.ts';

// ---------------------------------------------------------------- the types (s.20.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
interface ContractCounts {
  readonly notes: number;
  readonly accepted: number;
  readonly duplicates: number;
  readonly ahead: number;
  readonly stale: number;
  readonly late: number;
  readonly unreadable: number;
  readonly broken: number;
  readonly truncated: number;
  readonly failed: number;
  readonly failedWithEvents: number;
  readonly markerNotes: number;
  readonly overLimit: number;
  readonly family: Readonly<Record<'pump' | 'other' | 'unknown', number>>;
  readonly router: Readonly<Record<'dflow' | 'okx-router' | 'jupiter-v6' | 'direct' | 'other', number>>;
  readonly legs: Readonly<Record<'total' | 'multi' | 'zeroFee' | 'noUserRouter' | 'noUserPda' | 'nonSol' | 'pending' | 'resolved' | 'unresolved' | 'sizeIncomplete' | 'foreign', number>>;
  readonly decode: { readonly legs: number; readonly decoded: number };
  readonly venue: {
    readonly unknown: { readonly pump: number; readonly pumpswap: number };
    readonly newer: { readonly pump: number; readonly pumpswap: number };
    readonly known: number;
  };
  readonly oddData: number;
}
interface ContractIngest {
  tick(i: { readonly notes: readonly LogsNote[]; readonly stats: StreamStats; readonly asked: number; readonly feedSlot: Slot | null; readonly monoMs: number }): IngestCounts;
  pendingPools(): readonly Address[];
  learnPools(answer: readonly { readonly pool: Address; readonly owner: Address | null; readonly data: Uint8Array | null }[] | 'failed', monoMs: number): IngestCounts;
  oldestPendingMono(): number | null;
  delivered(t: Tag): 'counted' | 'uncounted' | null;
  ledger(): GapLedger;
}
interface ContractLeg {
  readonly mint: Address;
  readonly monoMs: number;
  readonly slot: Slot;
  readonly late: boolean;
  readonly venue: 'pump-curve' | 'pumpswap';
  readonly side: 'buy' | 'sell';
  readonly userTag: Tag | null;
  readonly tokens: ReturnType<typeof TOK>;
  readonly lamports: ReturnType<typeof LAM> | null;
  readonly quote: 'sol' | 'other';
}
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<IngestCounts, ContractCounts>,
  true satisfies Same<Ingest, ContractIngest>,
  true satisfies Same<FlowLeg, ContractLeg>,
  true satisfies Same<FlowSink, { add(l: FlowLeg): void; gap(g: GapEvent): void; leftOut(l: LeftOut): void; expire(monoMs: number): void }>,
  true satisfies Same<LeftOut, { readonly mint: Address; readonly monoMs: number; readonly why: 'unsized' | 'other' }>,
  true satisfies Same<IngestDeps, { readonly tagger: Tagger; readonly firstSeen: Pick<FirstSeenBook, 'see'>; readonly flow: FlowSink }>,
  true satisfies Same<ReturnType<typeof createIngest>, Ingest>,
];

// ---------------------------------------------------------------- short forms

const MIN = 60_000;
/** A successful note of one direct curve buy of coin i. */
const buyNote = (i: number, o: NoteSpec = {}): NoteSpec => ({ frames: [curveTrade(curveBuy(i))], ...o });
/** A successful note of these frames under Jupiter. */
const via = (...frames: readonly NoteItem[]): readonly NoteItem[] => [frame('jupiter-v6', frames)];
const nothing = (d: Did): void => assert.deepEqual([d.adds, d.outs, d.seen], [[], [], []], 'no leg in a window or left out, no first-seen');
/** The entry of a leg of coin i kept out of the windows, received at `m` (P149). */
const out = (i: number, m: number, why: LeftOut['why'] = 'other'): LeftOut => ({ mint: mintOf(i), monoMs: m, why });
const SHARED = synthOffCurve('okx-shared', 1);
const QUOTE = synth('notes-quote', 1);
/** A good second note after a bad one: its leg must still arrive. */
const NEXT = 90;
const at = (m: number, spec: NoteSpec | Foreign): Did => liveRig().tick(m, [spec]);

// ---------------------------------------------------------------- the module

describe('ingest/notes.ts: the module (s.20.1)', () => {
  it('exports createIngest and NOTE_RULES and nothing else at run time; the types are the design\'s (checked by tsc)', () => {
    assert.deepEqual(Object.keys(notesFile).sort(), ['NOTE_RULES', 'createIngest']);
    assert.equal(TYPES_PINNED.length, 7);
  });

  it('NOTE_RULES is exactly the ten numbers of s.20.1 and P147\'s legsPerTick and charsPerTick, frozen', () => {
    assert.deepEqual({ ...NOTE_RULES }, {
      maxPerDrain: 100,
      legsPerTick: 200,
      charsPerTick: 800_000,
      aheadSlots: 150,
      staleSlots: 150,
      lateSlots: 10,
      dedupeMax: 20_000,
      dedupeTtlMs: 900_000,
      poolCacheMax: 1_024,
      poolBatchMax: 25,
      pendingMaxMs: 60_000,
      pendingMax: 5_000,
    });
    assert.ok(Object.isFrozen(NOTE_RULES));
  });

  it('a new reader is frozen and holds nothing; two readers share nothing', () => {
    const a = new Rig();
    assert.ok(Object.isFrozen(a.ingest));
    const fresh = (r: Rig): void => assert.deepEqual([r.pools(), r.ingest.oldestPendingMono(), r.ingest.ledger().open(), r.tipAt(T0)], [[], null, [], null]);
    fresh(a);
    const d = a.tick(T0, [buyNote(1), { frames: via(poolTrade(poolBuy(2))) }]);
    assert.equal(a.pools().length, 1);
    const b = new Rig();
    fresh(b);
    assert.equal(b.ingest.delivered(tagOf(d.notes[0] as LogsNote)), null);
    assert.equal(a.ingest.ledger(), a.ingest.ledger(), 'one ledger');
  });

  it('a quiet drain counts nothing and hands out nothing but expire(now) (P110)', () => {
    new Rig().quiet(T0, T0 + 5_000, 250);
  });

  it('tick reads each field of its input once', () => {
    const reads: Record<string, number> = {};
    const input: Record<string, unknown> = { notes: [], stats: new Rig().stats, asked: 1, feedSlot: feedAt(T0), monoMs: T0 };
    const watched = Object.defineProperties({}, Object.fromEntries(Object.keys(input).map((k) => [k, { enumerable: true, get: () => ((reads[k] = (reads[k] ?? 0) + 1), input[k]) }])));
    new Rig().ingest.tick(watched as Parameters<Ingest['tick']>[0]);
    assert.deepEqual(reads, { notes: 1, stats: 1, asked: 1, feedSlot: 1, monoMs: 1 });
  });
});

// ---------------------------------------------------------------- slot judgement (step 5; P98)

type Verdict = 'accepted' | 'late' | 'ahead' | 'stale';
const M1 = T0 + 2_000;
const M2 = T0 + 3_000;
/** What becomes of a note at `s` with the feed at `F`, after accepted notes at `before` in the drain before it. */
function judge(F: bigint | null, before: readonly bigint[], s: bigint): Verdict {
  const r = liveRig();
  const first = r.tick(M1, before.map((x, i) => buyNote(i, { slot: x })), { feed: F });
  assert.equal(first.counts.accepted, before.length, 'the notes before it are accepted');
  const d = r.tick(M2, [buyNote(NEXT, { slot: s })], { feed: F });
  const c = d.counts;
  const tag = tagOf(d.notes[0] as LogsNote);
  if (c.accepted === 1) {
    const late = c.late === 1;
    assert.deepEqual(d.adds, [curveLeg(NEXT, M2, { slot: s as Slot, late })], 'its leg goes out with its own slot and `late`');
    assert.deepEqual([d.gaps, d.seen, r.ingest.delivered(tag)], [[], [mintOf(NEXT)], 'counted']);
    assert.deepEqual([c.ahead, c.stale], [0, 0]);
    return late ? 'late' : 'accepted';
  }
  nothing(d);
  assert.equal(r.ingest.delivered(tag), null, 'a dropped note was never delivered');
  assert.deepEqual([c.ahead + c.stale, c.late, c.markerNotes, c.family], [1, 0, 0, NO_COUNTS.family]);
  const what = c.ahead === 1 ? 'ahead' : 'stale';
  assert.deepEqual(d.gaps.map((g) => [g.code, g.count, g.fromMono, g.toMono]), [[`${what}-note`, 1, M1, M2]]);
  const [g] = d.gaps;
  assert.ok(g !== undefined && (g.fromSlot === null || g.fromSlot <= s) && (g.toSlot === null || g.toSlot >= s), "the gap holds the note's own slot (P104)");
  return what;
}

describe('slot judgement (s.20.2 step 5, P98)', () => {
  const S = BASE + 10_000n;

  it('ahead, F known: F + 150 accepted, F + 151 ahead (P: `>=`)', () => {
    assert.equal(judge(S, [], S + 150n), 'accepted');
    assert.equal(judge(S, [], S + 151n), 'ahead');
    assert.equal(judge(S, [], S), 'accepted');
  });

  it('ahead is judged against F alone when F is known: accepted notes never raise the bound (P: H used)', () => {
    assert.equal(judge(S, [S + 150n], S + 151n), 'ahead');
    assert.equal(judge(S, [S + 100n, S + 150n], S + 300n), 'ahead');
    assert.equal(judge(S, [S - 100n], S + 60n), 'accepted', 'nor lower it');
  });

  it('ahead, F unknown: against H, the highest accepted slot of the generation: H + 150 accepted, H + 151 ahead', () => {
    assert.equal(judge(null, [S], S + 150n), 'accepted');
    assert.equal(judge(null, [S], S + 151n), 'ahead');
    assert.equal(judge(null, [S - 40n, S, S - 5n], S + 151n), 'ahead');
    assert.equal(judge(null, [S - 40n, S, S - 5n], S + 150n), 'accepted', 'the highest, not the last');
  });

  it('stale: below F - 150; F - 150 itself is accepted', () => {
    assert.equal(judge(S, [], S - 150n), 'accepted');
    assert.equal(judge(S, [], S - 151n), 'stale');
    assert.equal(judge(S, [], 0n), 'stale');
  });

  it('stale is judged against the newer of F and H (P: F alone; the lower of the two)', () => {
    // the feed trails the notes: H = F + 100
    assert.equal(judge(S, [S + 100n], S - 50n), 'late');
    assert.equal(judge(S, [S + 100n], S - 51n), 'stale', 'F alone would take it: F - 51');
    // the feed is ahead of the notes: H = F - 100
    assert.equal(judge(S, [S - 100n], S - 150n), 'late');
    assert.equal(judge(S, [S - 100n], S - 151n), 'stale', 'the lower of the two would take it: H - 51');
  });

  it('stale, F unknown: against H', () => {
    assert.equal(judge(null, [S], S - 150n), 'late');
    assert.equal(judge(null, [S], S - 151n), 'stale');
  });

  it('late: W - 10 is not, W - 11 is; W is the highest accepted slot, never the feed', () => {
    for (const F of [S, null, S + 120n]) {
      assert.equal(judge(F, [S], S - 10n), 'accepted', `F ${String(F)}`);
      assert.equal(judge(F, [S], S - 11n), 'late', `F ${String(F)}`);
      assert.equal(judge(F, [S - 30n, S, S - 20n], S - 11n), 'late');
    }
    assert.equal(judge(S, [], S - 100n), 'accepted', 'no note accepted yet: no W');
  });

  it('F and H unknown: the generation\'s first note is accepted, whatever its slot', () => {
    assert.equal(judge(null, [], 0n), 'accepted');
    assert.equal(judge(null, [], (1n << 63n) - 1n), 'accepted');
  });

  it('H starts again with a new generation (P: the old one kept), W does not', () => {
    const next = (F: bigint | null, s: bigint, then?: bigint): readonly [number, number, number, number] => {
      const r = liveRig();
      r.tick(M1, [buyNote(1, { slot: S + 150n })], { feed: F === null ? null : S });
      const d = r.tick(M2, [buyNote(2, { slot: s, round: 2 }), ...(then === undefined ? [] : [buyNote(3, { slot: then, round: 2 })])], { feed: F, stats: { generation: 3, 'logs.rounds': 2 } });
      return [d.counts.accepted, d.counts.late, d.counts.ahead, d.counts.stale];
    };
    assert.deepEqual(next(null, S + 90_000n), [1, 0, 0, 0], 'F unknown: far above the old H');
    assert.deepEqual(next(null, S - 90_000n), [1, 1, 0, 0], 'far below it: late, as W is over all generations');
    assert.deepEqual(next(null, S + 90_000n, S + 90_150n), [2, 0, 0, 0]);
    assert.deepEqual(next(null, S + 90_000n, S + 90_151n), [1, 0, 1, 0], 'then against its own H');
    assert.deepEqual(next(null, S - 90_000n, S - 90_151n), [1, 1, 0, 1]);
    assert.deepEqual(next(S, S - 1n), [1, 1, 0, 0], 'F known: the old H (F + 150) would call it stale');
  });

  it('two drops of one kind are one event that holds both slots; stale and ahead are two events (P104, P107)', () => {
    const r = liveRig();
    const F = feedAt(M1);
    const d = r.tick(M1, [buyNote(1, { slot: F - 5_000n }), buyNote(2, { slot: F - 9_000n }), buyNote(3, { slot: F + 7_000n }), buyNote(4, { slot: F + 200n })]);
    assert.deepEqual(d.counts, counts({ notes: 4, ahead: 2, stale: 2 }));
    nothing(d);
    const [stale] = ofCode(d.gaps, 'stale-note');
    const [ahead] = ofCode(d.gaps, 'ahead-note');
    assert.equal(d.gaps.length, 2);
    assert.deepEqual([stale?.count, stale?.fromMono, stale?.toMono, stale?.fromSlot], [2, T0 + 1_000, M1, F - 9_000n]);
    assert.deepEqual([ahead?.count, ahead?.fromMono, ahead?.toMono, ahead?.fromSlot], [2, T0 + 1_000, M1, feedAt(T0 + 1_000) - 150n]);
    assert.deepEqual([stale?.toSlot, ahead?.toSlot], [F + 7_150n, F + 7_150n], '150 above the highest slot a note of the drain names (P120)');
  });

  it('a duplicate is not accepted, so its slot moves neither H nor W', () => {
    const r = liveRig();
    const signature = synthSig('notes-copy-high', 1);
    const d = r.tick(M1, [buyNote(1, { slot: S, signature }), buyNote(1, { slot: S + 100n, signature }), buyNote(2, { slot: S + 151n }), buyNote(3, { slot: S + 89n })], { feed: null });
    assert.deepEqual([d.counts.accepted, d.counts.duplicates, d.counts.ahead, d.counts.late], [2, 1, 1, 0]);
  });

  it('R122: a copy that has become stale is stale with its gap, not a duplicate (the steps\' order)', () => {
    const r = liveRig();
    const S0 = feedAt(M1);
    const signature = synthSig('notes-stale-copy', 1);
    r.tick(M1, [buyNote(1, { slot: S0, signature })], { feed: S0 });
    const d = r.tick(M2, [buyNote(1, { slot: S0, signature })], { feed: S0 + 151n });
    assert.deepEqual(d.counts, counts({ notes: 1, stale: 1 }));
    assert.equal(ofCode(d.gaps, 'stale-note').length, 1);
    assert.equal(r.ingest.delivered(tagOf(d.notes[0] as LogsNote)), 'counted', 'the first copy still counts');
  });
});

// ---------------------------------------------------------------- the drain's tip (P103)

describe("the drain's tip in the slot ring (s.20.3, P103)", () => {
  const S = BASE + 10_000n;
  const tip = (F: bigint | null, earlier: readonly bigint[], now: readonly bigint[]): Slot | null => {
    const r = liveRig();
    r.tick(M1, earlier.map((s, i) => buyNote(i, { slot: s })), { feed: S });
    const d = r.tick(M2, now.map((s, i) => buyNote(20 + i, { slot: s })), { feed: F });
    assert.equal(d.counts.accepted, now.length);
    return r.tipAt(M2);
  };

  it('is the highest of F, W and the drain\'s own notes, whichever that is', () => {
    assert.equal(tip(S, [], []), S, 'F');
    assert.equal(tip(S, [S - 3n], [S - 2n]), S);
    assert.equal(tip(S, [S + 90n], []), S + 90n, 'W, from an earlier drain');
    assert.equal(tip(S, [S + 90n], [S + 40n, S + 120n, S + 7n]), S + 120n, 'a note of this drain (P: the tip before its notes)');
  });

  it('F unknown: the notes and W; with no note in the drain it is null though W is known (P: the last known one kept)', () => {
    assert.equal(tip(null, [], [S - 4n, S + 6n]), S + 6n);
    assert.equal(tip(null, [S + 90n], [S + 5n]), S + 90n);
    assert.equal(tip(null, [S + 90n], []), null);
    assert.equal(tip(null, [], []), null);
  });

  it('a gap ending at a drain of unknown tip has no slot there, and is never excused', () => {
    const r = liveRig();
    const d = r.tick(M1, [], { feed: null, stats: { 'logs.late': 2 } });
    sameGaps(d.gaps, [gap('late-id', T0 + 1_000, M1, 2, { to: null })]);
    const e = r.tick(M2, [], { stats: { 'logs.late': 3 } });
    sameGaps(e.gaps, [gap('late-id', M1, M2, 1, { from: null })]);
  });

  it('after an outage of 1,000 slots the new-generation gap\'s toSlot is above every new note (P: W before the drain recorded)', () => {
    for (const known of [true, false]) {
      const r = liveRig(T0 + 30_000);
      const L = T0 + 30_000;
      const old = feedAt(L);
      r.tick(L + 1_000, [buyNote(1, { slot: old })], { feed: old });
      r.tick(L + 2_000, [], { feed: known ? old : null, stats: { state: 'backoff', generation: 2, 'logs.live': 0 } });
      r.tick(L + 400_000, [], { feed: known ? old : null, stats: { state: 'connecting', generation: 3 } });
      const back = L + 401_000;
      const d = r.tick(back, [buyNote(2, { slot: old + 1_000n, round: 2 }), buyNote(3, { slot: old + 1_004n, round: 2 })], { feed: known ? old + 1_002n : null, stats: { state: 'live', 'logs.live': 1, 'logs.rounds': 2 } });
      const [e] = ofCode(d.gaps, 'new-generation');
      assert.deepEqual(e, gap('new-generation', L + 1_000 - 15_000, back, 1, { to: old + 1_004n + 150n }), known ? 'F known' : 'F unknown');
      assert.equal(d.counts.accepted, 2);
    }
  });

  // P120: what a drain's tip is, by the note that names a slot; M1 holds one accepted note at S, `sig` its signature
  const sig = synthSig('notes-tip', 1);
  const unreadable = (s: bigint): Foreign => foreign((n) => ({ ...n, signature: 'x' }), { slot: s });
  const cloned = (s: bigint): Foreign => foreign((n) => ({ ...n, logs: n.logs.map((l) => ({ ...l })) }), buyNote(1, { slot: s }));
  /** The tip of a drain of `items`, and the slots of a loss over it and of one over the quiet drain after it. */
  function after(F: bigint | null, items: readonly (NoteSpec | Foreign)[]): readonly [bigint | null, bigint | null | undefined, bigint | null | undefined] {
    const r = liveRig();
    r.tick(M1, [buyNote(1, { slot: S, signature: sig })], { feed: S });
    const [here] = ofCode(r.tick(M2, items, { feed: F, stats: { 'logs.late': 1 } }).gaps, 'late-id');
    const [next] = ofCode(r.tick(M2 + 1_000, [], { feed: S + 5n, stats: { 'logs.late': 2 } }).gaps, 'late-id');
    assert.ok(here !== undefined && next !== undefined);
    assert.equal(here.fromSlot, r.tipAt(M2) !== null && (r.tipAt(M2) ?? 0n) < S ? (r.tipAt(M2) ?? 0n) - 150n : S - 150n);
    return [r.tipAt(M2), here.toSlot, next.fromSlot];
  }

  it('P120, F known: a dropped note raises neither the tip nor the next gap\'s start (P: raised), and the gap that ends at its drain reaches 150 above it (P: the tip alone)', () => {
    const cases: readonly (readonly [string, NoteSpec | Foreign, bigint])[] = [
      ['ahead by one', buyNote(2, { slot: S + 151n }), S + 151n],
      ['far ahead', buyNote(2, { slot: S + 90_000n }), S + 90_000n],
      ['no signature to read', unreadable(S + 90n), S + 90n],
      ['a copy', buyNote(1, { slot: S + 90n, signature: sig }), S + 90n],
      ['stale', buyNote(2, { slot: S - 151n }), S],
    ];
    for (const [label, item, named] of cases) {
      assert.deepEqual(after(S, [item]), [S, named + 150n, S - 150n], label);
      assert.deepEqual(after(S, [item, buyNote(3, { slot: S + 20n })]), [S + 20n, (named > S + 20n ? named : S + 20n) + 150n, S - 130n], `${label}, a good note after it`);
      assert.deepEqual(after(S, [buyNote(3, { slot: S + 20n }), item]), [S + 20n, (named > S + 20n ? named : S + 20n) + 150n, S - 130n], `${label}, a good note before it`);
    }
  });

  it('P120, F unknown: a drain with no good note has no tip, whatever its notes name: a copy alone (P: a copy raises it), a stale, an ahead or an unreadable one', () => {
    for (const item of [buyNote(1, { slot: S, signature: sig }), buyNote(1, { slot: S + 90n, signature: sig }), buyNote(2, { slot: S - 151n }), buyNote(2, { slot: S + 151n }), unreadable(S)]) {
      assert.deepEqual(after(null, [item]), [null, null, null]);
    }
    assert.deepEqual(after(null, [buyNote(1, { slot: S + 90n, signature: sig }), buyNote(2, { slot: S - 9n })]), [S, S + 240n, S - 150n], 'with one good note: W, and what the copy names');
  });

  it('P120, F unknown: the bound rises with each good note of the drain, as in the judgement itself', () => {
    assert.deepEqual(after(null, [buyNote(2, { slot: S + 150n }), buyNote(3, { slot: S + 300n }), buyNote(4, { slot: S + 450n })]), [S + 450n, S + 600n, S + 300n]);
    assert.deepEqual(after(null, [buyNote(2, { slot: S + 150n }), buyNote(3, { slot: S + 301n })]), [S + 150n, S + 451n, S]);
    const twin = synthSig('notes-tip-twin', 1);
    assert.deepEqual(after(null, [buyNote(2, { slot: S + 10n, signature: twin }), buyNote(2, { slot: S + 60n, signature: twin })]), [S + 10n, S + 210n, S - 140n], 'a copy of a note of the same drain');
  });

  it('P120: a good note is good though it cannot be used: failed, broken, truncated, or with lines that are not the parser\'s', () => {
    const lines = noteLines([curveTrade(curveBuy(2))]).length;
    for (const item of [buyNote(2, { slot: S + 40n, err: ERR_6001 }), buyNote(2, { slot: S + 40n, broken: true }), buyNote(2, { slot: S + 40n, truncate: lines - 1 }), cloned(S + 40n)]) {
      assert.deepEqual(after(null, [item]), [S + 40n, S + 190n, S - 110n]);
    }
  });

  it('P120: a new generation\'s first note is good whatever its slot when F is unknown; a copy whose first is over 15 minutes old is good again', () => {
    const r = liveRig();
    r.tick(M1, [buyNote(1, { slot: S, signature: sig })], { feed: S });
    r.tick(M2, [buyNote(2, { slot: S + 9_000n, round: 2 })], { feed: null, stats: { generation: 3, 'logs.rounds': 2 } });
    assert.equal(r.tipAt(M2), S + 9_000n);
    const again = (m: number): Slot | null => {
      const x = new Rig();
      x.tick(T0, [buyNote(1, { slot: S, signature: sig })], { feed: S });
      x.tick(m, [buyNote(1, { slot: S, signature: sig })], { feed: null });
      return x.tipAt(m);
    };
    assert.deepEqual([again(T0 + 900_000), again(T0 + 900_001)], [null, S]);
  });

  it('P121: a feed that goes back gives a gap that holds both ends (P: each end from its own drain, running backwards)', () => {
    const r = liveRig();
    r.tick(M1, [], { feed: S });
    const back = r.tick(M2, [], { feed: S - 1_000n, stats: { 'logs.late': 1 } });
    sameGaps(back.gaps, [gap('late-id', M1, M2, 1, { from: S - 1_150n, to: S + 150n })]);
    const on = r.tick(M2 + 1_000, [], { feed: S - 990n, stats: { 'logs.late': 2 } });
    sameGaps(on.gaps, [gap('late-id', M2, M2 + 1_000, 1, { from: S - 1_150n, to: S - 840n })]);
  });

  it('P121: a feed that falls silent while the notes are far behind it: both ends too, with the note\'s own slot in its gap', () => {
    const r = liveRig();
    r.tick(M1, [], { feed: S });
    const d = r.tick(M2, [buyNote(1, { slot: S - 700n, broken: true })], { feed: null, stats: { 'logs.late': 1 } });
    assert.equal(d.counts.accepted, 1);
    sameGaps(d.gaps, [gap('late-id', M1, M2, 1, { from: S - 850n, to: S + 150n }), gap('note-broken', M1, M2, 1, { from: S - 850n, to: S + 150n })]);
  });

  it('P120: the highest slot there is, in a dropped or an unreadable note, never throws out of the tick; its gap holds it', () => {
    const top = (1n << 63n) - 1n;
    const r = liveRig();
    const d = r.tick(M1, [buyNote(1, { slot: top }), foreign((n) => ({ ...n, signature: 'x' }), { slot: top }), buyNote(NEXT)], { stats: { 'logs.late': 1 } });
    assert.deepEqual([d.counts.ahead, d.counts.unreadable, d.counts.accepted], [1, 1, 1]);
    assert.deepEqual(d.adds, [curveLeg(NEXT, M1)]);
    for (const code of ['ahead-note', 'note-unreadable'] as const) {
      const [g] = ofCode(d.gaps, code);
      assert.ok(g !== undefined && g.toSlot !== null && g.toSlot >= top, code);
    }
    assert.equal(ofCode(d.gaps, 'late-id').length, 1);
    assert.equal(r.tick(M2, [buyNote(2)]).counts.accepted, 1, 'and the next drain reads on');
  });
});

// ---------------------------------------------------------------- dedupe (step 6; C25, C28, P94)

describe('dedupe by signature (s.20.2 step 6, C25, C28)', () => {
  const signature = synthSig('notes-dedupe', 1);

  it('the same signature with other lines, sub, round and generation is a duplicate: dropped, counted, no gap (P: compared by lines)', () => {
    const cases: readonly (readonly [string, NoteSpec, NoteSpec])[] = [
      ['in the same drain', {}, {}],
      ['other lines', {}, { frames: [curveTrade(curveBuy(2))] }],
      ['another sub', {}, { sub: 1 }],
      ['another slot', {}, { slot: feedAt(M1) - 3n }],
      ['a failed copy', {}, { err: ERR_6001 }],
    ];
    for (const [label, a, b] of cases) {
      const r = liveRig();
      const d = r.tick(M1, [buyNote(1, { signature, ...a }), buyNote(1, { signature, ...b }), buyNote(NEXT)]);
      assert.deepEqual(d.counts, counts({ notes: 3, accepted: 2, duplicates: 1, markerNotes: 2, family: { pump: 2 }, router: { direct: 2 }, legs: { total: 2 }, decode: { legs: 2, decoded: 2 } }), label);
      assert.deepEqual([d.adds, d.seen, d.gaps], [[curveLeg(1, M1), curveLeg(NEXT, M1)], [mintOf(1), mintOf(NEXT)], []], label);
    }
  });

  it('across drains, rounds and generations', () => {
    const r = liveRig();
    r.tick(M1, [buyNote(1, { signature })]);
    const round = r.tick(M2, [buyNote(2, { signature, round: 2 })]);
    assert.equal(round.counts.duplicates, 1);
    nothing(round);
    sameGaps(round.gaps, [gap('new-round', M1, M2)], "the ledger's own gap only");
    const gen = r.tick(M2 + 1_000, [buyNote(3, { signature, round: 3 }), buyNote(4, { round: 3 })], { stats: { generation: 3, 'logs.rounds': 3 } });
    assert.deepEqual([gen.counts.duplicates, gen.counts.accepted], [1, 1]);
    assert.deepEqual(gen.adds, [curveLeg(4, M2 + 1_000)]);
    assert.equal(ofCode(gen.gaps, 'new-generation').length, 2, 'opened and closed; nothing for the duplicate');
    assert.equal(gen.gaps.length, 2);
  });

  it('C28: the same lines under two signatures are two trades', () => {
    const d = liveRig().tick(M1, [buyNote(1), buyNote(1)]);
    assert.deepEqual([d.counts.accepted, d.counts.duplicates], [2, 0]);
    assert.deepEqual([d.adds, d.seen], [[curveLeg(1, M1), curveLeg(1, M1)], [mintOf(1), mintOf(1)]]);
  });

  it('an entry lives 900,000 ms, inclusive, from its own note; 1 ms later it is gone with no note arriving (P94, D13; P: no expiry); a duplicate does not renew it (R122)', () => {
    const r = new Rig();
    const [S, end] = [BASE, T0 + 900_000];
    const first = r.tick(T0, [buyNote(1, { signature, slot: S })], { feed: S });
    const tag = tagOf(first.notes[0] as LogsNote);
    assert.equal(r.tick(T0 + 800_000, [buyNote(1, { signature, slot: S })], { feed: S }).counts.duplicates, 1);
    assert.equal(r.tick(end, [buyNote(1, { signature, slot: S })], { feed: S }).counts.duplicates, 1, 'at exactly 15 minutes');
    assert.equal(r.ingest.delivered(tag), 'counted');
    r.tick(end + 1, [], { feed: S });
    assert.equal(r.ingest.delivered(tag), null, '1 ms more');
    const again = r.tick(end + 2, [buyNote(1, { signature, slot: S })], { feed: S });
    assert.deepEqual([again.counts.accepted, again.counts.duplicates], [1, 0]);
  });

  it('an entry that expires in the very drain its copy comes in is gone before the copy is judged', () => {
    const r = new Rig();
    r.tick(T0, [buyNote(1, { signature, slot: BASE })], { feed: BASE });
    assert.equal(r.tick(T0 + 900_001, [buyNote(1, { signature, slot: BASE })], { feed: BASE }).counts.accepted, 1);
  });
});

describe('dedupe: at most 20,000 entries (s.20.2 step 6)', () => {
  const MAX = 20_000;
  /** 19,998 notes at BASE, then two more, each its own signature; built once. */
  const many = Array.from({ length: MAX - 2 }, (_v, i) => note({ seq: i + 1, slot: BASE, signature: synthSig('notes-many', i) }));

  /** The map filled with the notes above and two at `last`, each batch 10 ms after the other; F as given all along. */
  function full(feed: bigint | null, last: readonly [bigint, bigint]): { readonly r: Rig; readonly m: number } {
    const r = new Rig();
    let m = T0;
    for (let i = 0; i < many.length; i += 500) {
      const d = r.tick(m, many.slice(i, i + 500), { feed });
      assert.deepEqual([d.counts.accepted, d.gaps], [d.notes.length, []]);
      m += 10;
    }
    for (const s of last) {
      const d = r.tick(m, [{ slot: s }], { feed });
      assert.deepEqual([d.counts.accepted, d.gaps], [1, []], '20,000 entries fit');
      m += 10;
    }
    return { r, m };
  }
  const known = (r: Rig, i: number): unknown => r.ingest.delivered(tagOf(many[i] as LogsNote));
  const what = (d: Did): unknown => d.gaps.map((g) => [g.code, g.count, g.fromMono, g.toMono]);

  it('the 20,001st evicts the oldest entry, no other; that is a hard dedupe-overflow gap unless a copy of it would be stale (P: inverted; R123)', () => {
    const { r, m } = full(BASE, [BASE, BASE]);
    assert.equal(known(r, 0), 'counted');
    const a = r.tick(m, [{ slot: BASE }], { feed: BASE + 149n });
    assert.deepEqual([a.counts.accepted, what(a)], [1, [['dedupe-overflow', 1, m - 10, m]]], 'the entry is at F - 149');
    assert.deepEqual([known(r, 0), known(r, 1)], [null, 'counted'], 'the oldest only');

    const b = r.tick(m + 10, [{ slot: BASE + 150n }], { feed: BASE + 150n });
    const copy = r.tick(m + 20, [{ signature: synthSig('notes-many', 1), slot: BASE }], { feed: BASE + 150n });
    assert.equal(copy.counts.accepted, 1, 'R123: the evicted note, sent again at exactly F - 150, is accepted a second time');
    assert.deepEqual(what(b), [['dedupe-overflow', 1, m, m + 10]], 'R123: so its eviction is a gap');

    const c = r.tick(m + 30, [{ slot: BASE + 1n }], { feed: BASE + 151n });
    assert.deepEqual([c.counts.accepted, what(c)], [1, []], 'the entry is at F - 151: a copy is stale, nothing can count twice');
    assert.deepEqual([known(r, 3), known(r, 4)], [null, 'counted']);
    const d = r.tick(m + 40, [{ slot: BASE + 140n }, { slot: BASE + 140n }, { slot: BASE + 140n }], { feed: BASE + 140n });
    assert.deepEqual(what(d), [['dedupe-overflow', 3, m + 30, m + 40]], 'one event per drain, its count the evictions');
  });

  it('F unknown: judged against W', () => {
    const { r, m } = full(null, [BASE, BASE + 100n]);
    const near = r.tick(m, [{ slot: BASE + 100n }], { feed: null });
    assert.deepEqual([near.counts.accepted, what(near)], [1, [['dedupe-overflow', 1, m - 10, m]]], 'the entry is at W - 100');
    for (const [k, s] of [250n, 300n].entries()) {
      assert.equal(r.tick(m + 10 + 10 * k, [{ slot: BASE + s }], { feed: null }).counts.accepted, 1);
    }
    const far = r.tick(m + 30, [{ slot: BASE + 300n }], { feed: null });
    assert.deepEqual([far.counts.accepted, what(far)], [1, []], 'the entry is at W - 300');
  });
});

// ---------------------------------------------------------------- the try/catch (step 2; C30)

const throwing = (n: LogsNote, field: keyof LogsNote): unknown =>
  Object.defineProperties({}, Object.fromEntries(Object.entries(n).map(([k, v]) => [k, k === field ? { enumerable: true, get: () => { throw new Error('a getter that throws'); } } : { enumerable: true, value: v }])));
const sigOf = (length: number): Signature => base58Of(Uint8Array.from({ length }, (_v, i) => (i * 7 + 3) & 255)) as Signature;

describe('each note in its own try/catch (s.20.2 step 2, C30)', () => {
  const FROM = T0 + 1_000;
  /**
   * What is no note, or no whole one, and when it fails: 'early' before its slot is judged (the slot is known), 'late'
   * after it entered the dedupe map (its tag is known), 'none' with no slot to read; 'either' at a field's one read,
   * whenever that is: only that it counts as unreadable alone and never as delivered is pinned.
   */
  const BAD: readonly (readonly ['early' | 'late' | 'none' | 'either', string, (n: LogsNote) => unknown])[] = [
    ['late', 'a cloned line', (n) => ({ ...n, logs: n.logs.map((l) => ({ ...l })) })],
    ['late', 'lines that crossed a thread', (n) => ({ ...n, logs: n.logs.map(() => ({})) })],
    ['late', 'a line that is plain text', (n) => ({ ...n, logs: ['Program log: a'] })],
    ['late', 'a list with a hole', (n) => ({ ...n, logs: Object.assign([...n.logs], { length: n.logs.length + 1 }) })],
    ['late', 'lines that are no list', (n) => ({ ...n, logs: null })],
    ['late', 'more lines than the parser takes', (n) => ({ ...n, logs: Array.from({ length: 2_049 }, () => n.logs[0]) })],
    ['either', 'a throwing getter: logs', (n) => throwing(n, 'logs')],
    ['either', 'a throwing getter: err', (n) => throwing(n, 'err')],
    ['either', 'no err field (P: read as a failed note, its legs dropped in silence)', (n) => ({ ...n, err: undefined })],
    ['either', 'a throwing getter: sub', (n) => throwing(n, 'sub')],
    ['early', 'a signature that is not base58', (n) => ({ ...n, signature: 'x0' })],
    ['early', 'a signature of 63 bytes', (n) => ({ ...n, signature: sigOf(63) })],
    ['early', 'a signature of 65 bytes', (n) => ({ ...n, signature: sigOf(65) })],
    ['early', 'a signature of 32 bytes', (n) => ({ ...n, signature: sigOf(32) })],
    ['early', 'a signature that is no text', (n) => ({ ...n, signature: 5 })],
    ['early', 'an empty signature', (n) => ({ ...n, signature: '' })],
    ['either', 'a throwing getter: signature', (n) => throwing(n, 'signature')],
    ['either', 'a throwing getter: seq', (n) => throwing(n, 'seq')],
    ['either', 'a throwing getter: round', (n) => throwing(n, 'round')],
    ['either', 'a throwing getter: generation', (n) => throwing(n, 'generation')],
    ['early', 'a seq that is NaN', (n) => ({ ...n, seq: Number.NaN })],
    ['none', 'a throwing getter: slot', (n) => throwing(n, 'slot')],
    ['none', 'a slot that is a number', (n) => ({ ...n, slot: Number(n.slot) })],
    ['none', 'a slot below 0', (n) => ({ ...n, slot: -1n })],
    ['none', 'a slot past 2^63 - 1', (n) => ({ ...n, slot: 1n << 63n })],
    ['none', 'no slot', (n) => ({ ...n, slot: undefined })],
    ['none', 'null', () => null],
    ['none', 'undefined', () => undefined],
    ['none', 'a number', () => 7],
    ['none', 'an empty object', () => ({})],
    ['none', 'a proxy that throws at everything', () => new Proxy({}, { get: () => { throw new Error('trap'); }, has: () => { throw new Error('trap'); } })],
  ];

  for (const [when, label, make] of BAD) {
    it(`${label}: one note-unreadable over (the last drain, this one], and the next note is read (P: the tick ends)`, () => {
      const r = liveRig();
      // unreadable before its slot is judged: far below the interval, so that the gap must be widened to hold it (P104)
      const own = when === 'early' ? feedAt(M1) - 5_000n : feedAt(M1);
      const d = r.tick(M1, [foreign(make, buyNote(1, { slot: own })), buyNote(NEXT)]);
      assert.deepEqual([d.counts.notes, d.counts.unreadable, d.counts.accepted, d.counts.stale], [2, 1, 1, 0]);
      assert.deepEqual([d.counts.family.pump, d.counts.legs.total, d.counts.failed, d.counts.markerNotes], [1, 1, 0, 1], 'nothing else of it is counted (R121)');
      sameGaps(ofCode(d.gaps, 'note-unreadable'), [gap('note-unreadable', FROM, M1, 1, when === 'early' ? { from: own } : {})]);
      const known = r.ingest.delivered(tagOf(d.notes[0] as LogsNote));
      if (when === 'either') {
        assert.deepEqual([d.adds.at(-1), d.seen.at(-1)], [curveLeg(NEXT, M1), mintOf(NEXT)], 'the next note arrives');
        assert.notEqual(known, 'counted');
      } else {
        assert.deepEqual([d.adds, d.seen], [[curveLeg(NEXT, M1)], [mintOf(NEXT)]], 'the next note arrives, nothing of the bad one');
        assert.equal(known, when === 'late' ? 'uncounted' : null);
      }
      assert.equal(r.tick(M2, [buyNote(2)]).counts.unreadable, 0, 'once');
    });
  }

  it('what the ledger said of the note before the throw is kept: its jump, the close of a new generation', () => {
    const r = liveRig();
    r.tick(M1, [buyNote(1)]);
    const d = r.tick(M2, [foreign((n) => ({ ...n, signature: 'x' }), { seq: 5, round: 2 })], { stats: { generation: 3, 'logs.rounds': 2 } });
    const from = M1 - 15_000;
    sameGaps(d.gaps, [gap('seq-jump', M1, M2, 3), gap('new-generation', from, null, 1, { from: null }), gap('new-generation', from, M2, 1, { from: null }), gap('note-unreadable', M1, M2)]);
  });

  /** The real tagger, but one input is refused. */
  const refusing = (domain: TagDomain, bytes: Uint8Array): Tagger => ({
    tag: (d, b): Tag => {
      if (d === domain && b.length === bytes.length && b.every((x, i) => x === bytes[i])) {
        throw new TypeError('refused');
      }
      return TAGGER.tag(d, b);
    },
  });

  it('a refusing tagger: a user (the note is known, uncounted, no leg of it out) or the signature (the note is not known)', () => {
    const signature = synthSig('notes-refused', 1);
    for (const [tagger, delivered] of [[refusing('user', userKey(7)), 'uncounted'], [refusing('sig', signature), null]] as const) {
      const r = new Rig(tagger).quiet(T0, FROM);
      const d = r.tick(M1, [{ signature, frames: [curveTrade(curveBuy(1)), curveTrade(curveBuy(2, { user: userKey(7) }))] }, buyNote(NEXT)]);
      assert.deepEqual([d.counts.unreadable, d.counts.accepted], [1, 1]);
      assert.deepEqual([d.adds, d.seen], [[curveLeg(NEXT, M1)], [mintOf(NEXT)]]);
      sameGaps(d.gaps, [gap('note-unreadable', FROM, M1)]);
      assert.equal(r.ingest.delivered(TAGGER.tag('sig', signature)), delivered);
    }
  });

  it('R121: a throw of `see` or of `flow.add`: the note is unreadable, never "counted" (its leg may be lost), and the next note goes on', () => {
    for (const what of ['see', 'add'] as const) {
      const r = liveRig();
      let left = 1;
      r.before = (w) => {
        if (w === what && left > 0) {
          left -= 1;
          throw new Error('the book is broken');
        }
      };
      const d = r.tick(M1, [buyNote(1), buyNote(NEXT)]);
      assert.deepEqual([d.counts.unreadable, d.counts.accepted, d.counts.family.pump], [1, 1, 1], what);
      assert.deepEqual(d.adds, [curveLeg(NEXT, M1)], what);
      sameGaps(d.gaps, [gap('note-unreadable', FROM, M1)], what);
      assert.equal(r.ingest.delivered(tagOf(d.notes[0] as LogsNote)), 'uncounted', what);
    }
  });

  it('a drain of nothing but bad notes ends, one event with their count (P107)', () => {
    const d = liveRig().tick(M1, Array.from({ length: 40 }, () => foreign(() => null)));
    assert.deepEqual(d.counts, counts({ notes: 40, unreadable: 40 }));
    sameGaps(d.gaps, [gap('note-unreadable', FROM, M1, 40)]);
  });
});

// ---------------------------------------------------------------- delivered (step 9)

describe('delivered: what the audit asks (s.20.2 step 9, P84)', () => {
  const cut = noteLines([curveTrade(curveBuy(1))]).length;
  const CASES: readonly (readonly [string, NoteSpec, 'counted' | 'uncounted'])[] = [
    ['a trade', buyNote(1), 'counted'],
    ['a note with no trade', { frames: [frame('system')] }, 'counted'],
    ['a failed note', buyNote(1, { err: ERR_6001 }), 'counted'],
    ['a broken note', buyNote(1, { broken: true }), 'uncounted'],
    ['a truncated note, though its leg goes out (R131)', { frames: [curveTrade(curveBuy(1)), frame('system')], truncate: cut }, 'uncounted'],
    ['a failed and truncated note', { frames: [curveTrade(curveBuy(1)), frame('system')], truncate: cut, err: ERR_6001 }, 'uncounted'],
  ];
  for (const [label, spec, want] of CASES) {
    it(`${label}: ${want}`, () => {
      const r = liveRig();
      const d = r.tick(M1, [spec]);
      assert.equal(d.counts.accepted, 1);
      assert.equal(r.ingest.delivered(tagOf(d.notes[0] as LogsNote)), want);
    });
  }

  it('answers across generations (P: per generation), and for a duplicate as its first copy: a second copy never makes a note counted (R122)', () => {
    const r = liveRig();
    const d = r.tick(M1, [buyNote(1), buyNote(2, { broken: true })]);
    const [good, bad] = d.notes as readonly [LogsNote, LogsNote];
    const again = r.tick(M2, [foreign((n) => ({ ...good, seq: n.seq, round: 2, generation: 3 })), foreign((n) => ({ ...note(buyNote(2)), signature: bad.signature, slot: n.slot, seq: n.seq, round: 2, generation: 3 }))], { stats: { generation: 3, 'logs.rounds': 2 } });
    assert.deepEqual([again.counts.duplicates, again.adds], [2, []]);
    r.tick(M2 + 1_000, [buyNote(3, { round: 3 })], { stats: { generation: 5, 'logs.rounds': 3 } });
    assert.deepEqual([r.ingest.delivered(tagOf(good)), r.ingest.delivered(tagOf(bad))], ['counted', 'uncounted']);
  });

  it('null for a note never seen, one the ledger dropped (a seq at or below the last), and one of a tick that threw', () => {
    const r = liveRig();
    r.tick(M1, [buyNote(1), buyNote(2)]);
    const d = r.tick(M2, [buyNote(3, { seq: 1, signature: synthSig('notes-old-seq', 1) })]);
    assert.deepEqual(d.counts, counts({ notes: 1 }), 'in no count but `notes` (s.20.2 step 3)');
    nothing(d);
    sameGaps(d.gaps, [gap('seq-jump', M1, M2)]);
    assert.equal(r.ingest.delivered(tagOf(d.notes[0] as LogsNote)), null);
    assert.equal(r.ingest.delivered(TAGGER.tag('sig', synthSig('notes-never', 1))), null);
    const [lost] = r.bad(M2 + 1_000, [buyNote(4)], { asked: Number.NaN });
    assert.equal(r.ingest.delivered(tagOf(lost as LogsNote)), null);
  });
});

// ---------------------------------------------------------------- legs out (step 10; L1 to L11)

/** One accepted note of one direct, decoded pump-family leg. */
const ONE: IngestCounts = counts({ notes: 1, accepted: 1, markerNotes: 1, family: { pump: 1 }, router: { direct: 1 }, legs: { total: 1 }, decode: { legs: 1, decoded: 1 } });
interface Shape {
  readonly name: string;
  readonly spec: NoteSpec;
  readonly seen: readonly Address[];
  readonly adds: readonly FlowLeg[];
  /** None unless given (P149). */
  readonly outs?: readonly LeftOut[];
  readonly counts: IngestCounts;
  /** None unless given. */
  readonly gaps?: readonly GapEvent[];
}
/** 3h-1: the gap of a note in which something did not decode. */
const UNDECODED: readonly GapEvent[] = [gap('note-undecoded', T0 + 1_000, M1)];
const nonSol = (i: number): Uint8Array => curveBuy(i, { quoteMint: QUOTE, solAmount: 0n, quoteAmount: 777n });
const SHAPES: readonly Shape[] = [
  { name: 'a SOL curve buy', spec: buyNote(1), seen: [mintOf(1)], adds: [curveLeg(1, M1)], counts: ONE },
  {
    name: 'a DFlow curve sell at FOMO\'s top level, the accumulators around it',
    spec: { frames: topLevel(frame('dflow', [DFLOW_LINE, accInit('pump'), curveTrade(curveBuy(1, { isBuy: 0, ixName: 'sell' })), accClose('pump')])) },
    seen: [mintOf(1)],
    adds: [curveLeg(1, M1, { side: 'sell' })],
    counts: countsOver(ONE, { router: { direct: 0, dflow: 1 }, venue: { known: 2 } }),
  },
  {
    name: 'two trades of one coin: two legs, `see` once per leg',
    spec: { frames: via(curveTrade(curveBuy(1)), curveTrade(curveBuy(1, { isBuy: 0, tokenAmount: 9n, solAmount: 8n, user: userKey(2) }))) },
    seen: [mintOf(1), mintOf(1)],
    adds: [curveLeg(1, M1), curveLeg(1, M1, { side: 'sell', tokens: TOK(9n), lamports: LAM(8n), userTag: userTag(userKey(2)) })],
    counts: countsOver(ONE, { router: { direct: 0, 'jupiter-v6': 1 }, legs: { total: 2 }, decode: { legs: 2, decoded: 2 } }),
  },
  { name: 'L7, a non-SOL curve leg: in the window without lamports', spec: { frames: [curveTrade(nonSol(1))] }, seen: [mintOf(1)], adds: [curveLeg(1, M1, { quote: 'other', lamports: null })], counts: countsOver(ONE, { legs: { nonSol: 1 } }) },
  { name: 'L8, a zero-fee curve leg: first-seen, and left out as other (P149; P)', outs: [out(1, M1)], spec: { frames: [curveTrade(curveBuy(1, { fee: 0n, creatorFee: 0n }))] }, seen: [mintOf(1)], adds: [], counts: countsOver(ONE, { legs: { zeroFee: 1 } }) },
  { name: 'L8, no protocol fee but a creator fee: in the window', spec: { frames: [curveTrade(curveBuy(1, { fee: 0n, creatorFee: 30n }))] }, seen: [mintOf(1)], adds: [curveLeg(1, M1)], counts: ONE },
  {
    name: 'L6, a completing buy has no size: first-seen, and left out as unsized (P149; P); the note\'s other frame is a leg as any',
    outs: [out(1, M1, 'unsized')],
    spec: { frames: [curveTrade(curveBuy(1), knownEvent('pump', 'CompleteEvent')), curveTrade(curveBuy(2))] },
    seen: [mintOf(1), mintOf(2)],
    adds: [curveLeg(2, M1)],
    counts: countsOver(ONE, { legs: { total: 2, sizeIncomplete: 1 }, decode: { legs: 2, decoded: 1 }, venue: { known: 1 } }),
  },
  {
    name: 'L4, an OKX-routed leg: in the window with no user',
    spec: { frames: [frame('okx-router', [curveTrade(curveBuy(1, { user: SHARED }))])] },
    seen: [mintOf(1)],
    adds: [curveLeg(1, M1, { userTag: null })],
    counts: countsOver(ONE, { router: { direct: 0, 'okx-router': 1 }, legs: { noUserRouter: 1 } }),
  },
  { name: 'L5, a user off the curve: in the window with no user', spec: { frames: [curveTrade(curveBuy(1, { user: SHARED }))] }, seen: [mintOf(1)], adds: [curveLeg(1, M1, { userTag: null })], counts: countsOver(ONE, { legs: { noUserPda: 1 } }) },
  { name: 'L2, a multi-hop curve leg: first-seen, and left out as other (P149; P)', outs: [out(1, M1)], spec: { frames: [curveTrade(curveBuy(1, { ixName: MULTI_HOP }))] }, seen: [mintOf(1)], adds: [], counts: countsOver(ONE, { legs: { multi: 1 } }) },
  {
    name: 'P149: a completing buy of several hops is unsized: that says more than its hops (P: other)',
    spec: { frames: [curveTrade(curveBuy(1, { ixName: MULTI_HOP }), knownEvent('pump', 'CompleteEvent')), curveTrade(curveBuy(2))] },
    seen: [mintOf(1), mintOf(2)],
    adds: [],
    outs: [out(1, M1, 'unsized'), out(2, M1)],
    counts: countsOver(ONE, { legs: { total: 2, multi: 2, sizeIncomplete: 1 }, decode: { legs: 2, decoded: 1 }, venue: { known: 1 } }),
  },
  {
    name: 'P149: a completing buy without fees is unsized too',
    spec: { frames: [curveTrade(curveBuy(1, { fee: 0n, creatorFee: 0n }), knownEvent('pump', 'CompleteEvent'))] },
    seen: [mintOf(1)],
    adds: [],
    outs: [out(1, M1, 'unsized')],
    counts: countsOver(ONE, { legs: { zeroFee: 1, sizeIncomplete: 1 }, decode: { decoded: 0 }, venue: { known: 1 } }),
  },
  { name: 'a longer event: decoded, counted as newer', spec: { frames: [curveTrade(curveBuy(1, { extra: new Uint8Array(8) }))] }, seen: [mintOf(1)], adds: [curveLeg(1, M1)], counts: countsOver(ONE, { venue: { newer: { pump: 1 } } }) },
  {
    name: 'L3, a failed note with a TradeEvent and a BuyEvent: neither window nor first-seen (P), nothing waits',
    spec: { frames: [frame('dflow', [curveTrade(curveBuy(1)), poolTrade(poolBuy(2))])], err: ERR_6001 },
    seen: [],
    adds: [],
    counts: counts({ notes: 1, accepted: 1, markerNotes: 1, failed: 1, failedWithEvents: 1, family: { pump: 1 }, router: { dflow: 1 } }),
  },
  { name: 'a failed note without events', spec: { frames: via(frame('spl-token')), err: 'AccountInUse' }, seen: [], adds: [], counts: counts({ notes: 1, accepted: 1, markerNotes: 1, failed: 1, family: { other: 1 }, router: { 'jupiter-v6': 1 } }) },
  { name: 'only listed non-trade events', spec: { frames: [accInit('pumpswap')] }, seen: [], adds: [], counts: counts({ notes: 1, accepted: 1, markerNotes: 1, family: { other: 1 }, router: { direct: 1 }, venue: { known: 1 } }) },
  { name: 'L1, a CPMM and a LaunchLab event in other programs\' frames', spec: { frames: [frame(otherProgram(1), [CPMM_SWAP, LAUNCHLAB_TRADE])] }, seen: [], adds: [], counts: counts({ notes: 1, accepted: 1, markerNotes: 1, family: { other: 1 }, router: { other: 1 } }) },
  { name: "DFlow's two-part line: odd data, never a leg", spec: { frames: [frame('dflow', [DFLOW_TWO_PART])] }, seen: [], adds: [], counts: counts({ notes: 1, accepted: 1, markerNotes: 1, family: { other: 1 }, router: { dflow: 1 }, oddData: 1 }) },
  { name: 'an event outside the lists: a note-undecoded gap (3h-1)', gaps: UNDECODED, spec: { frames: [venueFrame('pumpswap', [foreignEvent('0102030405060708', 40)])] }, seen: [], adds: [], counts: counts({ notes: 1, accepted: 1, markerNotes: 1, family: { unknown: 1 }, router: { direct: 1 }, decode: { legs: 1 }, venue: { unknown: { pumpswap: 1 } } }) },
  { name: 'a trade event cut short: a note-undecoded gap (3h-1)', gaps: UNDECODED, spec: { frames: [curveTrade(curveBuy(1).slice(0, 100))] }, seen: [], adds: [], counts: counts({ notes: 1, accepted: 1, markerNotes: 1, family: { pump: 1 }, router: { direct: 1 }, decode: { legs: 1 } }) },
  { name: 'a note of the second subscription is no marker note (R125)', spec: buyNote(1, { sub: 1 }), seen: [mintOf(1)], adds: [curveLeg(1, M1)], counts: countsOver(ONE, { markerNotes: 0 }) },
];

describe('which legs reach the first-seen book and the flow book (s.20.2 step 10, s.20.5), and the whole counts of each', () => {
  for (const s of SHAPES) {
    it(s.name, () => {
      const d = at(M1, s.spec);
      assert.deepEqual(d.seen, s.seen, 'see');
      assert.deepEqual(d.adds, s.adds, 'add: the exact FlowLeg, no other');
      assert.deepEqual(d.outs, s.outs ?? [], 'leftOut: which leg, when and why, no other');
      assert.deepEqual(d.counts, s.counts);
      assert.deepEqual(d.gaps, s.gaps ?? []);
    });
  }

  it('a broken note: no leg, though its lines held events; one note-broken gap with its slot (P84)', () => {
    const own = feedAt(M1) - 149n;
    const d = at(M1, buyNote(1, { broken: true, slot: own }));
    nothing(d);
    assert.deepEqual(d.counts, counts({ notes: 1, accepted: 1, markerNotes: 1, broken: 1, family: { unknown: 1 }, router: { other: 1 }, decode: { legs: 1 } }));
    sameGaps(d.gaps, [gap('note-broken', T0 + 1_000, M1, 1, { from: feedAt(T0 + 1_000) - 150n < own ? feedAt(T0 + 1_000) - 150n : own })]);
  });

  it('R131: a truncated note: the legs before the cut go out, one note-truncated gap', () => {
    const whole = [curveTrade(curveBuy(1)), curveTrade(curveBuy(2))];
    const d = at(M1, { frames: whole, truncate: noteLines(whole.slice(0, 1)).length });
    assert.deepEqual([d.adds, d.seen], [[curveLeg(1, M1)], [mintOf(1)]]);
    assert.deepEqual(d.counts, countsOver(ONE, { truncated: 1 }));
    sameGaps(d.gaps, [gap('note-truncated', T0 + 1_000, M1)]);
    const empty = at(M1, { frames: whole, truncate: 0 });
    assert.deepEqual(empty.counts, counts({ notes: 1, accepted: 1, markerNotes: 1, truncated: 1, family: { unknown: 1 }, router: { other: 1 }, decode: { legs: 1 } }));
  });

  it('several notes in one drain: their legs in the notes\' order, each once', () => {
    const d = liveRig().tick(M1, [buyNote(3), buyNote(1), { frames: [frame('system')] }, buyNote(2)]);
    assert.deepEqual([d.adds, d.seen], [[curveLeg(3, M1), curveLeg(1, M1), curveLeg(2, M1)], [mintOf(3), mintOf(1), mintOf(2)]]);
    assert.deepEqual(d.gaps, []);
  });

  it('the real FirstSeenBook: stamped with its own clock at the call, for a waiting pool leg at its release (P91); never for a failed note', () => {
    let clock = 7_000_000;
    const book = new FirstSeenBook({ nowMs: () => clock });
    const ingest = createIngest({ tagger: TAGGER, firstSeen: book, flow: { add: () => undefined, gap: () => undefined, leftOut: () => undefined, expire: () => undefined } });
    const r = new Rig();
    const { given } = r.build(T0, [buyNote(1), buyNote(2, { err: ERR_6001 }), { frames: via(poolTrade(poolBuy(3))) }, { frames: [curveTrade(curveBuy(4, { ixName: MULTI_HOP }))] }]);
    ingest.tick({ notes: given, stats: r.stats, asked: 1, feedSlot: feedAt(T0), monoMs: T0 });
    assert.deepEqual([1, 2, 3, 4].map((i) => book.firstSeenMono(mintOf(i))), [7_000_000, null, null, 7_000_000]);
    clock = 7_004_000;
    ingest.learnPools([poolAnswer(3)], T0 + 5_000);
    assert.deepEqual([1, 3].map((i) => book.firstSeenMono(mintOf(i))), [7_000_000, 7_004_000], 'stamped now, not back-dated to its note (s.20.11)');
    assert.equal(book.size(), 3);
  });
});

// ---------------------------------------------------------------- P147: work has limits

/** A note of `n` single-hop curve buys of coin i under Jupiter, all by the same on-curve user. */
const trades = (n: number, i: number, o: NoteSpec = {}): NoteSpec => ({ frames: via(...Array.from({ length: n }, () => curveTrade(curveBuy(i)))), ...o });
const deliveredOf = (r: Rig, d: Did): readonly unknown[] => d.notes.map((n) => r.ingest.delivered(tagOf(n)));

describe('P147: a note of more than 32 trades', () => {
  const FROM = T0 + 1_000;

  it('33 trades: no leg, no first-seen, nothing left out; accepted, uncounted, one over-limit gap that is not hard, no note-undecoded; 32 are read (P: >= for >)', () => {
    const r = liveRig();
    const d = r.tick(M1, [trades(33, 1), buyNote(NEXT)]);
    assert.deepEqual(d.counts, counts({ notes: 2, accepted: 2, overLimit: 1, markerNotes: 2, family: { pump: 2 }, router: { 'jupiter-v6': 1, direct: 1 }, legs: { total: 1 }, decode: { legs: 2, decoded: 1 } }), 'reading R357');
    assert.deepEqual([d.adds, d.outs, d.seen], [[curveLeg(NEXT, M1)], [], [mintOf(NEXT)]]);
    sameGaps(d.gaps, [gap('over-limit', FROM, M1)]);
    assert.ok(!HARD_GAPS.includes('over-limit'));
    assert.deepEqual(deliveredOf(r, d), ['uncounted', 'counted']);
    const under = liveRig().tick(M1, [trades(32, 1)]);
    assert.deepEqual([under.adds.length, under.counts.overLimit, under.gaps], [32, 0, []]);
  });

  it('beside trades that did not decode and an unknown event there is still the one gap; its slot is held (P104)', () => {
    // the feed fell by 200 slots and a newer good note raised the tip by 150: the interval starts at F, the note is lower
    const F = feedAt(FROM) - 200n;
    const own = F - 149n;
    const spec = { frames: via(...Array.from({ length: 33 }, () => curveTrade(curveBuy(1))), curveTrade(curveBuy(1).slice(0, 100)), venueFrame('pump', [foreignEvent('0102030405060708', 40)])), slot: own };
    const d = liveRig().tick(M1, [spec, buyNote(NEXT, { slot: F + 150n })], { feed: F });
    sameGaps(d.gaps, [gap('over-limit', FROM, M1, 1, { from: own, to: feedAt(FROM) + 150n })]);
    assert.deepEqual([d.counts.overLimit, d.counts.venue.unknown.pump, d.counts.accepted], [1, 1, 2]);
  });

  it('a failed note with 33 is no loss: counted, no gap', () => {
    const r = liveRig();
    const d = r.tick(M1, [trades(33, 1, { err: ERR_6001 })]);
    assert.deepEqual([d.counts.overLimit, d.counts.failedWithEvents, d.gaps, deliveredOf(r, d)], [0, 1, [], ['counted']]);
    nothing(d);
  });
});

describe('P147: once a tick has built 200 legs its other notes are not parsed', () => {
  const FROM = T0 + 1_000;
  const six = (i = 1): readonly NoteSpec[] => Array.from({ length: 6 }, () => trades(32, i));

  it('at 200 the next note is not read, at 199 it still is, with up to 32 more (P: > for >=; looked at after the parse)', () => {
    const full = liveRig().tick(M1, [...six(), trades(8, 2), buyNote(NEXT)]);
    assert.deepEqual([full.adds.length, full.counts.legs.total, full.counts.overLimit, full.counts.accepted], [200, 200, 1, 7]);
    assert.ok(!full.seen.includes(mintOf(NEXT)));
    const near = liveRig().tick(M1, [...six(), trades(7, 2), trades(32, 3), buyNote(NEXT)]);
    assert.deepEqual([near.adds.length, near.counts.overLimit, near.counts.accepted], [231, 1, 8], 'the most a tick builds');
    const under = liveRig().tick(M1, [...six(), trades(7, 2), buyNote(NEXT)]);
    assert.deepEqual([under.adds.length, under.counts.overLimit, under.gaps], [200, 0, []]);
  });

  it('the notes after it: in `notes` and `overLimit` only (reading R357), uncounted, one gap a drain with their count and slots; the next tick reads on (P: a gap a note; the limit for good)', () => {
    const r = liveRig();
    const F = feedAt(M1);
    const d = r.tick(M1, [...six(), trades(8, 2), buyNote(3, { slot: F - 150n }), { frames: [frame('system')] }, buyNote(4, { broken: true }), buyNote(5, { err: ERR_6001, sub: 1 })]);
    assert.deepEqual(d.counts, counts({ notes: 11, accepted: 7, overLimit: 4, markerNotes: 7, family: { pump: 7 }, router: { 'jupiter-v6': 7 }, legs: { total: 200 }, decode: { legs: 200, decoded: 200 } }));
    sameGaps(d.gaps, [gap('over-limit', FROM, M1, 4)], 'the lowest slot of the four is within the interval');
    assert.deepEqual(deliveredOf(r, d), [...Array.from({ length: 7 }, () => 'counted'), 'uncounted', 'uncounted', 'uncounted', 'uncounted']);
    const e = r.tick(M2, [...six(6), trades(7, 6), buyNote(NEXT)]);
    assert.deepEqual([e.adds.length, e.counts.overLimit, e.gaps], [200, 0, []], 'a new tick, a new count of legs');
  });

  it('a note of 33 trades and the notes a full tick did not read are one gap', () => {
    const d = liveRig().tick(M1, [trades(33, 1), ...six(), trades(8, 2), buyNote(NEXT)]);
    assert.equal(d.counts.overLimit, 2);
    sameGaps(d.gaps, [gap('over-limit', FROM, M1, 2)]);
  });

  it('they are judged and remembered as ever: ahead, stale, a copy and one without a signature keep their own count and gap; a skipped one raises the tip, and its own copy is a duplicate later, still uncounted', () => {
    const r = liveRig();
    const F = feedAt(M1);
    const [first, skipped] = [synthSig('notes-limit', 1), synthSig('notes-limit', 2)];
    const d = r.tick(M1, [
      trades(8, 2, { signature: first }),
      ...six(),
      buyNote(3, { slot: F + 151n }),
      buyNote(4, { slot: F - 151n }),
      buyNote(5, { signature: first }),
      foreign((n) => ({ ...n, signature: 'x' })),
      buyNote(6, { slot: F + 60n, signature: skipped }),
    ]);
    assert.deepEqual([d.counts.ahead, d.counts.stale, d.counts.duplicates, d.counts.unreadable, d.counts.overLimit, d.counts.accepted], [1, 1, 1, 1, 1, 7]);
    assert.deepEqual([...d.gaps].map((g) => `${g.code} ${String(g.count)}`).sort(), ['ahead-note 1', 'note-unreadable 1', 'over-limit 1', 'stale-note 1']);
    assert.equal(r.tipAt(M1), F + 60n, 'its slot is good (R134)');
    const again = r.tick(M2, [buyNote(6, { slot: F + 60n, signature: skipped })]);
    assert.deepEqual([again.counts.duplicates, again.adds], [1, []]);
    assert.equal(r.ingest.delivered(TAGGER.tag('sig', skipped)), 'uncounted');
  });

  it('every leg built counts, not only those in a window (reading R359): waiting, foreign and left-out ones (P)', () => {
    const okx = (n: number, event: Uint8Array): NoteSpec => ({ frames: [frame('okx-router', Array.from({ length: n }, () => frame('pumpswap', [event])))] });
    const r = liveRig();
    r.learn([poolAnswer(3, { index: 1 })], M1 - 1);
    const free = { frames: via(...Array.from({ length: 32 }, () => curveTrade(curveBuy(1, { fee: 0n, creatorFee: 0n })))) };
    const d = r.tick(M1, [okx(32, poolBuy(2)), okx(32, poolBuy(2)), okx(32, poolBuy(3)), okx(32, poolBuy(3)), free, free, okx(8, poolBuy(2)), buyNote(NEXT)]);
    assert.deepEqual([d.counts.legs.pending, d.counts.legs.foreign, d.counts.legs.zeroFee, d.outs.length, d.counts.overLimit], [72, 64, 64, 64, 1]);
    assert.deepEqual(d.adds, []);
  });
});

/** The characters of a note's lines, by this file's own sum. */
const charsOf = (n: LogsNote): number => n.logs.reduce((a, l) => a + untrustedText(l).length, 0);
/** A note of exactly `total` characters: these frames, then a system frame with one long log line; no trade of its own. */
function wordy(total: number, o: NoteSpec = {}): NoteSpec {
  const make = (pad: number): NoteSpec => ({ ...o, frames: [...(o.frames ?? []), frame('system', [logLine('x'.repeat(pad))])] });
  const spec = make(total - charsOf(note(make(0))));
  assert.equal(charsOf(note(spec)), total);
  return spec;
}

describe('P147: once a tick has parsed 800,000 characters of log text its other notes are not parsed', () => {
  const FROM = T0 + 1_000;
  const long = (n: number, total = 50_000, o: NoteSpec = {}): readonly NoteSpec[] => Array.from({ length: n }, () => wordy(total, o));

  it('at 800,000 the next note is not read; one character under it still is, whole, though it crosses the line (P: > for >=; the crossing note skipped); the notes before hold no trade', () => {
    const r = liveRig();
    const full = r.tick(M1, [...long(16), buyNote(NEXT), buyNote(NEXT + 1)]);
    assert.deepEqual(full.counts, counts({ notes: 18, accepted: 16, overLimit: 2, markerNotes: 16, family: { other: 16 }, router: { other: 16 } }));
    nothing(full);
    sameGaps(full.gaps, [gap('over-limit', FROM, M1, 2)], 'one gap a drain');
    assert.deepEqual(deliveredOf(r, full), [...Array.from({ length: 16 }, () => 'counted'), 'uncounted', 'uncounted']);
    const s = liveRig();
    const near = s.tick(M1, [...long(15), wordy(49_999), wordy(60_000, { frames: [curveTrade(curveBuy(NEXT))] }), buyNote(1)]);
    assert.deepEqual([near.adds, near.counts.accepted, near.counts.overLimit], [[curveLeg(NEXT, M1)], 17, 1]);
    assert.deepEqual(deliveredOf(s, near).slice(-2), ['counted', 'uncounted']);
    sameGaps(near.gaps, [gap('over-limit', FROM, M1)]);
  });

  it('the next tick starts at 0 again (P: the sum over the reader\'s life)', () => {
    const r = liveRig();
    assert.equal(r.tick(M1, [...long(16), buyNote(1)]).counts.overLimit, 1);
    for (const m of [M2, M2 + 250, M2 + 500]) {
      const d = r.tick(m, [...long(15), buyNote(NEXT)]);
      assert.deepEqual([d.adds, d.counts.accepted, d.counts.overLimit, d.gaps], [[curveLeg(NEXT, m)], 16, 0, []]);
    }
  });

  it('copies, notes ahead or stale and one without a signature add nothing (P: summed before the judgement or the dedupe)', () => {
    const r = liveRig();
    const F = feedAt(M1);
    const signature = synthSig('notes-chars', 1);
    const d = r.tick(M1, [
      wordy(400_000, { signature }),
      ...long(3, 400_000, { signature }),
      ...long(3, 400_000, { slot: F + 151n }),
      ...long(3, 400_000, { slot: F - 151n }),
      foreign((n) => ({ ...n, signature: 'x' }), wordy(400_000)),
      wordy(399_999),
      buyNote(NEXT),
      buyNote(1),
    ]);
    assert.deepEqual([d.counts.accepted, d.counts.duplicates, d.counts.ahead, d.counts.stale, d.counts.unreadable, d.counts.overLimit], [3, 3, 3, 3, 1, 1]);
    assert.deepEqual(d.adds, [curveLeg(NEXT, M1)], 'the first two notes and nothing else: 799,999');
  });

  it('they are judged and remembered as ever while the text is full: ahead, stale and a copy keep their own count and gap; the skipped one is a duplicate later, still uncounted', () => {
    const r = liveRig();
    const F = feedAt(M1);
    const [first, skipped] = [synthSig('notes-chars', 2), synthSig('notes-chars', 3)];
    const d = r.tick(M1, [wordy(50_000, { signature: first }), ...long(15), buyNote(3, { slot: F + 151n }), buyNote(4, { slot: F - 151n }), buyNote(5, { signature: first }), buyNote(6, { slot: F + 60n, signature: skipped })]);
    assert.deepEqual([d.counts.ahead, d.counts.stale, d.counts.duplicates, d.counts.overLimit, d.counts.accepted], [1, 1, 1, 1, 16]);
    assert.deepEqual([...d.gaps].map((g) => `${g.code} ${String(g.count)}`).sort(), ['ahead-note 1', 'over-limit 1', 'stale-note 1']);
    assert.equal(r.tipAt(M1), F + 60n, 'its slot is good (R134)');
    const again = r.tick(M2, [buyNote(6, { slot: F + 60n, signature: skipped })]);
    assert.deepEqual([again.counts.duplicates, again.adds], [1, []]);
    assert.equal(r.ingest.delivered(TAGGER.tag('sig', skipped)), 'uncounted');
  });

  it('a broken, a cut, a failed note and one of 33 trades add their whole text (R366)', () => {
    const cut = noteLines(wordy(1_000).frames ?? []).length;
    const kinds: readonly (readonly [string, NoteSpec])[] = [
      ['broken', wordy(400_000, { broken: true })],
      ['cut', { ...wordy(1_000), truncate: cut - 1, tail: [`Program log: ${'x'.repeat(400_000)}`] }],
      ['failed', wordy(400_000, { err: ERR_6001 })],
      ['33 trades', { frames: [...(trades(33, 1).frames ?? []), ...(wordy(400_000).frames ?? [])] }],
    ];
    for (const [what, spec] of kinds) {
      const d = liveRig().tick(M1, [spec, spec, buyNote(NEXT)]);
      assert.equal(d.counts.accepted, 2, what);
      assert.deepEqual([d.adds, d.counts.overLimit], [[], what === '33 trades' ? 3 : 1], what);
      assert.equal(ofCode(d.gaps, 'over-limit').length, 1, `${what}: one gap`);
    }
  });

  it('100 ordinary notes of about 7,000 characters are read whole, and so are 100 of 8,000: the last one reaches the line', () => {
    for (const size of [6_943, 7_000, 8_000]) {
      const r = liveRig();
      const d = r.tick(M1, Array.from({ length: 100 }, (_v, i) => wordy(size, { frames: via(curveTrade(curveBuy(i))) })));
      assert.deepEqual([d.counts.accepted, d.counts.overLimit, d.adds.length, d.gaps], [100, 0, 100, []], String(size));
      assert.ok(deliveredOf(r, d).every((x) => x === 'counted'));
    }
  });

  it('either limit ends the reading of a tick: 200 legs with little text, much text with few legs; all of it one gap', () => {
    const legs = liveRig().tick(M1, [...Array.from({ length: 6 }, () => trades(32, 1)), trades(8, 2), wordy(1_000), buyNote(NEXT)]);
    assert.deepEqual([legs.adds.length, legs.counts.accepted, legs.counts.overLimit], [200, 7, 2]);
    const text = liveRig().tick(M1, [trades(33, 1), trades(32, 1), ...long(16), buyNote(NEXT)]);
    // the two notes with trades hold about 69,000 characters: 15 of the 16 long ones are read
    assert.deepEqual([text.adds.length, text.counts.accepted, text.counts.overLimit], [32, 17, 3]);
    sameGaps(text.gaps, [gap('over-limit', FROM, M1, 3)]);
  });
});

describe('P147: a hostile drain ends (one curve check takes 0.36 ms: 12,000 would take over 4 s)', () => {
  /** 100 notes of these frames, each its own signature; the characters of one. */
  const hostile = (r: Rig, spec: NoteSpec): { readonly list: readonly LogsNote[]; readonly chars: number } => {
    const base = note({ ...spec, slot: feedAt(M1), generation: r.stats.generation, seq: 1 });
    return { list: Array.from({ length: 100 }, (_v, i) => Object.freeze({ ...base, seq: i + 1, signature: base58Of(synthSig('notes-hostile', i)) as Signature })), chars: charsOf(base) };
  };
  const timed = (r: Rig, list: readonly LogsNote[]): Did => {
    const start = performance.now();
    const d = r.tick(M1, list);
    const ms = performance.now() - start;
    assert.ok(ms < 2_000, `took ${String(Math.round(ms))} ms`);
    return d;
  };

  it('100 notes with 120 trades each build no leg, and within 2 s (P: the users looked at first); so do 100 with 60, the most that fits in one message', () => {
    for (const n of [120, 60]) {
      const r = liveRig();
      const { list, chars } = hostile(r, trades(n, 1));
      const read = Math.ceil(800_000 / chars);
      assert.ok(n === 120 || chars < 65_536);
      const d = timed(r, list);
      assert.deepEqual([d.counts.accepted, d.counts.overLimit, d.counts.legs.total, d.counts.decode], [read, 100, 0, { legs: read, decoded: 0 }]);
      nothing(d);
      sameGaps(d.gaps, [gap('over-limit', T0 + 1_000, M1, 100)]);
    }
  });

  it('100 notes with 32 each build 224 legs, at most 231, and within 2 s; the 93 others are not read', () => {
    const r = liveRig();
    const d = timed(r, hostile(r, trades(32, 1)).list);
    assert.deepEqual([d.adds.length, d.counts.accepted, d.counts.overLimit], [224, 7, 93]);
  });

  it('100 notes of 400 empty frames, of unknown events and of log lines: what fits in 800,000 characters is read, within 2 s', () => {
    const floods: readonly (readonly [string, readonly NoteItem[]])[] = [
      ['empty frames', Array.from({ length: 400 }, () => frame('system'))],
      ['unknown events', [venueFrame('pump', Array.from({ length: 400 }, () => foreignEvent('0102030405060708', 40)))]],
      ['log lines', [frame('system', Array.from({ length: 2_000 }, () => logLine('0123456789')))]],
    ];
    for (const [what, frames] of floods) {
      const r = liveRig();
      const { list, chars } = hostile(r, { frames });
      const read = Math.ceil(800_000 / chars);
      assert.ok(read < 100 && chars < 65_536, `${what}: ${String(chars)} characters`);
      const d = timed(r, list);
      assert.deepEqual([d.counts.accepted, d.counts.overLimit], [read, 100 - read], what);
      nothing(d);
    }
  });
});

// ---------------------------------------------------------------- P149: what a window left out is told

describe('P149: flow.leftOut', () => {
  it('nothing of a failed or a broken note is told; a truncated one tells what came before the cut', () => {
    const free = curveTrade(curveBuy(1, { fee: 0n, creatorFee: 0n }));
    assert.deepEqual(at(M1, { frames: [free], err: ERR_6001 }).outs, []);
    assert.deepEqual(at(M1, { frames: [free], broken: true }).outs, []);
    assert.deepEqual(at(M1, { frames: [free, frame('system')], truncate: noteLines([free]).length }).outs, [out(1, M1)]);
  });

  it('a pool\'s leg of several hops, its pool known already: told at once, at its note\'s time', () => {
    const r = liveRig();
    r.learn([poolAnswer(2)], M1 - 1);
    const d = r.tick(M1, [{ frames: via(poolTrade(poolSell(2), curveTrade(curveBuy(1)))) }]);
    assert.deepEqual([d.adds, new Set(d.outs.map((x) => `${x.mint} ${String(x.monoMs)} ${x.why}`))], [[], new Set([`${mintOf(1)} ${String(M1)} other`, `${mintOf(2)} ${String(M1)} other`])]);
  });

  it('reading R360: a throw of flow.leftOut makes its note unreadable, never "counted", and the next note goes on', () => {
    const r = liveRig();
    let left = 1;
    r.before = (what) => {
      if (what === 'leftOut' && left > 0) {
        left -= 1;
        throw new Error('the book is broken');
      }
    };
    const d = r.tick(M1, [{ frames: [curveTrade(curveBuy(1, { fee: 0n, creatorFee: 0n }))] }, buyNote(NEXT)]);
    assert.deepEqual([d.counts.unreadable, d.counts.accepted, d.adds, d.outs], [1, 1, [curveLeg(NEXT, M1)], []]);
    assert.equal(r.ingest.delivered(tagOf(d.notes[0] as LogsNote)), 'uncounted');
  });
});

// ---------------------------------------------------------------- the pool cache (s.20.7)

/** A note of one pool trade under Jupiter. */
const poolNote = (event: Uint8Array, o: NoteSpec = {}): NoteSpec => ({ frames: via(poolTrade(event)), ...o });

describe('a pool leg waits for its pool (s.20.7, P108)', () => {
  it('a miss: nothing goes out, the leg waits; its answer releases it with its own time, slot, late and tag (P: released at now)', () => {
    const r = liveRig();
    r.tick(M1, [buyNote(9)]);
    const d = r.tick(M2, [poolNote(poolBuy(2), { slot: feedAt(M1) - 11n }), poolNote(poolSell(2))]);
    nothing(d);
    assert.deepEqual(d.counts, counts({ notes: 2, accepted: 2, late: 1, markerNotes: 2, family: { pump: 2 }, router: { 'jupiter-v6': 2 }, legs: { total: 2, pending: 2 }, decode: { legs: 2, decoded: 2 } }));
    assert.deepEqual(d.gaps, []);
    assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[poolOf(2)], M2]);
    assert.equal(r.ingest.delivered(tagOf(d.notes[0] as LogsNote)), 'counted', 'its note was read whole');
    r.tick(M2 + 4_000);
    const l = r.learn([poolAnswer(2)], M2 + 5_000);
    assert.deepEqual(l.adds, [poolBuyLeg(2, M2, { slot: (feedAt(M1) - 11n) as Slot, late: true }), poolSellLeg(2, M2)]);
    assert.deepEqual(new Set(l.seen), new Set([mintOf(2)]));
    assert.deepEqual([l.counts, l.gaps], [counts({ legs: { resolved: 2 } }), []]);
    assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[], null]);
    assert.deepEqual(r.learn([poolAnswer(2)], M2 + 6_000).adds, [], 'released once');
  });

  it('a hit: the pool\'s next leg goes out at once, neither waiting nor resolved (R127)', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2))]);
    r.learn([poolAnswer(2)], M1 + 500);
    const d = r.tick(M2, [poolNote(poolSell(2)), poolNote(poolBuy(2, { user: userKey(3) }))]);
    assert.deepEqual([d.adds, d.seen], [[poolSellLeg(2, M2), poolBuyLeg(2, M2, { userTag: userTag(userKey(3)) })], [mintOf(2), mintOf(2)]]);
    assert.deepEqual(d.counts.legs, counts({ legs: { total: 2 } }).legs);
    assert.deepEqual(r.pools(), []);
  });

  it('the quote is the pool\'s: WSOL is SOL, any other mint is `other` without lamports (P: read from the event), at a release and at a hit; nonSol counts it then', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2)), poolNote(poolSell(3))]);
    const l = r.learn([poolAnswer(2, { quote: QUOTE }), poolAnswer(3)], M1 + 500);
    assert.deepEqual(l.adds, [poolBuyLeg(2, M1, { quote: 'other', lamports: null }), poolSellLeg(3, M1)]);
    assert.deepEqual(l.counts, counts({ legs: { resolved: 2, nonSol: 1 } }));
    const d = r.tick(M2, [poolNote(poolSell(2)), poolNote(poolBuy(3))]);
    assert.deepEqual(d.adds, [poolSellLeg(2, M2, { quote: 'other', lamports: null }), poolBuyLeg(3, M2)]);
    assert.deepEqual([d.counts.legs.nonSol, d.counts.legs.pending, d.counts.legs.resolved], [1, 0, 0]);
  });

  it('the coin is the pool\'s base mint, whatever the pool\'s number', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2))]);
    const l = r.learn([poolAnswer(2, { base: mintKey(40) })], M1 + 500);
    assert.deepEqual([l.adds.map((x) => x.mint), l.seen], [[mintOf(40)], [mintOf(40)]]);
  });

  it('several pools in one answer: every pool\'s own legs; a pool left out keeps waiting', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(1)), poolNote(poolBuy(2)), poolNote(poolBuy(3)), poolNote(poolSell(1))]);
    const l = r.learn([poolAnswer(3), poolAnswer(1)], M1 + 500);
    const by = (x: FlowLeg): string => `${x.mint}${x.side}`;
    assert.deepEqual([...l.adds].sort((a, b) => (by(a) < by(b) ? -1 : 1)), [poolBuyLeg(1, M1), poolSellLeg(1, M1), poolBuyLeg(3, M1)].sort((a, b) => (by(a) < by(b) ? -1 : 1)));
    assert.deepEqual([r.pools(), l.counts.legs.resolved], [[poolOf(2)], 3]);
  });

  it("'failed' (shed, denied, timed out) changes nothing: the legs wait (P: dropped)", () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2))]);
    const l = r.learn('failed', M1 + 500);
    assert.deepEqual([l.counts, l.gaps], [NO_COUNTS, []]);
    nothing(l);
    assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[poolOf(2)], M1]);
    assert.deepEqual(r.learn([poolAnswer(2)], M1 + 900).adds, [poolBuyLeg(2, M1)]);
  });

  it('the seven live multi-hop routes: the curve hop is first seen at once, the pool hops wait too and only reach first-seen (P: a multi leg in a window)', () => {
    for (const { name, route, legs } of MULTI_HOP_SHAPES) {
      const r = liveRig();
      const d = r.tick(M1, [{ frames: via(route) }]);
      const pools = legs.filter(([venue]) => venue === 'pumpswap').map(([, , hop]) => hop);
      const curves = legs.filter(([venue]) => venue === 'pump-curve').map(([, , hop]) => hop);
      assert.deepEqual([d.adds, d.seen], [[], curves.map((i) => addr(hopMint(i)))], name);
      assert.deepEqual(d.counts.legs, counts({ legs: { total: legs.length, multi: legs.length, pending: pools.length } }).legs, name);
      assert.deepEqual(r.pools(), pools.map((i) => addr(hopPool(i))), name);
      const left = (hops: readonly number[]): readonly LeftOut[] => hops.map((i) => ({ mint: addr(hopMint(i)), monoMs: M1, why: 'other' }));
      const byMint = (list: readonly LeftOut[]): readonly LeftOut[] => [...list].sort((a, b) => (a.mint < b.mint ? -1 : 1));
      assert.deepEqual(d.outs, left(curves), name);
      const l = r.learn(pools.map((i): PoolAnswer => ({ ...poolAnswer(0, { base: hopMint(i) }), pool: addr(hopPool(i)) })), M1 + 500);
      assert.deepEqual([l.adds, new Set(l.seen)], [[], new Set(pools.map((i) => addr(hopMint(i))))], name);
      assert.deepEqual(byMint(l.outs), byMint(left(pools)), `${name}: left out at the note's own time, not at the release (P149; P)`);
      assert.equal(l.counts.legs.resolved, pools.length, name);
    }
  });
});

describe('P148: only a coin\'s canonical pool counts: index 0 and the pump program\'s pool authority of the base mint as its creator', () => {
  const [other, zero] = [synth('notes-creator', 1), ZERO32];
  /** Each is a pool of coin 2 that anyone could open; WSOL as the base is no coin whatever its creator. */
  const FOREIGN: readonly (readonly [string, () => PoolAnswer])[] = [
    ['index 1 with the right creator (P: the creator alone)', () => poolAnswer(2, { index: 1 })],
    ['index 65,535 with the right creator', () => poolAnswer(2, { index: 65_535 })],
    ['index 0 with another creator (P: the index alone)', () => poolAnswer(2, { creator: other })],
    ['index 0 without a creator', () => poolAnswer(2, { creator: zero })],
    ['the pool authority of the quote mint', () => poolAnswer(2, { creator: canonicalCreator(WSOL_KEY) })],
    ['the pool authority of another coin', () => poolAnswer(2, { creator: canonicalCreator(mintKey(3)) })],
    ['the base mint itself as its creator', () => poolAnswer(2, { creator: mintKey(2) })],
    ['WSOL as the base, a coin as the quote', () => poolAnswer(2, { base: WSOL_KEY, quote: mintKey(2), creator: other })],
    ['WSOL as the base, with the pool authority of WSOL', () => poolAnswer(2, { base: WSOL_KEY, quote: mintKey(2) })],
  ];

  it('the fixture\'s default is canonical, and the control: its waiting leg and its next one are in the window; another quote changes nothing', () => {
    assert.deepEqual(canonicalCreator(mintKey(2)), (() => { const b = poolAnswer(2).data; assert.ok(b); return b.slice(11, 43); })(), 'the creator\'s bytes (offset 11)');
    assert.equal(poolAuthorityPda(mintOf(2)), addr(canonicalCreator(mintKey(2))));
    for (const quote of [WSOL_KEY, QUOTE]) {
      const r = liveRig();
      r.tick(M1, [poolNote(poolBuy(2))]);
      const l = r.learn([poolAnswer(2, { quote })], M1 + 500);
      const d = r.tick(M2, [poolNote(poolSell(2))]);
      assert.deepEqual([l.adds.length, l.counts.legs.foreign, l.seen.length, d.adds.length, d.counts.legs.foreign], [1, 0, 1, 1, 0]);
    }
  });

  for (const [label, answer] of FOREIGN) {
    it(`${label}: a waiting leg and the ones that follow go nowhere: no window, no first-seen, no gap; each counts in legs.foreign`, () => {
      const r = liveRig();
      const first = r.tick(M1, [poolNote(poolBuy(2)), poolNote(poolSell(2)), poolNote(poolBuy(5))]);
      const l = r.learn([answer()], M1 + 500);
      nothing(l);
      assert.deepEqual([l.gaps, l.counts.legs.foreign, l.counts.legs.unresolved, l.counts.legs.nonSol], [[], 2, 0, 0]);
      assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[poolOf(5)], M1], 'they do not wait any more; the other pool does');
      const d = r.tick(M2, [poolNote(poolBuy(2)), poolNote(poolSell(2))]);
      nothing(d);
      assert.deepEqual(d.counts, counts({ notes: 2, accepted: 2, markerNotes: 2, family: { pump: 2 }, router: { 'jupiter-v6': 2 }, legs: { total: 2, foreign: 2 }, decode: { legs: 2, decoded: 2 } }), 'from the cache (P: only judged at the answer)');
      assert.deepEqual([d.gaps, r.pools()], [[], [poolOf(5)]]);
      assert.deepEqual([...deliveredOf(r, first), ...deliveredOf(r, d)], ['counted', 'counted', 'counted', 'counted', 'counted'], 'reading R358');
      assert.deepEqual(r.tick(M2 + 61_000).gaps.map((g) => [g.code, g.count]), [['pool-unresolved', 1]], 'pool 5 alone');
    });
  }

  it('a hop through a foreign pool: no first-seen and nothing left out, waiting or from the cache (P: left out as other); the curve hop beside it as ever', () => {
    const r = liveRig();
    const spec = (i: number): NoteSpec => ({ frames: via(poolTrade(poolSell(2), curveTrade(curveBuy(i)))) });
    const d = r.tick(M1, [spec(1)]);
    assert.deepEqual([d.outs, d.seen, d.counts.legs.pending], [[out(1, M1)], [mintOf(1)], 1]);
    const l = r.learn([poolAnswer(2, { creator: other })], M1 + 500);
    nothing(l);
    assert.equal(l.counts.legs.foreign, 1);
    const e = r.tick(M2, [spec(3)]);
    assert.deepEqual([e.adds, e.outs, e.seen, e.counts.legs.foreign], [[], [out(3, M2)], [mintOf(3)], 1]);
  });

  it('two pools of one coin in one answer: only the canonical one\'s legs are the coin\'s', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2)), poolNote(poolBuy(3)), poolNote(poolSell(2))]);
    const l = r.learn([poolAnswer(3, { base: mintKey(2), index: 1 }), poolAnswer(2)], M1 + 500);
    assert.deepEqual([l.adds, l.seen, l.counts.legs.foreign], [[poolBuyLeg(2, M1), poolSellLeg(2, M1)], [mintOf(2), mintOf(2)], 1]);
    assert.ok(![...l.adds.map((x) => x.mint), ...l.seen].includes(WSOL));
  });
});

describe('a pool that cannot be read (s.20.7, P86): its legs are dropped with a hard gap', () => {
  const detached = (): Uint8Array => {
    const b = buildSwapPool(301, { baseMint: mintKey(2), quoteMint: mintKey(3) });
    (b.buffer as ArrayBuffer).transfer();
    return b;
  };
  const UNREADABLE: readonly (readonly [string, () => PoolAnswer])[] = [
    ['no account', () => poolAnswer(2, { owner: null, data: null })],
    ['no owner', () => poolAnswer(2, { owner: null })],
    ['no data', () => poolAnswer(2, { data: null })],
    ['another owner', () => poolAnswer(2, { owner: PROGRAMS.pump })],
    ['empty data', () => poolAnswer(2, { data: new Uint8Array(0) })],
    ['a byte short (286 B)', () => poolAnswer(2, { data: buildSwapPool(286, { baseMint: mintKey(2) }) })],
    ["longer than any pool seen (302 B: 'newer')", () => poolAnswer(2, { data: buildSwapPool(302, { baseMint: mintKey(2) }) })],
    ['a zero base mint', () => poolAnswer(2, { base: ZERO32 })],
    ['a detached buffer', () => poolAnswer(2, { data: detached() })],
  ];
  for (const [label, answer] of UNREADABLE) {
    it(`${label}: one pool-unresolved gap from its oldest leg to now, the legs its count, before learnPools returns (P: kept waiting; R128)`, () => {
      const r = liveRig();
      r.tick(M1, [poolNote(poolBuy(2)), poolNote(poolBuy(5))]);
      r.tick(M2, [poolNote(poolSell(2)), poolNote(poolBuy(2))]);
      const now = M2 + 700;
      const l = r.learn([answer()], now);
      nothing(l);
      sameGaps(l.gaps, [gap('pool-unresolved', M1, now, 3, { to: feedAt(M2) + 150n })]);
      assert.ok(l.gaps.every((g) => HARD_GAPS.includes(g.code)), 'never excused');
      assert.deepEqual(l.counts, counts({ legs: { unresolved: 3 } }));
      assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[poolOf(5)], M1], 'the other pool still waits');
      const d = r.tick(M2 + 1_000, [poolNote(poolBuy(2))]);
      assert.deepEqual([d.gaps, d.adds, d.counts.legs.pending], [[], [], 1], 'the gap is sent once, and the pool was not learned: its next leg waits');
    });
  }

  it('R130: a bad answer for a pool nothing waits for is no gap; a good one only fills the cache', () => {
    const r = liveRig();
    const l = r.learn([poolAnswer(2, { data: null }), poolAnswer(3), poolAnswer(4)], M1);
    assert.deepEqual([l.counts, l.gaps], [NO_COUNTS, []]);
    nothing(l);
    const d = r.tick(M2, [poolNote(poolBuy(2)), poolNote(poolBuy(3))]);
    assert.deepEqual([d.adds, r.pools()], [[poolBuyLeg(3, M2)], [poolOf(2)]]);
  });

  it('a pool answered twice in one list, first well, then not: its legs are out, nothing is lost', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2))]);
    const l = r.learn([poolAnswer(2), poolAnswer(2, { data: null })], M1 + 500);
    assert.deepEqual([l.adds, l.gaps], [[poolBuyLeg(2, M1)], []]);
  });

  it('R130: a time that is no finite number is a TypeError, and the legs still wait', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2))]);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, undefined, '1']) {
      assert.throws(() => r.learn([poolAnswer(2, { data: null })], bad as number), TypeError);
    }
    assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[poolOf(2)], M1]);
    assert.deepEqual(r.learn([poolAnswer(2)], M1 + 500).adds, [poolBuyLeg(2, M1)]);
  });

  it('R130: a throw of flow.add at a release loses no leg silently: it still waits, or a pool-unresolved gap holds it', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2)), poolNote(poolBuy(3))]);
    let left = 1;
    r.before = (what) => {
      if (what === 'add' && left > 0) {
        left -= 1;
        throw new Error('the book is broken');
      }
    };
    const got: FlowLeg[] = [];
    const gaps: GapEvent[] = [];
    const run = (f: () => unknown): void => {
      try {
        f();
      } catch {
        // the throw may come out: 3h's `bug` alert
      }
      got.push(...r.calls.flatMap((x) => ('add' in x ? [x.add] : [])));
      gaps.push(...r.calls.flatMap((x) => ('gap' in x ? [x.gap] : [])));
    };
    run(() => r.learn([poolAnswer(2), poolAnswer(3)], M1 + 100));
    run(() => r.tick(M1 + 250));
    run(() => r.learn([poolAnswer(2), poolAnswer(3)], M1 + 500));
    for (const i of [2, 3]) {
      const out = got.filter((l) => l.mint === mintOf(i)).length;
      const held = r.pools().includes(poolOf(i)) || gaps.some((g) => g.code === 'pool-unresolved' && g.fromMono <= M1);
      assert.ok(out === 1 || (out === 0 && held), `pool ${String(i)}: ${String(out)} legs out, held: ${String(held)}`);
    }
  });
});

describe('waiting ends (s.20.7, P108, P109)', () => {
  it('60,000 ms are waited, 1 ms more is not (P), judged at each tick, notes or none: one gap per pool from its oldest leg, only the legs that are too old', () => {
    const r = liveRig();
    const [a, b] = [M1, M1 + 30_000];
    r.tick(a, [poolNote(poolBuy(2)), poolNote(poolSell(2))]);
    r.tick(b, [poolNote(poolBuy(2)), poolNote(poolBuy(3))]);
    const last = r.tick(a + 60_000);
    assert.deepEqual([last.gaps, last.counts.legs.unresolved, r.pools(), r.ingest.oldestPendingMono()], [[], 0, [poolOf(2), poolOf(3)], a]);
    const d = r.tick(a + 60_001);
    sameGaps(d.gaps, [gap('pool-unresolved', a, a + 60_001, 2)]);
    assert.deepEqual(d.counts, counts({ legs: { unresolved: 2 } }));
    nothing(d);
    assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[poolOf(2), poolOf(3)], b], "pool 2's younger leg waits on");
    assert.deepEqual(r.learn([poolAnswer(2)], a + 60_500).adds, [poolBuyLeg(2, b)], 'and is all that a late answer releases');
    const e = r.tick(b + 60_001);
    sameGaps(e.gaps, [gap('pool-unresolved', b, b + 60_001)]);
    assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[], null]);
  });

  it('two pools dropped in one drain: two events when their times differ, one with both counts when they are the same (P107)', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2)), poolNote(poolBuy(3)), poolNote(poolBuy(3))]);
    r.tick(M2, [poolNote(poolBuy(4))]);
    const now = M2 + 60_001;
    sameGaps(r.tick(now).gaps, [gap('pool-unresolved', M1, now, 3), gap('pool-unresolved', M2, now, 1)]);
  });

  it('pendingPools: each pool once, at most 25 (P153), the longest waiting first (P: the newest); the rest when those are answered, 25 at a time', () => {
    const r = liveRig();
    const n = 130;
    // pool 129 first, then down to 0; every pool again later in another order: a pool's place is its oldest leg's
    for (let i = 0; i < n; i += 10) {
      r.tick(M1 + i, Array.from({ length: 10 }, (_v, k) => poolNote(poolBuy(n - 1 - i - k))));
    }
    r.tick(M1 + 200, Array.from({ length: n }, (_v, k) => poolNote(poolSell(k))));
    const down = Array.from({ length: n }, (_v, k) => poolOf(n - 1 - k));
    assert.deepEqual(r.pools(), down.slice(0, 25));
    assert.equal(r.ingest.oldestPendingMono(), M1);
    assert.deepEqual(r.pools(), down.slice(0, 25), 'asking takes nothing off');
    const oldest: (number | null)[] = [];
    for (let done = 0; done < n; done += 25) {
      assert.deepEqual(r.pools(), down.slice(done, done + 25), `after ${String(done)}`);
      const some = Math.min(25, n - done);
      const l = r.learn(Array.from({ length: some }, (_v, k) => poolAnswer(n - 1 - done - k)), M1 + 500 + done);
      assert.equal(l.adds.length, 2 * some);
      oldest.push(r.ingest.oldestPendingMono());
    }
    assert.deepEqual([oldest, r.pools()], [[M1 + 20, M1 + 50, M1 + 70, M1 + 100, M1 + 120, null], []]);
  });

  it('25 waiting pools are all named; of 26 the one that waits the shortest is named once some of the others are learned, and its leg is counted at its own time (P153)', () => {
    const waiting = (n: number): ReturnType<typeof liveRig> => {
      const r = liveRig();
      r.tick(M1, Array.from({ length: 25 }, (_v, k) => poolNote(poolBuy(k + 1))));
      r.tick(M2, Array.from({ length: n - 25 }, (_v, k) => poolNote(poolBuy(k + 26))));
      return r;
    };
    const first = Array.from({ length: 25 }, (_v, k) => poolOf(k + 1));
    assert.deepEqual(waiting(25).pools(), first);
    const r = waiting(26);
    assert.deepEqual(r.pools(), first, 'the 26th waits');
    r.learn('failed', M2 + 100);
    assert.deepEqual(r.pools(), first, 'a failed read takes none off');
    r.learn([poolAnswer(9)], M2 + 200);
    assert.deepEqual(r.pools(), [...first.filter((p) => p !== poolOf(9)), poolOf(26)], 'one learned: room for one');
    const l = r.learn(Array.from({ length: 25 }, (_v, k) => k + 1).filter((k) => k !== 9).map((k) => poolAnswer(k)), M2 + 300);
    assert.deepEqual([l.adds.length, r.pools(), r.ingest.oldestPendingMono()], [24, [poolOf(26)], M2]);
    const last = r.learn([poolAnswer(26)], M2 + 400);
    assert.deepEqual([last.adds, r.pools()], [[poolBuyLeg(26, M2)], []]);
  });

  it('oldestPendingMono is the longest waiting leg\'s time (P: the newest), whatever is released before it', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(1))]);
    r.tick(M2, [poolNote(poolBuy(2))]);
    r.tick(M2 + 1_000, [poolNote(poolBuy(3)), poolNote(poolBuy(1))]);
    const seen = [r.ingest.oldestPendingMono()];
    for (const i of [2, 1, 3]) {
      r.learn([poolAnswer(i)], M2 + 1_500);
      seen.push(r.ingest.oldestPendingMono());
    }
    assert.deepEqual(seen, [M1, M1, M2 + 1_000, null]);
  });

  it('5,000 legs wait; the 5,001st drops the longest waiting with its gap (P109; P: no bound), each one more another', () => {
    const r = liveRig();
    // OKX-routed: no user to tag, so 5,000 legs cost little; one event a frame, so each is single-hop
    const legs = (n: number, pool: number): NoteSpec => ({ frames: [frame('okx-router', Array.from({ length: n }, () => frame('pumpswap', [poolBuy(pool)])))] });
    const [a, b, c, e] = [M1, M1 + 250, M1 + 500, M1 + 750];
    r.tick(a, [legs(1, 1)]);
    // under P147's limits: 25 drains of 6 notes of 32 legs, and one of 199
    let waiting = 0;
    for (let k = 0; k < 26; k += 1) {
      const d = r.tick(b + k, [...Array.from({ length: 6 }, () => legs(32, 2)), ...(k === 25 ? [legs(7, 2)] : [])]);
      assert.deepEqual([d.gaps, d.counts.legs.unresolved, d.counts.overLimit], [[], 0, 0]);
      waiting += d.counts.legs.pending;
    }
    assert.equal(waiting, 4_999, '5,000 wait');
    const over = r.tick(c, [legs(1, 3)]);
    sameGaps(over.gaps, [gap('pool-unresolved', a, c)]);
    assert.deepEqual([over.counts.legs.pending, over.counts.legs.unresolved], [1, 1]);
    assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[poolOf(2), poolOf(3)], b]);
    const more = r.tick(e, [legs(3, 3)]);
    sameGaps(more.gaps, [gap('pool-unresolved', b, e, 3)]);
    const [two, three] = [r.learn([poolAnswer(2)], e + 100), r.learn([poolAnswer(3)], e + 100)];
    assert.deepEqual([two.adds.length, three.adds.length], [4_996, 4]);
  });
});

describe('the pool cache: 1,024 pools, the least recently used leaves (s.20.7)', () => {
  it('a use keeps a pool (P: FIFO); the one unused the longest goes, no other', () => {
    const r = liveRig();
    const first = 1_000;
    const learn = (from: number, to: number, m: number): void => {
      for (let i = from; i < to; i += 25) {
        r.learn(Array.from({ length: Math.min(25, to - i) }, (_v, k) => poolAnswer(first + i + k)), m);
      }
    };
    learn(0, 1_024, M1);
    assert.deepEqual(r.tick(M1, [poolNote(poolBuy(first))]).adds, [poolBuyLeg(first, M1)], 'all 1,024 fit: the first is still known, and used now');
    learn(1_024, 1_025, M2);
    const d = r.tick(M2, [first, first + 2, first + 1_023, first + 1_024, first + 1].map((i) => poolNote(poolBuy(i))));
    assert.deepEqual(d.adds, [first, first + 2, first + 1_023, first + 1_024].map((i) => poolBuyLeg(i, M2)));
    assert.deepEqual(r.pools(), [poolOf(first + 1)], 'only the second pool left');
  });
});

// ---------------------------------------------------------------- gaps out (step 11; P107)

describe('gaps out (s.20.2 step 11, P107)', () => {
  const FROM = T0 + 1_000;

  it('100 broken notes in one drain are one event of count 100, holding the lowest and the highest slot (P: 100 events)', () => {
    const F = feedAt(M1);
    const d = liveRig().tick(M1, Array.from({ length: 100 }, (_v, i) => buyNote(i, { broken: true, slot: F + 100n - BigInt(i) })));
    assert.deepEqual([d.counts.broken, d.counts.accepted], [100, 100]);
    assert.deepEqual(d.gaps.length, 1);
    sameGaps(d.gaps, [gap('note-broken', FROM, M1, 100, { to: F + 250n })], 'the tip is the highest accepted slot, F + 100');
  });

  it('each code of one drain is its own event', () => {
    const F = feedAt(M1);
    const whole = [curveTrade(curveBuy(1)), frame('system')];
    const cut = { frames: whole, truncate: noteLines(whole.slice(0, 1)).length };
    const d = liveRig().tick(M1, [buyNote(1, { broken: true }), cut, foreign(() => null), buyNote(2, { slot: F - 400n }), cut, buyNote(3, { broken: true }), { seq: 12 }], { stats: { 'logs.sheds': 1, 'logs.live': 0, 'logs.malformed': 3 } });
    // the null note's number was never read, so the ledger sees a jump there (1), and 12 after 6 is a jump of 5 more
    sameGaps(d.gaps, [
      gap('shed', FROM, M1),
      gap('malformed', FROM, M1, 3),
      gap('logs-missing', M1, null),
      gap('note-broken', FROM, M1, 2),
      gap('note-truncated', FROM, M1, 2),
      gap('note-unreadable', FROM, M1),
      gap('stale-note', FROM, M1, 1, { from: F - 400n }),
      gap('seq-jump', FROM, M1, 6),
    ]);
  });

  it('one code over two intervals is two events: two new rounds in one drain', () => {
    const r = liveRig();
    r.tick(M1, [buyNote(1)]);
    const d = r.tick(M2 + 500, [buyNote(2, { round: 2 }), buyNote(3, { round: 3 })]);
    sameGaps(d.gaps, [gap('new-round', M1, M2 + 500), gap('new-round', M2 + 500, M2 + 500)]);
  });

  it('an open gap and its close in one tick are two events, in that order; an open gap is sent once and again when it closes', () => {
    const r = liveRig(T0 + 30_000);
    const L = T0 + 30_000;
    const d = r.tick(L + 1_000, [buyNote(1, { round: 2 })], { stats: { generation: 3, 'logs.rounds': 2 } });
    assert.deepEqual(d.gaps, [gap('new-generation', L - 15_000, null), gap('new-generation', L - 15_000, L + 1_000)]);
    sameGaps(r.tick(L + 2_000, [], { stats: { state: 'backoff', generation: 4, 'logs.live': 0 } }).gaps, [gap('stream-down', L + 2_000, null), gap('new-generation', L + 1_000 - 15_000, null)]);
    assert.deepEqual(r.tick(L + 3_000).gaps, [], 'still open: nothing new');
    assert.deepEqual(r.ingest.ledger().open().map((g: GapEvent) => g.code).sort(), ['new-generation', 'stream-down']);
    sameGaps(r.tick(L + 4_000, [], { stats: { state: 'live', generation: 5, 'logs.live': 1 } }).gaps, [gap('stream-down', L + 2_000, L + 4_000)]);
    sameGaps(r.tick(L + 5_000, [buyNote(2, { round: 3 })]).gaps, [gap('new-generation', L - 14_000, L + 5_000)]);
    assert.deepEqual(r.ingest.ledger().open(), []);
  });

  it('merged with an unknown side, the side stays unknown', () => {
    const r = liveRig();
    r.tick(M1, [], { feed: null });
    const F = feedAt(M2);
    const d = r.tick(M2, [buyNote(1, { broken: true, slot: F - 100n }), buyNote(2, { broken: true, slot: F })]);
    sameGaps(d.gaps, [gap('note-broken', M1, M2, 2, { from: null })]);
  });

  it('in the first drain "the previous drain" is the drain itself (P107)', () => {
    const d = new Rig().tick(T0, [buyNote(1, { broken: true }), foreign(() => 5)]);
    sameGaps(d.gaps, [gap('note-broken', T0, T0), gap('note-unreadable', T0, T0)]);
  });
});

// ---------------------------------------------------------------- a tick that throws (step 1; P106)

describe('a tick that throws (s.20.2 step 1, P106)', () => {
  const GOOD = T0 + 1_000;
  const BAD_INPUT: readonly (readonly [string, Readonly<Record<string, unknown>>])[] = [
    ['stats: a count that is NaN', { stats: { ...new Rig().stats, generation: Number.NaN } }],
    ['stats: null', { stats: null }],
    ['asked: a fraction', { asked: 0.5 }],
    ['a clock that is NaN', { monoMs: Number.NaN }],
    ['a clock going back', { monoMs: GOOD - 1 }],
    ['a feed slot that is a number', { feedSlot: 385_000_000 }],
    ['a feed slot below 0', { feedSlot: -1n }],
    ['a feed slot past 2^63 - 1', { feedSlot: 1n << 63n }],
    ['no feed slot (undefined)', { feedSlot: undefined }],
  ];
  for (const [label, change] of BAD_INPUT) {
    it(`${label}: a TypeError, the notes dropped; the next good tick reports them unreadable, over (the last good drain, this one] (P: from the drain that threw; the count lost)`, () => {
      const r = liveRig();
      r.bad(M1, [buyNote(1), buyNote(2), buyNote(3)], change, label);
      const d = r.tick(M2, [buyNote(4)]);
      assert.deepEqual(d.counts, countsOver(ONE, { unreadable: 3 }), 'the three dropped notes, and `notes` this drain\'s own (R124)');
      sameGaps(d.gaps, [gap('note-unreadable', GOOD, M2, 3), gap('seq-jump', GOOD, M2, 3)], "the ledger's own jump beside it");
      assert.deepEqual(d.adds, [curveLeg(4, M2)]);
      const e = r.tick(M2 + 1_000);
      assert.deepEqual([e.counts, e.gaps], [NO_COUNTS, []], 'reported once');
    });
  }

  it('a notes list that is no list: a TypeError, at least 1 (its notes cannot be counted)', () => {
    for (const notes of [null, undefined, {}, 'x', 5]) {
      const r = liveRig();
      r.bad(M1, [], { notes }, String(notes));
      const d = r.tick(M2);
      assert.deepEqual(d.counts, counts({ unreadable: 1 }));
      sameGaps(d.gaps, [gap('note-unreadable', GOOD, M2)]);
    }
  });

  it('several ticks that threw add up, at least 1 for each; the gap runs from the last good drain', () => {
    const r = liveRig();
    r.bad(M1, [buyNote(1), buyNote(2)], { stats: null });
    r.bad(M1 + 250, [], { stats: null }, 'no notes: still 1');
    r.bad(M1 + 500, [buyNote(3)], { feedSlot: 1 });
    const d = r.tick(M2);
    assert.equal(d.counts.unreadable, 4);
    sameGaps(d.gaps, [gap('note-unreadable', GOOD, M2, 4)]);
  });

  it('is one event with the drain\'s own unreadable notes, and holds their slots (P107)', () => {
    const r = liveRig();
    r.bad(M1, [buyNote(1)], { stats: null });
    const low = feedAt(M2) - 3_000n;
    const d = r.tick(M2, [foreign((n) => ({ ...n, signature: 'x' }), { slot: low })]);
    assert.equal(d.counts.unreadable, 2);
    sameGaps(ofCode(d.gaps, 'note-unreadable'), [gap('note-unreadable', GOOD, M2, 2, { from: low })]);
  });

  it('before any good drain: over [this drain, this drain] (nothing before it is known anyway)', () => {
    const r = new Rig();
    r.bad(T0, [buyNote(1)], { stats: null });
    const d = r.tick(T0 + 500);
    assert.equal(d.counts.unreadable, 1);
    sameGaps(d.gaps, [gap('note-unreadable', T0 + 500, T0 + 500)]);
  });

  it('the ledger is as before the bad tick: its loss, its time and its state are judged at the next good one', () => {
    const r = liveRig();
    r.bad(M1, [], { stats: { ...r.stats, state: 'backoff', generation: 2, logs: { ...r.stats.logs, sheds: 5, live: Number.NaN } } });
    const d = r.tick(M2, [], { stats: { 'logs.sheds': 1 } });
    sameGaps(d.gaps, [gap('shed', GOOD, M2), gap('note-unreadable', GOOD, M2)]);
    assert.deepEqual([r.tipAt(M1), r.tipAt(M2)], [feedAt(GOOD), feedAt(M2)], 'the bad drain is not in the ring');
  });

  it('the reader is as before it too: every signature it knew is known, no leg stops waiting, and nothing of the drain itself is kept (P: a bad clock empties the dedupe map)', () => {
    const F = feedAt(M1);
    const [first, second] = [synthSig('notes-bad-tick', 1), synthSig('notes-bad-tick', 2)];
    for (const [label, change] of [...BAD_INPUT, ['a clock past every number', { monoMs: Number.POSITIVE_INFINITY }]] as const) {
      const r = liveRig();
      r.tick(M1, [buyNote(1, { signature: first }), poolNote(poolBuy(2))]);
      r.bad(M1 + 500, [buyNote(1, { signature: first, slot: F }), buyNote(5, { signature: second, slot: F + 140n }), poolNote(poolBuy(3))], change, label);
      assert.deepEqual([r.ingest.delivered(TAGGER.tag('sig', first)), r.ingest.delivered(TAGGER.tag('sig', second))], ['counted', null], label);
      assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[poolOf(2)], M1], label);
      const d = r.tick(M2, [buyNote(1, { signature: first, slot: F }), buyNote(5, { signature: second, slot: F - 10n })]);
      assert.deepEqual([d.counts.duplicates, d.counts.accepted, d.counts.late, d.counts.unreadable], [1, 1, 0, 3], `${label}: neither counted twice, nor late against a note that was dropped`);
    }
  });
});

describe('a gap is never lost to a throw of the flow book (P106; R129)', () => {
  const boom = new Error('the book is broken');
  /** The `nth` gap call from now throws, `times` in a row. */
  const breakAt = (r: Rig, nth: number, times = 1): void => {
    let n = 0;
    r.before = (what) => {
      if (what === 'gap') {
        n += 1;
        if (n >= nth && n < nth + times) {
          throw boom;
        }
      }
    };
  };
  const taken = (r: Rig): readonly GapEvent[] => r.calls.flatMap((x) => ('gap' in x ? [x.gap] : []));

  for (const nth of [1, 2]) {
    it(`gap call ${String(nth)} of two throws: the throw comes out; the next tick sends that gap again, those already taken not`, () => {
      const r = liveRig();
      breakAt(r, nth);
      assert.throws(() => r.tick(M1, [buyNote(1)], { stats: { 'logs.sheds': 1, 'logs.late': 2 } }), (e) => e === boom);
      const first = taken(r);
      assert.equal(first.length, nth - 1);
      const d = r.tick(M2);
      sameGaps([...first, ...d.gaps].filter((g) => g.code !== 'note-unreadable'), [gap('shed', T0 + 1_000, M1), gap('late-id', T0 + 1_000, M1, 2)], 'each once');
      const [lost] = ofCode(d.gaps, 'note-unreadable');
      assert.ok(d.counts.unreadable >= 1 && lost !== undefined && lost.count === d.counts.unreadable && lost.fromMono <= M1 && lost.toMono === M2, 'and at least 1 for the tick that threw');
      assert.deepEqual(r.tick(M2 + 1_000).gaps, []);
    });
  }

  it('a book that throws three ticks running gets every gap in the end, the open one before its close', () => {
    const r = liveRig(T0 + 30_000);
    const L = T0 + 30_000;
    breakAt(r, 1, 3);
    const times = [L + 1_000, L + 2_000, L + 3_000];
    assert.throws(() => r.tick(times[0] as number, [], { stats: { 'logs.live': 0 } }), (e) => e === boom);
    assert.throws(() => r.tick(times[1] as number, [], { stats: { 'logs.live': 1 } }), (e) => e === boom);
    assert.throws(() => r.tick(times[2] as number), (e) => e === boom);
    const d = r.tick(L + 4_000);
    assert.deepEqual(ofCode(d.gaps, 'logs-missing'), [gap('logs-missing', L + 1_000, null), gap('logs-missing', L + 1_000, L + 2_000)]);
    assert.ok(d.counts.unreadable >= 3);
  });

  it('at learnPools: the pool-unresolved gap comes with the next tick', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2))]);
    breakAt(r, 1);
    assert.throws(() => r.learn([poolAnswer(2, { data: null })], M1 + 500), (e) => e === boom);
    sameGaps(ofCode(r.tick(M2).gaps, 'pool-unresolved'), [gap('pool-unresolved', M1, M1 + 500, 1, { to: feedAt(M1) + 150n })]);
  });
});

// ---------------------------------------------------------------- the whole counts of a mixed drain

describe('IngestCounts of a mixed drain, whole (s.20.1, s.20.2)', () => {
  it('24 notes of every kind: every number, by hand; then the answer for its pools', () => {
    const r = liveRig();
    const dup = synthSig('notes-mixed-dup', 1);
    r.tick(M1, [buyNote(30, { signature: dup })]);
    r.learn([poolAnswer(31, { quote: QUOTE }), poolAnswer(32), poolAnswer(33, { index: 1 })], M1 + 100);
    const F = feedAt(M2);
    const W = feedAt(M1);
    const two = [curveTrade(curveBuy(12)), frame('system')];
    const d = r.tick(M2, [
      { frames: topLevel(frame('dflow', [DFLOW_LINE, DFLOW_TWO_PART, accInit('pump'), curveTrade(curveBuy(1)), accClose('pump')])), slot: W },
      { frames: via(accInit('pumpswap'), poolTrade(poolSell(2, { extra: new Uint8Array(8) }))), slot: W },
      { frames: [frame('okx-router', [curveTrade(curveBuy(3, { user: SHARED }))])], slot: W },
      { frames: via(curveTrade(curveBuy(4, { user: SHARED }))), slot: W },
      { frames: [curveTrade(nonSol(5))], slot: W },
      { frames: [curveTrade(curveBuy(6, { fee: 0n, creatorFee: 0n }))], slot: W },
      { frames: [curveTrade(curveBuy(7), knownEvent('pump', 'CompleteEvent'), knownEvent('pump', 'PostCompleteBuyEvent'))], slot: W },
      { frames: via(poolTrade(poolSell(8), curveTrade(curveBuy(9, { ixName: MULTI_HOP })))), slot: W },
      { frames: [frame('dflow', [accInit('pump'), curveTrade(curveBuy(10))])], err: ERR_6001, slot: W },
      { frames: via(frame('spl-token')), err: ERR_6001, slot: W },
      buyNote(11, { broken: true, slot: W }),
      { frames: two, truncate: noteLines(two.slice(0, 1)).length, slot: W },
      buyNote(30, { signature: dup, slot: W }),
      buyNote(14, { slot: F + 151n }),
      buyNote(15, { slot: F - 151n }),
      buyNote(16, { slot: W - 11n }),
      foreign((n) => ({ ...n, logs: n.logs.map((l) => ({ ...l })) }), buyNote(17, { slot: W })),
      buyNote(18, { seq: 1, slot: W }),
      { frames: [venueFrame('pumpswap', [foreignEvent('0102030405060708', 40)])], slot: W },
      { frames: [frame('spl-token')], sub: 1, slot: W },
      { ...poolNote(poolBuy(31)), slot: W },
      { ...poolNote(poolBuy(32)), slot: W },
      { frames: [curveTrade(curveBuy(22).slice(0, 100))], slot: W },
      { ...poolNote(poolBuy(33)), slot: W },
    ]);
    assert.deepEqual(d.counts, {
      notes: 24,
      accepted: 19,
      duplicates: 1,
      ahead: 1,
      stale: 1,
      late: 1,
      unreadable: 1,
      broken: 1,
      truncated: 1,
      failed: 2,
      failedWithEvents: 1,
      markerNotes: 18,
      overLimit: 0,
      family: { pump: 15, other: 2, unknown: 2 },
      router: { dflow: 2, 'okx-router': 1, 'jupiter-v6': 7, direct: 7, other: 2 },
      legs: { total: 14, multi: 2, zeroFee: 1, noUserRouter: 1, noUserPda: 1, nonSol: 2, pending: 2, resolved: 0, unresolved: 0, sizeIncomplete: 1, foreign: 1 },
      decode: { legs: 17, decoded: 13 },
      venue: { unknown: { pump: 0, pumpswap: 1 }, newer: { pump: 0, pumpswap: 1 }, known: 6 },
      oddData: 1,
    });
    const own = { slot: W };
    assert.deepEqual(d.adds, [
      curveLeg(1, M2, own),
      curveLeg(3, M2, { ...own, userTag: null }),
      curveLeg(4, M2, { ...own, userTag: null }),
      curveLeg(5, M2, { ...own, quote: 'other', lamports: null }),
      curveLeg(12, M2, own),
      curveLeg(16, M2, { slot: (W - 11n) as Slot, late: true }),
      poolBuyLeg(31, M2, { ...own, quote: 'other', lamports: null }),
      poolBuyLeg(32, M2, own),
    ]);
    assert.deepEqual(d.seen, [1, 3, 4, 5, 6, 7, 9, 12, 16, 31, 32].map(mintOf));
    assert.deepEqual(d.outs, [out(6, M2), out(7, M2, 'unsized'), out(9, M2)]);
    assert.deepEqual(r.pools(), [poolOf(2), poolOf(8)]);
    assert.deepEqual([...d.gaps].map((g) => `${g.code} ${String(g.count)}`).sort(), ['ahead-note 1', 'note-broken 1', 'note-truncated 1', 'note-undecoded 2', 'note-unreadable 1', 'seq-jump 1', 'stale-note 1']);
    assert.ok(d.gaps.every((g) => g.fromMono === M1 && g.toMono === M2));

    const l = r.learn([poolAnswer(2), poolAnswer(8, { data: null })], M2 + 400);
    assert.deepEqual(l.counts, counts({ legs: { resolved: 1, unresolved: 1 } }));
    assert.deepEqual(l.adds, [poolSellLeg(2, M2, own)]);
    sameGaps(l.gaps, [gap('pool-unresolved', M2, M2 + 400, 1, { from: F - 150n, to: F + 151n + 150n })], "from M2's tip, never the ahead note's (P120); to 150 above what M2 named (R133)");
    assert.deepEqual(r.tick(M2 + 1_000).counts, NO_COUNTS, 'per call, never totals (R124)');
  });
});

// ---------------------------------------------------------------- tags leave on time (s.20.12, P110)

describe('nothing of a note stays (s.20.12, P94, P110)', () => {
  it('expire(now) comes every tick with no note at all, after the gaps, also when a gap is all there is', () => {
    const r = liveRig();
    r.tick(M1, [buyNote(1)]);
    const d = r.tick(M2, [], { stats: { 'logs.sheds': 1 } });
    assert.deepEqual(r.calls, [{ gap: gap('shed', M1, M2) }, { expire: M2 }]);
    assert.equal(d.counts.notes, 0);
    for (let m = M2 + MIN; m <= M2 + 16 * MIN; m += MIN) {
      r.tick(m, [], { feed: feedAt(M2) });
    }
    assert.deepEqual(r.calls, [{ expire: M2 + 16 * MIN }]);
  });

  it('15 minutes and 1 ms after the last note no signature tag is held', () => {
    const r = new Rig();
    const d = r.tick(T0, Array.from({ length: 50 }, (_v, i) => buyNote(i)));
    r.tick(T0 + 900_001);
    assert.deepEqual(d.notes.map((n) => r.ingest.delivered(tagOf(n))), d.notes.map(() => null));
  });
});

// Added by the main session after the first planted-bug run on the real code (two mutants lived on).
describe('R130, on the real code: a release that stops half way, and a bad time beside a good answer', () => {
  it('the book throws at the second of three legs of one pool: the first is out once, the other two still wait and come next (P: they leave the list with the first)', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2)), poolNote(poolSell(2)), poolNote(poolBuy(2, { user: userKey(3) }))]);
    let calls = 0;
    r.before = (what) => {
      calls += what === 'add' ? 1 : 0;
      if (what === 'add' && calls === 2) {
        throw new Error('the book is broken');
      }
    };
    assert.throws(() => r.learn([poolAnswer(2)], M1 + 100), /the book is broken/);
    assert.deepEqual([r.calls, r.pools(), r.ingest.oldestPendingMono()], [[{ add: poolBuyLeg(2, M1) }], [poolOf(2)], M1]);
    const l = r.learn([poolAnswer(2)], M1 + 200);
    assert.deepEqual([l.adds, l.gaps, l.counts], [[poolSellLeg(2, M1), poolBuyLeg(2, M1, { userTag: userTag(userKey(3)) })], [], counts({ legs: { resolved: 2 } })]);
    assert.deepEqual([r.pools(), r.ingest.oldestPendingMono()], [[], null]);
  });

  it('a bad time with a readable pool, or with a failed read, is a TypeError too: nothing goes out and the leg still waits (P: taken)', () => {
    const r = liveRig();
    r.tick(M1, [poolNote(poolBuy(2))]);
    for (const answer of [[poolAnswer(2)], 'failed', []] as const) {
      for (const bad of [Number.NaN, Number.NEGATIVE_INFINITY, undefined, '1', 1n]) {
        assert.throws(() => r.learn(answer, bad as number), TypeError);
        assert.deepEqual([r.calls, r.seen, r.pools()], [[], [], [poolOf(2)]]);
      }
    }
    assert.deepEqual(r.learn([poolAnswer(2)], M1 + 500).adds, [poolBuyLeg(2, M1)]);
  });
});
