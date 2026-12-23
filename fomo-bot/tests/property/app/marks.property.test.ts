// app/marks.ts as properties (docs/PHASE3_DESIGN.md s.24.22, step 3k-4). The book against a model that keeps every answer it
// ever got and works the facts out anew from the whole list, over random runs of marks, reads without a mark, failures,
// silences, gaps, clock steps, part sales and moves to another pool: the facts are the same, a value is never given for a mark
// over 60 s old, of other tokens or from the future, and from the 60,001st ms after `since` without a new mark there is always
// an answer. Then the agreement: the mark's value and one exit attempt make the SOL the exit step quotes on the same read (this
// one uses the approval world's in-memory database). Written before src/app/marks.ts. Readings:
// - R586: "without a new mark" is: the last mark's own time (seenMono) is over 60 s back too. A mark that arrives late but is
//   old by its slot does not start the minute again.
// - R587: the agreement holds "whenever that is over 125,000"; at or below it the value is 0. Where one side has no quote the
//   other has none either: 'no-quote' and 'curve-complete' here, 'no-quote' there.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { exitStep } from '../../../src/app/exit-step.ts';
import { createMarkBook, markOf, type MarkResult } from '../../../src/app/marks.ts';
import { slot } from '../../../src/core/solana.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits } from '../../../src/core/units.ts';
import type { Overlay, PoolRead } from '../../../src/execution/paper-model.ts';
import { exitCall } from '../../../src/exits/universal.ts';
import { readPosition } from '../../../src/storage/repo-book.ts';
import type { FeeParts } from '../../../src/venues/math.ts';
import { SLOT, boughtPosition, txWorld } from '../../unit/app/tx-world.ts';
import { WSOL } from '../../unit/risk/fixtures.ts';

const T = Date.UTC(2026, 11, 20, 12);
const IDS = [`ps_${'a1'.repeat(16)}`, `ps_${'b2'.repeat(16)}`] as const;

// ---------------------------------------------------------------- the book against a model of the whole list

type Step =
  | { readonly do: 'wait'; readonly mono: number; readonly wall: number }
  | { readonly do: 'mark'; readonly who: number; readonly value: bigint; readonly tokens: bigint; readonly lag: number; readonly sol: bigint; readonly pool: string }
  | { readonly do: 'sol'; readonly who: number; readonly lag: number; readonly sol: bigint; readonly pool: string }
  | { readonly do: 'fail'; readonly who: number }
  | { readonly do: 'gap'; readonly marksToo: boolean }
  | { readonly do: 'forget'; readonly who: number };

const who = fc.integer({ min: 0, max: 1 });
const lag = fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 0, max: 10 }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 200 }) }).map((slots) => slots * 400);
const sol = fc.bigInt({ min: 0n, max: 100n });
const pool = fc.constantFrom('PoolA', 'PoolA', 'PoolA', 'PoolA', 'PoolB');
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 6,
    // both clocks together, mostly; the wall clock alone may step, back or ahead
    arbitrary: fc
      .tuple(fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 0, max: 20_000 }) }, { weight: 1, arbitrary: fc.constantFrom(30_000, 59_999, 60_000, 60_001, 400_000) }), fc.oneof({ weight: 8, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: -90_000, max: 90_000 }) }))
      .map(([ms, jump]) => ({ do: 'wait' as const, mono: ms, wall: ms + jump })),
  },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('mark' as const), who, value: fc.bigInt({ min: 0n, max: 200n }), tokens: fc.constantFrom(5n, 5n, 5n, 4n), lag, sol, pool }) },
  { weight: 4, arbitrary: fc.record({ do: fc.constant('sol' as const), who, lag, sol, pool }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('fail' as const), who }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('gap' as const), marksToo: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('forget' as const), who }) },
);

interface Logged {
  readonly result: MarkResult | 'gap' | 'graced-gap' | 'forgotten';
}
interface Expected {
  readonly value: bigint | null;
  readonly markAt: number | null;
  readonly unmarkedMs: number;
  readonly reserveNow: bigint | null;
  readonly reserveHigh60s: bigint | null;
  readonly lastNone: string | null;
}
const biggest = (xs: readonly bigint[]): bigint | null => xs.reduce<bigint | null>((top, x) => (top === null || x > top ? x : top), null);

/** The facts from everything one position was ever told, worked out anew: nothing is dropped, only not counted. */
function model(log: readonly Logged[], q: { tokens: bigint; now: number; mono: number; since: number }): Expected {
  const alive = log.slice(log.findLastIndex((e) => e.result === 'forgotten') + 1);
  const isResult = (e: Logged): e is { readonly result: MarkResult } => typeof e.result === 'object';
  const results = alive.filter(isResult).map((e) => e.result);
  const lastMark = alive
    .slice(alive.findLastIndex((e) => e.result === 'graced-gap') + 1)
    .filter(isResult)
    .map((e) => e.result)
    .findLast((r) => r.kind === 'mark');
  const last = results.at(-1);
  // the samples since the last gap and the last change of pool
  const sampled = alive
    .slice(alive.findLastIndex((e) => e.result === 'gap' || e.result === 'graced-gap') + 1)
    .filter(isResult)
    .flatMap((e) => (e.result.reserve === null || e.result.mono === null ? [] : [{ ...e.result.reserve, mono: e.result.mono }]));
  const now = sampled.at(-1);
  const run = sampled.slice(sampled.findLastIndex((s) => s.pool !== now?.pool) + 1);
  // the high that showed a drop, sample by sample: kept while the SOL is under 70% of it
  let kept: bigint | null = null;
  run.forEach((s, i) => {
    const seen = run.slice(0, i + 1).filter((x) => x === s || run.slice(run.indexOf(x) + 1, i + 1).every((y) => x.seenMono >= y.mono - 60_000));
    const high = biggest([...seen.map((x) => x.quoteReserve), ...(kept === null ? [] : [kept])]) ?? 0n;
    kept = 10n * s.quoteReserve < 7n * high ? high : null;
  });
  const known = now !== undefined && q.mono - now.seenMono <= 60_000;
  const high = biggest([...run.filter((x) => q.mono - x.seenMono <= 60_000).map((x) => x.quoteReserve), ...(kept === null ? [] : [kept])]);
  const good =
    lastMark !== undefined &&
    lastMark.mark.tokenUnits === q.tokens &&
    lastMark.mark.at <= q.now &&
    q.now - lastMark.mark.at <= 60_000 &&
    q.mono - lastMark.reserve.seenMono <= 60_000;
  return {
    value: good ? lastMark.mark.value : null,
    markAt: good ? lastMark.mark.at : null,
    unmarkedMs: Math.max(0, q.mono - Math.max(q.since, lastMark?.reserve.seenMono ?? q.since)),
    reserveNow: known ? now.quoteReserve : null,
    reserveHigh60s: known ? high : null,
    lastNone: last?.kind === 'none' ? last.code : null,
  };
}

const SETTINGS = Object.freeze({ hardStopBps: 3_500, timeStopMin: 240, timeStopMinGainBps: 0 });

describe('mark book properties (s.24.22)', () => {
  it('the facts are those of a model that keeps every answer; no old, foreign or future value; after 60 s without a mark always an answer', () => {
    let values = 0;
    let silent = 0;
    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 60, size: 'max' }), fc.constantFrom(5n, 5n, 4n), (steps, tokens) => {
        const book = createMarkBook();
        const logs: Logged[][] = [[], []];
        const [begin, start] = [1_000_000, T];
        let mono = begin;
        let now = start;
        let since = begin;
        const told = (i: number, result: MarkResult): void => {
          book.took(IDS[i]!, result);
          logs[i]!.push({ result });
        };
        for (const s of steps) {
          if (s.do === 'wait') {
            mono += s.mono;
            now += s.wall;
          } else if (s.do === 'gap') {
            book.gap(s.marksToo);
            logs.forEach((l) => l.push({ result: s.marksToo ? 'graced-gap' : 'gap' }));
            since = s.marksToo ? mono : since; // the loop's part: the grace counts from the gap's end
          } else if (s.do === 'forget') {
            book.keep(new Set([IDS[1 - s.who]!]));
            logs[s.who]!.push({ result: 'forgotten' });
          } else if (s.do === 'fail') {
            told(s.who, { kind: 'none', code: 'timeout', reserve: null, mono: null });
          } else {
            const reserve = { pool: s.pool, quoteReserve: s.sol, seenMono: mono - s.lag };
            told(
              s.who,
              s.do === 'mark'
                ? { kind: 'mark', mark: { value: lamports(s.value), tokenUnits: tokenUnits(s.tokens), at: now - s.lag }, reserve, mono }
                : { kind: 'none', code: 'no-quote', reserve, mono },
            );
          }
          IDS.forEach((id, i) => {
            const got = book.facts(id, { tokenUnits: tokens, now, mono, since });
            const log = logs[i]!;
            assert.deepEqual({ ...got }, model(log, { tokens, now, mono, since }), `after ${s.do}`);
            const marks = log.flatMap((e) => (typeof e.result === 'object' && e.result.kind === 'mark' ? [e.result] : []));
            if (got.value !== null) {
              values += 1;
              assert.ok(
                marks.some((r) => r.mark.value === got.value && r.mark.at === got.markAt && r.mark.tokenUnits === tokens && r.mark.at <= now && now - r.mark.at <= 60_000 && mono - r.reserve.seenMono <= 60_000),
                'a value only from a mark that counts',
              );
            }
            if (mono - since > 60_000 && marks.every((r) => mono - r.reserve.seenMono > 60_000)) {
              silent += 1;
              const answer = exitCall({ status: 'open', costBasis: 1n, openedAt: now, now, watchedMs: 0, owner: null, value: got.value, unmarkedMs: got.unmarkedMs, reserveNow: got.reserveNow, reserveHigh60s: got.reserveHigh60s }, SETTINGS);
              assert.ok(answer !== null, 'over 60 s without a mark is always an answer (R586)');
            }
          });
        }
      }),
      { numRuns: 400 },
    );
    assert.ok(values > 1_000 && silent > 1_000, `the runs met both: ${values} values, ${silent} silences`);
  });
});

// ---------------------------------------------------------------- the agreement with the exit step

const FEES: readonly FeeParts[] = [
  { lpBps: bps(20), protocolBps: bps(5), creatorBps: bps(75) },
  { lpBps: bps(25), protocolBps: bps(5), creatorBps: bps(95) },
  { lpBps: bps(2), protocolBps: bps(93), creatorBps: bps(30) },
];
const CURVE_FEES: readonly FeeParts[] = [{ lpBps: bps(0), protocolBps: bps(95), creatorBps: bps(30) }];
const readArb: fc.Arbitrary<PoolRead> = fc
  .record({
    curve: fc.boolean(),
    done: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
    quote: fc.bigInt({ min: 1_000_000n, max: 200_000_000_000n }),
    payable: fc.oneof({ weight: 4, arbitrary: fc.constant(100n) }, { weight: 1, arbitrary: fc.bigInt({ min: 0n, max: 100n }) }), // percent
    tokens: fc.bigInt({ min: 1_000_000n, max: 10n ** 12n }),
    age: fc.bigInt({ min: 0n, max: 10n }),
    near: fc.integer({ min: 1, max: 3 }),
  })
  .map(({ curve, done, quote, payable, tokens, age, near }) => ({
    venue: curve ? 'pump-curve' : 'pumpswap',
    pool: 'PoolA',
    mint: 'MintA',
    contextSlot: slot(SLOT - age),
    quoteReserve: lamports((quote * payable) / 100n),
    effectiveQuote: curve ? null : lamports(quote),
    tokenReserve: tokenUnits(tokens),
    fees: curve ? { near: CURVE_FEES, all: CURVE_FEES } : { near: FEES.slice(0, near), all: FEES },
    feeConfigSlot: slot(SLOT - age),
    curve: curve ? { virtualQuote: lamports(quote), virtualToken: tokenUnits(tokens), realToken: tokenUnits(tokens / 2n), complete: done } : null,
  }));
const small = fc.bigInt({ min: 0n, max: 500_000n });
const overlayArb: fc.Arbitrary<Overlay> = fc.record({ quoteAdded: small, quoteRemoved: small, tokensRemoved: small, tokensAdded: small });

describe('the mark and the exit step agree (s.24.22)', () => {
  it('the mark\'s value and one exit attempt are the SOL the exit step quotes, on the same read, holding and own trades (P: the fee twice; the overlay left out)', async () => {
    const met = { quoted: 0, worthless: 0, noQuote: 0 };
    await fc.assert(
      fc.asyncProperty(readArb, fc.bigInt({ min: 1n, max: 5_000_000n }), overlayArb, async (read, units, overlay) => {
        const w = txWorld();
        try {
          const id = IDS[0];
          boughtPosition(w.db, id, 'MintA', units, 'PoolA', read.venue);
          const overlays = { overlayOf: () => overlay };
          const mark = markOf(
            { slots: w.deps.slots, clock: w.deps.clock, mono: { nowMs: () => 1_000_000 }, position: (p) => w.db.transaction((tx) => readPosition(tx, p)), overlays },
            { positionId: id, target: { venue: read.venue, pool: 'PoolA', mint: 'MintA' }, sells: true },
            { read, judged: true },
          );
          const out = await exitStep(
            {
              engine: w.deps,
              pools: { readWhy: () => Promise.resolve({ read, judged: true }) },
              fees: { p75: () => microLamportsPerCu(150_000n) },
              overlays,
              ids: { orderId: () => `or_${'1'.padStart(32, '0')}` },
            },
            { positionId: id, fractionBps: 10_000, urgency: 'normal', reasons: ['time-stop'], inputs: {}, inputsAsOf: null, origin: { kind: 'automatic', sellSimPassed: true } },
            { id: 'PoolA', venue: read.venue, quoteMint: WSOL },
          );
          if (mark.kind === 'none') {
            assert.ok(mark.code === 'no-quote' || mark.code === 'curve-complete', mark.code);
            assert.equal(mark.code === 'curve-complete', read.curve?.complete === true);
            assert.deepEqual(out, { kind: 'not-run', code: 'no-quote' }, 'R587');
            met.noQuote += 1;
            return;
          }
          assert.ok(out.kind === 'sent', JSON.stringify(out, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}` : v)));
          const { quotedOut } = out.request.market;
          assert.equal(mark.mark.tokenUnits, units);
          if (quotedOut > 125_000n) {
            assert.equal(mark.mark.value + 125_000n, quotedOut);
            met.quoted += 1;
          } else {
            assert.equal(mark.mark.value, 0n);
            met.worthless += 1;
          }
        } finally {
          w.db.close();
        }
      }),
      { numRuns: 120 },
    );
    assert.ok(met.quoted > 20 && met.worthless > 0 && met.noQuote > 0, `the runs met all three: ${JSON.stringify(met)}`);
  });
});
