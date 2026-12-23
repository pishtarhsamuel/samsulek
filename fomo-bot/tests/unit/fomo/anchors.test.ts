// fomo/anchors.ts (step 3g-6, PHASE3_DESIGN s.20.1, s.20.10 with P115 to P118, s.20.19): the anchor rates and their
// ratios, the learned baselines (hour readings, the same-hour and the 24-hour medians, load), and the FOMO_SIGNAL state
// machine. Written before the code (D14). Every expected number is worked out by hand from the design's text.
//
// Planted bugs (s.20.19, "P:"): entries without a block time counted; num and den swapped; 44 live minutes accepted; a
// mean for the lower median; 2 audits accepted; the 24-hour fallback used when the hour exists; ready at 1 reading; load
// taking non-integers, out of range and future readings; `<` for `<=` at every edge; one audit enough; cleared by a
// skipped audit; rate-low or ratio-moved without a baseline; drops-unmeasured cleared; `since` and `degraded` wrong.
//
// Where the design is silent the test says which reading it takes ("reading R90" to "reading R105"): each is for the main
// session to answer. While FOMO_SIGNAL_RULES.dropRateMeasured is false the signal is always open, so the other reasons are
// read through `reasons` (Drive.step returns them without 'drops-unmeasured', after checking it is there, and without
// 'rate-unproven', after checking that it goes once at most and never comes back).
//
// Changed for review R4 part 1 (s.21.20), before its code. P142: `ratio-moved` and `coverage-low` open at one bad audit and
// close only after 30 minutes of good ones with no hole over 10 minutes; no time without audits closes anything (the
// readings R105 and R106 about the 60 minutes go with that rule). P144: an hour gives a reading only when it is proven good
// (`fill` therefore makes good audits and a note a minute unless a test says otherwise), `load` refuses a rate of 0 and a
// decode share under 9,000, `audit` takes the whole AuditResult, a minute says whether a measured reason was open.
// Planted bugs for it: two audits needed; cleared by one good audit, at 29 minutes, by time alone; the 30 minutes counted
// from the last bad audit; a hole of 600,000 ms refused or one of 600,001 taken; an audit between 8,000 and 9,499 read as
// good, or as saying nothing; a page not read counted as good, or starting the time again; a side without a baseline
// blocking the close; each condition of P144 dropped; the mean of the coverages for their sum; a short page counted.
// - R352: the 30 minutes run from the first good audit of the row, not from the last bad one: "good for 1,800,000 ms before
//   it" needs audits that say so at both ends.
// - R353: an audit with one side away and the other page not read opens `ratio-moved`. The two sentences of P142 disagree
//   ("opens at one audit with a side over 20%", "a side whose page was not read ... such an audit neither opens"); the
//   strict one is taken, and it is what P117 (c) already did.
// - R354: a side without a baseline still has to be read: an audit whose page did not come says nothing, baseline or not.
// - R355: `load` still takes a reading whose rate or decode share is null: P144 names 0 and "under 9,000" only.
//
// Changed for review R5 part 1 (s.22.14), before its code. P172: `rate-unproven` is open from the first step until one step
// with a baseline, a judged rate, no silence and at least 70%; then never again. The plane's side of it (the two cases of the
// review with loaded hours, a new bot's first baseline) is tests/unit/app/data-plane-rate.test.ts.
// Planted bugs for it: closed from the start; each condition dropped; 70% missed by `>`; the 30% line taken; 30 minutes asked;
// open again at a low rate, a silence or a lost baseline; the conditions met in different steps; its place in the order.
// - R500: "the marker is not silent" is the silence itself, now (10 live minutes without a note), as in the 30 good minutes of
//   `marker-silent`; it does not wait until that reason has closed, which keeps the signal open anyway.
// - R501: "there is a baseline" is the marker's own (markerPerMin), `ready` or not, as `rate-low` takes it (R104).
// Signatures are synthetic bytes (sha512 of a label; D13). The random sequences are in
// tests/property/fomo/anchors.property.test.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as anchorsFile from '../../../src/fomo/anchors.ts';
import { BASELINE_RULES, FOMO_SIGNAL_RULES, anchorOf, createBaselines, createFomoSignal, ratioBps } from '../../../src/fomo/anchors.ts';
import type { AnchorReading, AuditRatios, AuditResult, BaselineBook, Baselines, FomoSignal, FomoSignalReason, HourReading, MinuteCounts, SignalInput } from '../../../src/fomo/anchors.ts';
import type { StreamAudit } from '../../../src/fomo/audit.ts';
import type { SigEntry } from '../../../src/chain/decode.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { signature, slot } from '../../../src/core/solana.ts';
import type { Bps } from '../../../src/core/units.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The brand only, not core/units.ts's bps(): a ratio may be over 10,000 (the fee account runs to 108% of the marker). */
const b = (n: number): Bps => n as Bps;

const REASONS: readonly string[] = Object.freeze(['marker-silent', 'rate-low', 'ratio-moved', 'coverage-low', 'logs-missing', 'rate-unproven', 'drops-unmeasured']);
const WORDS: ReadonlySet<string> = new Set([...REASONS, 'marker', 'signer', 'fee-account']);

/** Frozen through, plain data members only, holding finite numbers, booleans, nulls and the listed words. */
function plain(v: unknown, path = 'value'): void {
  if (v === null || typeof v === 'boolean') {
    return;
  }
  if (typeof v === 'number') {
    assert.ok(Number.isFinite(v), `${path} is a finite number`);
    return;
  }
  if (typeof v === 'string') {
    assert.ok(WORDS.has(v), `${path} is a listed word`);
    return;
  }
  assert.ok(typeof v === 'object', `${path} is a ${typeof v}`);
  assert.ok(Object.isFrozen(v), `${path} is frozen`);
  assert.deepEqual(Object.getOwnPropertySymbols(v), [], `${path} has no symbol member`);
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(v))) {
    assert.ok('value' in d, `${path}.${k} is no getter`);
    if (!(Array.isArray(v) && k === 'length')) {
      plain(d.value, `${path}.${k}`);
    }
  }
}

describe('fomo/anchors.ts: the module (s.20.1)', () => {
  it('exports the six names and nothing else at run time', () => {
    assert.deepEqual(Object.keys(anchorsFile).sort(), ['BASELINE_RULES', 'FOMO_SIGNAL_RULES', 'anchorOf', 'createBaselines', 'createFomoSignal', 'ratioBps']);
  });

  it('BASELINE_RULES are exactly the design\'s, frozen', () => {
    assert.deepEqual({ ...BASELINE_RULES }, { minLiveMs: 2_700_000, minAudits: 3, minReadings: 2, sameHourDays: 7, keep: 168, coverageBps: 9_500, decodeShareBps: 9_000 });
    assert.ok(Object.isFrozen(BASELINE_RULES));
  });

  it('FOMO_SIGNAL_RULES are exactly the design\'s, frozen, with dropRateMeasured false (decision (a), C110: a reviewed change, never a tunable)', () => {
    assert.deepEqual(
      { ...FOMO_SIGNAL_RULES },
      {
        silentMs: 600_000,
        rateLowBps: 3_000,
        rateLowMs: 600_000,
        rateClearBps: 7_000,
        rateClearMs: 1_800_000,
        rateLiveBps: 7_500,
        ratioMovedBps: 2_000,
        auditClearMs: 1_800_000,
        auditHoleMs: 600_000,
        coverageLowBps: 8_000,
        coverageClearBps: 9_500,
        logsMissingMs: 30_000,
        dropRateMeasured: false,
      },
    );
    assert.ok(Object.isFrozen(FOMO_SIGNAL_RULES));
  });

  it('a book and a machine are frozen objects (every returned object is frozen, s.20.1)', () => {
    assert.ok(Object.isFrozen(createBaselines()));
    assert.ok(Object.isFrozen(createFomoSignal()));
  });
});

// ---------------------------------------------------------------- anchorOf and ratioBps

/** A page of signatures with these block times, in this order (synthetic signatures; slots going down, as a page lists). */
function pageOf(times: readonly (number | null)[], over: Partial<SigEntry> = {}): readonly SigEntry[] {
  return Object.freeze(
    times.map((blockTimeSec, i) =>
      Object.freeze({
        signature: signature(base58Of(new Uint8Array(createHash('sha512').update(`fomo-bot synthetic: anchors.test page ${String(i)}`).digest()))),
        slot: slot(400_000_000n - BigInt(i)),
        err: null,
        hasMemo: false,
        blockTimeSec,
        status: 'confirmed' as const,
        txIndex: i,
        ...over,
      }),
    ),
  );
}

/** `n` entries whose block times run from 0 to `spanSec` (n of 2 or more). */
const spread = (n: number, spanSec: number): readonly SigEntry[] => pageOf(Array.from({ length: n }, (_v, i) => (i === 0 ? spanSec : i === n - 1 ? 0 : Math.floor(spanSec / 2))));
const marker = (n: number, spanSec: number): AnchorReading => anchorOf('marker', spread(n, spanSec), 1);
const signer = (n: number, spanSec: number): AnchorReading => anchorOf('signer', spread(n, spanSec), 1);
const fee = (n: number, spanSec: number): AnchorReading => anchorOf('fee-account', spread(n, spanSec), 1);

describe('anchorOf: entries with a block time and the span between the newest and the oldest (s.20.10)', () => {
  it('counts the entries, takes newest minus oldest, and passes the anchor and the time through; frozen', () => {
    const r = anchorOf('marker', pageOf([1_750_000_130, 1_750_000_121, 1_750_000_121, 1_750_000_100]), 77_000);
    assert.deepEqual(r, { anchor: 'marker', monoMs: 77_000, entries: 4, spanSec: 30 });
    plain(r);
    assert.equal(anchorOf('signer', pageOf([5, 1]), 1).anchor, 'signer');
    assert.equal(anchorOf('fee-account', pageOf([5, 1]), 2).anchor, 'fee-account');
  });

  it('an entry without a block time is not counted (P: counted), at the ends or in the middle', () => {
    assert.deepEqual(anchorOf('signer', pageOf([null, 110, null, 103, 100, null]), 5), { anchor: 'signer', monoMs: 5, entries: 3, spanSec: 10 });
    assert.deepEqual(anchorOf('signer', pageOf([null, 110, null]), 5), { anchor: 'signer', monoMs: 5, entries: 1, spanSec: null });
    assert.deepEqual(anchorOf('signer', pageOf([null, null, null]), 5), { anchor: 'signer', monoMs: 5, entries: 0, spanSec: null });
  });

  it('0, 1 and 2 entries: no span under 2 (P: a span with 1)', () => {
    assert.deepEqual(anchorOf('marker', pageOf([]), 5), { anchor: 'marker', monoMs: 5, entries: 0, spanSec: null });
    assert.deepEqual(anchorOf('marker', pageOf([100]), 5), { anchor: 'marker', monoMs: 5, entries: 1, spanSec: null });
    assert.deepEqual(anchorOf('marker', pageOf([101, 100]), 5), { anchor: 'marker', monoMs: 5, entries: 2, spanSec: 1 });
  });

  it('all in one second: the entries counted, no span (P: a span of 0, a division by zero later)', () => {
    assert.deepEqual(anchorOf('fee-account', pageOf([100, 100, 100, 100, 100]), 5), { anchor: 'fee-account', monoMs: 5, entries: 5, spanSec: null });
  });

  it('an unordered page: the newest and the oldest time wherever they stand (P: first minus last)', () => {
    assert.deepEqual(anchorOf('marker', pageOf([105, 90, 130, 110]), 5), { anchor: 'marker', monoMs: 5, entries: 4, spanSec: 40 });
    assert.deepEqual(anchorOf('marker', pageOf([90, 105, 130]), 5), { anchor: 'marker', monoMs: 5, entries: 3, spanSec: 40 });
  });

  it('a block time of 0 is a block time (P: a falsy test)', () => {
    assert.deepEqual(anchorOf('marker', pageOf([5, 0]), 5), { anchor: 'marker', monoMs: 5, entries: 2, spanSec: 5 });
  });

  it('a null page (the P3 read failed or was shed) reads as no entries and no span; a failed transaction counts like any other (reading R90)', () => {
    assert.deepEqual(anchorOf('signer', null, 9), { anchor: 'signer', monoMs: 9, entries: 0, spanSec: null });
    plain(anchorOf('signer', null, 9));
    assert.deepEqual(anchorOf('marker', pageOf([110, 100], { err: { kind: 'unit', name: 'AccountInUse' }, status: 'finalized' }), 9), { anchor: 'marker', monoMs: 9, entries: 2, spanSec: 10 });
  });
});

describe('ratioBps: rate(num) / rate(den) in bps, floor (s.20.10)', () => {
  it('the marker over the signer: 999 in 238 s over 99 in 20 s is 8,479.75, so 8,479 (P: rounded; num and den swapped gives 11,792)', () => {
    assert.equal(ratioBps(marker(1_000, 238), signer(100, 20)), 8_479);
    assert.equal(ratioBps(signer(100, 20), marker(1_000, 238)), 11_792);
  });

  it('the fee account over the marker: 99 in 22 s over 999 in 238 s is 10,720.7, so 10,720: over 10,000 is a normal answer, not clamped, no throw', () => {
    assert.equal(ratioBps(fee(100, 22), marker(1_000, 238)), 10_720);
  });

  it('a rate is entries less one over the span: 1 gap in 10 s over 2 gaps in 10 s is 5,000 (P: 2 over 3 is 6,666)', () => {
    assert.equal(ratioBps(marker(2, 10), signer(3, 10)), 5_000);
    assert.equal(ratioBps(marker(3, 10), signer(3, 10)), 10_000);
    assert.equal(ratioBps(marker(3, 20), signer(3, 10)), 5_000, 'twice the span, half the rate');
  });

  it('null when either side has no span', () => {
    const none = anchorOf('signer', null, 1);
    const oneSecond = anchorOf('signer', pageOf([7, 7, 7]), 1);
    for (const bad of [none, oneSecond, anchorOf('signer', pageOf([7]), 1)]) {
      assert.equal(ratioBps(marker(10, 10), bad), null);
      assert.equal(ratioBps(bad, marker(10, 10)), null);
      assert.equal(ratioBps(bad, bad), null);
    }
  });

  it('a span of years stays exact: 999 gaps in 17 s over 1 gap in 1,000,000,060 s is 587,647,094,082,352 (P: number arithmetic gives ...353)', () => {
    assert.equal(ratioBps(marker(1_000, 17), signer(2, 1_000_000_060)), 587_647_094_082_352);
  });

  it('a ratio past the safe integers is no ratio, and a reading anchorOf never makes gives null, never a throw, NaN or Infinity (reading R91)', () => {
    const huge = Number.MAX_SAFE_INTEGER;
    assert.equal(ratioBps(marker(1_000, 1), signer(2, huge)), null);
    const odd = (entries: number, spanSec: number | null): AnchorReading => Object.freeze({ anchor: 'marker' as const, monoMs: 1, entries, spanSec });
    const good = odd(10, 10);
    assert.equal(ratioBps(good, good), 10_000);
    for (const bad of [odd(1, 5), odd(0, 5), odd(5, 0), odd(5, -5), odd(-5, 5), odd(Number.NaN, 5), odd(5, Number.NaN), odd(5, Number.POSITIVE_INFINITY), odd(2.5, 5), odd(5, 2.5)]) {
      assert.equal(ratioBps(good, bad), null);
      assert.equal(ratioBps(bad, good), null);
    }
  });
});

// ---------------------------------------------------------------- the baselines

const H = Date.UTC(2026, 11, 14, 9); // a whole UTC hour
const NOTHING: Baselines = Object.freeze({ markerPerMin: null, decodeShareBps: null, signerRatioBps: null, feeRatioBps: null, hoursOfReadings: 0, ready: false });

interface HourSpec {
  readonly live?: number;
  /** 60 unless given: a rate of 1 a minute, the least that is a reading (P144). */
  readonly notes?: number;
  readonly legs?: number;
  readonly decoded?: number;
  /** Three audits that saw everything unless given (P144). */
  readonly audits?: readonly AuditResult[];
  /** The minute in which a measured reason of FOMO_SIGNAL was open; none unless given. */
  readonly openAt?: number;
}
const minuteOf = (markerNotes: number, liveMs = MIN, legs = 0, decoded = 0, signalOpen = false): MinuteCounts => ({ markerNotes, liveMs, decode: { legs, decoded }, signalOpen });
/** An audit that expected and saw these many; `short`: a page of under 50 entries, which names no coverage. */
const cover = (expected: number, seen: number, short = false): AuditResult => {
  const a = audit(short ? null : Math.floor((seen * 10_000) / expected), null, null, T, short);
  return Object.freeze({ ...a, stream: Object.freeze({ ...a.stream, expected, seen }) });
};

/** One UTC hour as 60 minute() calls: `live` ms a whole minute at a time, the counts all in the first minute; its audits. */
function fill(book: BaselineBook, hour: number, s: HourSpec = {}): void {
  let left = s.live ?? HOUR;
  for (let i = 0; i < 60; i += 1) {
    const liveMs = Math.min(MIN, left);
    left -= liveMs;
    const open = i === s.openAt;
    book.minute(hour + i * MIN, i === 0 ? minuteOf(s.notes ?? 60, liveMs, s.legs ?? 0, s.decoded ?? 0, open) : minuteOf(0, liveMs, 0, 0, open));
    const a = (s.audits ?? [cover(1_000, 1_000), cover(1_000, 1_000), cover(1_000, 1_000)])[(i - 5) / 2];
    if (a !== undefined) {
      book.audit(hour + i * MIN + 1, a);
    }
  }
}
const ratios = (signerRatioBps: number | null, feeRatioBps: number | null): AuditRatios => ({ signerRatioBps: signerRatioBps === null ? null : b(signerRatioBps), feeRatioBps: feeRatioBps === null ? null : b(feeRatioBps) });

/** The same as one whole audit that saw everything. */
const ratioAudit = (signerRatioBps: number | null, feeRatioBps: number | null): AuditResult => Object.freeze({ ...cover(1_000, 1_000), ...ratios(signerRatioBps, feeRatioBps) });

/** The decode share of a reading that names none (P144: under 9,000 none is learned or loaded). */
const SHARE = 9_100;
/** An hour reading: every metric 100 but the decode share, unless named. */
function reading(hourUtcMs: number, o: { readonly marker?: number | null; readonly decode?: number | null; readonly signer?: number | null; readonly fee?: number | null } = {}): HourReading {
  const or = (v: number | null | undefined): number | null => (v === undefined ? 100 : v);
  return { hourUtcMs, markerPerMin: or(o.marker), decodeShareBps: (o.decode === undefined ? SHARE : o.decode) as Bps | null, signerRatioBps: or(o.signer) as Bps | null, feeRatioBps: or(o.fee) as Bps | null };
}
const hoursOf = (book: BaselineBook): number[] => book.readings().map((r: HourReading) => r.hourUtcMs);
/** The one reading made by an hour filled this way (null: none), after a call an hour later. */
function madeFrom(s: HourSpec, audits: readonly AuditRatios[] = []): HourReading | null {
  const book = createBaselines();
  audits.forEach((a, i) => book.audit(H + i * 2 * MIN, ratioAudit(a.signerRatioBps, a.feeRatioBps)));
  fill(book, H, s);
  book.current(H + HOUR);
  const all: readonly HourReading[] = book.readings();
  assert.ok(all.length <= 1);
  return all[0] ?? null;
}

describe('createBaselines: how an hour reading is made (s.20.10)', () => {
  it('45 live minutes make a reading, one millisecond less makes none (P: 44 accepted)', () => {
    assert.equal(madeFrom({ live: 2_699_999, notes: 100 }), null);
    assert.equal(madeFrom({ live: 2_640_000, notes: 100 }), null, '44 minutes');
    assert.deepEqual(madeFrom({ live: 2_700_000, notes: 90 }), { hourUtcMs: H, markerPerMin: 2, decodeShareBps: null, signerRatioBps: null, feeRatioBps: null });
  });

  it('markerPerMin is the notes over the live minutes, floor (P: over 60 minutes), the live minutes themselves not rounded (reading R92)', () => {
    assert.equal(madeFrom({ live: 2_700_000, notes: 270 })?.markerPerMin, 6, 'over 60 minutes it would be 4');
    assert.equal(madeFrom({ live: 2_700_000, notes: 269 })?.markerPerMin, 5, '5.98');
    assert.equal(madeFrom({ live: 2_730_000, notes: 272 })?.markerPerMin, 5, '272 / 45.5 is 5.98; over 45 it would be 6');
    assert.equal(madeFrom({ live: HOUR, notes: 252 * 60 })?.markerPerMin, 252);
    assert.equal(madeFrom({ live: HOUR, notes: 0 }), null, 'a silent hour is no reading (P144)');
  });

  it('decodeShareBps is the hour\'s decoded over its legs, floor (P: the mean of the minutes\' shares); no leg: null', () => {
    assert.equal(madeFrom({ legs: 30, decoded: 28 })?.decodeShareBps, 9_333);
    assert.equal(madeFrom({ legs: 3, decoded: 3 })?.decodeShareBps, 10_000);
    assert.equal(madeFrom({ legs: 0, decoded: 0 })?.decodeShareBps, null);
    assert.notEqual(madeFrom({ legs: 0, decoded: 0 }), null, 'an hour with no leg is still a reading');
    const book = createBaselines();
    fill(book, H);
    book.minute(H + 1, minuteOf(0, 0, 1, 1));
    book.minute(H + 2, minuteOf(0, 0, 99, 90));
    book.current(H + HOUR);
    assert.equal(book.readings()[0]?.decodeShareBps, 9_100, '91 of 100; the mean of 10,000 and 9,090 would be 9,545');
  });

  it('the ratios are the lower median of 3 or more audits: 2 give null (P: 2 accepted), 3 the middle one (P: the mean), 4 the lower of the middle two; sorted as numbers', () => {
    const two = [ratios(8_000, 9_900), ratios(8_100, 10_100)];
    assert.deepEqual(madeFrom({}, two), { hourUtcMs: H, markerPerMin: 1, decodeShareBps: null, signerRatioBps: null, feeRatioBps: null });
    const three = madeFrom({}, [...two, ratios(10_000, 800)]);
    assert.equal(three?.signerRatioBps, 8_100, 'the mean would be 8,700');
    assert.equal(three?.feeRatioBps, 9_900, 'sorted as text the middle one would be 800');
    const four = madeFrom({}, [ratios(9_000, 9_700), ratios(8_000, 10_300), ratios(8_700, 10_800), ratios(8_600, 10_100)]);
    assert.equal(four?.signerRatioBps, 8_600, 'the lower of 8,600 and 8,700');
    assert.equal(four?.feeRatioBps, 10_100, 'the lower of 10,100 and 10,300');
    assert.equal(madeFrom({}, [ratios(5, 5), ratios(1, 1), ratios(4, 4), ratios(2, 2), ratios(3, 3)])?.signerRatioBps, 3);
  });

  it('an audit with one null ratio counts for the other only: 3 audits with 2 fee ratios give no fee ratio (reading R93)', () => {
    const three = madeFrom({}, [ratios(8_600, 10_000), ratios(8_700, null), ratios(8_800, 10_200)]);
    assert.equal(three?.signerRatioBps, 8_700);
    assert.equal(three?.feeRatioBps, null);
    const four = madeFrom({}, [ratios(8_600, 10_000), ratios(8_700, null), ratios(8_800, 10_200), ratios(null, 10_400)]);
    assert.equal(four?.signerRatioBps, 8_700);
    assert.equal(four?.feeRatioBps, 10_200);
    assert.equal(madeFrom({}, [ratios(null, null), ratios(null, null), ratios(null, null)])?.signerRatioBps, null);
  });

  it('audits alone make no reading: the stream was not live 45 minutes', () => {
    assert.equal(madeFrom({ live: 0 }, [ratios(1, 1), ratios(1, 1), ratios(1, 1)]), null);
  });

  it('the hour ends at the first call with a time in a later hour, by minute(), audit(), current() and load(); not before (P116)', () => {
    const enders: readonly [string, (book: BaselineBook, t: number) => void][] = [
      ['minute', (book, t) => book.minute(t, minuteOf(0, 0))],
      ['audit', (book, t) => book.audit(t, ratioAudit(null, null))],
      ['current', (book, t) => void book.current(t)],
      ['load', (book, t) => void book.load([], t)],
    ];
    for (const [name, end] of enders) {
      const book = createBaselines();
      fill(book, H, { notes: 600 });
      assert.deepEqual(hoursOf(book), [], name);
      end(book, H + HOUR - 1);
      assert.deepEqual(hoursOf(book), [], `${name}: the hour's last millisecond is still the hour`);
      end(book, H + HOUR);
      assert.deepEqual(book.readings(), [{ hourUtcMs: H, markerPerMin: 10, decodeShareBps: null, signerRatioBps: null, feeRatioBps: null }], name);
    }
    const late = createBaselines();
    fill(late, H, { notes: 600 });
    late.current(H + 5 * HOUR + 7);
    assert.deepEqual(hoursOf(late), [H], 'one reading, not one for each hour that passed');
  });

  it('a minute or an audit for an ended hour is ignored: it neither makes nor changes a reading, nor reaches the next hour', () => {
    const book = createBaselines();
    fill(book, H, { live: 2_640_000, notes: 100 });
    book.current(H + HOUR);
    book.minute(H + 44 * MIN, minuteOf(1_000)); // the 45th live minute, too late
    book.audit(H + 50 * MIN, ratioAudit(1, 1));
    book.audit(H + 51 * MIN, ratioAudit(1, 1));
    book.audit(H + 52 * MIN, ratioAudit(1, 1));
    fill(book, H + HOUR, { notes: 120, legs: 40, decoded: 37 });
    book.minute(H + 45 * MIN, minuteOf(9_000, MIN, 100, 100)); // while the next hour runs
    book.current(H + 2 * HOUR);
    assert.deepEqual(book.readings(), [{ hourUtcMs: H + HOUR, markerPerMin: 2, decodeShareBps: 9_250, signerRatioBps: null, feeRatioBps: null }]);
    book.minute(H + HOUR + 59 * MIN, minuteOf(9_000));
    book.minute(H, minuteOf(9_000));
    book.current(H + 3 * HOUR);
    assert.deepEqual(book.readings(), [{ hourUtcMs: H + HOUR, markerPerMin: 2, decodeShareBps: 9_250, signerRatioBps: null, feeRatioBps: null }], 'a reading made never changes');
  });

  it('a reading made from bad counts is not kept, and the next hour is made as usual (P116; one bad minute spoils its hour, reading R94)', () => {
    const bad: readonly [string, MinuteCounts][] = [
      ['NaN notes', minuteOf(Number.NaN, 0)],
      ['infinite notes', minuteOf(Number.POSITIVE_INFINITY, 0)],
      ['notes below 0', minuteOf(-100_000, 0)],
      ['more decoded than legs', minuteOf(0, 0, 1, 1_000)],
      ['decoded below 0', minuteOf(0, 0, 1, -1_000)],
      ['NaN legs', minuteOf(0, 0, Number.NaN, 1)],
      ['NaN live time', minuteOf(0, Number.NaN)],
    ];
    for (const [name, m] of bad) {
      const book = createBaselines();
      fill(book, H, { notes: 600, legs: 10, decoded: 10 });
      assert.doesNotThrow(() => book.minute(H + 5, m), name);
      fill(book, H + HOUR, { notes: 600 });
      assert.equal(book.current(H + 2 * HOUR).hoursOfReadings, 1, name);
      assert.deepEqual(hoursOf(book), [H + HOUR], name);
    }
  });
});

describe('createBaselines: an hour is learned only when it was proven good (P144)', () => {
  const good: HourSpec = { notes: 600, legs: 100, decoded: 95 };
  const made = (s: HourSpec): boolean => madeFrom({ ...good, ...s }) !== null;

  it('all at their edges at once: a reading', () => {
    assert.deepEqual(madeFrom({ live: 2_700_000, notes: 45, legs: 10_000, decoded: 9_000, audits: [cover(1_000, 1_000), cover(1_000, 900), cover(1_000, 950)] }), {
      hourUtcMs: H,
      markerPerMin: 1,
      decodeShareBps: 9_000,
      signerRatioBps: null,
      feeRatioBps: null,
    });
  });

  it('the rate alone: 1 a minute is one, 59 notes in 60 minutes are not (P: 0 learned)', () => {
    assert.equal(made({ notes: 60 }), true);
    assert.equal(made({ notes: 59 }), false);
    assert.equal(made({ notes: 0 }), false);
  });

  it('the audits alone: 3 with a coverage, not 2 (P: 2 enough; short pages, skipped ones and those with ratios alone counted)', () => {
    const [a, short] = [cover(1_000, 1_000), cover(49, 49, true)];
    assert.equal(made({ audits: [a, a, a] }), true);
    assert.equal(made({ audits: [a, a] }), false);
    assert.equal(made({ audits: [] }), false);
    assert.equal(made({ audits: [a, short, a, short, short] }), false);
    assert.equal(made({ audits: [a, a, audit(null, 8_700, 10_300), audit(null)] }), false);
    assert.equal(made({ audits: [a, short, a, audit(null), a] }), true);
  });

  it('their coverage alone: 95% of all they expected together, one of them under it or not; 1 entry less is not (P: the mean of the shares; each one asked; a short page\'s entries counted)', () => {
    assert.equal(made({ audits: [cover(1_000, 1_000), cover(1_000, 850), cover(1_000, 1_000)] }), true, '2,850 of 3,000');
    assert.equal(made({ audits: [cover(1_000, 1_000), cover(1_000, 849), cover(1_000, 1_000)] }), false, '2,849 of 3,000');
    assert.equal(made({ audits: [cover(100, 100), cover(100, 100), cover(10_000, 9_000)] }), false, '9,200 of 10,200, though the mean share is 96%');
    assert.equal(made({ audits: [cover(100, 80), cover(100, 80), cover(10_000, 10_000)] }), true, '10,160 of 10,200, though the mean share is 86%');
    assert.equal(made({ audits: [cover(100, 95), cover(100, 95), cover(100, 95), cover(49, 0, true), cover(49, 0, true)] }), true);
  });

  it('one minute with a measured reason open, whichever minute, live or not: no reading (P: the last minute only; only live ones)', () => {
    for (const openAt of [0, 1, 30, 59]) {
      assert.equal(made({ openAt }), false, String(openAt));
    }
    assert.equal(made({ live: 2_700_000, openAt: 50 }), false, 'a minute the stream was down');
    const book = createBaselines();
    fill(book, H, { ...good, openAt: 59 });
    fill(book, H + HOUR, good);
    book.minute(H + 59 * MIN, minuteOf(0, 0, 0, 0, true)); // the hour before, over already
    book.current(H + 2 * HOUR);
    assert.deepEqual(hoursOf(book), [H + HOUR], 'the next hour starts clean');
  });

  it('the decode share alone: 9,000 is one, just under is not, and it is not rounded; an hour without a leg is one', () => {
    assert.equal(made({ legs: 10_000, decoded: 9_000 }), true);
    assert.equal(made({ legs: 10_000, decoded: 8_999 }), false);
    assert.equal(made({ legs: 10_001, decoded: 9_000 }), false, '8,999.1 bps');
    assert.equal(made({ legs: 1, decoded: 0 }), false);
    assert.equal(made({ legs: 0, decoded: 0 }), true);
  });

  it('the live time alone stays as it was: 45 minutes', () => {
    assert.equal(made({ live: 2_700_000 }), true);
    assert.equal(made({ live: 2_699_999 }), false);
  });

  it('the reviewer\'s case: the first hour silent, the second normal: one reading, so no baseline and not ready (P: a baseline of 0, against which no rate is low)', () => {
    const book = createBaselines();
    const audits = [ratioAudit(8_700, 10_300), ratioAudit(8_700, 10_300), ratioAudit(8_700, 10_300)];
    fill(book, H, { notes: 0, audits });
    fill(book, H + HOUR, { ...good, audits });
    assert.deepEqual(book.current(H + 2 * HOUR), { ...NOTHING, hoursOfReadings: 1 });
    fill(book, H + 2 * HOUR, { ...good, audits });
    assert.deepEqual(book.current(H + 3 * HOUR), { markerPerMin: 10, decodeShareBps: 9_500, signerRatioBps: 8_700, feeRatioBps: 10_300, hoursOfReadings: 2, ready: true });
  });

  it('a lasting change is learned only once the old readings are 7 days old: the reason stays open until then, and the hours meanwhile teach nothing (P: the new ratio learned while the signal says it is wrong)', () => {
    const book = createBaselines();
    const signal = createFomoSignal();
    // a day of readings before C, one for each hour of the day; from C on the signer's ratio is 6,000 for good
    const C = H + DAY;
    assert.equal(book.load(Array.from({ length: 24 }, (_v, i) => reading(H + i * HOUR, { marker: 10, decode: 9_500, signer: 8_700, fee: 10_300 })), C), 0);
    // the last hour of the day with an old reading: it is the only one left then, and one reading is no baseline (P115)
    const END = C + 7 * DAY - HOUR;
    let closedAt = 0;
    let readyAt = 0;
    for (let t = C; t < C + 8 * DAY && readyAt === 0; t += MIN) {
      const m = (t - C) / MIN;
      const baselines = book.current(t);
      const a = m % 5 === 0 ? ratioAudit(6_000, 10_300) : null;
      const s = signal.step({ monoMs: t - C, streamLive: true, markerNotes: 10, logsMissingSince: null, baselines, audit: a });
      const open = s.reasons.some((r: FomoSignalReason) => r !== 'drops-unmeasured' && r !== 'rate-unproven'); // P144 with P172
      if (t < END) {
        assert.deepEqual([open, baselines.signerRatioBps, book.readings().length], [true, 8_700, 24], `minute ${String(m)}`);
      } else if (!open && closedAt === 0) {
        closedAt = t;
      }
      readyAt = baselines.ready && closedAt > 0 ? t : 0;
      book.minute(t, minuteOf(10, MIN, 10, 10, open));
      if (a !== null) {
        book.audit(t, a);
      }
    }
    assert.equal(closedAt, END + 30 * MIN, 'no baseline left, so nothing to have moved from: 30 good minutes later');
    assert.equal(readyAt, END + 3 * HOUR, 'the hour it closed in is not learned; the two after it are');
    assert.equal(book.current(readyAt).signerRatioBps, 6_000);
  });
});

describe('createBaselines: current (s.20.10, P115)', () => {
  const loaded = (at: number, ...r: readonly HourReading[]): BaselineBook => {
    const book = createBaselines();
    assert.equal(book.load(r, at), 0, 'every reading taken');
    return book;
  };

  it('a new book: every metric null, 0 hours, not ready; frozen', () => {
    const c = createBaselines().current(H);
    assert.deepEqual(c, NOTHING);
    plain(c);
  });

  it('1 reading gives nothing yet, 2 give every metric (P: ready at 1)', () => {
    const one = loaded(H, reading(H - HOUR));
    assert.deepEqual(one.current(H), { ...NOTHING, hoursOfReadings: 1 });
    const two = loaded(H, reading(H - HOUR), reading(H - 2 * HOUR, { marker: 250, decode: 9_000, signer: 8_700, fee: 10_300 }));
    const c = two.current(H);
    assert.deepEqual(c, { markerPerMin: 100, decodeShareBps: 9_000, signerRatioBps: 100, feeRatioBps: 100, hoursOfReadings: 2, ready: true });
    plain(c);
  });

  it('1 reading at the same hour a day ago gives nothing either: the 2 are counted before any median', () => {
    assert.deepEqual(loaded(H, reading(H - DAY)).current(H), { ...NOTHING, hoursOfReadings: 1 });
  });

  it('the same UTC hour of the last 7 days decides, not the last 24 hours (P: the fallback used when the hour exists), by the lower median', () => {
    const others = Array.from({ length: 23 }, (_v, i) => reading(H - (i + 1) * HOUR, { marker: 500 }));
    const book = loaded(H, ...others, reading(H - DAY, { marker: 300 }), reading(H - 3 * DAY, { marker: 100 }), reading(H - 5 * DAY, { marker: 200 }), reading(H - 6 * DAY, { marker: 400 }));
    const c = book.current(H);
    assert.equal(c.markerPerMin, 200, 'of 100, 200, 300, 400 the lower middle one; the 24 hours would say 500');
    assert.equal(c.hoursOfReadings, 27);
    assert.equal(book.current(H + HOUR - 1).markerPerMin, 200, 'the whole hour long');
    assert.equal(book.current(H + HOUR).markerPerMin, 500, 'the next hour has its own reading, 23 hours before H');
  });

  it('the same hour 7 days ago is in and 8 days ago is out; an older reading is not counted in hoursOfReadings', () => {
    const book = createBaselines();
    assert.equal(book.load([reading(H - 8 * DAY, { marker: 10 }), reading(H - 7 * DAY, { marker: 100 }), reading(H - 7 * DAY - HOUR, { marker: 11 })], H - DAY), 0);
    assert.equal(book.load([reading(H - HOUR, { marker: 500 }), reading(H - 2 * HOUR, { marker: 500 })], H), 0);
    const c = book.current(H);
    assert.equal(c.markerPerMin, 100, '10 with day 8 in; 500 with day 7 out');
    assert.equal(c.hoursOfReadings, 3);
  });

  it('days and hours are counted in whole hours from the hour of the time asked: day 7 stays in for the whole hour (reading R95)', () => {
    const book = loaded(H, reading(H - 7 * DAY, { marker: 100 }), reading(H - HOUR, { marker: 500 }), reading(H - 2 * HOUR, { marker: 500 }));
    for (const at of [H, H + 1, H + 30 * MIN, H + HOUR - 1]) {
      assert.deepEqual([book.current(at).markerPerMin, book.current(at).hoursOfReadings], [100, 3]);
    }
    assert.equal(book.current(H + HOUR).hoursOfReadings, 2);
    assert.equal(createBaselines().load([reading(H - 7 * DAY)], H + 30 * MIN), 0, 'load measures the same way');
    assert.equal(createBaselines().load([reading(H - 7 * DAY - HOUR)], H + 30 * MIN), 1);
  });

  it('the 24-hour median: 23 hours ago is in, 25 is out, the lower of the middle two', () => {
    const book = loaded(H, reading(H - 23 * HOUR, { marker: 7 }), reading(H - 25 * HOUR, { marker: 1 }));
    assert.deepEqual([book.current(H).markerPerMin, book.current(H).hoursOfReadings], [7, 2], '1 with the 25th in');
    const four = loaded(H, reading(H - HOUR, { marker: 40 }), reading(H - 2 * HOUR, { marker: 9 }), reading(H - 3 * HOUR, { marker: 100 }), reading(H - 4 * HOUR, { marker: 30 }));
    assert.equal(four.current(H).markerPerMin, 30);
  });

  it('each metric on its own: one with no value at the same hour falls back to the 24 hours, the others do not', () => {
    const book = loaded(
      H,
      reading(H - DAY, { marker: 40, decode: 9_000, signer: null, fee: 10_200 }),
      reading(H - 2 * DAY, { marker: 60, decode: null, signer: null, fee: 10_400 }),
      reading(H - HOUR, { marker: 1, decode: 9_900, signer: 8_600, fee: 1 }),
      reading(H - 2 * HOUR, { marker: 1, decode: 9_900, signer: 8_800, fee: 1 }),
      reading(H - 3 * HOUR, { marker: 1, decode: 9_900, signer: null, fee: 1 }),
    );
    assert.deepEqual(book.current(H), { markerPerMin: 40, decodeShareBps: 9_000, signerRatioBps: 8_600, feeRatioBps: 10_200, hoursOfReadings: 5, ready: true });
  });

  it('2 readings three days ago at other hours: 2 hours, no rate, not ready (P115; P: ready by the count alone)', () => {
    const book = loaded(H, reading(H - 3 * DAY - HOUR), reading(H - 3 * DAY - 2 * HOUR));
    assert.deepEqual(book.current(H), { ...NOTHING, hoursOfReadings: 2 });
  });

  it('one metric without a baseline is enough for ready false; the others are still given (P115)', () => {
    for (const missing of ['marker', 'decode', 'signer', 'fee'] as const) {
      const book = loaded(H, reading(H - HOUR, { [missing]: null }), reading(H - 2 * HOUR, { [missing]: null }));
      const c = book.current(H);
      assert.equal(c.ready, false, missing);
      assert.equal(c.hoursOfReadings, 2);
      const values = { marker: c.markerPerMin, decode: c.decodeShareBps, signer: c.signerRatioBps, fee: c.feeRatioBps };
      assert.deepEqual(values, { marker: 100, decode: SHARE, signer: 100, fee: 100, [missing]: null });
    }
  });

  it('a ratio of 0 is a baseline (a rate of 0 is none any more: P144)', () => {
    const book = loaded(H, reading(H - HOUR, { signer: 0 }), reading(H - 2 * HOUR, { signer: 0 }));
    assert.deepEqual([book.current(H).signerRatioBps, book.current(H).ready], [0, true]);
  });

  it('asking twice gives the same; books are independent; an answer given does not change with later readings', () => {
    const book = loaded(H, reading(H - HOUR), reading(H - 2 * HOUR));
    const first = book.current(H);
    assert.deepEqual(book.current(H), first);
    fill(book, H, { notes: 60 * 900 });
    fill(book, H + HOUR, { notes: 60 * 900 });
    book.current(H + 2 * HOUR);
    assert.deepEqual([first.markerPerMin, first.hoursOfReadings], [100, 2]);
    assert.deepEqual(createBaselines().current(H), NOTHING);
  });

  it('a time before a reading\'s hour was over does not see it (a clock gone back; no lookahead; reading R96)', () => {
    const book = loaded(H, reading(H - HOUR, { marker: 1 }), reading(H - 2 * HOUR, { marker: 7 }), reading(H - 3 * HOUR, { marker: 9 }));
    assert.deepEqual([book.current(H - 1).markerPerMin, book.current(H - 1).hoursOfReadings], [7, 2], 'the hour before H is not over');
    assert.equal(book.current(H).hoursOfReadings, 3);
  });

  it('a time that is not a finite number: minute and audit ignored, load refuses all, current gives nothing; the book goes on as before (reading R96)', () => {
    for (const t of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const book = createBaselines();
      fill(book, H, { notes: 600 });
      book.minute(t, minuteOf(1_000_000));
      book.audit(t, ratioAudit(1, 1));
      assert.equal(book.load([reading(H - HOUR), reading(H - 2 * HOUR)], t), 2);
      assert.deepEqual(book.current(t), NOTHING);
      assert.deepEqual(book.readings(), []);
      fill(book, H + HOUR, { notes: 1_200 });
      assert.equal(book.current(H + 2 * HOUR).markerPerMin, 10);
      assert.deepEqual(hoursOf(book), [H, H + HOUR]);
    }
  });
});

describe('createBaselines: readings() and the 168 kept', () => {
  it('readings() is oldest first, frozen through, a copy that later readings do not change', () => {
    const book = createBaselines();
    assert.deepEqual(book.readings(), []);
    plain(book.readings());
    assert.equal(book.load([reading(H - HOUR), reading(H - 5 * HOUR), reading(H - 3 * HOUR)], H), 0);
    const before = book.readings();
    assert.deepEqual(hoursOf(book), [H - 5 * HOUR, H - 3 * HOUR, H - HOUR]);
    plain(before);
    fill(book, H);
    book.current(H + HOUR);
    assert.equal(book.load([reading(H - 4 * HOUR)], H + HOUR), 0, 'a gap filled later goes to its place');
    assert.deepEqual(hoursOf(book), [H - 5 * HOUR, H - 4 * HOUR, H - 3 * HOUR, H - HOUR, H]);
    assert.equal(before.length, 3);
  });

  it('168 are kept; the 169th drops the oldest (P: 167, no bound, the newest dropped)', () => {
    const book = createBaselines();
    const week = Array.from({ length: 168 }, (_v, i) => reading(H - (i + 1) * HOUR));
    assert.equal(book.load(week, H), 0);
    assert.equal(book.readings().length, 168);
    assert.equal(hoursOf(book)[0], H - 7 * DAY);
    fill(book, H, { notes: 60 });
    assert.equal(book.current(H + HOUR).hoursOfReadings, 168);
    const hours = hoursOf(book);
    assert.equal(hours.length, 168);
    assert.deepEqual([hours[0], hours.at(-1)], [H - 7 * DAY + HOUR, H]);
  });

  it('the same from the book\'s own hours: 170 hours lived, the last 168 kept', () => {
    const book = createBaselines();
    for (let i = 0; i < 170; i += 1) {
      fill(book, H + i * HOUR, { notes: 60 * i });
    }
    book.current(H + 170 * HOUR);
    const all: readonly HourReading[] = book.readings();
    assert.equal(all.length, 168);
    assert.deepEqual([all[0]?.markerPerMin, all.at(-1)?.markerPerMin], [2, 169]);
  });
});

describe('createBaselines: load refuses, and counts what it refused (P116)', () => {
  const at = H + 10 * MIN;
  const refused = (r: unknown, when = at): number => {
    const book = createBaselines();
    const n: number = book.load([r] as unknown as readonly HourReading[], when);
    assert.equal(book.readings().length, 1 - n, 'refused is not kept, taken is kept');
    return n;
  };

  it('takes whole numbers in range and nulls, on a whole hour that is over', () => {
    assert.equal(refused(reading(H - HOUR)), 0);
    assert.equal(refused(reading(H - HOUR, { marker: 1, decode: 9_000, signer: 0, fee: 0 })), 0);
    assert.equal(refused(reading(H - HOUR, { marker: 696, decode: 10_000, signer: 9_000, fee: 10_800 })), 0, 'a ratio may be over 10,000');
    assert.equal(refused(reading(H - HOUR, { marker: null, decode: null, signer: null, fee: null })), 0);
    assert.deepEqual(createBaselines().load([], at), 0);
  });

  it('a metric that is not a whole number in range (P: accepted): fractions, below 0, NaN, infinite, past the safe integers, a decode share over 10,000, text, a bigint, undefined (reading R97 for the ranges)', () => {
    const never: readonly unknown[] = [0.5, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '100', 100n, undefined, true, {}, [100]];
    for (const key of ['markerPerMin', 'decodeShareBps', 'signerRatioBps', 'feeRatioBps']) {
      for (const v of never) {
        assert.equal(refused({ ...reading(H - HOUR), [key]: v }), 1, `${key} ${typeof v} ${String(v)}`);
      }
    }
    assert.equal(refused(reading(H - HOUR, { decode: 10_001 })), 1);
  });

  it('P144: a rate of 0 and a decode share under 9,000 (P: taken; 9,000 refused); null for either is taken (reading R355); the rest of the list is kept', () => {
    assert.equal(refused(reading(H - HOUR, { marker: 0 })), 1);
    assert.equal(refused(reading(H - HOUR, { marker: 1 })), 0);
    assert.equal(refused(reading(H - HOUR, { decode: 0 })), 1);
    assert.equal(refused(reading(H - HOUR, { decode: 8_999 })), 1);
    assert.equal(refused(reading(H - HOUR, { decode: 9_000 })), 0);
    assert.equal(refused(reading(H - HOUR, { marker: null })), 0);
    assert.equal(refused(reading(H - HOUR, { decode: null })), 0);
    const book = createBaselines();
    assert.equal(book.load([reading(H - HOUR, { marker: 0 }), reading(H - 2 * HOUR), reading(H - 3 * HOUR, { decode: 8_999 }), reading(H - 4 * HOUR)], H), 2);
    assert.deepEqual(hoursOf(book), [H - 4 * HOUR, H - 2 * HOUR]);
  });

  it('an hour that is not a whole hour, or not a number', () => {
    for (const v of [H - HOUR + 1, H - 1, H - 30 * MIN, H - HOUR + 0.5, Number.NaN, Number.NEGATIVE_INFINITY, String(H - HOUR), BigInt(H - HOUR), null, undefined]) {
      assert.equal(refused({ ...reading(H - HOUR), hourUtcMs: v }), 1, String(v));
    }
  });

  it('an hour that is not over yet (P: future readings accepted): over at its last millisecond plus one', () => {
    assert.equal(refused(reading(H - HOUR), H - 1), 1);
    assert.equal(refused(reading(H - HOUR), H), 0);
    assert.equal(refused(reading(H)), 1, 'the hour we are in');
    assert.equal(refused(reading(H + HOUR)), 1);
    assert.equal(refused(reading(H + 365 * DAY)), 1);
  });

  it('an hour older than 7 days: 7 days exactly is taken, an hour more is not', () => {
    assert.equal(refused(reading(H - 7 * DAY), H), 0);
    assert.equal(refused(reading(H - 7 * DAY - HOUR), H), 1);
    assert.equal(refused(reading(0), H), 1);
  });

  it('one already held, loaded or made by the book itself, also in the hour this very call ends: the held one stays (reading R98 for the last)', () => {
    const book = createBaselines();
    assert.equal(book.load([reading(H - HOUR, { marker: 1 }), reading(H - HOUR, { marker: 2 })], H), 1, 'twice in one list');
    assert.equal(book.load([reading(H - HOUR, { marker: 3 })], H), 1);
    fill(book, H, { notes: 60 * 10 });
    assert.equal(book.load([reading(H, { marker: 4 })], H + HOUR), 1);
    assert.equal(book.load([reading(H, { marker: 5 })], H + HOUR), 1);
    assert.deepEqual(book.readings().map((r: HourReading) => r.markerPerMin), [1, 10]);
  });

  it('what is no reading at all: null, a number, text, an empty object, a missing metric', () => {
    for (const v of [null, undefined, 5, 'reading', {}, [], { hourUtcMs: H - HOUR }]) {
      assert.equal(refused(v), 1, String(v));
    }
  });

  it('the count is of the refused only; the good ones of a mixed list are kept, whatever stands beside them', () => {
    const book = createBaselines();
    const list = [reading(H), reading(H - HOUR), null, reading(H - 2 * HOUR, { signer: -1 }), reading(H - 3 * HOUR), reading(H - HOUR), reading(H - 8 * DAY), reading(H - 4 * HOUR + 1), reading(H - 5 * HOUR)];
    assert.equal(book.load(list as unknown as readonly HourReading[], at), 6);
    assert.deepEqual(hoursOf(book), [H - 5 * HOUR, H - 3 * HOUR, H - HOUR]);
  });

  it('a loaded reading is never handed back as it came: an extra member, a getter that changes its answer, a later change by the caller', () => {
    const keys = ['hourUtcMs', 'markerPerMin', 'decodeShareBps', 'signerRatioBps', 'feeRatioBps'].sort();
    const clean = (book: BaselineBook): void => {
      for (const r of book.readings()) {
        assert.deepEqual(Object.keys(r).sort(), keys);
        plain(r);
      }
    };
    const extra = createBaselines();
    extra.load([{ ...reading(H - HOUR), note: 'free text that must not travel' } as unknown as HourReading], H);
    clean(extra);

    for (const goodReads of [0, 1, 2, 3, 4, 5]) {
      let reads = 0;
      const shifty = { ...reading(H - HOUR) };
      Object.defineProperty(shifty, 'markerPerMin', { enumerable: true, get: () => ((reads += 1), reads <= goodReads ? 250 : 'free text that must not travel') });
      const book = createBaselines();
      book.load([shifty], H);
      clean(book);
      for (const r of book.readings()) {
        assert.equal(r.markerPerMin, 250);
      }
    }

    const mine = { ...reading(H - HOUR) };
    const kept = createBaselines();
    assert.equal(kept.load([mine], H), 0);
    (mine as { markerPerMin: number }).markerPerMin = -5;
    assert.equal(kept.readings()[0]?.markerPerMin, 100);
    assert.ok(!Object.isFrozen(mine), 'the caller\'s own object is left alone');
  });
});

// ---------------------------------------------------------------- FOMO_SIGNAL

const T = 5_000_000; // the monotonic time of each machine's first step: not 0, so a time counted from 0 shows
const based = (o: Partial<Baselines>): Baselines => Object.freeze({ ...NOTHING, hoursOfReadings: 48, ...o });

/**
 * One audit: coverage `cov` (null: skipped, page unread) and the two ratios. Taken at the step's own time unless `at` says
 * otherwise. Expected is 10,000 entries so that seen = coverage in bps.
 */
function audit(cov: number | null, signerRatio: number | null = null, feeRatio: number | null = null, at = T, short = false): AuditResult {
  const stream: StreamAudit = Object.freeze({
    monoMs: at,
    fromSlot: cov === null && !short ? null : slot(400_000_000n),
    toSlot: cov === null && !short ? null : slot(400_000_600n),
    expected: cov === null ? (short ? 49 : 0) : 10_000,
    seen: cov ?? 0,
    coverageBps: cov === null ? null : b(cov),
    skipped: cov !== null ? null : short ? ('page-short' as const) : ('unread' as const),
  });
  return Object.freeze({ stream, ...ratios(signerRatio, feeRatio) });
}

type Others = readonly FomoSignalReason[];

/** One machine; times are ms after its first step. */
class Drive {
  readonly machine: { step(i: SignalInput): FomoSignal } = createFomoSignal();
  base: Baselines;
  /** The notes of a step that names none. */
  notes: number;
  signal: FomoSignal | null = null;
  since: number | null = null;
  /** The step at which 'rate-unproven' was gone; null while it is open. */
  proven: number | null = null;

  constructor(base: Baselines = NOTHING, notes = 0) {
    this.base = base;
    this.notes = notes;
  }

  /**
   * The reasons but the two that say something is not known: 'drops-unmeasured' must be there; 'rate-unproven' must be there
   * from the first step, may go once, after 10 minutes and with a baseline, and never comes back (`proven` says when it went).
   * Open, first opened at the first step, frozen through.
   */
  step(at: number, o: Partial<SignalInput> = {}): Others {
    const i: SignalInput = Object.freeze({ monoMs: T + at, streamLive: true, markerNotes: this.notes, logsMissingSince: null, baselines: this.base, audit: null, ...o });
    const s: FomoSignal = this.machine.step(i);
    this.since ??= T + at;
    this.signal = s;
    plain(s);
    assert.deepEqual(Object.keys(s).sort(), ['degraded', 'open', 'reasons', 'since']);
    assert.equal(s.open, true, 'open while the drop rate is not measured');
    assert.equal(s.since, this.since, 'open since the first step');
    assert.ok(s.reasons.includes('drops-unmeasured'));
    if (s.reasons.includes('rate-unproven')) {
      assert.equal(this.proven, null, `rate-unproven is back at ${String(at)}`);
    } else if (this.proven === null) {
      assert.ok(T + at - this.since >= 600_000 && i.baselines.markerPerMin !== null, `rate-unproven gone too early, at ${String(at)}`);
      this.proven = at;
    }
    return s.reasons.filter((r: FomoSignalReason) => r !== 'drops-unmeasured' && r !== 'rate-unproven');
  }

  /** Steps at from + every, ... up to `to`, each alike; every one must answer `expect`. */
  run(from: number, to: number, every: number, expect: Others, o: Partial<SignalInput> = {}): void {
    for (let at = from + every; at <= to; at += every) {
      assert.deepEqual(this.step(at, o), expect, `at ${String(at)}`);
    }
  }
}

describe('createFomoSignal: drops-unmeasured, open and since', () => {
  it('the first step opens it: rate-unproven and drops-unmeasured, not degraded, since that step', () => {
    const s = createFomoSignal().step({ monoMs: T, streamLive: true, markerNotes: 3, logsMissingSince: null, baselines: NOTHING, audit: null });
    assert.deepEqual(s, { open: true, reasons: ['rate-unproven', 'drops-unmeasured'], degraded: false, since: T });
    plain(s);
  });

  it('three hours of perfect input, good audits included, never clear it (P: cleared after a good audit); since stays the first step', () => {
    const d = new Drive(based({ markerPerMin: 40, decodeShareBps: b(9_000), signerRatioBps: b(8_700), feeRatioBps: b(10_300), ready: true }), 80);
    d.step(0);
    for (let at = 2 * MIN; at <= 3 * HOUR; at += 2 * MIN) {
      assert.deepEqual(d.step(at, { audit: audit(10_000, 8_700, 10_300, T + at) }), []);
      assert.equal(d.signal?.degraded, false);
    }
    assert.deepEqual(d.signal, { open: true, reasons: ['drops-unmeasured'], degraded: false, since: T });
  });

  it('since does not move when other reasons come and go', () => {
    const d = new Drive(NOTHING, 1);
    d.step(0);
    assert.deepEqual(d.step(MIN, { logsMissingSince: T }), ['logs-missing']); // step() checks since each time
    assert.deepEqual(d.step(2 * MIN), []);
    assert.deepEqual(d.step(3 * MIN, { logsMissingSince: T }), ['logs-missing']);
    assert.equal(d.signal?.since, T);
  });

  it('the reasons come in the order of FomoSignalReason, all seven at once (reading R99; P: rate-unproven after drops-unmeasured, or before logs-missing)', () => {
    const d = new Drive(based({ markerPerMin: 10, signerRatioBps: b(8_700), feeRatioBps: b(10_300) }));
    d.step(0, { audit: audit(7_000, 1, 1) });
    d.step(10 * MIN, { audit: audit(7_000, 1, 1), logsMissingSince: T });
    assert.deepEqual(d.signal?.reasons, ['marker-silent', 'rate-low', 'ratio-moved', 'coverage-low', 'logs-missing', 'rate-unproven', 'drops-unmeasured']);
  });

  it('two machines are independent', () => {
    const one = new Drive();
    const two = new Drive(NOTHING, 1);
    one.step(0);
    two.step(0);
    assert.deepEqual(one.step(10 * MIN), ['marker-silent']);
    assert.deepEqual(two.step(10 * MIN), []);
  });
});

describe('createFomoSignal: marker-silent (P117 (a), P118)', () => {
  it('opens at 600,000 ms without a note, not at 599,999 (P: > for >=)', () => {
    const d = new Drive();
    assert.deepEqual(d.step(0), []);
    assert.deepEqual(d.step(599_999), []);
    assert.deepEqual(d.step(600_000), ['marker-silent']);
  });

  it('counts from the last note, wherever it came; a note in the step itself ends the silence', () => {
    const d = new Drive();
    d.step(0, { markerNotes: 5 });
    d.step(100_000, { markerNotes: 1 });
    assert.deepEqual(d.step(699_999), []);
    assert.deepEqual(d.step(700_000), ['marker-silent']);
    const saved = new Drive();
    saved.step(0);
    saved.step(599_999);
    assert.deepEqual(saved.step(600_000, { markerNotes: 1 }), []);
    assert.deepEqual(saved.step(1_199_999), []);
    assert.deepEqual(saved.step(1_200_000), ['marker-silent']);
  });

  it('counts live time only, by the flag of the step that ends the stretch: a stream that is down does not open it (P: wall time)', () => {
    const d = new Drive();
    d.step(0);
    assert.deepEqual(d.step(300_000), []);
    assert.deepEqual(d.step(900_000, { streamLive: false }), [], '10 minutes down');
    assert.deepEqual(d.step(4_500_000, { streamLive: false }), []);
    assert.deepEqual(d.step(4_799_999), [], '5 minutes and 4:59.999 live');
    assert.deepEqual(d.step(4_800_000), ['marker-silent']);
  });

  it('a note in a step where the stream is down still ends the silence: it came (reading R100)', () => {
    const d = new Drive();
    d.step(0);
    d.step(590_000);
    d.step(600_000, { streamLive: false, markerNotes: 1 });
    assert.deepEqual(d.step(1_199_999), []);
    assert.deepEqual(d.step(1_200_000), ['marker-silent']);
  });

  it('a stream that is down does not clear it, however long (P: cleared by the clock)', () => {
    const d = new Drive();
    d.step(0);
    assert.deepEqual(d.step(600_000), ['marker-silent']);
    d.run(600_000, 600_000 + 2 * HOUR, MIN, ['marker-silent'], { streamLive: false });
  });

  it('no baseline: clears when 30 minutes of good steps have passed since the first good one, at 1,800,000 ms and not at 1,799,999 (reading R101 for the start)', () => {
    const d = new Drive();
    d.step(0);
    assert.deepEqual(d.step(600_000), ['marker-silent']);
    assert.deepEqual(d.step(660_000, { markerNotes: 1 }), ['marker-silent'], 'the first good step: the next note alone does not clear it');
    d.run(660_000, 2_400_000, MIN, ['marker-silent'], { markerNotes: 1 });
    assert.deepEqual(d.step(2_459_999, { markerNotes: 1 }), ['marker-silent']);
    assert.deepEqual(d.step(2_460_000), []);
    assert.deepEqual(d.step(3_059_998), [], 'the last note came at 2,459,999');
    assert.deepEqual(d.step(3_059_999), ['marker-silent'], 'and it opens again');
  });

  it('no baseline: a note every 9:59.999 is enough; a silence that reaches 10 minutes starts the 30 again', () => {
    const slow = new Drive();
    slow.step(0);
    slow.step(600_000);
    for (const at of [660_000, 1_259_999, 1_859_998, 2_459_997]) {
      assert.deepEqual(slow.step(at, { markerNotes: 1 }), ['marker-silent']);
    }
    assert.deepEqual(slow.step(2_460_000), []);

    const again = new Drive();
    again.step(0);
    again.step(600_000);
    again.step(660_000, { markerNotes: 1 });
    assert.deepEqual(again.step(1_260_000), ['marker-silent'], 'silent once more: not good');
    assert.deepEqual(again.step(1_260_250, { markerNotes: 1 }), ['marker-silent']);
    d30(again, 1_260_250, ['marker-silent']);
  });

  it('with a baseline of 10: the good minutes start at 70%, not at the next note', () => {
    const d = new Drive(based({ markerPerMin: 10 }));
    d.step(0);
    d.run(0, 540_000, MIN, []);
    assert.deepEqual(d.step(600_000), ['marker-silent', 'rate-low']);
    // 7 a minute: 7, 14, ... in the window, 70 of 70 at 1,200,000
    d.run(600_000, 2_940_000, MIN, ['marker-silent', 'rate-low'], { markerNotes: 7 });
    assert.deepEqual(d.step(2_999_999, { markerNotes: 7 }), ['marker-silent', 'rate-low']);
    assert.deepEqual(d.step(3_000_000), [], '30 minutes after 1,200,000: both at once');
  });

  it('with a baseline of 0: no rate is low, every judged rate is at 70%, so only the silence counts', () => {
    const d = new Drive(based({ markerPerMin: 0 }));
    d.step(0);
    d.run(0, 540_000, MIN, []);
    assert.deepEqual(d.step(600_000), ['marker-silent'], 'a rate of 0 is not under 30% of 0');
    d.step(660_000, { markerNotes: 1 });
    d30(d, 660_000, ['marker-silent'], 5 * MIN);
  });
});

/** From a first good step at `good`: a note every `every` ms, still `open` to the last ms, cleared at 30 minutes. */
function d30(d: Drive, good: number, open: Others, every = MIN): void {
  for (let at = good + every; at < good + 30 * MIN; at += every) {
    assert.deepEqual(d.step(at, { markerNotes: 1 }), open, `at ${String(at)}`);
  }
  assert.deepEqual(d.step(good + 30 * MIN - 1, { markerNotes: 1 }), open, '30 minutes less 1 ms');
  assert.deepEqual(d.step(good + 30 * MIN), [], '30 minutes');
}

describe('createFomoSignal: rate-low, what is judged (P117 (b))', () => {
  /** A machine at 60 s steps from 0, `perStep` notes each, up to `to`; every step must answer []. */
  const steady = (markerPerMin: number, perStep: number, to: number): Drive => {
    const d = new Drive(based({ markerPerMin }), perStep);
    d.step(0);
    d.run(0, to, MIN, []);
    return d;
  };

  it('30% exactly is not low, one note less is (P: <= for <)', () => {
    const d = steady(10, 3, 1_200_000);
    assert.deepEqual(d.step(1_260_000, { markerNotes: 2 }), ['rate-low'], '29 in 10 minutes against 3.0 a minute');
    const seven = steady(7, 2, 540_000); // 30% of 7 is 2.1 a minute: 21 in 10 minutes
    assert.deepEqual(seven.step(600_000, { markerNotes: 3 }), [], '21');
    assert.deepEqual(steady(7, 2, 540_000).step(600_000, { markerNotes: 2 }), ['rate-low'], '20');
  });

  it('the rate is compared as it is, not cut to whole notes a minute (reading R102)', () => {
    const at15 = steady(5, 1, 540_000);
    assert.deepEqual(at15.step(600_000, { markerNotes: 6 }), [], '15 in 10 minutes is 1.5, 30% of 5; cut to 1 it would open');
    assert.deepEqual(steady(5, 1, 540_000).step(600_000, { markerNotes: 5 }), ['rate-low'], '14');
  });

  it('not judged before the machine has run 10 minutes (P: judged at once)', () => {
    const d = new Drive(based({ markerPerMin: 10 }), 1);
    d.step(0);
    d.run(0, 540_000, MIN, []);
    assert.deepEqual(d.step(599_999), []);
    assert.deepEqual(d.step(600_000), ['rate-low']);
  });

  it('judged at 75% live and not under: 450,000 ms of the window, not 449,999 (P: no live rule; live throughout)', () => {
    // 30 s steps, the first five down: 450,000 live at 600,000
    const at75 = new Drive(based({ markerPerMin: 10 }), 1);
    at75.step(0);
    at75.run(0, 150_000, 30_000, [], { streamLive: false });
    at75.run(150_000, 570_000, 30_000, []);
    assert.deepEqual(at75.step(600_000), ['rate-low']);
    const under = new Drive(based({ markerPerMin: 10 }), 1);
    under.step(0);
    under.run(0, 120_000, 30_000, [], { streamLive: false });
    under.step(150_001, { streamLive: false });
    under.run(150_000, 570_000, 30_000, []);
    assert.deepEqual(under.step(600_000), [], '449,999 live');
    assert.deepEqual(under.step(600_001), ['rate-low'], '450,000 live');
  });

  it('the notes are over the live minutes: 24 in 8 live minutes are 3.0 a minute, 23 are not (P: over 10 minutes)', () => {
    for (const [notes, expect] of [
      [24, []],
      [23, ['rate-low']],
    ] as const) {
      const d = new Drive(based({ markerPerMin: 10 }));
      d.step(0);
      d.step(60_000);
      d.step(120_000, { streamLive: false });
      d.step(180_000, { streamLive: false });
      d.step(240_000, { markerNotes: notes });
      d.run(240_000, 540_000, MIN, []);
      assert.deepEqual(d.step(600_000), expect, String(notes));
    }
  });

  it('the notes of a step where the stream is down are in the rate; its time is not (reading R100)', () => {
    const d = new Drive(based({ markerPerMin: 10 }));
    d.step(0);
    d.step(60_000, { streamLive: false, markerNotes: 24 });
    d.step(120_000, { streamLive: false });
    d.run(120_000, 540_000, MIN, []);
    assert.deepEqual(d.step(600_000), []);
  });

  it('the window is (now - 10 min, now]: a step 599,999 ms ago is in, 600,000 is out, the step itself is in (P: closed at the old end, open at the new)', () => {
    const d = new Drive(based({ markerPerMin: 10 }));
    d.step(0);
    d.step(60_000, { markerNotes: 300 });
    d.run(60_000, 540_000, MIN, []);
    assert.deepEqual(d.step(600_000, { markerNotes: 1 }), []);
    assert.deepEqual(d.step(659_999), [], 'the 300 at 60,000 are 599,999 ms old');
    assert.deepEqual(d.step(660_000), ['rate-low']);
    const last = new Drive(based({ markerPerMin: 10 }));
    last.step(0);
    last.run(0, 540_000, MIN, []);
    assert.deepEqual(last.step(600_000, { markerNotes: 30 }), [], 'the 30 came in this step');
  });

  it('a step is in the window whole, its notes and its live time, though it began before it (reading R103)', () => {
    const d = new Drive(based({ markerPerMin: 10 }));
    d.step(0);
    d.step(60_001, { markerNotes: 30 });
    d.run(60_000, 600_000, MIN, []); // the first of these at 120,000
    assert.deepEqual(d.step(660_000), ['rate-low'], '30 notes over 660,000 live ms; over 600,000 they would be 3.0 a minute');
  });

  it('never opens without a baseline (P), and any baseline opens it, `ready` or not (reading R104)', () => {
    const none = new Drive(based({ markerPerMin: null, ready: true }));
    none.step(0);
    for (let at = 9 * MIN; at <= 3 * HOUR; at += 9 * MIN) {
      assert.deepEqual(none.step(at, { markerNotes: 1 }), []);
    }
    for (const ready of [true, false]) {
      const d = new Drive(based({ markerPerMin: 10, ready }), 1);
      d.step(0);
      d.run(0, 540_000, MIN, []);
      assert.deepEqual(d.step(600_000), ['rate-low'], `ready ${String(ready)}`);
    }
  });

  it('not judged, it keeps its answer: a closed one stays closed, an open one open', () => {
    const d = new Drive(based({ markerPerMin: 10 }), 3);
    d.step(0);
    d.run(0, 600_000, MIN, []);
    // down for 20 minutes: 27 notes over 9 live minutes, 24 over 8, then not judged
    d.run(600_000, 1_800_000, MIN, [], { streamLive: false, markerNotes: 0 });
    d.run(1_800_000, 2_220_000, MIN, [], { markerNotes: 0 }); // 7 live minutes: not judged yet
    assert.deepEqual(d.step(2_280_000, { markerNotes: 0 }), ['rate-low'], '8 live minutes');
    d.run(2_280_000, 2_280_000 + 90 * MIN, MIN, ['rate-low'], { streamLive: false, markerNotes: 100 });
  });
});

describe('createFomoSignal: rate-low, how it clears (P118)', () => {
  /** A machine with a baseline of 10 where rate-low opened at 600,000, then 7 notes a minute from 660,000 on. */
  const opened = (): Drive => {
    const d = new Drive(based({ markerPerMin: 10 }), 1);
    d.step(0);
    d.run(0, 540_000, MIN, []);
    assert.deepEqual(d.step(600_000, { markerNotes: 1 }), ['rate-low']);
    d.notes = 7;
    return d;
  };
  // The window holds 9 x 1 + 7 at 660,000 and one 1 less a minute later: 70 (all sevens) at 1,200,000.

  it('30 good minutes from the first step at 70% (P: 70% missed by <=; cleared at the first good step; at 10 minutes)', () => {
    const d = opened();
    d.run(600_000, 2_940_000, MIN, ['rate-low']);
    assert.deepEqual(d.step(2_999_999), ['rate-low'], '30 minutes less 1 ms (77 notes over 659,999 live ms)');
    assert.deepEqual(d.step(3_000_000, { markerNotes: 0 }), [], '70 notes over 600,000');
  });

  it('69 of 70 is not good: it never clears', () => {
    const d = opened();
    for (let at = 660_000; at <= 3 * HOUR; at += MIN) {
      assert.deepEqual(d.step(at, { markerNotes: (at / MIN) % 10 === 0 ? 6 : 7 }), ['rate-low']); // 69 in every window
    }
  });

  it('one step under 70% starts the 30 minutes again', () => {
    const d = opened();
    d.run(600_000, 1_440_000, MIN, ['rate-low']);
    d.step(1_500_000, { markerNotes: 8 }); // 71
    d.step(1_560_000, { markerNotes: 6 }); // 70 until the 8 leaves
    d.run(1_560_000, 2_040_000, MIN, ['rate-low']);
    assert.deepEqual(d.step(2_100_000), ['rate-low'], '69: the one step that is not good');
    d.run(2_100_000, 3_900_000, MIN, ['rate-low']); // good again from 2,160,000
    assert.deepEqual(d.step(3_960_000), []);
  });

  it('one step not judged starts them again, though no rate was low', () => {
    const d = new Drive();
    d.step(0);
    d.step(600_000);
    const down = new Set([1_200_000, 1_260_000, 1_740_000]); // three down in the window at 1,740,000 only: 7 live minutes
    for (let at = 660_000; at <= 3_540_000; at += MIN) {
      assert.deepEqual(d.step(at, { markerNotes: 1, streamLive: !down.has(at) }), ['marker-silent'], `at ${String(at)}`);
    }
    assert.deepEqual(d.step(3_600_000), [], '30 minutes after 1,800,000');
    const two = new Drive();
    two.step(0);
    two.step(600_000);
    for (let at = 660_000; at <= 2_400_000; at += MIN) {
      two.step(at, { markerNotes: 1, streamLive: at !== 1_200_000 && at !== 1_260_000 });
    }
    assert.deepEqual(two.step(2_460_000), [], 'two down leave 8 live minutes: judged throughout');
  });

  it('a stream that goes down for long starts them again, and they run only once the rate is judged again', () => {
    const d = new Drive();
    d.step(0);
    d.step(600_000);
    d.run(600_000, 1_860_000, MIN, ['marker-silent'], { markerNotes: 1 }); // 20 good minutes
    d.run(1_860_000, 4_260_000, MIN, ['marker-silent'], { streamLive: false });
    d.run(4_260_000, 6_480_000, MIN, ['marker-silent'], { markerNotes: 1 }); // 8 live minutes at 4,740,000
    assert.deepEqual(d.step(6_540_000), []);
  });

  it('with the baseline gone meanwhile, 30 minutes without silence clear it', () => {
    const d = opened();
    d.base = NOTHING;
    d.notes = 1;
    d.run(600_000, 2_400_000, MIN, ['rate-low']);
    assert.deepEqual(d.step(2_460_000), [], '30 minutes after 660,000');
  });

  it('cleared, it opens again at the next low rate', () => {
    const d = opened();
    d.run(600_000, 2_940_000, MIN, ['rate-low']);
    assert.deepEqual(d.step(3_000_000), []);
    d.notes = 0;
    d.run(3_000_000, 3_300_000, MIN, []); // under 70% at once, 35 notes left at 3,300,000: 3.5 a minute
    assert.deepEqual(d.step(3_360_000), ['rate-low'], '28 left');
  });
});

describe('createFomoSignal: rate-unproven, open until the rate was once seen good (P172)', () => {
  /** A machine that made steps at 0, 1, ... 9 minutes, each after the first with `perStep` notes. */
  const nine = (base: Partial<Baselines>, perStep: number, o: Partial<SignalInput> = {}): Drive => {
    const d = new Drive(based(base), perStep);
    d.step(0, { markerNotes: 0 });
    for (let at = MIN; at <= 9 * MIN; at += MIN) {
      d.step(at, o);
    }
    assert.equal(d.proven, null, 'nothing is judged yet');
    return d;
  };
  const NEVER = null;

  it('all four at their edges at once: 10 minutes after the first step, at 70%: closed at 600,000 ms, not at 599,999; at once, with no 30 minutes to wait (P: closed from the start; the clear time asked; > for >=)', () => {
    const d = nine({ markerPerMin: 10 }, 7);
    assert.deepEqual(d.step(599_999, { markerNotes: 0 }), []);
    assert.equal(d.proven, NEVER);
    assert.deepEqual(d.step(600_000), []);
    assert.equal(d.proven, 600_000, '70 notes in 600,000 live ms against 10 a minute');
    assert.deepEqual(d.signal?.reasons, ['drops-unmeasured']);
  });

  it('the rate alone: 7,000 of 10,000 closes it, 6,999 does not, and not for hours (P: 69.99% rounded up; the 30% line; no rate asked)', () => {
    for (const [last, at] of [
      [700, 600_000],
      [699, NEVER],
    ] as const) {
      const d = nine({ markerPerMin: 1_000 }, 700); // 9 x 700, and 700 or 699 in the tenth minute
      assert.deepEqual(d.step(600_000, { markerNotes: last }), []);
      assert.equal(d.proven, at, `${String(last)} in the last minute`);
    }
    const under = nine({ markerPerMin: 1_000 }, 699);
    under.run(540_000, 5 * HOUR, MIN, []);
    assert.equal(under.proven, NEVER, '69.9% for five hours');
    under.run(5 * HOUR, 5 * HOUR + 9 * MIN, MIN, [], { markerNotes: 700 });
    assert.equal(under.proven, NEVER, 'one minute of 699 is left in the window');
    under.step(5 * HOUR + 10 * MIN, { markerNotes: 700 });
    assert.equal(under.proven, 5 * HOUR + 10 * MIN);
  });

  it('the baseline alone: without one it stays open whatever the rate, and it closes in the first step that has one, `ready` or not (R501; P: no baseline read as good, as for the 30 good minutes; `ready` asked)', () => {
    for (const ready of [true, false]) {
      const d = nine({ markerPerMin: null, signerRatioBps: b(8_700), feeRatioBps: b(10_300), decodeShareBps: b(9_900), ready }, 500);
      d.run(540_000, 3 * HOUR, MIN, []);
      assert.equal(d.proven, NEVER, `ready ${String(ready)}, and no rate to compare with`);
      d.base = based({ markerPerMin: 10, ready });
      assert.deepEqual(d.step(3 * HOUR + MIN), []);
      assert.equal(d.proven, 3 * HOUR + MIN);
    }
  });

  it('the judged rate alone: 449,999 live ms of the window are too few, 450,000 are enough (P: closed by a rate that is not judged)', () => {
    const d = new Drive(based({ markerPerMin: 10 }), 100);
    d.step(0);
    d.run(0, 120_000, 30_000, [], { streamLive: false });
    d.step(150_001, { streamLive: false });
    d.run(150_000, 570_000, 30_000, []);
    assert.deepEqual(d.step(600_000), []);
    assert.equal(d.proven, NEVER, '449,999 live');
    d.step(600_001);
    assert.equal(d.proven, 600_001, '450,000 live');

    const down = nine({ markerPerMin: 10 }, 100, { streamLive: false });
    for (let at = 10 * MIN; at <= 2 * HOUR; at += MIN) {
      down.step(at, { streamLive: false });
    }
    assert.equal(down.proven, NEVER, 'notes, and a stream that was never live');
  });

  it('the silence alone: against a baseline of 0 every rate is at 70%, and 10 silent minutes keep it open; the next note closes it, though marker-silent stays (R500; P: the silence not asked)', () => {
    const d = nine({ markerPerMin: 0 }, 0);
    assert.deepEqual(d.step(600_000), ['marker-silent']);
    assert.deepEqual(d.step(660_000), ['marker-silent']);
    assert.equal(d.proven, NEVER);
    assert.deepEqual(d.step(720_000, { markerNotes: 1 }), ['marker-silent']);
    assert.equal(d.proven, 720_000);
    const spoken = nine({ markerPerMin: 0 }, 0);
    spoken.step(599_000, { markerNotes: 1 });
    assert.deepEqual(spoken.step(600_000), []);
    assert.equal(spoken.proven, 600_000, 'the same with one note');
  });

  it('the four must hold in one and the same step: a rate that was good before there was a baseline proves nothing (P: each remembered on its own)', () => {
    const d = nine({}, 10); // 100% of the baseline to come
    d.run(540_000, 20 * MIN, MIN, []);
    d.run(20 * MIN, 30 * MIN, MIN, [], { markerNotes: 5 });
    d.base = based({ markerPerMin: 10 });
    d.run(30 * MIN, 2 * HOUR, MIN, [], { markerNotes: 5 });
    assert.equal(d.proven, NEVER, '50% ever since the baseline came');
  });

  it("the review's case (a), a machine started while the rate is at 20%: open for the 10 minutes in which nothing is judged, then beside rate-low, for hours (P: closed when rate-low opens)", () => {
    const d = new Drive(based({ markerPerMin: 10, ready: true }), 2);
    for (let at = 0; at < 10 * MIN; at += MIN) {
      assert.deepEqual(d.step(at), []);
      assert.deepEqual(d.signal?.reasons, ['rate-unproven', 'drops-unmeasured'], 'what it does not know, it says');
    }
    for (let at = 10 * MIN; at <= 3 * HOUR; at += MIN) {
      d.step(at);
      assert.deepEqual(d.signal?.reasons, ['rate-low', 'rate-unproven', 'drops-unmeasured'], `at ${String(at)}`);
    }
    // the rate comes back: at 70% this reason goes at once, rate-low 30 good minutes later
    d.notes = 10;
    d.run(3 * HOUR, 3 * HOUR + 36 * MIN, MIN, ['rate-low']);
    assert.equal(d.proven, 3 * HOUR + 7 * MIN, '7 x 10 and 3 x 2 are 76 of 100; one step before 68');
    assert.deepEqual(d.step(3 * HOUR + 37 * MIN), []);
    assert.deepEqual(d.signal?.reasons, ['drops-unmeasured']);
  });

  it("the review's case (b), started at 50%: rate-low never opens, so this reason alone keeps it open, for as long as the rate stays there (P: under 30% asked; closed after 10 minutes)", () => {
    const d = new Drive(based({ markerPerMin: 10, ready: true }), 5);
    d.step(0);
    for (let at = MIN; at <= 6 * HOUR; at += MIN) {
      assert.deepEqual(d.step(at), []);
      assert.deepEqual(d.signal?.reasons, ['rate-unproven', 'drops-unmeasured'], `at ${String(at)}`);
    }
  });

  it('once closed it never opens again: a rate at 50%, at 20%, a silence, a stream down for hours, a lost baseline, one ten times as high, bad audits (P: open again at each)', () => {
    const later: readonly [string, (d: Drive, at: number) => void][] = [
      ['50%', (d, at) => void d.step(at, { markerNotes: 5 })],
      ['20%', (d, at) => void d.step(at, { markerNotes: 2 })],
      ['silent', (d, at) => void d.step(at, { markerNotes: 0 })],
      ['down', (d, at) => void d.step(at, { markerNotes: 0, streamLive: false })],
      ['no baseline', (d, at) => void d.step(at, { baselines: NOTHING })],
      ['a higher baseline', (d, at) => void d.step(at, { baselines: based({ markerPerMin: 100 }) })],
      ['bad audits', (d, at) => void d.step(at, { audit: audit(0, 1, 1, T + at) })],
      ['logs missing', (d, at) => void d.step(at, { logsMissingSince: T })],
    ];
    for (const [what, go] of later) {
      const d = nine({ markerPerMin: 10, signerRatioBps: b(8_700), feeRatioBps: b(10_300) }, 10);
      d.step(10 * MIN);
      assert.equal(d.proven, 10 * MIN, what);
      for (let at = 11 * MIN; at <= 2 * HOUR; at += MIN) {
        go(d, at); // Drive.step refuses it when it is back
      }
      assert.ok(!(d.signal?.reasons.includes('rate-unproven') ?? true), what);
    }
  });

  it('a new machine knows nothing of the one before it: open again after a restart (P: remembered in the module)', () => {
    const before = nine({ markerPerMin: 10 }, 10);
    before.step(10 * MIN);
    assert.equal(before.proven, 10 * MIN);
    nine({ markerPerMin: 10 }, 10); // its nine steps are all open
  });
});

const M10 = 10 * MIN;
const M30 = 30 * MIN;

describe('createFomoSignal: ratio-moved (P117 (c), P142)', () => {
  const BASE = based({ signerRatioBps: b(8_700), feeRatioBps: b(10_300) }); // 20%: 1,740 and 2,060
  const A = 1_000;
  const drive = (base = BASE): Drive => {
    const d = new Drive(base, 1);
    d.step(0);
    return d;
  };
  /** Whether one audit with these ratios opens it. */
  const opens = (s: number | null, f: number | null, base = BASE): boolean => drive(base).step(A, { audit: audit(null, s, f) }).includes('ratio-moved');
  const MOVED = [6_000, 10_300] as const;
  const OPEN: Others = ['ratio-moved'];
  /** A machine where it opened at A. */
  const opened = (base = BASE): Drive => {
    const d = drive(base);
    assert.deepEqual(d.step(A, { audit: audit(null, ...MOVED) }), OPEN);
    return d;
  };
  const say = (d: Drive, at: number, s: number | null, f: number | null): Others => d.step(at, { audit: audit(null, s, f) });
  const fine = (d: Drive, at: number): Others => say(d, at, 8_700, 10_300);

  it('one audit with a side away opens it, at once (RISK_POLICY s.8; P: two needed)', () => {
    const d = drive();
    assert.deepEqual(fine(d, A), []);
    assert.deepEqual(say(d, A + MIN, ...MOVED), OPEN);
  });

  it('20% exactly is within, one more is away, on both sides and for each ratio (P: >= for >; one side only; one ratio only)', () => {
    for (const [s, f, away] of [
      [8_700, 10_300, false],
      [6_960, 10_300, false],
      [6_959, 10_300, true],
      [10_440, 10_300, false],
      [10_441, 10_300, true],
      [8_700, 8_240, false],
      [8_700, 8_239, true],
      [8_700, 12_360, false],
      [8_700, 12_361, true],
      [6_960, 12_360, false],
      [1, 1, true],
      [0, 10_300, true],
    ] as const) {
      assert.equal(opens(s, f), away, `${String(s)} ${String(f)}`);
    }
  });

  it('20% of the baseline is not rounded: of 8,703 it is 1,740.6', () => {
    const base = based({ signerRatioBps: b(8_703), feeRatioBps: b(10_300) });
    assert.equal(opens(8_703 - 1_740, 10_300, base), false);
    assert.equal(opens(8_703 - 1_741, 10_300, base), true);
    assert.equal(opens(8_703 + 1_740, 10_300, base), false);
    assert.equal(opens(8_703 + 1_741, 10_300, base), true);
  });

  it('one side away opens it though the other page was not read (reading R353); one within and the other not read, or none read, does not', () => {
    assert.equal(opens(6_000, null), true);
    assert.equal(opens(null, 5_000), true);
    assert.equal(opens(8_700, null), false);
    assert.equal(opens(null, 10_300), false);
    assert.equal(opens(null, null), false);
  });

  it('never opens without a baseline (P); a side is judged against its own baseline only', () => {
    assert.equal(opens(1, 1, based({ ready: true })), false);
    assert.equal(opens(1, 10_300, based({ feeRatioBps: b(10_300) })), false, 'the signer has no baseline');
    assert.equal(opens(8_700, 1, based({ signerRatioBps: b(8_700) })), false);
    assert.equal(opens(1, 1, based({ feeRatioBps: b(10_300) })), true);
  });

  it('closes 1,800,000 ms after the first good audit of the row (reading R352) and not at 1,799,999 (P: cleared by one good audit; at once; from the last bad one)', () => {
    const d = opened();
    const g = A + 5 * MIN;
    for (const at of [g, g + M10, g + 2 * M10, g + M30 - 1]) {
      assert.deepEqual(fine(d, at), OPEN, `good for ${String(at - g)} ms`);
    }
    assert.deepEqual(fine(d, g + M30), []);
  });

  it('two good audits 600,000 ms apart are one row; 600,001 start the 30 minutes again (P: > for >=; no hole at all)', () => {
    const whole = opened();
    const g = A + 5 * MIN;
    [g, g + M10, g + 2 * M10].forEach((at) => assert.deepEqual(fine(whole, at), OPEN));
    assert.deepEqual(fine(whole, g + 3 * M10), [], 'three holes of exactly 10 minutes');

    const torn = opened();
    [g, g + M10].forEach((at) => assert.deepEqual(fine(torn, at), OPEN));
    const again = g + 2 * M10 + 1;
    assert.deepEqual(fine(torn, again), OPEN);
    assert.deepEqual(fine(torn, g + M30), OPEN, '30 minutes after the first, but the row began again after the hole');
    [again + M10, again + 2 * M10, again + M30 - 1].forEach((at) => assert.deepEqual(fine(torn, at), OPEN));
    assert.deepEqual(fine(torn, again + M30), []);
  });

  it('two good audits 30 minutes apart, with nothing between them, prove nothing (P: only the first and the last looked at)', () => {
    const d = opened();
    fine(d, A + MIN);
    assert.deepEqual(fine(d, A + MIN + M30), OPEN);
    assert.deepEqual(fine(d, A + MIN + 2 * M30), OPEN);
  });

  it('a moved audit starts the 30 minutes again', () => {
    const d = opened();
    const g = A + MIN;
    [g, g + M10, g + 2 * M10].forEach((at) => fine(d, at));
    assert.deepEqual(say(d, g + M30 - 1, ...MOVED), OPEN);
    assert.deepEqual(fine(d, g + M30), OPEN);
    [1, 2].forEach((k) => assert.deepEqual(fine(d, g + M30 + k * M10), OPEN));
    assert.deepEqual(fine(d, g + 2 * M30), []);
  });

  it('an audit whose page was not read says nothing: it does not count as good, does not bridge a hole, and does not start the time again (P: each)', () => {
    const none: readonly (readonly [number | null, number | null])[] = [[8_700, null], [null, 10_300], [null, null]];
    for (const [s, f] of none) {
      const kept = opened();
      const g = A + MIN;
      fine(kept, g);
      assert.deepEqual(say(kept, g + 5 * MIN, s, f), OPEN);
      [g + M10, g + 2 * M10, g + 25 * MIN].forEach((at) => fine(kept, at));
      assert.deepEqual(say(kept, g + M30, s, f), OPEN, 'nor is it the good audit that closes');
      assert.deepEqual(fine(kept, g + M30 + 1), [], 'the row went on over it');

      const torn = opened();
      fine(torn, g);
      say(torn, g + 5 * MIN, s, f);
      fine(torn, g + M10 + 1);
      fine(torn, g + 2 * M10);
      assert.deepEqual(fine(torn, g + M30), OPEN, 'the hole is measured between audits that say something');
    }
  });

  it('no audit for hours closes nothing (C49 the other way round: the 60 minutes are gone; P: cleared by the clock), and the row starts at the next good one', () => {
    const d = opened();
    d.run(A, A + 6 * HOUR, 5 * MIN, OPEN);
    const g = A + 6 * HOUR + MIN;
    [g, g + M10, g + 2 * M10].forEach((at) => assert.deepEqual(fine(d, at), OPEN));
    assert.deepEqual(fine(d, g + M30), []);
    d.run(g + M30, g + M30 + 6 * HOUR, 5 * MIN, [], {}); // nor does it open anything
  });

  it('audits that say nothing for hours close nothing either', () => {
    const d = opened();
    for (let at = A + 2 * MIN; at <= A + 3 * HOUR; at += 2 * MIN) {
      assert.deepEqual(d.step(at, { audit: audit(10_000, 8_700, null) }), OPEN);
    }
  });

  it('a side without a baseline counts as within, once its page was read (reading R354): it neither blocks the close (P) nor stands for a page that did not come', () => {
    const base = based({ feeRatioBps: b(10_300) });
    const d = drive(base);
    assert.deepEqual(say(d, A, 1, 5_000), OPEN, 'the fee account moved');
    const g = A + MIN;
    [g, g + M10, g + 2 * M10].forEach((at) => assert.deepEqual(say(d, at, 1, 10_300), OPEN));
    assert.deepEqual(say(d, g + M30, 20_000, 10_300), []);
    const unread = drive(base);
    say(unread, A, 1, 5_000);
    for (let at = g; at <= g + 2 * HOUR; at += M10) {
      assert.deepEqual(say(unread, at, null, 10_300), OPEN);
    }
  });

  it('with the baselines gone while it is open, 30 good minutes close it', () => {
    const d = opened();
    d.base = NOTHING;
    const g = A + MIN;
    [g, g + M10, g + 2 * M10].forEach((at) => assert.deepEqual(say(d, at, 6_000, 10_300), OPEN));
    assert.deepEqual(say(d, g + M30, 6_000, 10_300), []);
  });

  it('good audits from before it opened do not count; closed, it opens again at the next moved one', () => {
    const d = drive();
    for (let at = A; at <= A + HOUR; at += 5 * MIN) {
      assert.deepEqual(fine(d, at), []);
    }
    assert.deepEqual(say(d, A + HOUR + MIN, ...MOVED), OPEN);
    assert.deepEqual(fine(d, A + HOUR + 2 * MIN), OPEN);
    const g = A + HOUR + 2 * MIN;
    [1, 2].forEach((k) => fine(d, g + k * M10));
    assert.deepEqual(fine(d, g + M30), []);
    assert.deepEqual(say(d, g + M30 + 1, ...MOVED), OPEN);
  });

  it('the time of an audit is the step\'s, not the one written in the audit (reading R105)', () => {
    const d = opened();
    const g = A + MIN;
    d.step(g, { audit: audit(null, 8_700, 10_300, Number.NaN) });
    d.step(g + M10, { audit: audit(null, 8_700, 10_300, T + 9 * HOUR) });
    d.step(g + 2 * M10, { audit: audit(null, 8_700, 10_300, 0) });
    assert.deepEqual(d.step(g + M30 - 1, { audit: audit(null, 8_700, 10_300, T + 9 * HOUR) }), OPEN);
    assert.deepEqual(d.step(g + M30, { audit: audit(null, 8_700, 10_300, 0) }), []);
  });

  it('the coverage of the same audit has no say here, nor the ratios in coverage-low', () => {
    const d = opened();
    const g = A + MIN;
    [g, g + M10, g + 2 * M10].forEach((at) => assert.deepEqual(d.step(at, { audit: audit(1_000, 8_700, 10_300) }), ['ratio-moved', 'coverage-low']));
    assert.deepEqual(d.step(g + M30, { audit: audit(1_000, 8_700, 10_300) }), ['coverage-low'], 'the ratios were good for 30 minutes, the coverage was not');
    const h = g + M30 + MIN;
    [h, h + M10, h + 2 * M10].forEach((at) => assert.deepEqual(d.step(at, { audit: audit(10_000, ...MOVED) }), ['ratio-moved', 'coverage-low']));
    assert.deepEqual(d.step(h + M30, { audit: audit(10_000, ...MOVED) }), ['ratio-moved']);
  });
});

describe('createFomoSignal: coverage-low and degraded (s.20.10, P117, P142)', () => {
  const drive = (): Drive => {
    const d = new Drive(NOTHING, 1);
    d.step(0);
    return d;
  };
  const OPEN: Others = ['coverage-low'];
  const cov = (d: Drive, at: number, c: number | null, short = false): Others => d.step(at, { audit: audit(c, null, null, T + at, short) });
  const opened = (): Drive => {
    const d = drive();
    assert.deepEqual(cov(d, MIN, 5_000), OPEN);
    return d;
  };
  const G = 2 * MIN;

  it('one audit under 8,000 opens it: 7,999 is under, 8,000 is not, and neither is any number of those (P: two needed; <= for <)', () => {
    assert.deepEqual(cov(drive(), G, 7_999), OPEN);
    assert.deepEqual(cov(drive(), G, 0), OPEN);
    const edge = drive();
    for (let k = 1; k <= 40; k += 1) {
      assert.deepEqual(cov(edge, k * G, 8_000), []);
    }
  });

  it('a skipped audit and a short page say nothing: they open nothing (P: a null read as 0)', () => {
    const d = drive();
    assert.deepEqual(cov(d, G, null), []);
    assert.deepEqual(cov(d, 2 * G, null, true), []);
    assert.equal(d.signal?.degraded, false);
  });

  it('closes 1,800,000 ms after the first of a row of audits at 9,500 or more, not at 1,799,999 (P: by one good audit; at 8,000)', () => {
    const d = opened();
    for (const at of [G, G + M10, G + 2 * M10, G + M30 - 1]) {
      assert.deepEqual(cov(d, at, 9_500), OPEN);
    }
    assert.deepEqual(cov(d, G + M30, 9_500), []);
    assert.deepEqual(cov(d, G + M30 + 1, 7_999), OPEN, 'and opens at the next bad one');
  });

  it('an audit from 8,000 to 9,499 is not good: it starts the 30 minutes again, whether it opens or not (P: read as good; as saying nothing)', () => {
    for (const poor of [8_000, 9_499]) {
      const d = opened();
      [G, G + M10, G + 2 * M10].forEach((at) => cov(d, at, 10_000));
      assert.deepEqual(cov(d, G + M30 - 1, poor), OPEN);
      const g = G + M30;
      [g, g + M10, g + 2 * M10].forEach((at) => assert.deepEqual(cov(d, at, 10_000), OPEN));
      assert.deepEqual(cov(d, g + M30, 10_000), []);
    }
  });

  it('a hole of 600,000 ms between two good ones is allowed, 600,001 starts again', () => {
    const d = opened();
    [G, G + M10, G + 2 * M10].forEach((at) => cov(d, at, 9_500));
    assert.deepEqual(cov(d, G + M30, 9_500), []);
    const torn = opened();
    cov(torn, G, 9_500);
    const g = G + M10 + 1;
    [g, g + M10, g + 2 * M10 - 1].forEach((at) => assert.deepEqual(cov(torn, at, 9_500), OPEN));
    assert.deepEqual(cov(torn, G + M30, 9_500), OPEN);
    assert.deepEqual(cov(torn, g + M30 - 1, 9_500), OPEN);
    assert.deepEqual(cov(torn, g + M30, 9_500), []);
  });

  it('skipped ones and short pages between do not break the row, bridge no hole and close nothing', () => {
    const d = opened();
    cov(d, G, 9_500);
    cov(d, G + 5 * MIN, null);
    cov(d, G + M10, 9_500);
    cov(d, G + 15 * MIN, null, true);
    cov(d, G + 2 * M10, 9_500);
    assert.deepEqual(cov(d, G + M30, null), OPEN);
    assert.deepEqual(cov(d, G + M30, 9_500), []);
    const torn = opened();
    cov(torn, G, 9_500);
    cov(torn, G + M10, null, true);
    cov(torn, G + M10 + 1, 9_500);
    cov(torn, G + 2 * M10, 9_500);
    assert.deepEqual(cov(torn, G + M30, 9_500), OPEN);
  });

  it('no coverage for hours closes nothing, ratio audits meanwhile or none; degraded stays (P: cleared after 60 minutes)', () => {
    const d = new Drive(based({ signerRatioBps: b(8_700), feeRatioBps: b(10_300) }), 1);
    d.step(0);
    cov(d, MIN, 7_000);
    for (let at = 10 * MIN; at < 3 * HOUR; at += 10 * MIN) {
      assert.deepEqual(d.step(at, { audit: audit(null, 8_700, 10_300, T + at) }), OPEN);
    }
    d.run(3 * HOUR, 6 * HOUR, 5 * MIN, OPEN);
    assert.equal(d.signal?.degraded, true);
  });

  it('degraded is the last successful audit under 9,500: false before any, unmoved by a skipped one (P); it goes with one good audit though the reason stays', () => {
    const d = drive();
    const after = (at: number, c: number | null): boolean | undefined => {
      cov(d, at, c);
      return d.signal?.degraded;
    };
    assert.equal(d.signal?.degraded, false);
    assert.equal(after(2 * MIN, null), false);
    assert.equal(after(4 * MIN, 9_499), true);
    assert.equal(after(6 * MIN, null), true);
    d.step(7 * MIN);
    assert.equal(d.signal?.degraded, true, 'a step without an audit changes nothing');
    assert.equal(after(8 * MIN, 9_500), false);
    assert.equal(after(10 * MIN, 0), true);
    assert.equal(after(12 * MIN, 10_000), false);
    assert.ok(d.signal?.reasons.includes('coverage-low'));
  });
});

describe('createFomoSignal: logs-missing', () => {
  it('open from 30,000 ms after logsMissingSince, not at 29,999 (P: > for >=), live or not, and gone the step it is null', () => {
    const d = new Drive(NOTHING, 1);
    d.step(0);
    assert.deepEqual(d.step(40_000, { logsMissingSince: T + 10_001 }), []);
    assert.deepEqual(d.step(40_001, { logsMissingSince: T + 10_001 }), ['logs-missing']);
    assert.deepEqual(d.step(50_000, { logsMissingSince: T + 10_001, streamLive: false }), ['logs-missing']);
    assert.deepEqual(d.step(50_250), []);
    assert.deepEqual(d.step(50_500, { logsMissingSince: T + 50_500 }), [], 'missing from now on');
    assert.deepEqual(d.step(51_000, { logsMissingSince: 0 }), ['logs-missing'], 'since before the machine began');
  });

  it('a logsMissingSince that is not finite counts as missing, one in the future does not (reading R107)', () => {
    const d = new Drive(NOTHING, 1);
    d.step(0);
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.deepEqual(d.step(100, { logsMissingSince: v }), ['logs-missing'], String(v));
    }
    assert.deepEqual(d.step(200, { logsMissingSince: T + HOUR }), []);
  });
});

describe('createFomoSignal: a bad step is our own bug (a TypeError), and the machine stays as it was', () => {
  const LOW = audit(1, 1, 1);
  const good = (at: number, o: Partial<SignalInput> = {}): SignalInput => ({ monoMs: T + at, streamLive: true, markerNotes: 0, logsMissingSince: null, baselines: NOTHING, audit: null, ...o });
  const badNotes: readonly unknown[] = [0.5, -1, Number.NaN, Number.POSITIVE_INFINITY, '3', undefined, null];

  it('a time that is not finite or goes back, a note count that is not a whole number', () => {
    const m = createFomoSignal();
    for (const t of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, null, '5000000']) {
      assert.throws(() => m.step(good(0, { monoMs: t as number })), TypeError, `first step at ${String(t)}`);
    }
    for (const n of badNotes) {
      assert.throws(() => m.step(good(0, { markerNotes: n as number })), TypeError, `notes ${String(n)}`);
    }
    m.step(good(0));
    assert.throws(() => m.step(good(-1)), TypeError);
    assert.throws(() => m.step(good(-0.001)), TypeError);
    assert.doesNotThrow(() => m.step(good(0)), 'the same time is not back');
    assert.doesNotThrow(() => m.step(good(1)));
  });

  it('after bad steps the machine answers as one that never saw them (P: the time, the notes or the audit taken before the check)', () => {
    const clean = createFomoSignal();
    const hit = createFomoSignal();
    const base = based({ markerPerMin: 10, signerRatioBps: b(8_700), feeRatioBps: b(10_300) });
    const opens = new Set<string>();
    for (let k = 0; k <= 130; k += 1) {
      const at = k * MIN;
      for (const n of badNotes) {
        assert.throws(() => hit.step(good(at + HOUR, { markerNotes: n as number, audit: LOW, baselines: base })), TypeError);
      }
      assert.throws(() => hit.step(good(Number.NaN, { markerNotes: 1_000, audit: LOW, streamLive: false, baselines: base })), TypeError);
      if (k > 0) {
        assert.throws(() => hit.step(good(at - MIN - 1, { markerNotes: 1_000, audit: LOW, baselines: base })), TypeError);
      }
      const input = good(at, {
        markerNotes: k < 15 ? 0 : 7,
        streamLive: k % 7 !== 6,
        baselines: base,
        logsMissingSince: k === 40 ? T : null,
        audit: k % 2 === 1 ? null : k < 20 ? audit(7_000, 6_000, null, T + at) : k < 60 ? audit(9_000, 8_700, 10_300, T + at) : audit(10_000, null, 10_300, T + at),
      });
      const want = clean.step(input);
      assert.deepEqual(hit.step(input), want, `step ${String(k)}`);
      want.reasons.forEach((r: string) => opens.add(r));
    }
    assert.deepEqual([...opens].sort(), [...REASONS].sort(), 'the sequence reached every reason');
  });
});
