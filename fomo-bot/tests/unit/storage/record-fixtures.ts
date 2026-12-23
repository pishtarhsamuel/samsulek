// Shared by the tests of the two record repositories of migration 4 (docs/PHASE3_DESIGN.md s.22.3; step 3i-2): valid
// records and their random kin, the cells each field must land in, one table of wrong values a field, the texts that must
// never be stored, and a transaction that notes what is asked of it. Every mint, address and signature is synthetic,
// built from bytes at run time; the tags and key-like texts are made up.
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { base58Exact, base58Of, base64UrlOf } from '../../../src/core/encode.ts';
import { AddressError, SecretError } from '../../../src/core/redact.ts';
import { StorageError } from '../../../src/core/storage-error.ts';
import { MAX_TIMESTAMP_MS } from '../../../src/core/time.ts';
import { U64_MAX } from '../../../src/core/units.ts';
import type { FlowRow, FlowSample, HourRow } from '../../../src/storage/repo-flow.ts';
import type { VerdictRecord } from '../../../src/storage/repo-safety.ts';
import { SCHEMA_V4_COPIES as V4 } from '../../../src/storage/schema-v4.ts';
import type { Db, SqlParam, Tx } from '../../../src/storage/sqlite.ts';
import { synthKey } from '../ingest/pool-fixtures.ts';
import { synthSignature } from '../ingest/stream-fixtures.ts';
import { TEST_NOW } from './helpers.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const SAFE = Number.MAX_SAFE_INTEGER;
const I64_MAX = 2n ** 63n - 1n;

// ---------------------------------------------------------------- mints and the texts that are never stored

export const mintOf = (i: number): string => synthKey(i, 90);
/** Another address: a holder, an owner, a creator. */
export const foreign = (i = 0): string => synthKey(i, 91);

/** A canonical mint that spells `word`: a coin's maker chooses these letters. */
export function wordMint(word: string, i = 0): string {
  const text = mintOf(i);
  const mint = text.slice(0, 12) + word + text.slice(12 + word.length);
  assert.ok(base58Exact(mint, 32) !== null && mint.includes(word), 'a canonical mint with the word in it');
  return mint;
}

export type Refusal = 'address' | 'secret' | 'param';
/** What a planted text must meet in any field but the mint's own (s.22.3: the first fault decides). */
export const PLANTS: readonly (readonly [string, string, Refusal])[] = [
  ['an address', foreign(), 'address'],
  ['a signature', synthSignature(7), 'address'],
  ['an API key', 'sk-ant-made-up', 'secret'],
  ['a key-like run', 'Ab1_'.repeat(18), 'secret'], // no 32 base58 characters in a row
  ['a word of the filter', 'my-ApiKey', 'secret'],
  ['a tag', base64UrlOf(Uint8Array.from({ length: 16 }, (_v, i) => i * 13 + 5)), 'param'], // 22 characters
];

/** Runs fn and expects that refusal; no error repeats any of `texts`. */
export function refusal(fn: () => unknown, want: Refusal, texts: readonly string[] = []): void {
  let e: unknown = null;
  try {
    fn();
  } catch (caught) {
    e = caught;
  }
  if (want === 'param') {
    assert.ok(e instanceof StorageError, `expected a StorageError, got ${String(e)}`);
    assert.equal(e.code, 'bad-param', `expected bad-param, got ${e.code}: ${e.detail}`);
  } else {
    const kind = want === 'address' ? AddressError : SecretError;
    assert.ok(e instanceof kind, `expected ${kind.name}, got ${String(e)}`);
  }
  for (const text of texts) {
    assert.ok(![String(e), e.message, String(e.stack), JSON.stringify(e), String(e.cause)].some((s) => s.includes(text)), 'the error repeats nothing it refused');
  }
}

// ---------------------------------------------------------------- the transaction, watched

export interface Watch {
  runs: number;
  reads: number;
}

/** The same transaction, counting its statements. */
export function watched(tx: Tx, w: Watch): Tx {
  return {
    run: (sql: string, ...p: SqlParam[]) => ((w.runs += 1), tx.run(sql, ...p)),
    get: (sql: string, ...p: SqlParam[]) => ((w.reads += 1), tx.get(sql, ...p)),
    all: (sql: string, ...p: SqlParam[]) => ((w.reads += 1), tx.all(sql, ...p)),
    script: (sql: string) => ((w.runs += 1), tx.script(sql)),
  };
}

/**
 * The write is refused, with no write asked of the database; the caller catches it and commits, and still nothing is
 * there. A fault of the first four steps is found before any statement at all (s.22.3).
 */
export function refusedWrite(db: Db, write: (tx: Tx) => unknown, want: Refusal, texts: readonly string[] = []): void {
  const before = rowsOf(db);
  const w: Watch = { runs: 0, reads: 0 };
  db.transaction((tx) => {
    refusal(() => write(watched(tx, w)), want, texts);
  });
  assert.equal(w.runs, 0, 'refused before its first write');
  if (want !== 'param') {
    assert.equal(w.reads, 0, 'refused before its first statement');
  }
  assert.deepEqual(rowsOf(db), before, 'nothing written');
}

const TABLES = ['safety_verdicts', 'flow_minutes', 'flow_baselines'] as const;
export const rowsOf = (db: Db): readonly unknown[] => TABLES.map((t) => db.all(`SELECT * FROM ${t}`));
export function clear(db: Db): void {
  db.transaction((tx) => {
    TABLES.forEach((t) => tx.run(`DELETE FROM ${t}`));
  });
}

// ---------------------------------------------------------------- records of any shape

type Fields = Readonly<Record<string, unknown>>;

/** A copy with one field (`probe.outcome`: an inner one) set to any value at all. */
export function withField<T extends object>(record: T, path: string, value: unknown): T {
  const [head = '', inner] = path.split('.');
  const r = record as Fields;
  return { ...r, [head]: inner === undefined ? value : { ...(r[head] as Fields), [inner]: value } } as T;
}

/** The record with its field gone. */
export function without<T extends object>(record: T, path: string): T {
  const [head = '', inner] = path.split('.');
  const omit = (o: Fields, k: string): Fields => Object.fromEntries(Object.entries(o).filter(([name]) => name !== k));
  const r = record as Fields;
  return (inner === undefined ? omit(r, head) : { ...r, [head]: omit(r[head] as Fields, inner) }) as T;
}

/** The record as getters, inner ones too: each answers its value once, then `later`; `reads` counts them by path. */
export function getters<T extends object>(record: T, reads: Map<string, number>, later: unknown = 'changed', prefix = ''): T {
  const out = {};
  for (const [name, value] of Object.entries(record as Fields)) {
    const path = prefix + name;
    const plain = typeof value !== 'object' || value === null || Array.isArray(value);
    const first = plain ? value : getters(value, reads, later, `${path}.`);
    Object.defineProperty(out, name, {
      enumerable: true,
      get: () => {
        const n = (reads.get(path) ?? 0) + 1;
        reads.set(path, n);
        return n === 1 ? first : later;
      },
    });
  }
  return out as T;
}

// ---------------------------------------------------------------- verdicts

const HOLDERS = Object.freeze({ accounts: 311, owners: 290, top10Bps: 1_834, largestBps: 402, venueHeldBps: 2_511, creatorBps: 77 });
/** Every field its own value, so that two swapped columns show. */
export const PASS: VerdictRecord = Object.freeze({
  at: TEST_NOW,
  mint: mintOf(1),
  venue: 'pumpswap',
  verdict: 'pass',
  reason: null,
  failedCheck: null,
  ruleVersion: 'r1-0123456789abcdef',
  slot: 401_234_567n,
  tokenProgram: 'token-2022',
  liquidity: 85_000_000_123n,
  poolMinTrade: 40_000_001n,
  costMinBps: 214,
  costMaxBps: 391,
  holders: HOLDERS,
  probe: Object.freeze({ outcome: 'pass', attempts: 2, lossBps: -31 }),
});
export const REJECT: VerdictRecord = Object.freeze({
  ...PASS,
  verdict: 'reject',
  reason: 'top10-high',
  failedCheck: 'holders',
  ruleVersion: null,
  slot: null,
  tokenProgram: null,
  liquidity: null,
  poolMinTrade: null,
  costMinBps: null,
  costMaxBps: null,
  holders: null,
  probe: null,
});

const cell = (v: number | null | undefined): bigint | null => (v === null || v === undefined ? null : BigInt(v));
const text = (v: bigint | null): string | null => (v === null ? null : v.toString());

/** The row a verdict must become, but its id. */
export const verdictCells = (r: VerdictRecord): Fields => ({
  at: BigInt(r.at),
  mint: r.mint,
  venue: r.venue,
  verdict: r.verdict,
  reason: r.reason,
  failed_check: r.failedCheck,
  rule_version: r.ruleVersion,
  slot: r.slot,
  token_program: r.tokenProgram,
  liquidity: text(r.liquidity),
  pool_min_trade: text(r.poolMinTrade),
  cost_min_bps: cell(r.costMinBps),
  cost_max_bps: cell(r.costMaxBps),
  holder_accounts: cell(r.holders?.accounts),
  holder_owners: cell(r.holders?.owners),
  top10_bps: cell(r.holders?.top10Bps),
  largest_bps: cell(r.holders?.largestBps),
  venue_held_bps: cell(r.holders?.venueHeldBps),
  creator_bps: cell(r.holders?.creatorBps),
  probe_outcome: r.probe?.outcome ?? null,
  probe_attempts: cell(r.probe?.attempts),
  probe_loss_bps: cell(r.probe?.lossBps),
});

/** The stored verdicts without their ids, in the order of the ids. */
export const storedVerdicts = (db: Db): readonly Fields[] =>
  db.all('SELECT * FROM safety_verdicts ORDER BY id').map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== 'id')));

/** Values a field takes at its edges, and values it never takes. */
export interface Edges {
  readonly ok: readonly unknown[];
  readonly bad: readonly unknown[];
}
const NO_NUMBER = [Number.NaN, Number.POSITIVE_INFINITY, 1.5, '5', 5n, true, {}] as const;
const whole = (min: number, max: number, nullable: boolean): Edges => ({
  ok: [min, max, ...(nullable ? [null] : [])],
  bad: [min - (min === -SAFE ? 2 : 1), max + (max === SAFE ? 2 : 1), ...NO_NUMBER, ...(nullable ? [] : [null])], // MAX_SAFE_INTEGER + 2: the next number that differs
});
const TIME: Edges = whole(0, MAX_TIMESTAMP_MS, false);
const amount = (max: bigint, nullable: boolean): Edges => ({ ok: [0n, max, ...(nullable ? [null] : [])], bad: [-1n, max + 1n, 5, '5', true, {}, ...(nullable ? [] : [null])] });
const word = (list: readonly string[], nullable: boolean): Edges => ({
  ok: [...list, ...(nullable ? [null] : [])],
  bad: ['', 'x', `${list[0] ?? ''} `, `${list[0] ?? ''}\n`, (list[0] ?? '').toUpperCase(), 5, true, [list[0]], ...(nullable ? [] : [null])],
});
const MINT: Edges = {
  ok: [mintOf(2), wordMint('secret'), '1'.repeat(32), base58Of(new Uint8Array(32).fill(255))], // 32 and 44 characters
  bad: ['', '1'.repeat(31), '1'.repeat(33), `${mintOf(2)}11`, mintOf(2).slice(0, 31), `0${mintOf(2).slice(1)}`, ` ${mintOf(2)}`, `${mintOf(2)}\n`, `z${'z'.repeat(43)}`, 5, null, true, [mintOf(2)], new String(mintOf(2))],
};

export const VERDICT_EDGES: Readonly<Record<string, Edges>> = {
  at: TIME,
  mint: MINT,
  venue: word(V4.venues, false),
  verdict: { ok: [], bad: word(V4.verdicts, false).bad },
  reason: { ok: V4.reasons, bad: [...word(V4.reasons, true).bad, 'busy', 'bad-request'] },
  failedCheck: { ok: V4.checks, bad: word(V4.checks, true).bad },
  ruleVersion: { ok: ['r1-ffffffffffffffff'], bad: ['r1-0123456789abcde', 'r1-0123456789abcdef0', 'r1-0123456789ABCDEF', 'r2-0123456789abcdef', 'R1-0123456789abcdef', 'r1-0123456789abcdeg', 'r1-0123456789abcdef\n', '', 'r1-', 5, {}] },
  slot: amount(I64_MAX, true),
  tokenProgram: word(V4.tokenPrograms, true),
  liquidity: amount(U64_MAX, true),
  poolMinTrade: amount(U64_MAX, true),
  costMinBps: whole(0, SAFE, true),
  costMaxBps: whole(0, SAFE, true),
  holders: { ok: [null], bad: [5, 'x', true, [], {}] },
  'holders.accounts': whole(0, 20_000, false),
  'holders.owners': whole(0, 20_000, false),
  'holders.top10Bps': whole(0, 10_000, false),
  'holders.largestBps': whole(0, 10_000, false),
  'holders.venueHeldBps': whole(0, 10_000, false),
  'holders.creatorBps': whole(0, 10_000, true),
  probe: { ok: [null], bad: [5, 'x', true, [], {}] },
  'probe.outcome': word(V4.probeOutcomes, false),
  'probe.attempts': whole(0, 3, false),
  'probe.lossBps': whole(-SAFE, SAFE, true),
};
/** A reject with every figure set: any single field may move to its edges without breaking a rule between two. */
export const FULL_REJECT: VerdictRecord = Object.freeze({ ...PASS, verdict: 'reject', reason: 'cost-rule', failedCheck: 'cost-rule' });

const mintArb = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(base58Of);
const u64Arb = fc.bigInt({ min: 0n, max: U64_MAX });
const orNull = <T>(a: fc.Arbitrary<T>): fc.Arbitrary<T | null> => fc.option(a, { nil: null });
const share = fc.integer({ min: 0, max: 10_000 });
const upTo = (max: number): fc.Arbitrary<number> => fc.integer({ min: 0, max });

/** Any record the text allows. */
export const verdictArb: fc.Arbitrary<VerdictRecord> = fc
  .record({
    at: upTo(MAX_TIMESTAMP_MS),
    mint: mintArb,
    venue: fc.constantFrom(...V4.venues),
    pass: fc.boolean(),
    reason: fc.constantFrom(...V4.reasons),
    failedCheck: orNull(fc.constantFrom(...V4.checks)),
    ruleVersion: orNull(fc.bigInt({ min: 0n, max: U64_MAX }).map((v) => `r1-${v.toString(16).padStart(16, '0')}`)),
    slot: orNull(fc.bigInt({ min: 0n, max: I64_MAX })),
    tokenProgram: orNull(fc.constantFrom(...V4.tokenPrograms)),
    liquidity: orNull(u64Arb),
    poolMinTrade: orNull(u64Arb),
    costMinBps: orNull(fc.maxSafeNat()),
    costMaxBps: orNull(fc.maxSafeNat()),
    holders: orNull(fc.record({ accounts: upTo(20_000), owners: upTo(20_000), top10Bps: share, largestBps: share, venueHeldBps: share, creatorBps: orNull(share) })),
    probe: orNull(fc.record({ outcome: fc.constantFrom(...V4.probeOutcomes), attempts: upTo(3), lossBps: orNull(fc.maxSafeInteger()) })),
  })
  .map(({ pass, ...r }): VerdictRecord =>
    pass
      ? { ...r, verdict: 'pass', reason: null, failedCheck: null, ruleVersion: r.ruleVersion ?? PASS.ruleVersion, poolMinTrade: r.poolMinTrade ?? 1n, probe: { attempts: 1, lossBps: null, ...r.probe, outcome: 'pass' } }
      : { ...r, verdict: 'reject', failedCheck: r.failedCheck ?? (r.reason === 'internal' ? null : 'venue') },
  );

// ---------------------------------------------------------------- flow samples and hours

export const ROW: FlowRow = Object.freeze({
  mint: mintOf(1),
  minutes: 1,
  why: 'gap-free',
  legs: 57,
  buys: 31,
  noUserLegs: 4,
  solLegs: 44,
  distinctBuyers: 23,
  distinctSellers: 19,
  leftOutLegs: 6,
  buyLamports: 9_123_456_789n,
  sellLamports: 7_987_654_321n,
  medianBuy: 150_000_001n,
  topBuyerBps: 1_201,
  sameSlotBps: 802,
  sameSizeBps: 403,
  accelerationBps: 12_004,
});

/** One coin's three windows: the acceleration on the 1-minute row. */
export const windowsOf = (mint: string, over: Partial<FlowRow> = {}): FlowRow[] =>
  V4.minutes.map((minutes): FlowRow => ({ ...ROW, mint, minutes, legs: 50 + minutes, accelerationBps: minutes === 1 ? 12_004 : null, ...over }));

/** A sample of the first `n` coins. */
export const sampleOf = (n: number, over: Partial<FlowSample> = {}): FlowSample => ({ at: TEST_NOW, coins: n + 7, rows: Array.from({ length: n }, (_v, i) => windowsOf(mintOf(i + 1))).flat(), ...over });

export const flowCells = (s: FlowSample, r: FlowRow): Fields => ({
  at: BigInt(s.at),
  mint: r.mint,
  minutes: BigInt(r.minutes),
  coins: BigInt(s.coins),
  why: r.why,
  legs: BigInt(r.legs),
  buys: BigInt(r.buys),
  no_user_legs: BigInt(r.noUserLegs),
  sol_legs: BigInt(r.solLegs),
  distinct_buyers: BigInt(r.distinctBuyers),
  distinct_sellers: BigInt(r.distinctSellers),
  left_out_legs: BigInt(r.leftOutLegs),
  buy_lamports: r.buyLamports.toString(),
  sell_lamports: r.sellLamports.toString(),
  median_buy: text(r.medianBuy),
  top_buyer_bps: cell(r.topBuyerBps),
  same_slot_bps: cell(r.sameSlotBps),
  same_size_bps: cell(r.sameSizeBps),
  acceleration_bps: cell(r.accelerationBps),
});

/** The stored rows and the rows these samples must become, both in the order of the key. */
export const storedFlow = (db: Db): readonly Fields[] => db.all('SELECT * FROM flow_minutes ORDER BY at, mint, minutes').map((r) => ({ ...r }));
export const flowRowsOf = (...samples: readonly FlowSample[]): Fields[] =>
  samples
    .toSorted((a, b) => a.at - b.at)
    .flatMap((s) => s.rows.toSorted((a, b) => (a.mint === b.mint ? a.minutes - b.minutes : a.mint < b.mint ? -1 : 1)).map((r) => flowCells(s, r)));

const legs = whole(0, 20_000, false);
/** Of the 1-minute row of a coin whose other counts are 0 (`legs` aside: they stay below it). */
export const FLOW_EDGES: Readonly<Record<string, Edges>> = {
  mint: { ok: MINT.ok, bad: MINT.bad },
  minutes: { ok: [], bad: [0, 2, 60, -1, ...NO_NUMBER, null] },
  why: word(V4.whys, false),
  legs: { ok: [20_000], bad: legs.bad },
  buys: { ok: [0], bad: legs.bad },
  noUserLegs: { ok: [0], bad: legs.bad },
  solLegs: { ok: [0], bad: legs.bad },
  distinctBuyers: legs,
  distinctSellers: legs,
  leftOutLegs: legs,
  buyLamports: amount(U64_MAX, false),
  sellLamports: amount(U64_MAX, false),
  medianBuy: amount(U64_MAX, true),
  topBuyerBps: whole(0, 10_000, true),
  sameSlotBps: whole(0, 10_000, true),
  sameSizeBps: whole(0, 10_000, true),
  accelerationBps: whole(0, SAFE, true),
};
export const SAMPLE_EDGES: Readonly<Record<string, Edges>> = {
  at: TIME,
  coins: { ok: [1, 2_000], bad: [0, -1, 2_001, ...NO_NUMBER, null] },
  rows: { ok: [], bad: [null, 5, 'x', true, {}, [null], [5], [[]], [{}], new Array(3)] },
};

const rowArb = fc
  .record({
    why: fc.constantFrom(...V4.whys),
    legs: upTo(20_000),
    part: fc.tuple(upTo(20_000), upTo(20_000), upTo(20_000)),
    distinctBuyers: upTo(20_000),
    distinctSellers: upTo(20_000),
    leftOutLegs: upTo(20_000),
    buyLamports: u64Arb,
    sellLamports: u64Arb,
    medianBuy: orNull(u64Arb),
    topBuyerBps: orNull(share),
    sameSlotBps: orNull(share),
    sameSizeBps: orNull(share),
    accelerationBps: orNull(fc.maxSafeNat()),
  })
  .map(({ part, ...r }) => ({ ...r, buys: Math.min(part[0], r.legs), noUserLegs: Math.min(part[1], r.legs), solLegs: Math.min(part[2], r.legs) }));

/** Any sample of 1 to 10 coins the text allows, its rows in any order. */
export const sampleArb: fc.Arbitrary<FlowSample> = fc
  .record({
    at: upTo(MAX_TIMESTAMP_MS),
    others: upTo(1_990),
    rows: fc.uniqueArray(mintArb, { minLength: 1, maxLength: 10 }).chain((mints) =>
      fc
        .tuple(...mints.flatMap((mint) => V4.minutes.map((minutes) => rowArb.map((r): FlowRow => ({ ...r, mint, minutes, accelerationBps: minutes === 1 ? r.accelerationBps : null })))))
        .chain((rows) => fc.shuffledSubarray(rows, { minLength: rows.length })),
    ),
  })
  .map(({ at, others, rows }) => ({ at, coins: rows.length / 3 + others, rows }));

export const HOUR_ROW: HourRow = Object.freeze({ hourUtcMs: TEST_NOW - HOUR, markerPerMin: 146, decodeShareBps: 9_871, signerRatioBps: 10_402, feeRatioBps: 9_203 });
const ratio = whole(0, 1_000_000, true);
export const HOUR_EDGES: Readonly<Record<string, Edges>> = {
  hourUtcMs: { ok: [0, MAX_TIMESTAMP_MS], bad: [...TIME.bad, HOUR / 2, HOUR - 1, HOUR + 1] },
  markerPerMin: whole(1, 1_000_000, true),
  decodeShareBps: whole(9_000, 10_000, true),
  signerRatioBps: ratio,
  feeRatioBps: ratio,
};
export const hourCells = (h: HourRow): Fields => ({
  hour: BigInt(h.hourUtcMs),
  marker_per_min: cell(h.markerPerMin),
  decode_bps: cell(h.decodeShareBps),
  signer_ratio_bps: cell(h.signerRatioBps),
  fee_ratio_bps: cell(h.feeRatioBps),
});
export const storedHours = (db: Db): readonly Fields[] => db.all('SELECT * FROM flow_baselines ORDER BY hour').map((r) => ({ ...r }));
export const hourArb: fc.Arbitrary<HourRow> = fc.record({
  hourUtcMs: upTo(MAX_TIMESTAMP_MS / HOUR).map((n) => n * HOUR),
  markerPerMin: orNull(fc.integer({ min: 1, max: 1_000_000 })),
  decodeShareBps: orNull(fc.integer({ min: 9_000, max: 10_000 })),
  signerRatioBps: orNull(upTo(1_000_000)),
  feeRatioBps: orNull(upTo(1_000_000)),
});

/** Every [field, wrong value] of a table, one by one. */
export const badCases = (edges: Readonly<Record<string, Edges>>): readonly (readonly [string, unknown])[] => Object.entries(edges).flatMap(([path, e]) => e.bad.map((v) => [path, v] as const));
export const okCases = (edges: Readonly<Record<string, Edges>>): readonly (readonly [string, unknown])[] => Object.entries(edges).flatMap(([path, e]) => e.ok.map((v) => [path, v] as const));
