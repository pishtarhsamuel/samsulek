// The crowd flow as it is written down (PHASE3_DESIGN s.22.3; step 3i-2): the busiest coins' windows once a minute, kept
// for 30 days, and FOMO's normal rates by whole UTC hour, kept for 8. Numbers, fixed words and the coin's own address:
// no person's address, signature or tag (C112). Each writer reads every field once and refuses before its first statement,
// in repo-safety.ts's order. The windows have no reader (P168); the hours are read once a start. Only app/records.ts may
// import it (architecture rule); its tables are held by A9.
import { amountParam, intCell, intParam, mintParam, msCell, msParam } from './codec.ts';
import { assertRecord, expectChanges, fieldsOf, oneOf, wholeParam } from './repo-util.ts';
import { SCHEMA_V4_COPIES } from './schema-v4.ts';
import { StorageError } from '../core/storage-error.ts';
import type { Reader, Row, SqlParam, Tx } from './sqlite.ts';

const V4 = SCHEMA_V4_COPIES;
const BPS_ONE = 10_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type FlowWhy = (typeof V4.whys)[number];

/** One window of one coin. */
export interface FlowRow {
  readonly mint: string;
  readonly minutes: (typeof V4.minutes)[number];
  readonly why: FlowWhy;
  readonly legs: number;
  readonly buys: number;
  readonly noUserLegs: number;
  readonly solLegs: number;
  readonly distinctBuyers: number;
  readonly distinctSellers: number;
  readonly leftOutLegs: number;
  readonly buyLamports: bigint;
  readonly sellLamports: bigint;
  readonly medianBuy: bigint | null;
  readonly topBuyerBps: number | null;
  readonly sameSlotBps: number | null;
  readonly sameSizeBps: number | null;
  /** On the 1-minute window only. */
  readonly accelerationBps: number | null;
}

/** One minute sample: `coins` had a trade, `rows` are the windows of the busiest of them, three each. */
export interface FlowSample {
  readonly at: number;
  readonly coins: number;
  readonly rows: readonly FlowRow[];
}

export interface HourRow {
  readonly hourUtcMs: number;
  readonly markerPerMin: number | null;
  readonly decodeShareBps: number | null;
  readonly signerRatioBps: number | null;
  readonly feeRatioBps: number | null;
}

export const FLOW_KEEP_MS = 30 * DAY_MS;
export const HOUR_KEEP_MS = 8 * DAY_MS;
/** What readHours gives back: the last 7 days, at most this many hours. */
const LOAD_MS = 7 * DAY_MS;
const LOAD_HOURS = 168;
const MAX_ROWS = 10 * V4.minutes.length;

const ROW_FIELDS = [
  'mint',
  'minutes',
  'why',
  'legs',
  'buys',
  'noUserLegs',
  'solLegs',
  'distinctBuyers',
  'distinctSellers',
  'leftOutLegs',
  'buyLamports',
  'sellLamports',
  'medianBuy',
  'topBuyerBps',
  'sameSlotBps',
  'sameSizeBps',
  'accelerationBps',
] as const satisfies readonly (keyof FlowRow)[];
const SAMPLE_FIELDS = ['at', 'coins', 'rows'] as const satisfies readonly (keyof FlowSample)[];
const HOUR_FIELDS = ['hourUtcMs', 'markerPerMin', 'decodeShareBps', 'signerRatioBps', 'feeRatioBps'] as const satisfies readonly (keyof HourRow)[];

const INSERT_ROW =
  'INSERT INTO flow_minutes (at, mint, minutes, coins, why, legs, buys, no_user_legs, sol_legs, distinct_buyers, distinct_sellers, left_out_legs,' +
  ' buy_lamports, sell_lamports, median_buy, top_buyer_bps, same_slot_bps, same_size_bps, acceleration_bps)' +
  ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const NEWEST = 'SELECT max(at) AS newest FROM flow_minutes';
const PRUNE_ROWS = 'DELETE FROM flow_minutes WHERE at < ? AND at < (SELECT min(at) FROM flow_minutes) + 3600000';
const INSERT_HOUR =
  'INSERT INTO flow_baselines (hour, marker_per_min, decode_bps, signer_ratio_bps, fee_ratio_bps) VALUES (?, ?, ?, ?, ?) ON CONFLICT (hour) DO NOTHING';
const READ_HOURS =
  'SELECT hour, marker_per_min, decode_bps, signer_ratio_bps, fee_ratio_bps FROM flow_baselines WHERE hour >= ? AND hour < ? ORDER BY hour DESC LIMIT ?';
const PRUNE_HOURS = 'DELETE FROM flow_baselines WHERE hour < ?';

const bad = (want: string): StorageError => new StorageError('bad-param', `expected ${want}`);
const wholeOrNull = (v: unknown, min: number, max: number, what: string): bigint | null => (v === null ? null : wholeParam(v, min, max, what));
const legsOf = (v: unknown, what: string): bigint => wholeParam(v, 0, V4.maxLegs, what);
const shareOrNull = (v: unknown, what: string): bigint | null => wholeOrNull(v, 0, BPS_ONE, what);

interface CheckedRow {
  readonly mint: string;
  readonly minutes: bigint;
  /** The columns from `why` on. */
  readonly rest: readonly SqlParam[];
}

function checkedRow(given: unknown): CheckedRow {
  const v = fieldsOf(given, ROW_FIELDS, 'a flow row');
  const mint = mintParam(v.mint as string);
  assertRecord(v, mint, 'flow-row');
  const { minutes } = v;
  if (!V4.minutes.some((m) => m === minutes)) {
    throw bad('a window of 1, 5 or 15 minutes');
  }
  const why = oneOf(v.why, V4.whys, "a window's completeness");
  const legs = legsOf(v.legs, 'a count of legs');
  const part = (n: unknown, what: string): bigint => {
    const c = legsOf(n, what);
    if (c > legs) {
      throw bad(`${what} not above the legs`);
    }
    return c;
  };
  if (v.accelerationBps !== null && minutes !== 1) {
    throw bad('an acceleration on the 1-minute window only');
  }
  return {
    mint,
    minutes: intParam(minutes as number),
    rest: [
      why,
      legs,
      part(v.buys, 'a count of buys'),
      part(v.noUserLegs, 'a count of legs without a user'),
      part(v.solLegs, 'a count of SOL legs'),
      legsOf(v.distinctBuyers, 'a count of buyers'),
      legsOf(v.distinctSellers, 'a count of sellers'),
      legsOf(v.leftOutLegs, 'a count of legs left out'),
      amountParam(v.buyLamports as bigint),
      amountParam(v.sellLamports as bigint),
      v.medianBuy === null ? null : amountParam(v.medianBuy as bigint),
      shareOrNull(v.topBuyerBps, "the top buyer's share in bps"),
      shareOrNull(v.sameSlotBps, 'the same-slot share in bps'),
      shareOrNull(v.sameSizeBps, 'the same-size share in bps'),
      wholeOrNull(v.accelerationBps, 0, Number.MAX_SAFE_INTEGER, 'an acceleration in bps'),
    ],
  };
}

/** The rows of a sample, each checked, and together: every coin with exactly its three windows. */
function checkedRows(given: unknown): readonly CheckedRow[] {
  const count = Array.isArray(given) ? fieldsOf(given, ['length'], 'the flow rows').length : null;
  if (typeof count !== 'number' || count > MAX_ROWS) {
    throw bad(`a list of at most ${MAX_ROWS} flow rows`);
  }
  const each = fieldsOf(given, Array.from({ length: count }, (_v, i) => String(i)), 'the flow rows'); // read once, like fields
  const rows = Object.values(each).map(checkedRow);
  const windows = new Set(rows.map((r) => `${r.mint} ${r.minutes}`));
  const mints = new Set(rows.map((r) => r.mint));
  if (windows.size !== rows.length || rows.length !== mints.size * V4.minutes.length) {
    throw bad('each coin of a sample with its three windows, once each');
  }
  return rows;
}

/** Stores one whole sample, or nothing: false when `at` is not later than the newest stored one. */
export function addFlowSample(tx: Tx, s: FlowSample): boolean {
  const v = fieldsOf(s, SAMPLE_FIELDS, 'a flow sample');
  const at = msParam(v.at as number);
  const coins = wholeParam(v.coins, 0, V4.maxCoins, 'a count of coins');
  const rows = checkedRows(v.rows);
  if (Number(coins) * V4.minutes.length < rows.length) {
    throw bad('a count of coins not below the coins given');
  }
  if (rows.length === 0) {
    return true;
  }
  const last = tx.get(NEWEST);
  if (last !== undefined && last['newest'] !== null && Number(at) <= msCell(last, 'newest')) {
    return false;
  }
  for (const r of rows) {
    expectChanges(tx.run(INSERT_ROW, at, r.mint, r.minutes, coins, ...r.rest), 1, 'a flow row');
  }
  return true;
}

/** Stores one hour's reading: false when that hour is stored already (it stays as it was). */
export function addHour(tx: Tx, h: HourRow): boolean {
  const v = fieldsOf(h, HOUR_FIELDS, "an hour's reading");
  assertRecord(v, null, 'hour-row');
  const hour = msParam(v.hourUtcMs as number);
  if (hour % BigInt(HOUR_MS) !== 0n) {
    throw bad('the start of a whole UTC hour');
  }
  const changes = tx.run(
    INSERT_HOUR,
    hour,
    wholeOrNull(v.markerPerMin, 1, V4.maxMarkerPerMin, 'marker notes a minute'),
    wholeOrNull(v.decodeShareBps, V4.minDecodeBps, BPS_ONE, 'a decoded share in bps'),
    wholeOrNull(v.signerRatioBps, 0, V4.maxRatioBps, 'a signer ratio in bps'),
    wholeOrNull(v.feeRatioBps, 0, V4.maxRatioBps, 'a fee ratio in bps'),
  );
  if (changes === 0) {
    return false;
  }
  expectChanges(changes, 1, 'a baseline hour');
  return true;
}

const intCellOrNull = (r: Row, col: string, min: number, max: number): number | null => (r[col] === null ? null : intCell(r, col, min, max));

function hourOf(r: Row): HourRow {
  const hourUtcMs = msCell(r, 'hour');
  if (hourUtcMs % HOUR_MS !== 0) {
    throw new StorageError('bad-cell', 'column hour does not hold the start of a whole hour');
  }
  return Object.freeze({
    hourUtcMs,
    markerPerMin: intCellOrNull(r, 'marker_per_min', 1, V4.maxMarkerPerMin),
    decodeShareBps: intCellOrNull(r, 'decode_bps', V4.minDecodeBps, BPS_ONE),
    signerRatioBps: intCellOrNull(r, 'signer_ratio_bps', 0, V4.maxRatioBps),
    feeRatioBps: intCellOrNull(r, 'fee_ratio_bps', 0, V4.maxRatioBps),
  });
}

/** The stored hours of the 7 days before `now`, oldest first, the newest 168 at most; a cell that cannot be read gives none. */
export function readHours(r: Reader, now: number): readonly HourRow[] {
  const to = msParam(now);
  const from = intParam(Math.max(0, Number(to) - LOAD_MS));
  return Object.freeze(r.all(READ_HOURS, from, to, intParam(LOAD_HOURS)).map(hourOf).reverse());
}

/** Deletes samples older than 30 days, one hour of them in one pass, and hours older than 8; returns how many rows of each. */
export function pruneFlow(tx: Tx, now: number): { readonly flow: number; readonly hours: number } {
  const at = Number(msParam(now));
  const flow = tx.run(PRUNE_ROWS, intParam(Math.max(0, at - FLOW_KEEP_MS)));
  const hours = tx.run(PRUNE_HOURS, intParam(Math.max(0, at - HOUR_KEEP_MS)));
  return Object.freeze({ flow, hours });
}
