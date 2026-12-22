// D13's expiry over the whole reader (step 3g-7; PHASE3_DESIGN s.20.12 "Tags expire", s.20.19): no tag of a user or of a
// signature outlives its use. Written before the code (D14). The real createIngest, createFlowBook and FirstSeenBook on
// one hand clock; after the notes only empty ticks go on (P110: the reader expires the book at the end of every tick).
// Synthetic keys only (D13).
// Planted bugs: user tags kept; signature tags kept; either let go a millisecond early or late; expiry only when a note
// comes.
//
// Readings, for the main session to answer:
// - R158 s.20.12 says "after 15 minutes and 10 s ... tagCount() is 0", and P114 that a leg is still held at exactly
//   910,000 ms and gone 1 ms later. The edge taken is P114's: tags at +910,000, none at +910,001.
// - R159 the dedupe map has no size in s.20.1, so "the dedupe map is empty" is read through `delivered`, the one lookup
//   there is, for every signature delivered: known at +900,000 (s.20.2: kept 900,000 ms), unknown at +900,001.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { LogsNote } from '../../../src/chain/ws.ts';
import type { Tag } from '../../../src/core/tags.ts';
import { ERR_6001, addr, buyEvent, curveTrade, frame, note, poolTrade, synth, synthOnCurve, synthSig, topLevel, tradeEvent } from '../fomo/flow-fixtures.ts';
import { buildSwapPool } from '../venues/layouts.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { canonicalCreator } from './notes-fixtures.ts';
import { Reader, SPAN, T0, TAGGER, slotAt } from './replay-fixtures.ts';

const SETTLED = 910_000;
const DEDUPE = 900_000;
const mint = (i: number): Uint8Array => synth('expiry-mint', i);
const user = (i: number): Uint8Array => synthOnCurve('expiry-user', i);
const pool = synth('expiry-pool', 1);
const signature = (i: number): Uint8Array => synthSig('expiry-sig', i);
const sigTag = (i: number): Tag => TAGGER.tag('sig', signature(i));

/** Eight curve trades by eight users, a pool trade, a failed note, a broken one and one with no venue. */
function notes(at: bigint, from = 1): readonly LogsNote[] {
  const curve = Array.from({ length: 8 }, (_, i) => topLevel(frame('dflow', [curveTrade(tradeEvent({ mint: mint(i % 3), user: user(i), isBuy: i % 2 }))])));
  const others = [topLevel(poolTrade(buyEvent({ pool, user: user(8) }))), topLevel(curveTrade(tradeEvent({ mint: mint(1), user: user(9) }))), topLevel(curveTrade(tradeEvent({ mint: mint(1), user: user(10) }))), topLevel()];
  return [...curve, ...others].map((frames, i) => note({ frames, seq: from + i, slot: at, signature: signature(from + i), err: i === 9 ? ERR_6001 : null, broken: i === 10 }));
}
const pools = new Map([[addr(pool), { pool: addr(pool), owner: PROGRAMS.pumpswap, data: buildSwapPool(301, { baseMint: mint(7), index: 0, creator: canonicalCreator(mint(7)) }) }]]); // canonical: only such a pool counts (P148)

/** Empty ticks, live stream and moving feed, up to and including `to`. */
function idle(r: Reader, to: number): void {
  for (let m = r.now + SPAN; m < to; m += SPAN) {
    r.tick(m);
    r.learn(m, pools);
  }
  r.tick(to);
}
const known = (r: Reader, from = 1): (string | null)[] => Array.from({ length: 12 }, (_, i) => r.ingest.delivered(sigTag(from + i)));

describe('tags expire with no new note (s.20.12, D13)', () => {
  it('user tags: there at 910,000 ms after the note, none 1 ms later, and no mint left (P: tags kept; expiry only with a note; one ms off)', () => {
    const r = new Reader();
    r.tick(T0, notes(slotAt(T0)));
    r.learn(T0, pools);
    assert.equal(r.flow.tagCount(), 9, 'eight curve users and the pool trade\'s; a failed or broken note leaves none');
    assert.equal(r.flow.mints().length, 4);
    idle(r, T0 + SETTLED);
    assert.equal(r.flow.tagCount(), 9, 'at 910,000 ms the first leg of the 15-minute window is still held (P114)');
    r.tick(T0 + SETTLED + 1);
    assert.equal(r.flow.tagCount(), 0);
    assert.deepEqual(r.flow.mints(), []);
    assert.equal(r.snapshot(addr(mint(0)), T0 + SETTLED + 1), null);
  });

  it('signature tags: every signature delivered is known at 900,000 ms and none 1 ms later, failed and broken ones too (P: the dedupe map kept; one ms off)', () => {
    const r = new Reader();
    r.tick(T0, notes(slotAt(T0)));
    assert.deepEqual(known(r), Array.from({ length: 12 }, (_, i) => (i === 10 ? 'uncounted' : 'counted')));
    idle(r, T0 + DEDUPE);
    assert.ok(known(r).every((k) => k !== null), 'at 900,000 ms');
    r.tick(T0 + DEDUPE + 1);
    assert.deepEqual(known(r), Array.from({ length: 12 }, () => null));
  });

  it('after 15 minutes and 10 s and a millisecond both are gone; a copy that comes then is a new note', () => {
    const r = new Reader();
    r.tick(T0, notes(slotAt(T0)));
    r.learn(T0, pools);
    idle(r, T0 + SETTLED + 1);
    assert.deepEqual([r.flow.tagCount(), known(r).filter((k) => k !== null).length], [0, 0]);
    const at = T0 + SETTLED + SPAN;
    const again = r.tick(at, notes(slotAt(at)).map((n, i) => ({ ...n, seq: 13 + i })));
    assert.deepEqual([again.accepted, again.duplicates], [12, 0]);
    r.learn(at, pools);
    assert.equal(r.flow.tagCount(), 9, 'the same users, tagged again');
  });

  it('each tag goes on its own time: a later note keeps its own, not the earlier ones\' (P: every leg refreshed by a new one)', () => {
    const r = new Reader();
    const later = T0 + 60_000;
    r.tick(T0, notes(slotAt(T0)));
    r.learn(T0, pools);
    idle(r, later - 1);
    const one = note({ frames: topLevel(curveTrade(tradeEvent({ mint: mint(0), user: user(20) }))), seq: 13, slot: slotAt(later), signature: signature(13) });
    r.tick(later, [one]);
    assert.equal(r.flow.tagCount(), 10);
    idle(r, T0 + SETTLED + 1);
    assert.deepEqual(r.flow.mints(), [addr(mint(0))]);
    assert.equal(r.flow.tagCount(), 1);
    assert.equal(known(r).every((k) => k === null), true);
    assert.equal(r.ingest.delivered(sigTag(13)), 'counted');
    idle(r, later + SETTLED);
    assert.equal(r.flow.tagCount(), 1);
    r.tick(later + SETTLED + 1);
    assert.deepEqual([r.flow.tagCount(), r.ingest.delivered(sigTag(13))], [0, null]);
  });
});
