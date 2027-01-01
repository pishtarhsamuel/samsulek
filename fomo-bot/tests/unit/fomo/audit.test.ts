// fomo/audit.ts (step 3g-5, PHASE3_DESIGN s.20.1, s.20.9, s.20.10 "The stream audit", P97, P105, P108, P112, P113):
// auditOf, what one marker page says of the stream, and windowCompleteness, whether a window may be used. Written before
// the code (D14). Signatures, mints and slots are synthetic (flow-window-fixtures.ts, D13); the slot ring, the gaps and
// the segments are made by hand (ingest/gaps.ts is imported at run time by one test only: HARD_GAPS).
//
// Planted bugs (s.20.19, "P:"): a null page read as 0 coverage; upper = F, or F - 160 always; the page's oldest slot kept;
// an overlap counted twice; any entry present read as seen; a tag kept in the segment; a window before the ring's first
// drain 'gap-free'; each step of s.20.9 skipped; `>` for `>=` at 9,500; 100 entries refused or 99 taken; a gap one slot
// outside the union excused; a hole excused; an open gap excused; a segment 20 minutes and 1 ms old used; a hard gap
// excused. The random versions are in tests/property/fomo/audit.property.test.ts.
//
// Readings (R60 on) where the design is silent, each taken in the way that fails closed, for the main session:
// - R60: with no segment (every skip, an empty page, upper below lower) fromSlot and toSlot are null and both counts 0.
// - R61: with a segment of 0 to 49 entries ('page-short') fromSlot, toSlot, expected and seen are the segment's own;
//   coverageBps null. A segment may hold no entry (a stretch the page lists as empty).
// - R62: coverageBps is null for every `why` but 'audited' and 'coverage-low' ('too-few' and 'gap-free' included).
// - R63: another mint's mint-evicted gap touches nothing here; one whose mint is null (unknown) counts for every mint.
// - R64: a gap whose times are not numbers touches every window (never 'gap-free'); it cannot come from the ledger.
// - R65: a segment made after the window's end is used (the age is w.toMono - monoMs, at most 20 minutes; P113).
// - R78: a touching gap whose fromSlot is above its toSlot (the ledger gives none any more, P121) is 'unaudited', whatever
//   the segments hold: no slot of it can be shown to be covered.
//
// Changed for review R4 part 1 (s.21.20, P141), before its code: a window without a known gap is judged by the audit too.
// What turned round: the pinned case "no gap, 500 of 500 unseen is gap-free" is 'coverage-low'; the end's slot matters
// without a gap; a gap-free window names its coverage once 100 entries lie in it. Planted bugs for it: the segments not
// read without a gap; 'too-few' without a gap; 'audited' or `gapFree` false without a gap; `gapFree` left true at a low
// coverage; the end's slot not asked; `>` for `>=` at 9,500 on one of the two paths only; an old segment read; the open
// gap asked after the slots.
// - R351: where `why` says nothing new, R62 now reads: coverageBps is null for every `why` but 'audited', 'coverage-low'
//   and a 'gap-free' of 100 entries or more.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SigEntry } from '../../../src/chain/decode.ts';
import { base58Of, hexOf } from '../../../src/core/encode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { Address, Signature } from '../../../src/core/solana.ts';
import type { Tag, TagDomain, Tagger } from '../../../src/core/tags.ts';
import * as auditFile from '../../../src/fomo/audit.ts';
import { AUDIT_RULES, COMPLETENESS_RULES, NEVER_EXCUSED, auditOf, windowCompleteness } from '../../../src/fomo/audit.ts';
import type { AuditSegment, StreamAudit } from '../../../src/fomo/audit.ts';
import type { GapCode, GapEvent, SlotRing } from '../../../src/ingest/gaps.ts';
import { AUDIT_KEEP, GAP_CODES, GAP_HARD, HARD_CODES, LOSS_CODES, NO_RING, SL, TAGGER, assertFrozenThrough, gapOf, mintOf, ringOf, segOf, sigBytes, textOf } from './flow-window-fixtures.ts';

// ---------------------------------------------------------------- the marker page

type Status = 'counted' | 'uncounted' | null;
interface EntrySpec {
  readonly slot: number;
  /** What the reader says of its signature ('counted' unless given). */
  readonly status?: Status;
  /** A signature text in place of the synthetic one. */
  readonly text?: string;
  readonly over?: Partial<SigEntry>;
}
/** A page as chain/decode.ts gives it: newest first, frozen. */
function pageOf(specs: readonly EntrySpec[]): readonly SigEntry[] {
  return Object.freeze(
    specs.map((s: EntrySpec, i: number): SigEntry =>
      Object.freeze({
        signature: (s.text ?? base58Of(sigBytes(i))) as Signature,
        slot: SL(s.slot),
        err: null,
        hasMemo: false,
        blockTimeSec: 1_790_000_000 + s.slot,
        status: 'confirmed' as const,
        txIndex: specs.length - i,
        ...s.over,
      }),
    ),
  );
}
/** `n` entries at one slot. */
const at = (slot: number, n: number, status: Status = 'counted'): EntrySpec[] => Array.from({ length: n }, () => ({ slot, status }));

interface Audited {
  readonly audit: StreamAudit;
  readonly segment: AuditSegment | null;
  /** Every call of the tagger, as [domain, bytes in hex]. */
  readonly tagged: readonly (readonly [string, string])[];
  /** Every tag `delivered` was asked for. */
  readonly asked: readonly Tag[];
}
interface AuditIn {
  readonly page?: readonly EntrySpec[] | null;
  readonly feedSlot?: number | null;
  readonly streamLive?: boolean;
  readonly previousUpper?: number | bigint | null;
  readonly monoMs?: number;
}
const T0 = 5_000_000;
/** Runs auditOf (F far above the page, the stream live, no audit before) and checks that the whole answer is frozen. */
function audit(i: AuditIn): Audited {
  const specs = i.page === undefined ? [] : i.page;
  const status = new Map<Tag, Status>((specs ?? []).map((s: EntrySpec, k: number) => [TAGGER.tag('sig', sigBytes(k)), s.status === undefined ? 'counted' : s.status]));
  const tagged: (readonly [string, string])[] = [];
  const asked: Tag[] = [];
  const tagger: Tagger = {
    tag: (domain: TagDomain, bytes: Uint8Array): Tag => {
      tagged.push([domain, hexOf(bytes)]);
      return TAGGER.tag(domain, bytes);
    },
  };
  const delivered = (t: Tag): Status => {
    asked.push(t);
    return status.get(t) ?? null;
  };
  const feed = i.feedSlot === undefined ? 1_000_000 : i.feedSlot;
  const previous = i.previousUpper === undefined ? null : i.previousUpper;
  const out = auditOf(
    { page: specs === null ? null : pageOf(specs), feedSlot: feed === null ? null : SL(feed), streamLive: i.streamLive ?? true, previousUpper: previous === null ? null : SL(previous), monoMs: i.monoMs ?? T0 },
    { tagger, delivered },
  );
  assert.deepEqual(Object.keys(out).sort(), ['audit', 'segment']);
  assertFrozenThrough(out, 'the audit');
  return { audit: out.audit, segment: out.segment, tagged, asked };
}
const skippedAs = (skipped: StreamAudit['skipped'], monoMs = T0): StreamAudit => ({ monoMs, fromSlot: null, toSlot: null, expected: 0, seen: 0, coverageBps: null, skipped });
/** The slots a segment covers, its flag, and its entries as sorted `slot:seen` texts. */
const shape = (s: AuditSegment | null): unknown =>
  s === null ? null : { lower: s.lowerSlot, upper: s.upperSlot, hole: s.holeBefore, entries: s.entries.map((e: AuditSegment['entries'][number]) => `${e.slot.toString()}:${String(e.seen)}`).sort() };
const seenAt = (slot: number, n = 1): string[] => Array.from({ length: n }, () => `${String(slot)}:true`);

describe('fomo/audit.ts: the module (s.20.1)', () => {
  it('exports the three rule lists, auditOf, windowCompleteness and touches (the one "does this gap touch this window" rule, for flow.ts\'s `gaps` list too), nothing else', () => {
    assert.deepEqual(Object.keys(auditFile).sort(), ['AUDIT_RULES', 'COMPLETENESS_RULES', 'NEVER_EXCUSED', 'auditOf', 'touches', 'windowCompleteness']);
  });

  it('the rules are the design\'s numbers, frozen (minExpected 50, tailSlots 160, markerLimit 1,000 (P97), 20 minutes, 95% and 80%; 100 entries at 9,500 bps)', () => {
    assert.deepEqual({ ...AUDIT_RULES }, { markerLimit: 1_000, tailSlots: 160, minExpected: 50, keepMs: 1_200_000, degradedBps: 9_500, lowBps: 8_000 });
    assert.deepEqual({ ...COMPLETENESS_RULES }, { minAuditedEntries: 100, coverageBps: 9_500 });
    assert.ok(Object.isFrozen(AUDIT_RULES));
    assert.ok(Object.isFrozen(COMPLETENESS_RULES));
  });

  it('NEVER_EXCUSED holds dedupe-overflow, pool-unresolved and mint-evicted, once each, frozen', () => {
    assert.deepEqual([...NEVER_EXCUSED].sort(), ['dedupe-overflow', 'mint-evicted', 'pool-unresolved']);
    assert.ok(Object.isFrozen(NEVER_EXCUSED));
  });

  it('NEVER_EXCUSED equals ingest/gaps.ts\'s HARD_GAPS (audit.ts may not import ingest/ at run time, so it keeps its own list)', async () => {
    const { HARD_GAPS } = await import('../../../src/ingest/gaps.ts');
    assert.deepEqual([...NEVER_EXCUSED].sort(), [...HARD_GAPS].sort());
  });
});

describe('auditOf: the skips (s.20.10)', () => {
  const PAGE = [...at(300, 60), ...at(200, 60)];

  it('no page is \'unread\', never 0 coverage (P: a null page read as 0 coverage); no feed slot \'feed-unknown\'; a stream not live \'stream-down\': no segment, nothing tagged', () => {
    for (const [i, why] of [
      [{ page: null }, 'unread'],
      [{ page: PAGE, feedSlot: null }, 'feed-unknown'],
      [{ page: PAGE, streamLive: false }, 'stream-down'],
    ] as const) {
      const r = audit({ ...i, monoMs: 7_777 });
      assert.deepEqual(r.audit, skippedAs(why, 7_777), why);
      assert.equal(r.segment, null, why);
      assert.deepEqual(r.tagged, [], `${why}: nothing tagged`);
      assert.deepEqual(r.asked, [], `${why}: nothing looked up`);
    }
  });

  it('in this order: unread, feed-unknown, stream-down, then page-short', () => {
    assert.equal(audit({ page: null, feedSlot: null, streamLive: false }).audit.skipped, 'unread');
    assert.equal(audit({ page: null, streamLive: false }).audit.skipped, 'unread');
    assert.equal(audit({ page: PAGE, feedSlot: null, streamLive: false }).audit.skipped, 'feed-unknown');
    assert.equal(audit({ page: [], feedSlot: null, streamLive: false }).audit.skipped, 'feed-unknown');
    assert.equal(audit({ page: [], streamLive: false }).audit.skipped, 'stream-down');
    assert.equal(audit({ page: at(300, 1), streamLive: false }).audit.skipped, 'stream-down');
    assert.equal(audit({ page: [] }).audit.skipped, 'page-short');
  });

  it('an empty page is \'page-short\' with no segment, expected and seen 0 (reading R60: both slots null)', () => {
    const r = audit({ page: [], previousUpper: 250 });
    assert.deepEqual(r.audit, skippedAs('page-short'));
    assert.equal(r.segment, null);
  });
});

describe('auditOf: the segment\'s two ends (P112)', () => {
  // newest 200, oldest 100, one entry in between at each of 101, 150, 199
  const PAGE: readonly EntrySpec[] = [200, 199, 150, 101, 100].map((slot: number) => ({ slot }));
  const ALL = [...seenAt(101), ...seenAt(150), ...seenAt(199)];

  it('upper = min(F - 160, the page\'s newest slot): the page\'s newest below, at and above F - 160 (P: F; F - 160 always)', () => {
    for (const [feedSlot, upper, entries] of [
      [1_000_000, 200, [...ALL, ...seenAt(200)]],
      [361, 200, [...ALL, ...seenAt(200)]], // F - 160 = 201: the node lists nothing above 200, and that is no silence
      [360, 200, [...ALL, ...seenAt(200)]],
      [359, 199, ALL], // F - 160 = 199: the entry at 200 is in the tail
      [358, 198, [...seenAt(101), ...seenAt(150)]],
    ] as const) {
      const r = audit({ page: PAGE, feedSlot });
      assert.deepEqual(shape(r.segment), { lower: 101n, upper: BigInt(upper), hole: true, entries: [...entries].sort() }, `F = ${String(feedSlot)}`);
      assert.equal(r.audit.fromSlot, 101n);
      assert.equal(r.audit.toSlot, BigInt(upper));
      assert.equal(r.audit.expected, entries.length);
    }
  });

  it('a page cut inside its oldest slot: that slot is left out whole, however many of its entries are listed (P: kept)', () => {
    const r = audit({ page: [...at(300, 60), ...at(200, 40, null)] });
    assert.deepEqual(shape(r.segment), { lower: 201n, upper: 300n, hole: true, entries: seenAt(300, 60) });
    assert.equal(r.audit.expected, 60, 'the 40 unseen entries of slot 200 are no loss: the page may not list slot 200 whole');
    assert.equal(r.audit.coverageBps, 10_000);
  });

  it('a page of one slot covers nothing: \'page-short\', no segment, nothing tagged', () => {
    const r = audit({ page: at(300, 120) });
    assert.deepEqual(r.audit, skippedAs('page-short'));
    assert.equal(r.segment, null);
    assert.deepEqual(r.tagged, []);
  });

  it('lower = max(the oldest slot + 1, previousUpper + 1), and holeBefore says when slots lie unaudited in between (P: an overlap counted twice)', () => {
    for (const [previousUpper, lower, hole, entries] of [
      [null, 101, true, [...ALL, ...seenAt(200)]],
      [100, 101, false, [...ALL, ...seenAt(200)]], // equal to the oldest slot: slot 100 was audited before
      [99, 101, true, [...ALL, ...seenAt(200)]], // one below: slot 100 is audited by neither
      [5, 101, true, [...ALL, ...seenAt(200)]],
      [101, 102, false, [...seenAt(150), ...seenAt(199), ...seenAt(200)]], // inside the page: the overlap is not counted again
      [149, 150, false, [...seenAt(150), ...seenAt(199), ...seenAt(200)]],
      [150, 151, false, [...seenAt(199), ...seenAt(200)]],
      [199, 200, false, seenAt(200)],
    ] as const) {
      const r = audit({ page: PAGE, previousUpper });
      assert.deepEqual(shape(r.segment), { lower: BigInt(lower), upper: 200n, hole, entries: [...entries].sort() }, `previousUpper ${String(previousUpper)}`);
      assert.equal(r.audit.expected, entries.length);
      assert.equal(r.audit.seen, entries.length);
    }
  });

  it('upper below lower is \'page-short\' with no segment: nothing new since the last audit, or a page that starts in the tail', () => {
    const cases: readonly AuditIn[] = [
      { page: PAGE, previousUpper: 200 }, // lower 201
      { page: PAGE, previousUpper: 4_000 }, // a node far behind the last audit's
      { page: PAGE, previousUpper: (1n << 63n) - 1n }, // the highest slot there is: no throw
      { page: PAGE, feedSlot: 260 }, // F - 160 = 100, the oldest slot
      { page: PAGE, feedSlot: 200 },
      { page: PAGE, feedSlot: 159 }, // F - 160 is below slot 0: no throw
      { page: PAGE, feedSlot: 0 },
    ];
    for (const i of cases) {
      const r = audit(i);
      assert.deepEqual(r.audit, skippedAs('page-short'), textOf(i));
      assert.equal(r.segment, null, textOf(i));
      assert.deepEqual(r.tagged, [], textOf(i));
    }
    const one = audit({ page: PAGE, feedSlot: 261 }); // F - 160 = 101: a segment of one slot
    assert.deepEqual(shape(one.segment), { lower: 101n, upper: 101n, hole: true, entries: seenAt(101) });
  });
});

describe('auditOf: what is counted (s.20.10)', () => {
  it('49 entries are \'page-short\' (no coverage, the segment kept; reading R61: its own slots and counts), 50 are an audit', () => {
    const short = audit({ page: [...at(300, 40), ...at(250, 9, null), ...at(200, 30)] });
    assert.deepEqual(short.audit, { monoMs: T0, fromSlot: 201n, toSlot: 300n, expected: 49, seen: 40, coverageBps: null, skipped: 'page-short' });
    assert.deepEqual(shape(short.segment), { lower: 201n, upper: 300n, hole: true, entries: [...Array.from({ length: 9 }, () => '250:false'), ...seenAt(300, 40)] });
    const enough = audit({ page: [...at(300, 40), ...at(250, 10, null), ...at(200, 30)] });
    assert.deepEqual(enough.audit, { monoMs: T0, fromSlot: 201n, toSlot: 300n, expected: 50, seen: 40, coverageBps: 8_000, skipped: null });
    assert.equal(enough.segment?.entries.length, 50);
  });

  it('the 50 are the segment\'s entries, not the page\'s (P: the page\'s length)', () => {
    assert.equal(audit({ page: [...at(300, 49), ...at(200, 500)] }).audit.skipped, 'page-short');
    assert.equal(audit({ page: [...at(300, 60), ...at(250, 49), ...at(200, 1)], feedSlot: 459 }).audit.skipped, 'page-short'); // 60 in the tail
  });

  it('a stretch the page lists as empty is a segment with no entry (reading R61)', () => {
    const r = audit({ page: [{ slot: 300 }, { slot: 200 }], feedSlot: 410 });
    assert.deepEqual(r.audit, { monoMs: T0, fromSlot: 201n, toSlot: 250n, expected: 0, seen: 0, coverageBps: null, skipped: 'page-short' });
    assert.deepEqual(shape(r.segment), { lower: 201n, upper: 250n, hole: true, entries: [] });
  });

  it('coverageBps is rounded down (55 of 60 is 9,166, not 9,167); all seen is 10,000, none 0', () => {
    const run = (seen: number, unseen: number): StreamAudit => audit({ page: [...at(300, seen), ...at(299, unseen, null), { slot: 200 }] }).audit;
    assert.equal(run(55, 5).coverageBps, 9_166);
    assert.equal(run(59, 1).coverageBps, 9_833);
    assert.equal(run(60, 0).coverageBps, 10_000);
    assert.deepEqual([run(0, 60).coverageBps, run(0, 60).seen, run(0, 60).skipped], [0, 0, null]);
  });

  it('seen is \'counted\' alone: \'uncounted\' (a note that came and was not parsed) and null (never came) are unseen (P: any entry present seen)', () => {
    const r = audit({ page: [...at(300, 50, 'counted'), ...at(290, 7, 'uncounted'), ...at(280, 3, null), { slot: 200 }] });
    assert.deepEqual([r.audit.expected, r.audit.seen, r.audit.coverageBps], [60, 50, 8_333]);
    assert.deepEqual(shape(r.segment), {
      lower: 201n,
      upper: 300n,
      hole: true,
      entries: [...Array.from({ length: 3 }, () => '280:false'), ...Array.from({ length: 7 }, () => '290:false'), ...seenAt(300, 50)],
    });
  });

  it('a failed transaction, a memo, a missing block time and \'finalized\' change nothing: the stream carries every marker note', () => {
    const page: EntrySpec[] = [
      ...at(300, 47),
      { slot: 299, over: { err: 'AccountNotFound' as unknown as SigEntry['err'] } },
      { slot: 299, over: { blockTimeSec: null } },
      { slot: 299, over: { hasMemo: true, status: 'finalized' } },
      { slot: 200 },
    ];
    assert.deepEqual([audit({ page }).audit.expected, audit({ page }).audit.seen], [50, 50]);
  });

  it('a signature that is not 64 bytes is expected and unseen, never tagged and no throw', () => {
    const page: EntrySpec[] = [
      { slot: 300, text: base58Of(sigBytes(0).subarray(0, 63)) },
      { slot: 300, text: base58Of(Uint8Array.of(...sigBytes(1), 7)) },
      { slot: 300, text: 'not base58: 0OIl' },
      { slot: 300, text: '' },
      ...at(299, 56),
      { slot: 200 },
    ];
    const r = audit({ page });
    assert.deepEqual([r.audit.expected, r.audit.seen, r.audit.coverageBps], [60, 56, 9_333]);
    assert.equal(r.tagged.length, 56);
    assert.ok(r.tagged.every(([, hex]) => hex.length === 128), 'only 64-byte signatures are tagged');
  });

  it('the tagger is called with \'sig\' and the 64 signature bytes, once for each entry inside the segment and for no other; `delivered` is asked for exactly those tags', () => {
    const page: EntrySpec[] = [{ slot: 400 }, { slot: 300 }, { slot: 299 }, { slot: 250 }, { slot: 240 }, { slot: 200 }];
    const r = audit({ page, feedSlot: 460, previousUpper: 240 }); // [241, 300]: entries 1, 2 and 3
    assert.deepEqual([...r.tagged].sort(), [1, 2, 3].map((k: number) => ['sig', hexOf(sigBytes(k))] as const).sort());
    assert.deepEqual([...r.asked].sort(), [1, 2, 3].map((k: number) => TAGGER.tag('sig', sigBytes(k))).sort());
    assert.equal(r.audit.seen, 3);
  });

  it('D13: the audit and its segment hold slots, flags, numbers and codes only: exact keys, no tag, no signature (P: a tag kept)', () => {
    const r = audit({ page: [...at(300, 55), ...at(290, 5, null), { slot: 200 }], previousUpper: 220, monoMs: 1_234.5 });
    assert.ok(r.segment !== null);
    assert.deepEqual(Object.keys(r.audit).sort(), ['coverageBps', 'expected', 'fromSlot', 'monoMs', 'seen', 'skipped', 'toSlot']);
    assert.deepEqual(Object.keys(r.segment).sort(), ['entries', 'holeBefore', 'lowerSlot', 'monoMs', 'upperSlot']);
    for (const e of r.segment.entries) {
      assert.deepEqual(Object.keys(e).sort(), ['seen', 'slot']);
      assert.deepEqual([typeof e.slot, typeof e.seen], ['bigint', 'boolean']);
    }
    assert.deepEqual([r.audit.monoMs, r.segment.monoMs], [1_234.5, 1_234.5]);
    assert.doesNotThrow(() => {
      assertNoAddress(r.audit, [], 'audit');
      assertNoAddress(r.segment, [], 'segment');
    });
    const text = textOf([r.audit, r.segment]);
    for (let k = 0; k < 61; k += 1) {
      assert.ok(!text.includes(TAGGER.tag('sig', sigBytes(k))), `tag ${String(k)}`);
      assert.ok(!text.includes(base58Of(sigBytes(k))), `signature ${String(k)}`);
    }
  });
});

// ---------------------------------------------------------------- windowCompleteness

const MINT: Address = mintOf(0);
const FROM = 1_000_000;
const TO = 1_060_000;
/** Slot 500 at the window's start, 600 at its end (and 550 in between, 400 before). */
const RING: SlotRing = ringOf([
  [900_000, 400],
  [FROM, 500],
  [FROM + 30_000, 550],
  [TO, 600],
]);
/** A loss gap inside the window; the audited slots hold its interval [420, 680] exactly. */
const LOSS: GapEvent = gapOf({ from: FROM + 10_000, to: FROM + 20_000, slots: [420, 680] });
const SEG: AuditSegment = segOf({ at: TO, lower: 420, upper: 680, seen: 95, unseen: 5, slot: 550 });

type Judged = ReturnType<typeof windowCompleteness>;
interface JudgeIn {
  readonly from?: number;
  readonly to?: number;
  readonly mint?: Address;
  readonly gaps?: readonly GapEvent[];
  readonly pending?: boolean;
  readonly ring?: SlotRing;
  readonly segments?: readonly AuditSegment[];
}
/** The base window: one excused loss gap, 95 of 100 entries seen; `i` flips one thing. */
function judge(i: JudgeIn = {}): Judged {
  const out = windowCompleteness(
    { fromMono: i.from ?? FROM, toMono: i.to ?? TO, mint: i.mint ?? MINT },
    Object.freeze([...(i.gaps ?? [LOSS])]), // frozen: the lists are the caller's
    i.pending ?? false,
    i.ring ?? RING,
    Object.freeze([...(i.segments ?? [SEG])]),
  );
  assert.deepEqual(Object.keys(out).sort(), ['complete', 'coverageBps', 'gapFree', 'why']);
  assertFrozenThrough(out, 'the answer');
  return out;
}
const audited = (coverageBps: number): object => ({ complete: true, gapFree: false, coverageBps, why: 'audited' });
const GAP_FREE = { complete: true, gapFree: true, coverageBps: null, why: 'gap-free' };
/** Gap-free, and the audit saw this much of it (P141 step 6). */
const gapFree = (coverageBps: number): object => ({ complete: true, gapFree: true, coverageBps, why: 'gap-free' });
/** No gap touches the window; one segment over all its slots, its entries at slot 550. */
const clean = (seen: number, unseen: number, o: JudgeIn = {}): Judged => judge({ gaps: [], segments: [segOf({ at: TO, lower: 420, upper: 680, seen, unseen, slot: 550 })], ...o });
const no = (why: string, coverageBps: number | null = null): object => ({ complete: false, gapFree: false, coverageBps, why });

describe('windowCompleteness: the base case and the two complete answers (s.20.9)', () => {
  it('no gap and no audit: gap-free, complete, no coverage; with an audit it names its coverage (P141 steps 4 and 6)', () => {
    assert.deepEqual(judge({ gaps: [], segments: [] }), GAP_FREE);
    assert.deepEqual(judge({ gaps: [] }), gapFree(9_500), 'the base segment: 95 of 100');
  });

  it('P141, the pinned case turned round: no gap and 500 of 500 unseen is coverage-low, neither complete nor gap-free (the node never sent them, and no `seq` jumped)', () => {
    assert.deepEqual(clean(0, 500), no('coverage-low', 0));
  });

  it('a loss gap inside the audited slots, 100 entries, 9,500 bps: audited, complete, not gap-free', () => {
    assert.deepEqual(judge(), audited(9_500));
  });

  it('every loss code can be excused by an audit; each hard code never is (P: a hard gap excused)', () => {
    for (const code of GAP_CODES) {
      const g = gapOf({ code, from: FROM + 10_000, to: FROM + 20_000, slots: [420, 680], mint: code === 'mint-evicted' ? MINT : null });
      assert.deepEqual(judge({ gaps: [g] }), GAP_HARD[code] ? no('hard-gap') : audited(9_500), code);
      assert.equal((NEVER_EXCUSED as readonly GapCode[]).includes(code), GAP_HARD[code], code);
    }
    assert.deepEqual([LOSS_CODES.length, HARD_CODES.length], [17, 3], '15 loss codes of s.20.1, note-undecoded (3h-1) and over-limit (P147)');
  });
});

describe('windowCompleteness: which gaps touch a window (s.20.3 "Intervals")', () => {
  it('a window is [from, to), a gap [fromMono, toMono]: touched when the gap ends at `from` or later and starts before `to`', () => {
    for (const [from, to, touched] of [
      [FROM - 10_000, FROM - 1, false],
      [FROM - 10_000, FROM, true],
      [FROM - 10_000, TO + 10_000, true],
      [FROM, FROM, true],
      [TO - 1, TO - 1, true],
      [TO - 1, TO + 10_000, true],
      [TO, TO, false],
      [TO, TO + 10_000, false],
      [TO + 1, null, false],
      [TO, null, false], // an open gap that starts at the window's end
    ] as const) {
      // slots unknown: a gap that touches is never excused
      const g = gapOf({ from, to });
      assert.deepEqual(judge({ gaps: [g] }), touched ? no('slot-unknown') : gapFree(9_500), `[${String(from)}, ${String(to)}]`);
    }
    assert.deepEqual(judge({ gaps: [gapOf({ from: TO - 1, to: null })] }), no('open-gap'));
    assert.deepEqual(judge({ gaps: [gapOf({ from: 5, to: null })] }), no('open-gap'), 'an open gap from long before the window');
  });

  it('a gap that does not touch the window changes nothing: its code, its slots and its state are not read', () => {
    const outside = [
      gapOf({ code: 'dedupe-overflow', from: 0, to: FROM - 1 }),
      gapOf({ code: 'pool-unresolved', from: TO, to: TO + 5 }),
      gapOf({ from: TO, to: null }),
      gapOf({ from: FROM - 9_000, to: FROM - 8_000, slots: [1, 2] }),
    ];
    assert.deepEqual(judge({ gaps: outside }), gapFree(9_500));
    assert.deepEqual(judge({ gaps: outside, segments: [] }), GAP_FREE);
    assert.deepEqual(judge({ gaps: [...outside, LOSS] }), audited(9_500));
  });

  it('mint-evicted touches its own mint\'s windows only; with no mint it counts for every mint (reading R63)', () => {
    const evicted = (mint: Address | null, to: number | null = FROM + 5): GapEvent => gapOf({ code: 'mint-evicted', from: FROM, to, mint });
    assert.deepEqual(judge({ gaps: [evicted(mintOf(1))] }), gapFree(9_500), 'another mint\'s');
    assert.deepEqual(judge({ gaps: [evicted(mintOf(1)), LOSS] }), audited(9_500), 'it asks for no audited slots either');
    assert.deepEqual(judge({ gaps: [evicted(mintOf(1), null)] }), gapFree(9_500));
    assert.deepEqual(judge({ gaps: [evicted(MINT)] }), no('hard-gap'));
    assert.deepEqual(judge({ gaps: [evicted(mintOf(1))], mint: mintOf(1) }), no('hard-gap'));
    assert.deepEqual(judge({ gaps: [evicted(null)] }), no('hard-gap'));
  });

  it('a gap whose times are not numbers never leaves a window gap-free (reading R64)', () => {
    for (const g of [gapOf({ from: Number.NaN, to: Number.NaN }), gapOf({ from: FROM - 10, to: Number.NaN }), gapOf({ from: Number.NaN, to: FROM + 1 })]) {
      assert.equal(judge({ gaps: [g] }).complete, false);
      assert.equal(judge({ gaps: [g] }).gapFree, false);
    }
  });
});

describe('windowCompleteness: each step alone, and before every later one (P each: a step skipped)', () => {
  it('1, a pending leg: neither complete nor gap-free, with no gap or with an excused one', () => {
    assert.deepEqual(judge({ pending: true, gaps: [] }), no('pending'));
    assert.deepEqual(judge({ pending: true }), no('pending'));
  });

  it('2, a hard gap inside audited slots with full coverage: \'hard-gap\', closed or open, beside an excused gap too', () => {
    const full = [segOf({ at: TO, lower: 0, upper: 10_000, seen: 200, slot: 550 })];
    for (const code of HARD_CODES) {
      const mint = code === 'mint-evicted' ? MINT : null;
      assert.deepEqual(judge({ gaps: [gapOf({ code, from: FROM, to: FROM + 1, slots: [500, 510], mint })], segments: full }), no('hard-gap'), code);
      assert.deepEqual(judge({ gaps: [LOSS, gapOf({ code, from: FROM, to: null, mint })], segments: full }), no('hard-gap'), `${code}, open`);
    }
  });

  it('2, P105 and P141: no gap in sight but the ring does not know the window\'s start, or its end: \'slot-unknown\', not gap-free (P: \'gap-free\'; the end not asked)', () => {
    assert.deepEqual(judge({ gaps: [], ring: NO_RING }), no('slot-unknown'));
    const late = (start: number): SlotRing => ringOf([[start, 500], [TO, 600]]);
    assert.deepEqual(judge({ gaps: [], ring: late(FROM + 1) }), no('slot-unknown'), 'a ring that starts one moment after the window');
    assert.deepEqual(judge({ gaps: [], ring: late(FROM) }), gapFree(9_500));
    assert.deepEqual(judge({ gaps: [], ring: ringOf([[FROM - 5, null], [FROM + 5, 500]]) }), no('slot-unknown'), 'the last drain before the start had no tip (P103)');
    const noEnd = ringOf([[FROM, 500], [TO, null]]);
    assert.deepEqual(judge({ gaps: [], ring: noEnd }), no('slot-unknown'), 'which slots the window holds is not known, so what the audit saw of it is not either');
    assert.deepEqual(judge({ gaps: [], ring: noEnd, segments: [] }), no('slot-unknown'), 'with no audit at all too');
    assert.deepEqual(clean(0, 500, { ring: noEnd }), no('slot-unknown'), 'before the coverage is asked');
  });

  it('2, the feed went back: an end below the start holds no entry the audit could judge, so \'slot-unknown\', gap or not; one slot is a window (P: \'gap-free\')', () => {
    const back = ringOf([[FROM, 550], [TO, 549]]);
    assert.deepEqual(clean(0, 500, { ring: back }), no('slot-unknown'));
    assert.deepEqual(judge({ ring: back }), no('slot-unknown'), 'an audited gap');
    assert.deepEqual(clean(0, 500, { ring: ringOf([[FROM, 550], [TO, 550]]) }), no('coverage-low', 0), 'the one slot is judged');
  });

  it('4, an open gap: \'open-gap\', even one that carries slots inside the audited ones (P: an open gap excused)', () => {
    assert.deepEqual(judge({ gaps: [gapOf({ from: FROM + 10_000, to: null, slots: [420, 680] })] }), no('open-gap'));
    assert.deepEqual(judge({ gaps: [LOSS, gapOf({ from: FROM + 10_000, to: null, slots: [420, null] })] }), no('open-gap'));
  });

  it('5, a slot unknown: a touching gap with no fromSlot or no toSlot, or the ring unknown at the window\'s start or end', () => {
    const g = (slots: readonly [number | null, number | null]): GapEvent => gapOf({ from: FROM + 10_000, to: FROM + 20_000, slots });
    assert.deepEqual(judge({ gaps: [g([null, 680])] }), no('slot-unknown'));
    assert.deepEqual(judge({ gaps: [g([420, null])] }), no('slot-unknown'));
    assert.deepEqual(judge({ gaps: [LOSS, g([null, null])] }), no('slot-unknown'), 'one of two gaps');
    assert.deepEqual(judge({ ring: ringOf([[FROM + 1, 500], [TO, 600]]) }), no('slot-unknown'), 'the start');
    assert.deepEqual(judge({ ring: ringOf([[FROM, 500], [TO, null]]) }), no('slot-unknown'), 'the end');
  });

  it('6, a gap outside the audited slots by one, at either end: \'unaudited\' (P: one slot outside the union excused)', () => {
    const g = (a: number, b: number): GapEvent => gapOf({ from: FROM + 10_000, to: FROM + 20_000, slots: [a, b] });
    assert.deepEqual(judge({ gaps: [g(420, 680)] }), audited(9_500));
    assert.deepEqual(judge({ gaps: [g(419, 680)] }), no('unaudited'));
    assert.deepEqual(judge({ gaps: [g(420, 681)] }), no('unaudited'));
    assert.deepEqual(judge({ gaps: [g(500, 510), g(420, 681)] }), no('unaudited'), 'every touching gap must be inside');
    assert.deepEqual(judge({ segments: [] }), no('unaudited'));
  });

  it('6, P121: a gap whose slots run backwards is never covered: \'unaudited\', inside, across or outside the audited slots, alone or beside an excused gap (reading R78; P: an empty interval read as covered)', () => {
    const g = (a: number, b: number): GapEvent => gapOf({ from: FROM + 10_000, to: FROM + 20_000, slots: [a, b] });
    for (const [a, b] of [
      [551, 550], // by one slot, both audited
      [680, 420],
      [681, 420],
      [680, 419],
      [9_000, 8_000],
      [2, 1],
    ] as const) {
      assert.deepEqual(judge({ gaps: [g(a, b)] }), no('unaudited'), `[${String(a)}, ${String(b)}]`);
      assert.deepEqual(judge({ gaps: [LOSS, g(a, b)] }), no('unaudited'), `beside an excused gap, [${String(a)}, ${String(b)}]`);
      assert.deepEqual(judge({ gaps: [g(a, b), LOSS] }), no('unaudited'), `before an excused gap, [${String(a)}, ${String(b)}]`);
      assert.deepEqual(judge({ gaps: [g(a, b)], segments: [] }), no('unaudited'));
    }
    assert.deepEqual(judge({ gaps: [g(550, 550)] }), audited(9_500), 'one slot is an interval');
    assert.deepEqual(judge({ gaps: [gapOf({ from: FROM - 9_000, to: FROM - 8_000, slots: [551, 550] })] }), gapFree(9_500), 'one that touches no window asks for nothing');
  });

  it('6, the union: two adjacent segments hold a gap across them; one slot between them is a hole, but only for a gap that crosses it (P: a hole excused)', () => {
    const a = segOf({ at: TO - 60_000, lower: 420, upper: 549, seen: 50, slot: 520, hole: true });
    const b = segOf({ at: TO, lower: 550, upper: 680, seen: 50, slot: 560 });
    const apart = segOf({ at: TO, lower: 551, upper: 680, seen: 50, slot: 560, hole: true });
    const g = (x: number, y: number): GapEvent => gapOf({ from: FROM + 10_000, to: FROM + 20_000, slots: [x, y] });
    assert.deepEqual(judge({ segments: [a, b] }), audited(10_000));
    assert.deepEqual(judge({ segments: [b, a] }), audited(10_000), 'the newest first');
    assert.deepEqual(judge({ segments: [a, apart] }), no('unaudited'));
    assert.deepEqual(judge({ segments: [a, apart], gaps: [g(420, 549), g(551, 680)] }), audited(10_000), 'neither gap crosses slot 550');
    assert.deepEqual(judge({ segments: [a, apart], gaps: [g(550, 550)] }), no('unaudited'));
    assert.deepEqual(judge({ segments: [a, apart], gaps: [g(549, 551)] }), no('unaudited'));
  });

  it('6, P113: a segment 20 minutes older than the window\'s end is used, 1 ms more is not (P: used); one made after the end is used (reading R65)', () => {
    const aged = (monoMs: number): AuditSegment => segOf({ at: monoMs, lower: 420, upper: 680, seen: 95, unseen: 5, slot: 550 });
    assert.deepEqual(judge({ segments: [aged(TO - AUDIT_KEEP)] }), audited(9_500));
    assert.deepEqual(judge({ segments: [aged(TO - AUDIT_KEEP - 1)] }), no('unaudited'));
    assert.deepEqual(judge({ segments: [aged(TO + 9_999)] }), audited(9_500));
    // an old segment beside a fresh one: its slots leave the union, and its entries are not counted
    const old = segOf({ at: TO - AUDIT_KEEP - 1, lower: 420, upper: 549, unseen: 300, slot: 520 });
    const fresh = segOf({ at: TO, lower: 550, upper: 680, seen: 100, slot: 560 });
    assert.deepEqual(judge({ segments: [old, fresh] }), no('unaudited'), 'the fresh segment\'s holeBefore is false, the slots below it are no longer audited');
    assert.deepEqual(judge({ segments: [old, fresh], gaps: [gapOf({ from: FROM, to: FROM, slots: [550, 680] })] }), audited(10_000));
  });

  it('7, 99 entries in the window\'s slots: \'too-few\', no coverage (reading R62); 100: judged (P: 99 taken; 100 refused)', () => {
    const segs = (seen: number, unseen: number): AuditSegment[] => [segOf({ at: TO, lower: 420, upper: 680, seen, unseen, slot: 550 })];
    assert.deepEqual(judge({ segments: segs(99, 0) }), no('too-few'));
    assert.deepEqual(judge({ segments: segs(100, 0) }), audited(10_000));
    assert.deepEqual(judge({ segments: segs(0, 99) }), no('too-few'));
    assert.deepEqual(judge({ segments: segs(0, 0) }), no('too-few'));
  });

  it('7, the entries counted are those from the ring\'s slot at the start to its slot at the end, both included (P: the gap\'s slots, or every entry of the segments)', () => {
    // 99 seen entries at slot 550 and one more at `slot`, each in the segment that holds its slot
    const split = (slot: number, seen: boolean): AuditSegment[] =>
      [[420, 499], [500, 600], [601, 680]].map(([lower = 0, upper = 0]: readonly number[]): AuditSegment => {
        const base = segOf({ at: TO, lower, upper, seen: lower === 500 ? 99 : 0, slot: 550 });
        return slot < lower || slot > upper ? base : Object.freeze({ ...base, entries: Object.freeze([...base.entries, Object.freeze({ slot: SL(slot), seen })]) });
      });
    for (const [slot, counted] of [
      [499, false],
      [500, true],
      [600, true],
      [601, false],
    ] as const) {
      assert.deepEqual(judge({ segments: split(slot, true) }), counted ? audited(10_000) : no('too-few'), `slot ${String(slot)}`);
      assert.deepEqual(judge({ segments: split(slot, false) }), counted ? audited(9_900) : no('too-few'), `slot ${String(slot)}, unseen`);
    }
  });

  it('8, 9,500 bps exactly is complete; just under is \'coverage-low\' with its floor reported (P: `>`; the rounded bps compared)', () => {
    const segs = (seen: number, unseen: number): AuditSegment[] => [segOf({ at: TO, lower: 420, upper: 680, seen, unseen, slot: 550 })];
    assert.deepEqual(judge({ segments: segs(95, 5) }), audited(9_500));
    assert.deepEqual(judge({ segments: segs(94, 6) }), no('coverage-low', 9_400));
    assert.deepEqual(judge({ segments: segs(778, 41) }), no('coverage-low', 9_499), '778 of 819 is 9,499.39 bps');
    assert.deepEqual(judge({ segments: segs(1_899, 100) }), no('coverage-low', 9_499), '1,899 of 1,999 is 9,499.7 bps: 9,500 only when rounded');
    assert.deepEqual(judge({ segments: segs(96, 5) }), audited(9_504), '96 of 101 is 9,504.95 bps: reported rounded down');
    assert.deepEqual(judge({ segments: segs(0, 100) }), no('coverage-low', 0));
  });

  it('without a gap, step 4: 99 entries in the window\'s slots are no judgement, whatever they say: gap-free with no coverage (P: \'too-few\'; 99 judged); 100 are judged', () => {
    assert.deepEqual(clean(99, 0), GAP_FREE);
    assert.deepEqual(clean(0, 99), GAP_FREE, 'the newest two minutes are not audited yet: s.21.20 asks auditCoverageBps for them');
    assert.deepEqual(clean(0, 0), GAP_FREE);
    assert.deepEqual(clean(100, 0), gapFree(10_000));
    assert.deepEqual(clean(0, 100), no('coverage-low', 0));
  });

  it('without a gap, steps 5 and 6: 9,500 bps exactly is complete and gap-free, just under is coverage-low with its floor (P: `>`; the rounded bps compared; gapFree left true)', () => {
    assert.deepEqual(clean(95, 5), gapFree(9_500));
    assert.deepEqual(clean(94, 6), no('coverage-low', 9_400));
    assert.deepEqual(clean(778, 41), no('coverage-low', 9_499));
    assert.deepEqual(clean(1_899, 100), no('coverage-low', 9_499), '9,499.7 bps: 9,500 only when rounded');
    assert.deepEqual(clean(96, 5), gapFree(9_504));
  });

  it('without a gap the entries counted are those of the window\'s own slots, both ends included, and of fresh segments only (P: every entry of the segments; an old segment read)', () => {
    const at550 = (slot: number, n: number): AuditSegment => segOf({ at: TO, lower: 420, upper: 680, unseen: n, slot });
    assert.deepEqual(judge({ gaps: [], segments: [at550(499, 500)] }), GAP_FREE, 'one slot before the window');
    assert.deepEqual(judge({ gaps: [], segments: [at550(601, 500)] }), GAP_FREE, 'one after it');
    assert.deepEqual(judge({ gaps: [], segments: [at550(500, 100)] }), no('coverage-low', 0), 'its first slot');
    assert.deepEqual(judge({ gaps: [], segments: [at550(600, 100)] }), no('coverage-low', 0), 'its last slot');
    const aged = (monoMs: number): AuditSegment => segOf({ at: monoMs, lower: 420, upper: 680, unseen: 500, slot: 550 });
    assert.deepEqual(judge({ gaps: [], segments: [aged(TO - AUDIT_KEEP)] }), no('coverage-low', 0));
    assert.deepEqual(judge({ gaps: [], segments: [aged(TO - AUDIT_KEEP - 1)] }), GAP_FREE);
    assert.deepEqual(judge({ gaps: [], segments: [aged(TO + 9_999)] }), no('coverage-low', 0), 'one made after the end is used (R65)');
  });

  it('without a gap no slot has to be audited: holes between the segments, or a window the audits only touch, take nothing away (P: \'unaudited\')', () => {
    const a = segOf({ at: TO, lower: 420, upper: 520, seen: 60, slot: 510 });
    const b = segOf({ at: TO, lower: 590, upper: 680, seen: 40, slot: 595, hole: true });
    assert.deepEqual(judge({ gaps: [], segments: [a, b] }), gapFree(10_000), 'the entries of both, over the hole');
    assert.deepEqual(judge({ gaps: [], segments: [a] }), GAP_FREE);
  });

  it('the same entries judge a window with an excused gap and one without alike: only `gapFree` and `why` tell them apart (P141 steps 5 and 6)', () => {
    for (const [seen, unseen] of [[95, 5], [94, 6], [100, 0], [0, 100], [1_899, 100], [2_000, 105]] as const) {
      const without = clean(seen, unseen);
      const withGap = clean(seen, unseen, { gaps: [LOSS] });
      assert.deepEqual([without.complete, without.coverageBps], [withGap.complete, withGap.coverageBps], `${String(seen)} and ${String(unseen)}`);
      assert.equal(without.gapFree, without.complete);
      assert.equal(withGap.gapFree, false);
    }
  });

  it('the order without a gap: a pending leg, then the slots, then the coverage', () => {
    assert.deepEqual(clean(0, 500, { pending: true, ring: NO_RING }), no('pending'));
    assert.deepEqual(clean(0, 500, { ring: NO_RING }), no('slot-unknown'));
    assert.deepEqual(clean(0, 500), no('coverage-low', 0));
  });

  it('the order: with every step from k on failing at once, `why` is step k\'s', () => {
    const bad = { hard: gapOf({ code: 'pool-unresolved', from: FROM, to: TO }), open: gapOf({ from: FROM, to: null }), unknown: gapOf({ from: FROM, to: TO }), outside: gapOf({ from: FROM, to: TO, slots: [1, 9_000] }) };
    const few = [segOf({ at: TO, lower: 420, upper: 680, unseen: 99, slot: 550 })];
    const steps: readonly (readonly [string, JudgeIn])[] = [
      ['pending', { pending: true, gaps: [bad.hard, bad.open, bad.unknown, bad.outside], ring: NO_RING, segments: few }],
      ['hard-gap', { gaps: [bad.unknown, bad.outside, bad.open, bad.hard], ring: NO_RING, segments: few }],
      ['open-gap', { gaps: [bad.unknown, bad.outside, bad.open], ring: NO_RING, segments: few }],
      ['slot-unknown', { gaps: [bad.outside, bad.unknown], ring: NO_RING, segments: few }],
      ['slot-unknown', { gaps: [bad.outside, bad.unknown], segments: few }],
      ['unaudited', { gaps: [LOSS, bad.outside], segments: few }],
      ['too-few', { segments: few }],
      ['coverage-low', { segments: [segOf({ at: TO, lower: 420, upper: 680, unseen: 100, slot: 550 })] }],
    ];
    for (const [why, i] of steps) {
      assert.equal(judge(i).why, why);
      assert.equal(judge(i).complete, false, why);
      assert.equal(judge(i).gapFree, false, why);
    }
  });
});
