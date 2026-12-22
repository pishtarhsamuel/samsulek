// FOMO's health on the chain (PHASE3_DESIGN s.5.4, s.20.10; P85, P115 to P118, C49, C110): the anchors' rates, the
// baselines this bot learns itself, and the FOMO_SIGNAL rule that keeps crowd flow out while FOMO's marks look wrong.
// Pure: every time is handed in, and no third-party address or signature stays (D13). No runtime import.
//
// - Anchors: how fast the marker, the signer and the fee account are used, from one page of recent transactions each. Two
//   ratios (marker over signer, fee account over marker) move when FOMO changes one of them.
// - Baselines: one reading per UTC hour the stream was live for 45 minutes; a metric's baseline is the lower median of the
//   same hour over 7 days, else of the last 24 hours. Fewer than 2 readings: no baseline, and crowd flow waits.
// - FOMO_SIGNAL: a small state machine. An audit that never came (P3) opens nothing and keeps nothing open for more than
//   an hour (C49): crowd flow waits through the audit's age instead.
import type { SigEntry } from '../chain/decode.ts';
import type { Bps } from '../core/units.ts';
import type { StreamAudit } from './audit.ts';

export type Anchor = 'marker' | 'signer' | 'fee-account';

export interface AnchorReading {
  readonly anchor: Anchor;
  readonly monoMs: number;
  /** Transactions on the page that carry a block time. */
  readonly entries: number;
  /** Newest minus oldest block time; null: no rate (unread, under 2 entries, or all in one second). */
  readonly spanSec: number | null;
}

export function anchorOf(anchor: Anchor, page: readonly SigEntry[] | null, monoMs: number): AnchorReading {
  const times = (page ?? []).flatMap((e) => (e.blockTimeSec === null ? [] : [e.blockTimeSec]));
  const span = times.reduce((a, t) => Math.max(a, t), 0) - times.reduce((a, t) => Math.min(a, t), Number.POSITIVE_INFINITY);
  return Object.freeze({ anchor, monoMs, entries: times.length, spanSec: times.length < 2 || span === 0 ? null : span });
}

/** A reading's rate as steps over seconds, or null when it has none. */
function rateOf({ entries, spanSec }: AnchorReading): { readonly steps: bigint; readonly sec: bigint } | null {
  const good = spanSec !== null && Number.isSafeInteger(entries) && entries >= 2 && Number.isSafeInteger(spanSec) && spanSec > 0;
  return good ? { steps: BigInt(entries - 1), sec: BigInt(spanSec) } : null;
}

/** One rate over another, (entries - 1) / span each, exact and rounded down; null when either has no rate. */
export function ratioBps(num: AnchorReading, den: AnchorReading): Bps | null {
  const n = rateOf(num);
  const d = rateOf(den);
  if (n === null || d === null) {
    return null;
  }
  const bps = Number((n.steps * d.sec * 10_000n) / (d.steps * n.sec));
  return Number.isSafeInteger(bps) ? (bps as Bps) : null;
}

export const BASELINE_RULES = Object.freeze({
  /** The stream's live time an hour needs to be read. */
  minLiveMs: 2_700_000,
  minAudits: 3,
  /** Under it there is no baseline at all. */
  minReadings: 2,
  sameHourDays: 7,
  keep: 168,
});

/** Marker over signer, fee account over marker; null: a page did not come or has no rate. */
export interface AuditRatios {
  readonly signerRatioBps: Bps | null;
  readonly feeRatioBps: Bps | null;
}

interface Metrics extends AuditRatios {
  readonly markerPerMin: number | null;
  readonly decodeShareBps: Bps | null;
}

/** Numbers only: 3i stores them (C112). */
export interface HourReading extends Metrics {
  readonly hourUtcMs: number;
}

export interface Baselines extends Metrics {
  readonly hoursOfReadings: number;
  /** Every metric has a baseline (P115). */
  readonly ready: boolean;
}

export interface MinuteCounts {
  readonly markerNotes: number;
  readonly liveMs: number;
  readonly decode: { readonly legs: number; readonly decoded: number };
}

export interface BaselineBook {
  /** One wall minute, by the time it began. */
  minute(utcMs: number, m: MinuteCounts): void;
  /** One successful audit. */
  audit(utcMs: number, r: AuditRatios): void;
  current(utcMs: number): Baselines;
  /** Oldest first. */
  readings(): readonly HourReading[];
  /** Readings of an earlier run (3i); how many were refused. */
  load(r: readonly HourReading[], utcMs: number): number;
}

const HOUR = 3_600_000;
const DAY_HOURS = 24;
const METRICS = Object.freeze(['markerPerMin', 'decodeShareBps', 'signerRatioBps', 'feeRatioBps'] as const);
/** The most each may be: the reader takes no more than this in a minute, a share is at most all, a ratio 100 to 1. */
const MOST = Object.freeze({ markerPerMin: 1_000_000, decodeShareBps: 10_000, signerRatioBps: 1_000_000, feeRatioBps: 1_000_000 });

const hourOf = (utcMs: number): number => Math.floor(utcMs / HOUR) * HOUR;

/** The middle one, the lower of two. */
function lowerMedian(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? null;
}

/** Its own copy, or null: a reading is whole numbers in range on a whole hour. */
function readingOf(v: unknown): HourReading | null {
  if (typeof v !== 'object' || v === null) {
    return null;
  }
  const { hourUtcMs, markerPerMin, decodeShareBps, signerRatioBps, feeRatioBps } = v as Record<keyof HourReading, unknown>;
  const m = { markerPerMin, decodeShareBps, signerRatioBps, feeRatioBps };
  const whole = (x: unknown, most: number): boolean => Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) <= most;
  if (!whole(hourUtcMs, Number.MAX_SAFE_INTEGER) || (hourUtcMs as number) % HOUR !== 0 || !METRICS.every((k) => m[k] === null || whole(m[k], MOST[k]))) {
    return null;
  }
  return Object.freeze({ hourUtcMs, ...m } as HourReading);
}

export function createBaselines(): BaselineBook {
  let kept: HourReading[] = [];
  let hour: { readonly at: number; notes: number; liveMs: number; legs: number; decoded: number; readonly signer: number[]; readonly fee: number[] } | null = null;

  const keep = (r: HourReading): void => {
    kept = [...kept, r].sort((a, b) => a.hourUtcMs - b.hourUtcMs).slice(-BASELINE_RULES.keep);
  };
  /** The hour now being counted; a later one ends it. null: `utcMs` lies in an hour already ended, or is no time. */
  const hourAt = (utcMs: number): typeof hour => {
    const at = hourOf(utcMs);
    if (!Number.isFinite(at)) {
      return null;
    }
    if (hour !== null && at > hour.at && hour.liveMs >= BASELINE_RULES.minLiveMs) {
      const { notes, liveMs, legs, decoded, signer, fee } = hour;
      const r = readingOf({
        hourUtcMs: hour.at,
        markerPerMin: Math.floor((notes * 60_000) / liveMs),
        decodeShareBps: legs === 0 ? null : Math.floor((decoded * 10_000) / legs),
        signerRatioBps: signer.length < BASELINE_RULES.minAudits ? null : lowerMedian(signer),
        feeRatioBps: fee.length < BASELINE_RULES.minAudits ? null : lowerMedian(fee),
      });
      if (r !== null && !kept.some((k) => k.hourUtcMs === r.hourUtcMs)) {
        keep(r);
      }
    }
    if (hour === null || at > hour.at) {
      hour = { at, notes: 0, liveMs: 0, legs: 0, decoded: 0, signer: [], fee: [] };
    }
    return at === hour.at ? hour : null;
  };

  return Object.freeze({
    minute: (utcMs: number, m: MinuteCounts) => {
      const h = hourAt(utcMs);
      if (h !== null) {
        h.notes += m.markerNotes;
        h.liveMs += m.liveMs;
        h.legs += m.decode.legs;
        h.decoded += m.decode.decoded;
      }
    },
    audit: (utcMs: number, r: AuditRatios) => {
      const h = hourAt(utcMs);
      if (h !== null && r.signerRatioBps !== null) {
        h.signer.push(r.signerRatioBps);
      }
      if (h !== null && r.feeRatioBps !== null) {
        h.fee.push(r.feeRatioBps);
      }
    },
    current: (utcMs: number) => {
      hourAt(utcMs);
      const now = hourOf(utcMs);
      const since = (hours: number): readonly HourReading[] => kept.filter((r) => r.hourUtcMs < now && r.hourUtcMs >= now - hours * HOUR);
      const week = since(BASELINE_RULES.sameHourDays * DAY_HOURS);
      const sameHour = week.filter((r) => (now - r.hourUtcMs) % (DAY_HOURS * HOUR) === 0);
      const day = since(DAY_HOURS);
      const base = (k: (typeof METRICS)[number]): number | null => {
        const of = (rs: readonly HourReading[]): number | null => lowerMedian(rs.flatMap((r) => r[k] ?? []));
        return week.length < BASELINE_RULES.minReadings ? null : (of(sameHour) ?? of(day));
      };
      const m = {
        markerPerMin: base('markerPerMin'),
        decodeShareBps: base('decodeShareBps') as Bps | null,
        signerRatioBps: base('signerRatioBps') as Bps | null,
        feeRatioBps: base('feeRatioBps') as Bps | null,
      };
      return Object.freeze({ ...m, hoursOfReadings: week.length, ready: METRICS.every((k) => m[k] !== null) });
    },
    readings: () => Object.freeze([...kept]),
    load: (rs: readonly HourReading[], utcMs: number) => {
      hourAt(utcMs); // its own reading of an hour that just ended comes first
      const now = hourOf(utcMs);
      const old = now - BASELINE_RULES.sameHourDays * DAY_HOURS * HOUR;
      let refused = 0;
      for (const v of rs) {
        const r = readingOf(v);
        if (r !== null && r.hourUtcMs >= old && r.hourUtcMs < now && !kept.some((k) => k.hourUtcMs === r.hourUtcMs)) {
          keep(r);
        } else {
          refused += 1; // a time that is no number takes none
        }
      }
      return refused;
    },
  });
}

export type FomoSignalReason = 'marker-silent' | 'rate-low' | 'ratio-moved' | 'coverage-low' | 'logs-missing' | 'drops-unmeasured';

export const FOMO_SIGNAL_RULES = Object.freeze({
  silentMs: 600_000,
  rateLowBps: 3_000,
  rateLowMs: 600_000,
  rateClearBps: 7_000,
  rateClearMs: 1_800_000,
  /** The share of those 10 minutes the stream must have been live for the rate to be judged (P117). */
  rateLiveBps: 7_500,
  ratioMovedBps: 2_000,
  ratioApartMs: 600_000,
  auditStaleMs: 3_600_000,
  coverageLowBps: 8_000,
  coverageClearBps: 9_500,
  logsMissingMs: 30_000,
  /** C110: true only by a reviewed change, once the stream's drop rate is measured where the bot will run. Never a tunable. */
  dropRateMeasured: false,
});

export interface AuditResult extends AuditRatios {
  readonly stream: StreamAudit;
}

export interface SignalInput {
  readonly monoMs: number;
  readonly streamLive: boolean;
  /** Accepted marker notes since the last step. */
  readonly markerNotes: number;
  readonly logsMissingSince: number | null;
  readonly baselines: Baselines;
  /** One new audit, if any. */
  readonly audit: AuditResult | null;
}

export interface FomoSignal {
  readonly open: boolean;
  /** In the order of FomoSignalReason. */
  readonly reasons: readonly FomoSignalReason[];
  /** The last audit with a coverage was under 95%. */
  readonly degraded: boolean;
  /** When it opened; null while closed. */
  readonly since: number | null;
}

export function createFomoSignal(): { step(i: SignalInput): FomoSignal } {
  const R = FOMO_SIGNAL_RULES;
  let first: number | null = null;
  let last = 0;
  /** The steps of the last 10 minutes, each whole: the live time and the notes since the one before. */
  let recent: { readonly monoMs: number; readonly liveMs: number; readonly notes: number }[] = [];
  let silentLiveMs = 0; // live time since the last note
  let goodSince: number | null = null;
  let silent = false;
  let rateLow = false;
  let coverage: { readonly monoMs: number; readonly bps: number } | null = null;
  let low = false;
  let ratioAt: number | null = null; // the last audit whose ratios say moved or normal
  let movedSince: number | null = null;
  let moved = false;
  let since: number | null = null;

  /** The 10-minute rate against the baseline; null: not judged (P117). */
  const judged = (monoMs: number): { readonly notes: number; readonly liveMs: number } | null => {
    const liveMs = recent.reduce((a, s) => a + s.liveMs, 0);
    const seen = first !== null && monoMs - first >= R.rateLowMs && liveMs * 10_000 >= R.rateLiveBps * R.rateLowMs;
    return seen ? { liveMs, notes: recent.reduce((a, s) => a + s.notes, 0) } : null;
  };

  const stream = (i: SignalInput): void => {
    const { monoMs } = i;
    const liveMs = first !== null && i.streamLive ? monoMs - last : 0;
    first ??= monoMs;
    last = monoMs;
    recent.push({ monoMs, liveMs, notes: i.markerNotes });
    recent = recent.filter((s) => s.monoMs > monoMs - R.rateLowMs);
    silentLiveMs = i.markerNotes > 0 ? 0 : silentLiveMs + liveMs;
    const base = i.baselines.markerPerMin;
    const rate = judged(monoMs);
    /** Is the rate at least this share of the baseline? */
    const atLeast = (r: { readonly notes: number; readonly liveMs: number }, perMin: number, bps: number): boolean =>
      r.notes * 60_000 * 10_000 >= bps * perMin * r.liveMs;
    const quiet = silentLiveMs >= R.silentMs;
    const good = rate !== null && !quiet && (base === null || atLeast(rate, base, R.rateClearBps));
    goodSince = good ? (goodSince ?? monoMs) : null;
    const recovered = goodSince !== null && monoMs - goodSince >= R.rateClearMs;
    silent = quiet || (silent && !recovered);
    rateLow = (rate !== null && base !== null && !atLeast(rate, base, R.rateLowBps)) || (rateLow && !recovered);
  };

  const audits = (i: SignalInput): void => {
    const { monoMs, audit, baselines } = i;
    if (audit !== null && audit.stream.coverageBps !== null) {
      const bps = audit.stream.coverageBps;
      const again = coverage !== null && coverage.bps < R.coverageLowBps; // the last one with a coverage, however old
      coverage = { monoMs, bps };
      low = bps < R.coverageLowBps ? low || again : low && bps < R.coverageClearBps;
    } else if (coverage !== null && monoMs - coverage.monoMs >= R.auditStaleMs) {
      low = false;
    }
    const away = (r: number | null, base: number | null): boolean | null =>
      r === null || base === null ? null : Math.abs(r - base) * 10_000 > R.ratioMovedBps * base;
    const sides = audit === null ? [] : [away(audit.signerRatioBps, baselines.signerRatioBps), away(audit.feeRatioBps, baselines.feeRatioBps)];
    if (sides.includes(true)) {
      ratioAt = monoMs;
      movedSince ??= monoMs;
      moved ||= monoMs - movedSince >= R.ratioApartMs;
    } else if (audit !== null && sides.every((s) => s === false)) {
      ratioAt = monoMs;
      movedSince = null;
      moved = false;
    } else if (ratioAt !== null && monoMs - ratioAt >= R.auditStaleMs) {
      movedSince = null;
      moved = false;
    }
  };

  return Object.freeze({
    step: (i: SignalInput): FomoSignal => {
      if (!Number.isFinite(i.monoMs) || (first !== null && i.monoMs < last) || !Number.isSafeInteger(i.markerNotes) || i.markerNotes < 0) {
        throw new TypeError('a FOMO signal step needs a time that never goes back and a whole count of notes');
      }
      stream(i);
      audits(i);
      const on: Readonly<Record<FomoSignalReason, boolean>> = {
        'marker-silent': silent,
        'rate-low': rateLow,
        'ratio-moved': moved,
        'coverage-low': low,
        'logs-missing': i.logsMissingSince !== null && !(Number.isFinite(i.logsMissingSince) && i.monoMs - i.logsMissingSince < R.logsMissingMs),
        'drops-unmeasured': !R.dropRateMeasured,
      };
      const reasons = (Object.keys(on) as FomoSignalReason[]).filter((r) => on[r]);
      since = reasons.length === 0 ? null : (since ?? i.monoMs);
      return Object.freeze({ open: reasons.length > 0, reasons: Object.freeze(reasons), degraded: coverage !== null && coverage.bps < R.coverageClearBps, since });
    },
  });
}
