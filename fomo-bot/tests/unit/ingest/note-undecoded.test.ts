// Step 3h-1 (PHASE3_DESIGN s.21.8 (ii), s.21.12's 3h-1 list; P131): a trade event that does not decode is no longer lost
// in silence. A note that succeeded, is not broken and not truncated, and has an undecoded trade event or only an event
// no list knows (family 'unknown'), gives one point gap `note-undecoded` of count 1 holding the note's slot, and is not
// counted: `delivered` says 'uncounted', so the stream audit reads it as unseen. Its good legs still go out. The real
// createIngest (notes-fixtures.ts), and the whole reader with its flow book and audit (replay-fixtures.ts). Synthetic keys
// only (D13). Written before the code (D14). notes.property.test.ts holds the same over random streams.
//
// Changed for review R4 part 1 (s.21.20, P146), before its code: an unknown discriminator in a venue frame makes the gap also
// when a trade beside it was decoded (it was among the controls here). Planted bug: only the family 'unknown' asked.
//
// Planted bugs, and the tests that catch them:
// - hard, or excusable by nothing: "soft". `counted` left true: "1 of 2", "an unknown discriminator and no trade", "the
//   audit". Only undecodedLegs read: "an unknown discriminator and no trade". The venue's unknown count not
//   used (P146): "beside a decoded trade". `decoded` < `legs` used: "a completing buy", in the note and in the windows.
// - also for failed notes: "a failed note". A second gap for a broken or a truncated note: "keep their own". One gap per
//   event: "however many events". Its slot not held: "holds the note's slot". The good leg dropped with the bad: "1 of 2".
// - again for a copy, or a copy that counts the note: "a copy".
//
// Readings:
// - R167 "one point gap of count 1 however many events": three undecoded events in one note are one lost note. Two such
//   notes of one drain are one event of count 2, as s.20.3 merges every code over one interval (P107).
// - R168 the counts of s.20.1 gain no field and no number moves: DECODE's `legs` and `decoded` already hold these notes,
//   and `accepted` still counts them ("in accepted" is not "counted").
// - R169 a completing buy is read and not missed, though DECODE counts it undecoded (`decoded` 0 of 1): no gap, 'counted',
//   its coin in the first-seen book, no leg in a window (L6), and every coin's windows stay complete.
// - R170 the gap is raised for a note at its place in the drain like the others: which comes first of two codes is not
//   pinned, nor what a note that throws after it leaves beside `note-unreadable` (R121 holds: 'uncounted').
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { LogsNote } from '../../../src/chain/ws.ts';
import type { FlowLeg } from '../../../src/fomo/flow.ts';
import { NEVER_EXCUSED } from '../../../src/fomo/audit.ts';
import { HARD_GAPS, type GapEvent } from '../../../src/ingest/gaps.ts';
import type { IngestCounts } from '../../../src/ingest/notes.ts';
import type { Address } from '../../../src/core/solana.ts';
import { ERR_6001, curveTrade, foreignEvent, frame, knownEvent, note, noteLines, poolTrade, synthSig, venueFrame, type NoteItem, type NoteSpec } from '../fomo/flow-fixtures.ts';
import { TAGGER, T0, counts, countsOver, curveBuy, curveLeg, feedAt, gap, liveRig, mintOf, poolAnswer, poolBuy, poolBuyLeg, poolSell, sameGaps, tagOf } from './notes-fixtures.ts';
import * as replay from './replay-fixtures.ts';

const FROM = T0 + 1_000;
const M1 = T0 + 2_000;
const M2 = T0 + 3_000;
/** A TradeEvent, a BuyEvent and a SellEvent cut short: their discriminators are trades', their fields do not fit. */
const cutCurve = (i: number): Uint8Array => curveBuy(i).slice(0, 100);
const cutBuy = (i: number): Uint8Array => poolBuy(i).slice(0, 100);
const cutSell = (i: number): Uint8Array => poolSell(i).slice(0, 100);
const UNKNOWN = foreignEvent('0102030405060708', 40);
const COMPLETE = knownEvent('pump', 'CompleteEvent');

interface Case {
  readonly name: string;
  readonly spec: NoteSpec;
  readonly gaps: readonly GapEvent[];
  readonly delivered: 'counted' | 'uncounted';
  readonly adds?: readonly FlowLeg[];
  readonly seen?: readonly Address[];
  readonly counts: IngestCounts;
}
const ONE = counts({ notes: 1, accepted: 1, markerNotes: 1, router: { direct: 1 } });
const LOST: readonly GapEvent[] = [gap('note-undecoded', FROM, M1)];
const frames = (...items: readonly NoteItem[]): NoteSpec => ({ frames: items });
const good = { adds: [curveLeg(1, M1)], seen: [mintOf(1)] };

const RAISED: readonly Case[] = [
  { name: '1 of 2 trade events undecoded: the good leg in its window all the same', spec: frames(curveTrade(curveBuy(1)), curveTrade(cutCurve(2))), gaps: LOST, delivered: 'uncounted', ...good, counts: countsOver(ONE, { family: { pump: 1 }, legs: { total: 1 }, decode: { legs: 2, decoded: 1 } }) },
  { name: 'the undecoded one first', spec: frames(curveTrade(cutCurve(2)), curveTrade(curveBuy(1))), gaps: LOST, delivered: 'uncounted', ...good, counts: countsOver(ONE, { family: { pump: 1 }, legs: { total: 1 }, decode: { legs: 2, decoded: 1 } }) },
  { name: 'both in one frame', spec: frames(curveTrade(curveBuy(1), cutCurve(2))), gaps: LOST, delivered: 'uncounted', ...good, counts: countsOver(ONE, { family: { pump: 1 }, legs: { total: 1 }, decode: { legs: 2, decoded: 1 } }) },
  { name: 'the only trade event undecoded: a TradeEvent', spec: frames(curveTrade(cutCurve(1))), gaps: LOST, delivered: 'uncounted', counts: countsOver(ONE, { family: { pump: 1 }, decode: { legs: 1 } }) },
  { name: 'a BuyEvent', spec: frames(poolTrade(cutBuy(1))), gaps: LOST, delivered: 'uncounted', counts: countsOver(ONE, { family: { pump: 1 }, decode: { legs: 1 } }) },
  { name: 'a SellEvent', spec: frames(poolTrade(cutSell(1))), gaps: LOST, delivered: 'uncounted', counts: countsOver(ONE, { family: { pump: 1 }, decode: { legs: 1 } }) },
  { name: 'three undecoded events in one note: one gap of count 1, however many events (R167)', spec: frames(curveTrade(cutCurve(1)), curveTrade(cutCurve(2)), poolTrade(cutBuy(3))), gaps: LOST, delivered: 'uncounted', counts: countsOver(ONE, { family: { pump: 1 }, decode: { legs: 3 } }) },
  { name: 'an unknown discriminator and no trade, in pump\'s frame', spec: frames(venueFrame('pump', [UNKNOWN])), gaps: LOST, delivered: 'uncounted', counts: countsOver(ONE, { family: { unknown: 1 }, decode: { legs: 1 }, venue: { unknown: { pump: 1 } } }) },
  { name: 'an unknown discriminator and no trade, in PumpSwap\'s, a known event beside it', spec: frames(venueFrame('pumpswap', [UNKNOWN, UNKNOWN, knownEvent('pumpswap', 'InitUserVolumeAccumulatorEvent')])), gaps: LOST, delivered: 'uncounted', counts: countsOver(ONE, { family: { unknown: 1 }, decode: { legs: 1 }, venue: { unknown: { pumpswap: 2 }, known: 1 } }) },
  { name: 'an undecoded trade beside a completing buy: the undecoded one makes the gap', spec: frames(curveTrade(curveBuy(1), COMPLETE), curveTrade(cutCurve(2))), gaps: LOST, delivered: 'uncounted', seen: [mintOf(1)], counts: countsOver(ONE, { family: { pump: 1 }, legs: { total: 1, sizeIncomplete: 1 }, decode: { legs: 2 }, venue: { known: 1 } }) },
  { name: 'P146, an unknown discriminator beside a decoded trade, in its frame: the leg in its window all the same (P: only the family asked)', spec: frames(curveTrade(curveBuy(1), UNKNOWN)), gaps: LOST, delivered: 'uncounted', ...good, counts: countsOver(ONE, { family: { pump: 1 }, legs: { total: 1 }, decode: { legs: 1, decoded: 1 }, venue: { unknown: { pump: 1 } } }) },
  { name: 'P146, in another venue\'s frame beside a decoded trade (P: pump alone, or PumpSwap alone, asked)', spec: frames(curveTrade(curveBuy(1)), venueFrame('pumpswap', [UNKNOWN])), gaps: LOST, delivered: 'uncounted', ...good, counts: countsOver(ONE, { family: { pump: 1 }, legs: { total: 1 }, decode: { legs: 1, decoded: 1 }, venue: { unknown: { pumpswap: 1 } } }) },
  { name: 'P146, beside an undecoded trade: still one gap of count 1', spec: frames(curveTrade(curveBuy(1)), curveTrade(cutCurve(2), UNKNOWN)), gaps: LOST, delivered: 'uncounted', ...good, counts: countsOver(ONE, { family: { pump: 1 }, legs: { total: 1 }, decode: { legs: 2, decoded: 1 }, venue: { unknown: { pump: 1 } } }) },
];

const failedOne = countsOver(ONE, { failed: 1 });
const CONTROLS: readonly Case[] = [
  { name: 'a completing buy: read, its coin in the first-seen book, no leg in a window (L6, R169)', spec: frames(curveTrade(curveBuy(1), COMPLETE)), gaps: [], delivered: 'counted', seen: [mintOf(1)], counts: countsOver(ONE, { family: { pump: 1 }, legs: { total: 1, sizeIncomplete: 1 }, decode: { legs: 1 }, venue: { known: 1 } }) },
  { name: 'a failed note with an unknown discriminator beside its trade (P146 is for successful ones)', spec: { ...frames(curveTrade(curveBuy(1), UNKNOWN)), err: ERR_6001 }, gaps: [], delivered: 'counted', counts: countsOver(ONE, { failed: 1, failedWithEvents: 1, family: { pump: 1 }, venue: { unknown: { pump: 1 } } }) },
  { name: 'a failed note with an undecoded trade event', spec: { ...frames(curveTrade(cutCurve(1))), err: ERR_6001 }, gaps: [], delivered: 'counted', counts: countsOver(failedOne, { failedWithEvents: 1, family: { pump: 1 } }) },
  { name: 'a failed note with an unknown event', spec: { ...frames(venueFrame('pump', [UNKNOWN])), err: ERR_6001 }, gaps: [], delivered: 'counted', counts: countsOver(failedOne, { family: { unknown: 1 }, venue: { unknown: { pump: 1 } } }) },
  { name: 'a note with only listed non-trade events, and one with none', spec: frames(venueFrame('pump', [COMPLETE]), frame('spl-token')), gaps: [], delivered: 'counted', counts: countsOver(ONE, { family: { other: 1 }, venue: { known: 1 } }) },
  { name: 'a newer, longer event: it decodes', spec: frames(curveTrade(curveBuy(1, { extra: new Uint8Array(8) }))), gaps: [], delivered: 'counted', ...good, counts: countsOver(ONE, { family: { pump: 1 }, legs: { total: 1 }, decode: { legs: 1, decoded: 1 }, venue: { newer: { pump: 1 } } }) },
];

const check = (c: Case): void => {
  const r = liveRig(FROM);
  const d = r.tick(M1, [c.spec]);
  assert.deepEqual(d.gaps, c.gaps, 'the gaps, whole');
  assert.equal(r.ingest.delivered(tagOf(d.notes[0] as LogsNote)), c.delivered);
  assert.deepEqual([d.adds, d.seen], [c.adds ?? [], c.seen ?? []], 'its good legs, no other');
  assert.deepEqual(d.counts, c.counts, 'no number moved (R168)');
};

describe('note-undecoded: a note that was not read whole is a gap (3h-1, s.21.8)', () => {
  for (const c of RAISED) {
    it(`${c.name}: one gap, count 1, uncounted`, () => check(c));
  }

  it('the gap holds the note\'s slot, below the drain\'s own slots and above them (P: point with no slot)', () => {
    // above: the note is the newest thing the drain knows, so the drain's own end holds it too (tip + 150)
    const above = liveRig(FROM).tick(M1, [{ ...frames(curveTrade(cutCurve(1))), slot: feedAt(M1) + 150n }]);
    sameGaps(above.gaps, [gap('note-undecoded', FROM, M1, 1, { to: feedAt(M1) + 300n })]);
    // below: the feed fell by 200 slots and a newer good note raised the tip by 150, so the interval starts at F itself
    // (both ends' tips less 150): only the note's own slot, 149 under F, reaches lower
    const F = feedAt(FROM) - 200n;
    const d = liveRig(FROM).tick(M1, [{ ...frames(curveTrade(cutCurve(1))), slot: F - 149n }, { ...frames(curveTrade(curveBuy(2))), slot: F + 150n }], { feed: F });
    assert.deepEqual([d.counts.accepted, d.adds.length], [2, 1]);
    sameGaps(d.gaps, [gap('note-undecoded', FROM, M1, 1, { from: F - 149n, to: feedAt(FROM) + 150n })]);
  });

  it('two such notes in one drain: one event of count 2 (R167); a good note between them is counted', () => {
    const r = liveRig(FROM);
    const d = r.tick(M1, [frames(curveTrade(cutCurve(1))), frames(curveTrade(curveBuy(5))), frames(venueFrame('pump', [UNKNOWN]))]);
    assert.deepEqual(d.gaps, [gap('note-undecoded', FROM, M1, 2)]);
    assert.deepEqual(d.adds, [curveLeg(5, M1)]);
    assert.deepEqual(d.notes.map((n) => r.ingest.delivered(tagOf(n))), ['uncounted', 'counted', 'uncounted']);
    assert.deepEqual([d.counts.accepted, d.counts.unreadable], [3, 0]);
  });

  it('a pool leg beside an undecoded one still waits for its pool and goes out at its own time', () => {
    const r = liveRig(FROM);
    const d = r.tick(M1, [frames(poolTrade(poolBuy(4)), curveTrade(cutCurve(2)))]);
    assert.deepEqual([d.gaps, d.adds, d.counts.legs.pending], [LOST, [], 1]);
    const l = r.learn([poolAnswer(4)], M1 + 500);
    assert.deepEqual([l.gaps, l.adds, l.seen], [[], [poolBuyLeg(4, M1)], [mintOf(4)]]);
  });

  it('a copy of such a note is a duplicate: no second gap, and it stays uncounted, a whole copy too (R122)', () => {
    const r = liveRig(FROM);
    const signature = synthSig('undecoded-copy', 1);
    const d = r.tick(M1, [{ ...frames(curveTrade(cutCurve(1))), signature }, { ...frames(curveTrade(cutCurve(1))), signature }]);
    assert.deepEqual([d.gaps, d.counts.duplicates], [LOST, 1]);
    const again = r.tick(M2, [{ ...frames(curveTrade(curveBuy(1))), signature }]);
    assert.deepEqual([again.gaps, again.adds, again.counts.duplicates], [[], [], 1]);
    assert.equal(r.ingest.delivered(TAGGER.tag('sig', signature)), 'uncounted');
  });

  it('soft: not among HARD_GAPS, nor among what the audit never excuses (P: hard)', () => {
    const [g] = liveRig(FROM).tick(M1, [frames(curveTrade(cutCurve(1)))]).gaps;
    assert.equal(g?.code, 'note-undecoded');
    assert.ok(!(HARD_GAPS as readonly string[]).includes('note-undecoded'));
    assert.ok(!(NEVER_EXCUSED as readonly string[]).includes('note-undecoded'));
  });
});

describe('what is no note-undecoded (3h-1, s.21.8)', () => {
  for (const c of CONTROLS) {
    it(`${c.name}: no gap, ${c.delivered}`, () => check(c));
  }

  it('a broken and a truncated note keep their own single gap, with an undecoded event or an unknown one in them (P: a second gap)', () => {
    for (const event of [cutCurve(1), UNKNOWN]) {
      const broken = liveRig(FROM);
      const b = broken.tick(M1, [{ ...frames(curveTrade(event)), broken: true }]);
      assert.deepEqual([b.gaps, b.counts.broken], [[gap('note-broken', FROM, M1)], 1]);
      assert.equal(broken.ingest.delivered(tagOf(b.notes[0] as LogsNote)), 'uncounted');
      const whole = [venueFrame('pump', [event]), frame('system')];
      for (const truncate of [0, noteLines(whole.slice(0, 1)).length]) {
        const r = liveRig(FROM);
        const t = r.tick(M1, [{ frames: whole, truncate }]);
        assert.deepEqual([t.gaps, t.counts.truncated], [[gap('note-truncated', FROM, M1)], 1], `cut at line ${String(truncate)}`);
        assert.equal(r.ingest.delivered(tagOf(t.notes[0] as LogsNote)), 'uncounted');
      }
    }
  });
});

describe('what the windows and the audit make of it (3h-1; s.20.8, s.20.9)', () => {
  const { Reader, SPAN, TICK, slotAt } = replay;
  const START = replay.T0;
  const coin = mintOf(1);
  /** One drain a second for 70 s, a curve buy of coin 1 in each but the 30th, which is `odd`; the notes, newest last. */
  function played(odd: NoteSpec): { readonly r: InstanceType<typeof Reader>; readonly notes: readonly LogsNote[]; readonly end: number } {
    const r = new Reader(TAGGER);
    const notes: LogsNote[] = [];
    for (let i = 0; i <= 70; i += 1) {
      const m = START + i * 4 * TICK;
      const spec = i === 30 ? odd : frames(curveTrade(curveBuy(1, { tokenAmount: 1_000n + BigInt(i) })));
      const n = note({ ...spec, slot: slotAt(m), seq: i + 1, signature: synthSig('undecoded-play', i) });
      notes.push(n);
      r.tick(m, [n]);
    }
    return { r, notes, end: START + 280 * TICK };
  }
  const page = (notes: readonly LogsNote[]): Parameters<InstanceType<typeof Reader>['audit']>[1] =>
    [...notes].reverse().map((n) => ({ signature: n.signature, slot: n.slot, err: n.err, hasMemo: false, blockTimeSec: 1_790_000_000, status: 'confirmed' as const, txIndex: 0 }));

  it('an undecoded trade makes the minute incomplete and the audit miss one; a completing buy does neither (P: decoded < legs used; counted left true)', () => {
    for (const [what, spec, codes, missed] of [
      ['an undecoded trade', frames(curveTrade(cutCurve(1))), ['note-undecoded'], 1],
      ['an unknown event alone', frames(venueFrame('pump', [UNKNOWN])), ['note-undecoded'], 1],
      ['an unknown event beside a decoded trade (P146)', frames(curveTrade(curveBuy(1), UNKNOWN)), ['note-undecoded'], 1],
      ['a completing buy', frames(curveTrade(curveBuy(1), COMPLETE)), [], 0],
      ['an ordinary buy', frames(curveTrade(curveBuy(1))), [], 0],
    ] as const) {
      const { r, notes, end } = played(spec);
      const s = r.snapshot(coin, end);
      const minute = s?.windows[0];
      assert.deepEqual([minute?.minutes, minute?.complete, minute?.gapFree, minute?.gaps], [1, codes.length === 0, codes.length === 0, codes], what);
      r.audit(end + SPAN + 160 * 400, page(notes), TAGGER); // later than the audit's tail (P316)
      const [a] = r.audits;
      assert.ok(a !== undefined && a.skipped === null && a.expected >= 50, `${what}: an audit of ${String(a?.expected)}`);
      assert.equal(a.expected - a.seen, missed, `${what}: ${String(a.seen)} of ${String(a.expected)}`);
    }
  });

  it('the coin of a completing buy is in the first-seen book; that of an undecoded event is not (its mint was never read)', () => {
    for (const [spec, known] of [[frames(curveTrade(curveBuy(8), COMPLETE)), true], [frames(curveTrade(cutCurve(8))), false]] as const) {
      const { r } = played(spec);
      assert.equal(r.firstSeen.firstSeenMono(mintOf(8)), known ? START + 30 * 4 * TICK : null);
      assert.ok(!r.flow.mints().includes(mintOf(8)), 'no window either way (L6)');
    }
  });
});
