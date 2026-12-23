// Property tests of fomo/anchors.ts (step 3g-6, PHASE3_DESIGN s.20.10 with P115 to P118, s.20.19). Written before the code
// (D14). Every answer is compared with a reference written here from the design's text, which looks back over the whole
// history at each step instead of carrying a state forward:
// - no input sequence, bad steps included, makes `open` false or drops 'drops-unmeasured' while dropRateMeasured is false;
// - the reasons and `degraded` equal the reference's over random steps (250 ms to 2 minutes apart; live flags, notes,
//   audits, baselines on and off), and the runs together open and clear each of the other reasons;
// - current() and readings() equal the reference's over random hours, audits, loads, late calls and clocks gone back;
// - every returned object is frozen through and holds finite numbers, booleans, nulls and the listed words only;
// - readings() of one book, written as JSON and loaded into a new one, gives the same current();
// - anchorOf does not depend on the page's order, and ratioBps is the exact integer floor.
// Changed for review R4 part 1 (s.21.20), before its code: the reference opens the two audit reasons at one bad audit and
// closes them after 30 minutes of good ones (P142: looked back over, audit by audit), makes a reading only from an hour
// proven good and loads none with a rate of 0 or a decode share under 9,000 (P144).
// Changed for review R5 part 1 (s.22.14), before its code: the reference has `rate-unproven` (P172), open until one step had a
// baseline, a judged rate, no silence and 70%; no input brings it back (R500, R501).
// Where the design is silent the reference takes the readings of tests/unit/fomo/anchors.test.ts (R90 to R107, R352 to R355), named
// where they are used.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { FOMO_SIGNAL_RULES, anchorOf, createBaselines, createFomoSignal, ratioBps } from '../../../src/fomo/anchors.ts';
import type { AuditResult, BaselineBook, Baselines, FomoSignal, HourReading, SignalInput } from '../../../src/fomo/anchors.ts';
import type { SigEntry } from '../../../src/chain/decode.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { signature, slot } from '../../../src/core/solana.ts';
import type { Bps } from '../../../src/core/units.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const b = (n: number | null): Bps | null => n as Bps | null; // the brand only: a ratio may be over 10,000
const WORDS: ReadonlySet<string> = new Set(['marker-silent', 'rate-low', 'ratio-moved', 'coverage-low', 'logs-missing', 'rate-unproven', 'drops-unmeasured', 'marker', 'signer', 'fee-account']);

/** Frozen through, plain data members only, holding finite numbers, booleans, nulls and the listed words. */
function plain(v: unknown, path = 'value'): void {
  if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && WORDS.has(v))) {
    return;
  }
  assert.ok(typeof v === 'object', `${path}: ${typeof v} ${String(v)}`);
  assert.ok(Object.isFrozen(v), `${path} is frozen`);
  assert.deepEqual(Object.getOwnPropertySymbols(v), []);
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(v))) {
    assert.ok('value' in d, `${path}.${k} is no getter`);
    if (!(Array.isArray(v) && k === 'length')) {
      plain(d.value, `${path}.${k}`);
    }
  }
}

/** A small deterministic generator (mulberry32), so that a generated seed fixes a whole phase. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// ---------------------------------------------------------------- anchors

describe('anchorOf and ratioBps: properties', () => {
  const pageOf = (times: readonly (number | null)[]): readonly SigEntry[] =>
    times.map((blockTimeSec, i) => ({
      signature: signature(base58Of(new Uint8Array(createHash('sha512').update(`fomo-bot synthetic: anchors.property page ${String(i)}`).digest()))),
      slot: slot(400_000_000n - BigInt(i)),
      err: null,
      hasMemo: false,
      blockTimeSec,
      status: 'confirmed' as const,
      txIndex: i,
    }));
  const times = fc.array(fc.option(fc.oneof(fc.integer({ min: 1_750_000_000, max: 1_750_000_300 }), fc.integer({ min: 0, max: 4_000_000_000 })), { freq: 5 }), { maxLength: 12 });

  it('anchorOf counts the block times and takes their range, whatever the order; ratioBps is the exact floor, null without a span', () => {
    fc.assert(
      fc.property(times, times, fc.nat(), (x, y, seed) => {
        const read = (t: readonly (number | null)[]): { readonly n: number; readonly span: number | null } => {
          const known = t.filter((v) => v !== null);
          const span = known.length < 2 ? 0 : Math.max(...known) - Math.min(...known);
          return { n: known.length, span: span === 0 ? null : span };
        };
        const next = rng(seed);
        const shuffled = x.map((v) => ({ v, k: next() })).sort((p, q) => p.k - q.k).map((p) => p.v);
        const [p, q] = [read(x), read(y)];
        const num = anchorOf('marker', pageOf(x), 7);
        const den = anchorOf('signer', pageOf(y), 7);
        plain(num);
        assert.deepEqual(num, { anchor: 'marker', monoMs: 7, entries: p.n, spanSec: p.span });
        assert.deepEqual(anchorOf('marker', pageOf(shuffled), 7), num);
        const want = p.span === null || q.span === null ? null : (BigInt(p.n - 1) * BigInt(q.span) * 10_000n) / (BigInt(q.n - 1) * BigInt(p.span));
        assert.equal(ratioBps(num, den), want === null ? null : Number(want));
      }),
      { numRuns: 400 },
    );
  });
});

// ---------------------------------------------------------------- FOMO_SIGNAL: the reference

/** The reasons and `degraded` at every step, from s.20.10's text; each answer looks back over the steps before it. */
function reference(steps: readonly SignalInput[]): { readonly reasons: readonly string[]; readonly degraded: boolean }[] {
  const at = (i: number): number => (steps[i] as SignalInput).monoMs;
  const step = (i: number): SignalInput => steps[i] as SignalInput;
  const n = steps.length;
  const all = Array.from({ length: n }, (_v, i) => i);
  /** P117 (a): the time since the last step, when the stream is live at this one. */
  const live = all.map((i) => (i > 0 && step(i).streamLive ? at(i) - at(i - 1) : 0));
  /** Live time since the last step with a note (R100: a note counts whether the stream is up at its step or not). */
  const silence = all.map((k) => {
    let ms = 0;
    for (let i = k; i >= 0 && step(i).markerNotes === 0; i -= 1) {
      ms += live[i] ?? 0;
    }
    return ms;
  });
  const silent = all.map((k) => (silence[k] ?? 0) >= 600_000);
  /** P117 (b): the steps in (now - 10 min, now], each whole (R103). */
  const rate = all.map((k) => {
    let notes = 0;
    let ms = 0;
    for (let i = k; i >= 0 && at(i) > at(k) - 600_000; i -= 1) {
      notes += step(i).markerNotes;
      ms += live[i] ?? 0;
    }
    return { notes, ms, judged: at(k) - at(0) >= 600_000 && ms >= 450_000 };
  });
  /** The rate against `bps` of the baseline, uncut (R102): negative is under. */
  const against = (k: number, base: number, bps: number): bigint => {
    const r = rate[k] as { readonly notes: number; readonly ms: number };
    return BigInt(r.notes) * 60_000n * 10_000n - BigInt(bps) * BigInt(base) * BigInt(r.ms);
  };
  const low = all.map((k) => {
    const base = step(k).baselines.markerPerMin;
    return rate[k]?.judged === true && base !== null && against(k, base, 3_000) < 0n;
  });
  const good = all.map((k) => {
    const base = step(k).baselines.markerPerMin;
    return rate[k]?.judged === true && silent[k] === false && (base === null || against(k, base, 7_000) >= 0n);
  });
  /** P118: 30 minutes of good steps running, from the first good one (R101). */
  const clears = all.map((k) => {
    let g = k;
    if (good[k] !== true) {
      return false;
    }
    while (g > 0 && good[g - 1] === true) {
      g -= 1;
    }
    return at(k) - at(g) >= 1_800_000;
  });
  const lastWhere = (k: number, f: (i: number) => boolean): number => {
    let i = k;
    while (i >= 0 && !f(i)) {
      i -= 1;
    }
    return i;
  };
  const latched = (k: number, opens: readonly boolean[]): boolean => lastWhere(k, (i) => opens[i] === true) > lastWhere(k, (i) => clears[i] === true);

  /** P172: one step, this one or one before it, had all four: a baseline, a judged rate, no silence, 70%. */
  const proven = all.map((i) => {
    const base = step(i).baselines.markerPerMin;
    return base !== null && rate[i]?.judged === true && silent[i] === false && against(i, base, 7_000) >= 0n;
  });

  // the audits: judged for each rule on its own (P117 (c)), by the step's time (R105)
  const kind = all.map((i): 'moved' | 'normal' | null => {
    const { audit, baselines } = step(i);
    // P142: a page not read says nothing (R354), a side read with no baseline is within
    const one = (ratio: number | null, base: number | null): 'away' | 'within' | null => (ratio === null ? null : base !== null && Math.abs(ratio - base) * 10_000 > 2_000 * base ? 'away' : 'within');
    if (audit === null) {
      return null;
    }
    const two = [one(audit.signerRatioBps, baselines.signerRatioBps), one(audit.feeRatioBps, baselines.feeRatioBps)];
    return two.includes('away') ? 'moved' : two.includes(null) ? null : 'normal';
  });
  const cover = all.map((i) => step(i).audit?.stream.coverageBps ?? null);
  /** Open at `k`: a bad audit, and since the last one no good audit that ends a row of 30 minutes without a hole (P142). */
  const audited = (k: number, says: (i: number) => 'bad' | 'poor' | 'good' | null): boolean => {
    const bad = lastWhere(k, (i) => says(i) === 'bad');
    const spoke = all.filter((i) => i > bad && i <= k && says(i) !== null);
    return (
      bad >= 0 &&
      !spoke.some((end) => {
        const row = spoke.filter((i) => i <= end);
        const from = row.findLastIndex((i, n) => says(i) !== 'good' || (n > 0 && at(i) - at(row[n - 1] ?? i) > 600_000));
        // the row starts after the last poor one, or at the audit that follows the last hole
        const first = from < 0 ? row[0] : says(row[from] ?? 0) === 'good' ? row[from] : row[from + 1];
        return first !== undefined && at(end) - at(first) >= 1_800_000;
      })
    );
  };
  const moved = (k: number): boolean => audited(k, (i) => (kind[i] === 'moved' ? 'bad' : kind[i] === 'normal' ? 'good' : null));
  const uncovered = (k: number): boolean => audited(k, (i) => (cover[i] === null ? null : (cover[i] ?? 0) < 8_000 ? 'bad' : (cover[i] ?? 0) < 9_500 ? 'poor' : 'good'));

  return all.map((k) => {
    const missing = step(k).logsMissingSince;
    const last = lastWhere(k, (i) => cover[i] !== null);
    const reasons = [
      ...(latched(k, silent) ? ['marker-silent'] : []),
      ...(latched(k, low) ? ['rate-low'] : []),
      ...(moved(k) ? ['ratio-moved'] : []),
      ...(uncovered(k) ? ['coverage-low'] : []),
      ...(missing !== null && at(k) - missing >= 30_000 ? ['logs-missing'] : []),
      ...(proven.slice(0, k + 1).includes(true) ? [] : ['rate-unproven']),
      'drops-unmeasured',
    ];
    return { reasons, degraded: last >= 0 && (cover[last] ?? 0) < 9_500 };
  });
}

type AuditMood = 'none' | 'good' | 'moved' | 'low' | 'half' | 'skipped' | 'mixed';
interface Phase {
  readonly steps: number;
  readonly dt: number; // 0: a random gap at each step
  readonly live: 'up' | 'down' | 'flaky';
  readonly perStep: number; // notes at each step; -1: random
  readonly base: number; // an index into BASES
  readonly audits: AuditMood;
  readonly missingFor: number | null;
  readonly seed: number;
}
const base = (markerPerMin: number | null, s: number | null, f: number | null): Baselines =>
  Object.freeze({ markerPerMin, decodeShareBps: b(9_000), signerRatioBps: b(s), feeRatioBps: b(f), hoursOfReadings: 40, ready: markerPerMin !== null && s !== null && f !== null });
const BASES: readonly Baselines[] = Object.freeze([base(10, 8_700, 10_300), base(null, null, null), base(null, 8_700, null), base(10, null, 10_300), base(0, 0, 10_300), base(7, 8_703, 10_001)]);

const phase: fc.Arbitrary<Phase> = fc.record({
  steps: fc.integer({ min: 1, max: 40 }),
  dt: fc.constantFrom(60_000, 60_000, 60_000, 120_000, 120_000, 30_000, 250, 0, 300_000, 600_000, 600_001),
  live: fc.constantFrom('up', 'up', 'up', 'up', 'flaky', 'down'),
  perStep: fc.constantFrom(0, 0, 1, 2, 3, 6, 7, 7, 14, 20, -1),
  base: fc.nat({ max: BASES.length - 1 }),
  audits: fc.constantFrom('none', 'none', 'good', 'moved', 'low', 'half', 'skipped', 'mixed'),
  missingFor: fc.constantFrom(null, null, null, 0, 29_999, 30_000),
  seed: fc.nat(),
});

/** The steps of these phases; audits at least 2 minutes apart, the ratios and coverages often at an edge. */
function stepsOf(phases: readonly Phase[]): SignalInput[] {
  const out: SignalInput[] = [];
  let now = 5_000_000;
  let audited = Number.NEGATIVE_INFINITY;
  for (const p of phases) {
    const next = rng(p.seed);
    const pick = <V>(v: readonly V[]): V => v[Math.floor(next() * v.length)] as V;
    const baselines = BASES[p.base] as Baselines;
    for (let i = 0; i < p.steps; i += 1) {
      if (out.length > 0) {
        now += p.dt === 0 ? 250 + Math.floor(next() * 119_751) : p.dt;
      }
      let audit: AuditResult | null = null;
      if (p.audits !== 'none' && now - audited >= 2 * MIN) {
        audited = now;
        const mood = p.audits === 'mixed' ? pick(['good', 'moved', 'low', 'half', 'skipped'] as const) : p.audits;
        const cov = mood === 'skipped' ? null : mood === 'low' ? pick([0, 7_999]) : mood === 'half' ? pick([8_000, 9_499, null]) : pick([9_500, 10_000]);
        const s = mood === 'skipped' ? null : mood === 'moved' ? pick([6_959, 10_441, 1]) : mood === 'half' ? pick([null, 8_700]) : pick([6_960, 8_700, 10_440]);
        const f = mood === 'skipped' ? null : mood === 'moved' ? pick([null, 10_300, 12_361]) : mood === 'half' ? null : pick([8_240, 10_300, 12_360]);
        audit = Object.freeze({
          stream: Object.freeze({ monoMs: now, fromSlot: null, toSlot: null, expected: cov === null ? 0 : 10_000, seen: cov ?? 0, coverageBps: b(cov), skipped: cov === null ? ('unread' as const) : null }),
          signerRatioBps: b(s),
          feeRatioBps: b(f),
        });
      }
      out.push(
        Object.freeze({
          monoMs: now,
          streamLive: p.live === 'up' || (p.live === 'flaky' && next() < 0.8),
          markerNotes: p.perStep === -1 ? Math.floor(next() * 12) : p.perStep,
          logsMissingSince: p.missingFor === null ? null : now - p.missingFor,
          baselines,
          audit,
        }),
      );
    }
  }
  return out;
}

/** Runs first each time, so that every reason opens and clears whatever the seed (the test counts them). */
const still: Omit<Phase, 'steps'> = { dt: 60_000, live: 'up', perStep: 7, base: 0, audits: 'none', missingFor: null, seed: 1 };
const EXAMPLES: [Phase[]][] = [
  // silent and low for 12 minutes, then 45 at 70% (they clear), once more, down for 20, up again
  [[{ ...still, steps: 13, perStep: 0 }, { ...still, steps: 45 }, { ...still, steps: 12, perStep: 0 }, { ...still, steps: 20, live: 'down' }, { ...still, steps: 50 }]],
  // the same without a baseline
  [[{ ...still, steps: 13, perStep: 0, base: 1 }, { ...still, steps: 45, perStep: 1, base: 1 }]],
  // audits moved, good for 40 minutes, moved, good for 20, none for over an hour, good for 40
  [[{ ...still, steps: 14, audits: 'moved' }, { ...still, steps: 40, audits: 'good' }, { ...still, steps: 14, audits: 'moved' }, { ...still, steps: 20, audits: 'good' }, { ...still, steps: 40, dt: 120_000, perStep: 14 }, { ...still, steps: 40, audits: 'good' }]],
  // coverage low, good for 20 minutes, 80 to 95%, good for 40, low, only skipped ones for over an hour, good for 40
  [[{ ...still, steps: 8, audits: 'low' }, { ...still, steps: 20, audits: 'good' }, { ...still, steps: 8, audits: 'half' }, { ...still, steps: 40, audits: 'good' }, { ...still, steps: 8, audits: 'low' }, { ...still, steps: 40, dt: 120_000, perStep: 14, audits: 'skipped' }, { ...still, steps: 40, audits: 'good' }]],
  // both open, then good audits exactly 10 minutes apart, then 1 ms more
  [[{ ...still, steps: 4, audits: 'moved' }, { ...still, steps: 2, dt: 120_000, audits: 'low' }, { ...still, steps: 5, dt: 600_000, audits: 'good' }]],
  [[{ ...still, steps: 4, audits: 'moved' }, { ...still, steps: 2, dt: 120_000, audits: 'low' }, { ...still, steps: 8, dt: 600_001, audits: 'good' }]],
  // logs missing on and off
  [[{ ...still, steps: 3, missingFor: 30_000 }, { ...still, steps: 3, missingFor: 29_999 }, { ...still, steps: 3 }]],
];

describe('createFomoSignal: properties (s.20.10)', () => {
  it('the reasons and `degraded` equal the brute-force reference\'s at every step; open, since the first step, frozen through; each reason seen opening and clearing', () => {
    const opened = new Map<string, number>();
    const cleared = new Map<string, number>();
    const count = (m: Map<string, number>, r: string): void => void m.set(r, (m.get(r) ?? 0) + 1);
    fc.assert(
      fc.property(fc.array(phase, { minLength: 1, maxLength: 7 }), (phases) => {
        const steps = stepsOf(phases);
        const want = reference(steps);
        const machine = createFomoSignal();
        let before: readonly string[] = [];
        steps.forEach((input, k) => {
          const s: FomoSignal = machine.step(input);
          const now = want[k] as { readonly reasons: readonly string[]; readonly degraded: boolean };
          assert.deepEqual([...s.reasons], now.reasons, `step ${String(k)} of ${String(steps.length)}`);
          assert.equal(s.degraded, now.degraded, `degraded at step ${String(k)}`);
          assert.equal(s.open, true);
          assert.equal(s.since, steps[0]?.monoMs);
          plain(s);
          now.reasons.filter((r) => !before.includes(r)).forEach((r) => count(opened, r));
          before.filter((r) => !now.reasons.includes(r)).forEach((r) => count(cleared, r));
          before = now.reasons;
        });
      }),
      { numRuns: 300, examples: EXAMPLES },
    );
    for (const r of ['marker-silent', 'rate-low', 'ratio-moved', 'coverage-low', 'logs-missing', 'rate-unproven']) {
      assert.ok((opened.get(r) ?? 0) > 0, `${r} opened in some run`);
      assert.ok((cleared.get(r) ?? 0) > 0, `${r} cleared in some run`);
    }
    assert.equal(cleared.get('drops-unmeasured'), undefined);
  });

  it('no input sequence makes `open` false or drops drops-unmeasured while the constant is false, bad steps (a TypeError each) included; those change nothing', () => {
    assert.equal(FOMO_SIGNAL_RULES.dropRateMeasured, false);
    const ratio = fc.option(fc.integer({ min: 0, max: 20_000 }));
    const any = fc.record({
      gap: fc.oneof(fc.integer({ min: 0, max: 4 * HOUR }), fc.constantFrom(-1, -HOUR, Number.NaN, Number.POSITIVE_INFINITY)),
      live: fc.boolean(),
      notes: fc.oneof(fc.nat({ max: 10_000 }), fc.constantFrom(-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY)),
      missing: fc.option(fc.integer({ min: -HOUR, max: HOUR })),
      baselines: fc.constantFrom(...BASES),
      audit: fc.option(fc.record({ cov: fc.option(fc.integer({ min: 0, max: 10_000 })), s: ratio, f: ratio })),
    });
    fc.assert(
      fc.property(fc.array(any, { maxLength: 60 }), (list) => {
        const machine = createFomoSignal();
        const twin = createFomoSignal(); // never given a bad step
        let now: number | null = null;
        let first: number | null = null;
        let isProven = false;
        for (const o of list) {
          const monoMs: number = now === null ? (Number.isFinite(o.gap) ? 1_000_000 + Math.abs(o.gap) : o.gap) : now + o.gap;
          const input: SignalInput = {
            monoMs,
            streamLive: o.live,
            markerNotes: o.notes,
            logsMissingSince: o.missing === null || !Number.isFinite(monoMs) ? null : monoMs + o.missing,
            baselines: o.baselines,
            audit:
              o.audit === null
                ? null
                : {
                    stream: { monoMs, fromSlot: null, toSlot: null, expected: o.audit.cov === null ? 0 : 10_000, seen: o.audit.cov ?? 0, coverageBps: b(o.audit.cov), skipped: o.audit.cov === null ? 'unread' : null },
                    signerRatioBps: b(o.audit.s),
                    feeRatioBps: b(o.audit.f),
                  },
          };
          if (!Number.isFinite(monoMs) || (now !== null && monoMs < now) || !Number.isInteger(o.notes) || o.notes < 0) {
            assert.throws(() => machine.step(input), TypeError);
            continue;
          }
          now = monoMs;
          first ??= monoMs;
          const s: FomoSignal = machine.step(input);
          assert.equal(s.open, true);
          assert.ok(s.reasons.includes('drops-unmeasured'));
          assert.ok(!(isProven && s.reasons.includes('rate-unproven')), 'P172: closed for the life of the machine');
          isProven ||= !s.reasons.includes('rate-unproven');
          assert.ok(!isProven || monoMs - first >= 600_000, 'not before the rate is judged');
          assert.equal(s.since, first);
          assert.equal(new Set(s.reasons).size, s.reasons.length, 'no reason twice');
          plain(s);
          assert.deepEqual(twin.step(input), s);
        }
      }),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------- the baselines: the reference

const START = Date.UTC(2026, 10, 3, 5);
const hourOf = (t: number): number => Math.floor(t / HOUR) * HOUR;

/** One hour's input; `covered`: what each audit with a coverage expected and saw. */
interface Held {
  notes: number;
  live: number;
  legs: number;
  decoded: number;
  signer: number[];
  fee: number[];
  covered: (readonly [number, number])[];
  open: boolean;
}
/** What was fed in, hour by hour, and what each load brought; readings and baselines are worked out from it anew. */
class History {
  readonly hours = new Map<number, Held>();
  readonly loaded: HourReading[] = [];
  latest = Number.NEGATIVE_INFINITY; // the latest hour any call carried (P116)

  /** The hour's sums, null when it is over already. */
  at(t: number): Held | null {
    const h = hourOf(t);
    if (h < this.latest) {
      return null;
    }
    this.latest = h;
    const held = this.hours.get(h) ?? { notes: 0, live: 0, legs: 0, decoded: 0, signer: [], fee: [], covered: [], open: false };
    this.hours.set(h, held);
    return held;
  }

  /** Every reading so far, oldest first (the 168 kept are the newest of them). */
  readings(): HourReading[] {
    const made: HourReading[] = [];
    for (const [h, s] of this.hours) {
      // P144, each condition by itself, the shares exact
      const [expected, seen] = [0, 1].map((k) => s.covered.reduce((n, x) => n + (x[k] ?? 0), 0)) as [number, number];
      const proven = s.notes * 60_000 >= s.live && s.covered.length >= 3 && seen * 10_000 >= 9_500 * expected && !s.open && (s.legs === 0 || s.decoded * 10_000 >= 9_000 * s.legs);
      if (h < this.latest && s.live >= 2_700_000 && proven) {
        made.push({
          hourUtcMs: h,
          markerPerMin: Number((BigInt(s.notes) * 60_000n) / BigInt(s.live)), // R92
          decodeShareBps: s.legs === 0 ? null : b(Number((BigInt(s.decoded) * 10_000n) / BigInt(s.legs))),
          signerRatioBps: s.signer.length < 3 ? null : b(lowerMedian(s.signer)), // R93
          feeRatioBps: s.fee.length < 3 ? null : b(lowerMedian(s.fee)),
        });
      }
    }
    return [...made, ...this.loaded].sort((p, q) => p.hourUtcMs - q.hourUtcMs);
  }

  load(list: readonly HourReading[], t: number): number {
    this.latest = Math.max(this.latest, hourOf(t)); // R98
    let refused = 0;
    for (const r of list) {
      const whole = (v: number | null, max: number): boolean => v === null || (Number.isInteger(v) && v >= 0 && v <= max);
      const fits = Number.isInteger(r.hourUtcMs / HOUR) && whole(r.markerPerMin, Number.MAX_SAFE_INTEGER) && whole(r.decodeShareBps, 10_000) && whole(r.signerRatioBps, Number.MAX_SAFE_INTEGER) && whole(r.feeRatioBps, Number.MAX_SAFE_INTEGER);
      const poor = r.markerPerMin === 0 || (r.decodeShareBps !== null && r.decodeShareBps < 9_000); // P144; null is taken (R355)
      const held = this.readings().some((x) => x.hourUtcMs === r.hourUtcMs);
      if (!fits || poor || held || r.hourUtcMs + HOUR > t || r.hourUtcMs < hourOf(t) - 7 * DAY) {
        refused += 1;
      } else {
        this.loaded.push(r);
      }
    }
    return refused;
  }

  current(t: number): Baselines {
    const now = hourOf(t);
    this.latest = Math.max(this.latest, now);
    const week = this.readings().filter((r) => r.hourUtcMs >= now - 7 * DAY && r.hourUtcMs < now); // R95, R96
    const metric = (f: (r: HourReading) => number | null): number | null => {
      const values = (rs: readonly HourReading[]): number[] => rs.map(f).filter((v) => v !== null);
      const same = values(week.filter((r) => (now - r.hourUtcMs) % DAY === 0));
      const day = values(week.filter((r) => r.hourUtcMs >= now - DAY));
      return week.length < 2 ? null : same.length > 0 ? lowerMedian(same) : day.length > 0 ? lowerMedian(day) : null;
    };
    const m = [metric((r) => r.markerPerMin), metric((r) => r.decodeShareBps), metric((r) => r.signerRatioBps), metric((r) => r.feeRatioBps)] as const;
    return { markerPerMin: m[0], decodeShareBps: b(m[1]), signerRatioBps: b(m[2]), feeRatioBps: b(m[3]), hoursOfReadings: week.length, ready: m.every((v) => v !== null) };
  }
}
/** The value with exactly floor((n - 1) / 2) values before it once sorted, found by counting. */
function lowerMedian(v: readonly number[]): number {
  const want = Math.floor((v.length - 1) / 2);
  const found = v.find((x) => v.filter((y) => y < x).length <= want && v.filter((y) => y <= x).length > want);
  assert.ok(found !== undefined);
  return found;
}

interface HourPlan {
  readonly skip: number; // whole hours without a call before this one
  readonly live: number;
  readonly notes: number;
  readonly legs: number;
  /** The decode share in bps, met or just missed by the hour's own count. */
  readonly share: number;
  readonly audits: readonly (readonly [number | null, number | null, readonly [number, number] | null])[];
  /** The minute a measured reason was open in; -1: none. */
  readonly openAt: number;
  readonly late: number; // a stray minute and audit this many hours back; 0: none
  readonly look: number; // current() this far into the hour; -1: none
  readonly back: number; // and once more this many ms earlier (a clock gone back)
  readonly load: readonly { readonly ago: number; readonly off: number; readonly v: readonly (number | null)[] }[];
}
const metricValue = fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 0, max: 12_000 }) }, { weight: 2, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.constantFrom(-1, 0.5, Number.NaN, 10_000, 10_001) });
/** P144's edges of a rate and of a decode share, some refused, some no numbers at all. */
const rateValue = fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 1, max: 12_000 }) }, { weight: 2, arbitrary: fc.constantFrom(null, 0, 1) }, { weight: 1, arbitrary: fc.constantFrom(-1, 0.5, Number.NaN) });
const shareValue = fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 9_000, max: 10_000 }) }, { weight: 2, arbitrary: fc.constantFrom(null, 8_999, 9_000) }, { weight: 1, arbitrary: fc.constantFrom(-1, 0, 0.5, Number.NaN, 10_001) });
/** What an audit expected and saw; null: it names no coverage. Three of them make 95% or miss it by a little. */
const coveredArb = fc.constantFrom<(readonly [number, number] | null)[]>([1_000, 1_000], [1_000, 1_000], [1_000, 950], [1_000, 949], [200, 200], [50, 40], null);
const auditRatio: fc.Arbitrary<number | null> = fc.option(fc.integer({ min: 0, max: 20_000 }), { freq: 5 });
const plan = (maxSkip: number): fc.Arbitrary<HourPlan> =>
  fc.record({
    skip: fc.oneof({ weight: 5, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: maxSkip }) }),
    live: fc.constantFrom(HOUR, HOUR, 2_700_000, 2_699_999, 2_730_000, 0),
    notes: fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 0, max: 40_000 }) }, { weight: 1, arbitrary: fc.constantFrom(0, 44, 45, 46, 59, 60) }),
    legs: fc.constantFrom(0, 1, 3, 997, 8_000),
    share: fc.constantFrom(10_000, 10_000, 9_700, 9_500, 9_000, 9_000, 8_999, 0),
    audits: fc.oneof({ weight: 4, arbitrary: fc.array(fc.tuple(auditRatio, auditRatio, coveredArb), { minLength: 3, maxLength: 7 }) }, { weight: 1, arbitrary: fc.array(fc.tuple(auditRatio, auditRatio, coveredArb), { maxLength: 3 }) }),
    openAt: fc.oneof({ weight: 6, arbitrary: fc.constant(-1) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 59 }) }),
    late: fc.constantFrom(0, 0, 1, 2, 30),
    look: fc.oneof(fc.constant(-1), fc.integer({ min: 0, max: HOUR - 1 })),
    back: fc.constantFrom(0, 0, 0, 1, HOUR, 26 * HOUR),
    load: fc.oneof(
      { weight: 5, arbitrary: fc.constant([]) },
      { weight: 1, arbitrary: fc.array(fc.record({ ago: fc.oneof(fc.integer({ min: -1, max: 40 }), fc.integer({ min: 160, max: 170 }), fc.constantFrom(24, 48, 72, 168, 169)), off: fc.constantFrom(0, 0, 0, 0, 1), v: fc.tuple(rateValue, shareValue, metricValue, metricValue) }), { maxLength: 8 }) },
    ),
  });

/** Plays the hours into a book and the history alike, comparing as it goes; returns the time it ended at. */
function live(book: BaselineBook, history: History, plans: readonly HourPlan[]): number {
  let hour = START;
  const same = (t: number): void => {
    const c: Baselines = book.current(t);
    assert.deepEqual(c, history.current(t), `current at ${String((t - START) / HOUR)} h`);
    plain(c);
    const got: readonly HourReading[] = book.readings();
    plain(got);
    const all = history.readings();
    const from = hourOf(t) - 7 * DAY;
    assert.ok(got.length <= 168);
    assert.deepEqual([...got], [...got].sort((p, q) => p.hourUtcMs - q.hourUtcMs), 'oldest first');
    assert.deepEqual(got.filter((r) => r.hourUtcMs >= from), all.slice(-168).filter((r) => r.hourUtcMs >= from));
    for (const r of got.filter((x) => x.hourUtcMs < from)) {
      assert.deepEqual(r, all.find((x) => x.hourUtcMs === r.hourUtcMs), 'an older one, if it is still held, is one that was made');
    }
  };
  for (const p of plans) {
    hour += p.skip * HOUR;
    const minute = (t: number, markerNotes: number, liveMs: number, legs: number, decoded: number, signalOpen: boolean): void => {
      book.minute(t, { markerNotes, liveMs, decode: { legs, decoded }, signalOpen });
      const h = history.at(t);
      if (h !== null) {
        h.notes += markerNotes;
        h.live += liveMs;
        h.legs += legs;
        h.decoded += decoded;
        h.open ||= signalOpen;
      }
    };
    const audit = (t: number, s: number | null, f: number | null, covered: readonly [number, number] | null): void => {
      const [expected, seen] = covered ?? [49, 0]; // a short page's entries count for nothing
      const stream = { monoMs: t - START, fromSlot: null, toSlot: null, expected, seen, coverageBps: covered === null ? null : b(Math.floor((seen * 10_000) / expected)), skipped: covered === null ? ('page-short' as const) : null };
      book.audit(t, { stream, signerRatioBps: b(s), feeRatioBps: b(f) });
      const h = history.at(t);
      if (h !== null) {
        h.signer.push(...(s === null ? [] : [s]));
        h.fee.push(...(f === null ? [] : [f]));
        h.covered.push(...(covered === null ? [] : [covered]));
      }
    };
    const decoded = p.share === 8_999 ? Math.max(0, Math.ceil((p.legs * 9_000) / 10_000) - 1) : Math.ceil((p.legs * p.share) / 10_000);
    let left = p.live;
    for (let i = 0; i < 60; i += 1) {
      const ms = Math.min(MIN, left);
      left -= ms;
      const share = (total: number): number => Math.floor((total * (i + 1)) / 60) - Math.floor((total * i) / 60);
      minute(hour + i * MIN, share(p.notes), ms, share(p.legs), share(decoded), i === p.openAt);
      const a = p.audits[Math.floor(i / 8)];
      if (i % 8 === 3 && a !== undefined) {
        audit(hour + i * MIN + 17, a[0], a[1], a[2]);
      }
      if (i === 30 && p.late > 0) {
        minute(hour - p.late * HOUR + 59 * MIN, 1_000_000, MIN, 5, 5, true);
        audit(hour - p.late * HOUR + 59 * MIN, 1, 1, [1_000, 0]);
      }
      if (i === 40 && p.load.length > 0) {
        const t = hour + i * MIN;
        const list = p.load.map((l): HourReading => ({ hourUtcMs: hour - l.ago * HOUR + l.off, markerPerMin: l.v[0] ?? null, decodeShareBps: b(l.v[1] ?? null), signerRatioBps: b(l.v[2] ?? null), feeRatioBps: b(l.v[3] ?? null) }));
        assert.equal(book.load(list, t), history.load(list, t), 'how many were refused');
      }
    }
    if (p.look >= 0) {
      same(hour + p.look);
      if (p.back > 0) {
        same(hour + p.look - p.back);
      }
    }
    hour += HOUR;
  }
  same(hour);
  return hour;
}

describe('createBaselines: properties (s.20.10, P115, P116)', () => {
  it('current() and readings() equal the reference\'s over random hours, audits, loads, late calls and clocks gone back; frozen through; a book reloaded from its readings answers the same', () => {
    fc.assert(
      fc.property(fc.array(plan(60), { minLength: 1, maxLength: 14 }), fc.integer({ min: 0, max: HOUR - 1 }), (plans, into) => {
        const book = createBaselines();
        const end = live(book, new History(), plans);
        const again = createBaselines();
        const stored = JSON.parse(JSON.stringify(book.readings())) as HourReading[];
        const old = stored.filter((r) => r.hourUtcMs < end - 7 * DAY).length;
        assert.equal(again.load(stored, end), old, 'only what is older than 7 days is refused');
        assert.deepEqual(again.current(end), book.current(end));
        assert.deepEqual(again.current(end + into), book.current(end + into));
      }),
      { numRuns: 150 },
    );
  });

  it('the same over 8 to 9 days without a pause: the 7 days and the 168 readings at their edges', () => {
    const quiet = plan(0).map((p): HourPlan => ({ ...p, load: [], late: 0, back: 0, live: p.live === 0 ? HOUR : p.live, notes: p.notes + 60, share: Math.max(p.share, 9_000), openAt: p.openAt > 50 ? p.openAt : -1, audits: [...p.audits.slice(0, 4), [null, null, [9_000, 9_000]], [8_700, 10_300, [1_000, 1_000]], [8_800, 10_200, [1_000, 1_000]]] }));
    fc.assert(
      fc.property(fc.array(quiet, { minLength: 192, maxLength: 216, size: 'max' }), (plans) => {
        const book = createBaselines();
        const end = live(book, new History(), plans);
        const again = createBaselines();
        assert.equal(again.load(book.readings(), end), book.readings().filter((r: HourReading) => r.hourUtcMs < end - 7 * DAY).length);
        assert.deepEqual(again.current(end), book.current(end));
        assert.ok(book.readings().length > 100, 'most hours were proven good');
      }),
      { numRuns: 4 },
    );
  });
});
