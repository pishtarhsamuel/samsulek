// app/records.ts, the writer of step 3i-3 (PHASE3_DESIGN s.22.4, s.22.11; P160, P161, P166, P168, C112): what a verdict's
// record takes from the verdict, which coins a minute sample keeps, and the three writes with the read. What goes wrong
// (the pause, the faults, the alert) is records-pause.test.ts; the properties are tests/property/app/records.property.test.ts.
// Written from the text before the code exists (D14).
//
// Planted bugs, named in the titles with "P:"; each was put in a throwaway copy of the code and seen caught.
// Readings of the text:
// - R460 a verdict already stored gives true in a pause too, and touches neither the clock nor a count: it is stored.
// - R461 a reject's failed check is the first check that is not a pass, an 'error' as well as a 'reject'.
// - R462 `hours` with nothing new opens no transaction and counts nothing (the signal step asks every 10 seconds).
// - R463 an hour the file has already (addHour says false) goes into the set too, and counts as none written.
// - R464 `samples` counts the samples that left rows; a sample refused as not later is none, and leaves flowRows alone.
//   What it counts for a minute with no coin the text does not say, so no test asks.
// - R465 `pruned` is the rows deleted from all three tables.
// - R466 readHours after close gives [], and reads nothing.
// Changed for review R5 part 1 (s.22.14), before its code. P173: a coin with a sum over 2^64 - 1 is left out of the sample and
// counted; P174: a cost over 2^53 - 1 is written as that.
// - R502 a sample in which every coin was left out was "written" when its transaction ended well: `impossible` counts it.
// - R503 a coin with no trade in 5 minutes and an impossible 15-minute sum is counted (settled in s.22.14 after the first version).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RECORD_RULES, busiest, verdictRecordOf } from '../../../src/app/records.ts';
import { U64_MAX } from '../../../src/core/units.ts';
import { createFlowBook, minuteRecordOf, type FlowMinuteRecord } from '../../../src/fomo/flow.ts';
import { VERDICT_KEEP_MS, addVerdict } from '../../../src/storage/repo-safety.ts';
import { FLOW_KEEP_MS, HOUR_KEEP_MS, addFlowSample, addHour } from '../../../src/storage/repo-flow.ts';
import { context, leg, mintOf } from '../fomo/flow-window-fixtures.ts';
import { PASS_SUMMARY, TAG, VERSION, mintOf as vetMint, passChecks, rejectOf, verdictOf } from '../safety/vet-fixtures.ts';
import { checkResult } from '../../../src/safety/policy.ts';
import { count } from '../storage/helpers.ts';
import { HOUR, PAUSE, everyCell, hourOf, minuteOf, recordsWorld, type RecordsWorld } from './records-world.ts';
import { T } from './world.ts';

const rowsIn = (w: RecordsWorld): readonly number[] => ['safety_verdicts', 'flow_minutes', 'flow_baselines'].map((t) => Number(count(w.db, t)));
const mintsOf = (rows: readonly { readonly mint: string }[]): readonly string[] => [...new Set(rows.map((r) => r.mint))];

describe('RECORD_RULES', () => {
  it('the four numbers of s.22.4, frozen', () => {
    assert.deepEqual({ ...RECORD_RULES }, { topCoins: 10, slowMs: 250, pauseMs: 300_000, alertEveryMs: 3_600_000 });
    assert.ok(Object.isFrozen(RECORD_RULES));
  });
});

describe('verdictRecordOf: what is written of a verdict', () => {
  const PASS = {
    at: 42,
    mint: vetMint(0),
    venue: 'pumpswap',
    verdict: 'pass',
    reason: null,
    failedCheck: null,
    ruleVersion: VERSION,
    slot: 1_000n,
    tokenProgram: 'token-2022',
    liquidity: 84_800_000_000n,
    poolMinTrade: 13_604_020n,
    costMinBps: 500,
    costMaxBps: 351,
    holders: { accounts: 22, owners: 21, top10Bps: 1_490, largestBps: 149, venueHeldBps: 7_000, creatorBps: 20 },
    probe: { outcome: 'pass', attempts: 1, lossBps: 12 },
  };

  it("each field of a pass, and no other (P: the costs swapped; excludedBps for the largest holder's; checkedAt for the time)", () => {
    assert.deepEqual(verdictRecordOf(verdictOf(), 42), PASS);
  });

  it('a reject: its reason, the first check that is not a pass, and nulls where the vet ended (P: the last failing check; only a reject counts, not an error)', () => {
    const none = { ruleVersion: VERSION, slot: 1_000n, tokenProgram: 'token-2022', liquidity: 84_800_000_000n, poolMinTrade: null, costMinBps: null, costMaxBps: null, holders: null, probe: null };
    const base = { at: 42, mint: vetMint(3), venue: 'pumpswap', verdict: 'reject' };
    assert.deepEqual(verdictRecordOf(rejectOf('too-young', {}, 3), 42), { ...base, ...none, reason: 'too-young', failedCheck: 'age' });
    assert.deepEqual(verdictRecordOf(rejectOf('read-failed', {}, 3), 42), { ...base, ...none, reason: 'read-failed', failedCheck: 'venue' });
    const two = Object.freeze([checkResult('deploy', 'pass', null, {}), checkResult('venue', 'error', 'read-failed', {}), checkResult('age', 'reject', 'too-young', {})]);
    assert.equal(verdictRecordOf(rejectOf('read-failed', { checks: two }), 42).failedCheck, 'venue');
  });

  it("a reject of 'internal' with no checks: no failed check; an empty rule version: null (P: '' kept, which the schema refuses)", () => {
    const r = verdictRecordOf(rejectOf('internal', { checks: Object.freeze([]), ruleVersion: '', slot: null, tokenProgram: null, liquidityLamports: null }), 42);
    assert.deepEqual([r.reason, r.failedCheck, r.ruleVersion, r.slot, r.tokenProgram, r.liquidity, r.probe], ['internal', null, null, null, null, null, null]);
  });

  it("the probe only when a check named 'sell-probe' is in the list, whatever its result (P: the summary's 'inconclusive' written for a vet that ended before the probe)", () => {
    const before = passChecks().filter((c) => c.name !== 'sell-probe');
    assert.equal(verdictRecordOf(verdictOf({ checks: before }), 42).probe, null);
    const failed = verdictOf({
      verdict: 'reject',
      reason: 'probe-honeypot',
      checks: [...before, checkResult('sell-probe', 'reject', 'probe-honeypot', {})],
      probe: { ...PASS_SUMMARY, outcome: 'honeypot', attempts: 3, lossBps: null },
    });
    assert.deepEqual(verdictRecordOf(failed, 42).probe, { outcome: 'honeypot', attempts: 3, lossBps: null });
  });

  it("holders without a readable creator: null there, the rest as it is", () => {
    const h = verdictOf().holders;
    assert.deepEqual(verdictRecordOf(verdictOf({ holders: { ...h, creatorBps: null } }), 42).holders, { ...PASS.holders, creatorBps: null });
  });

  it('a cost over 2^53 - 1 is written as 2^53 - 1, each of the two on its own; that number and all under it as they are; the verdict is not touched, and the row is stored (P174; P: the larger one refused, which latches; one of the two; null as a number)', () => {
    const MOST = Number.MAX_SAFE_INTEGER;
    for (const [given, want] of [[0, 0], [351, 351], [MOST - 1, MOST - 1], [MOST, MOST], [MOST + 1, MOST], [1e20, MOST], [Number.MAX_VALUE, MOST], [null, null]] as const) {
      for (const [atMin, atMax] of [[given, 351], [500, given], [given, given]] as const) {
        const v = verdictOf({ estCostBps: Object.freeze({ atMin, atMax }) });
        const r = verdictRecordOf(v, 42);
        assert.deepEqual([r.costMinBps, r.costMaxBps], [atMin === given ? want : atMin, atMax === given ? want : atMax], `${String(atMin)}, ${String(atMax)}`);
        assert.deepEqual(v.estCostBps, { atMin, atMax }, 'the verdict keeps the exact number');
      }
    }
    const w = recordsWorld();
    assert.equal(w.r.verdict(rejectOf('too-young', { estCostBps: Object.freeze({ atMin: null, atMax: 1e20 }) })), true);
    assert.equal(w.r.verdict(rejectOf('too-young', { estCostBps: Object.freeze({ atMin: MOST + 1, atMax: MOST }) }, 1)), true);
    assert.deepEqual(w.rows('SELECT cost_min_bps, cost_max_bps FROM safety_verdicts ORDER BY id'), [
      { cost_min_bps: null, cost_max_bps: BigInt(MOST) },
      { cost_min_bps: BigInt(MOST), cost_max_bps: BigInt(MOST) },
    ]);
    assert.deepEqual([w.told, w.tx.latch.blocked(), w.r.counts().failed], [[], [], 0]);
  });

  it('each field of the verdict is read once, and the pool, the creator, the extension types and the account size are not read at all (P: a second read)', () => {
    const read: string[] = [];
    const v = new Proxy(verdictOf(), {
      get: (t, k) => {
        read.push(String(k));
        return Reflect.get(t, k) as unknown;
      },
    });
    assert.deepEqual(verdictRecordOf(v, 42), PASS);
    assert.deepEqual(read.filter((k, i) => read.indexOf(k) !== i), [], 'none twice');
    assert.deepEqual(read.filter((k) => ['pool', 'creatorKey', 'extensionTypes', 'tokenAccountBytes'].includes(k)), []);
  });
});

describe('busiest: the ten of a minute (P160)', () => {
  it('most buyers in 5 minutes first; ties by the legs of that window; then the mint text in code unit order, whatever the order given (P: legs first; the 1-minute window; the last mint first)', () => {
    const [a, b] = [mintOf(1), mintOf(2)].sort();
    assert.ok(a !== undefined && b !== undefined);
    const coins = [minuteOf(b, 5, 9), minuteOf(a, 5, 9), minuteOf(3, 5, 10), minuteOf(4, 6, 6), minuteOf(5, 4, 900, { one: { distinctBuyers: 99 }, fifteen: { distinctBuyers: 99 } })];
    const want = [mintOf(4), mintOf(3), a, b, mintOf(5)];
    for (const given of [coins, [...coins].reverse()]) {
      const got = busiest(given);
      assert.equal(got.coins, 5);
      assert.deepEqual(mintsOf(got.rows), want);
    }
  });

  it('the order of texts is by code unit, not by a language (P: localeCompare)', () => {
    // capitals stand before small letters by code unit; every locale puts a before B
    const text = (c: string): FlowMinuteRecord['mint'] => c.repeat(4) as FlowMinuteRecord['mint'];
    assert.deepEqual(mintsOf(busiest([minuteOf(text('a')), minuteOf(text('B'))]).rows), ['BBBB', 'aaaa']);
  });

  it('eleven coins: `coins` counts all of them, the rows are of ten (P: the count of the chosen)', () => {
    const got = busiest(Array.from({ length: 11 }, (_v, i) => minuteOf(i, 20 - i)));
    assert.deepEqual([got.coins, got.rows.length], [11, 30]);
    assert.ok(!mintsOf(got.rows).includes(mintOf(10)));
  });

  it('a coin with no leg in 5 minutes is left out and not counted, although it has some in 15 (P: any window)', () => {
    const quiet = minuteOf(1, 0, 0, { fifteen: { legs: 40, distinctBuyers: 12 } });
    const got = busiest([quiet, minuteOf(2, 0, 1)]);
    assert.deepEqual([got.coins, mintsOf(got.rows)], [1, [mintOf(2)]], 'a coin with sells alone has a leg and no buyer');
    assert.deepEqual(busiest([quiet]), { coins: 0, rows: [], impossible: 0 });
    assert.deepEqual(busiest([]), { coins: 0, rows: [], impossible: 0 });
  });

  it('three rows a coin, each window its own numbers, the acceleration on the 1-minute row alone (P: on all three; sells for buys; the coverage taken)', () => {
    const row = (m: number, over: object): object => ({
      mint: mintOf(1),
      minutes: m,
      why: 'audited',
      legs: 100 * m + 50,
      buys: 100 * m + 1,
      noUserLegs: 2,
      distinctBuyers: 100 * m + 4,
      distinctSellers: 100 * m + 5,
      leftOutLegs: 100 * m + 6,
      solLegs: 100 * m + 7,
      buyLamports: BigInt(100 * m + 8),
      sellLamports: BigInt(100 * m + 9),
      medianBuy: BigInt(100 * m + 10),
      topBuyerBps: 100 * m + 11,
      sameSlotBps: 100 * m + 12,
      sameSizeBps: 100 * m + 13,
      accelerationBps: null,
      ...over,
    });
    assert.deepEqual(busiest([minuteOf(1, 3, 9)]).rows, [row(1, { accelerationBps: 12_345 }), row(5, { legs: 9, buys: 1, noUserLegs: 0, solLegs: 0, distinctBuyers: 3 }), row(15, {})]);
    const nulls = { medianBuyLamports: null, topBuyerShareBps: null, sameSlotBuyShareBps: null, identicalSizeShareBps: null };
    const bare = busiest([minuteOf(1, 3, 9, { one: nulls, accelerationBps: null })]).rows[0];
    assert.deepEqual([bare?.medianBuy, bare?.topBuyerBps, bare?.sameSlotBps, bare?.sameSizeBps, bare?.accelerationBps], [null, null, null, null, null]);
  });
});

describe('busiest: a sum that cannot be (P173)', () => {
  const OVER = U64_MAX + 1n;
  const FIELDS = ['buyLamports', 'sellLamports', 'medianBuyLamports'] as const;
  const WINDOWS = ['one', 'five', 'fifteen'] as const;
  /** Coin i, `lamports` in one field of one window, all else ordinary. */
  const with_ = (i: number, window: (typeof WINDOWS)[number], field: (typeof FIELDS)[number], lamports: bigint, buyers = 3): FlowMinuteRecord => minuteOf(i, buyers, 9, { [window]: { [field]: lamports } });

  it('each field of each window: 2^64 - 1 is kept and written as it is, 2^64 leaves the coin out, all three rows, and it is counted (P: >= for >; one field or one window not looked at; the one window left out alone)', () => {
    for (const window of WINDOWS) {
      for (const field of FIELDS) {
        const what = `${field} of ${window}`;
        const most = busiest([with_(1, window, field, U64_MAX)]);
        assert.deepEqual([most.coins, most.rows.length, most.impossible], [1, 3, 0], what);
        const row = most.rows[WINDOWS.indexOf(window)];
        assert.equal(field === 'medianBuyLamports' ? row?.medianBuy : row?.[field], U64_MAX, what);
        assert.deepEqual(busiest([with_(1, window, field, OVER)]), { coins: 0, rows: [], impossible: 1 }, `${what}, as all there is`);
      }
    }
  });

  it('beside others it takes no place of the ten and is in no count of theirs, however many buyers it has (P: left out after the ten were chosen; counted in `coins`)', () => {
    const ten = Array.from({ length: 10 }, (_v, i) => minuteOf(i, 20 - i));
    const alone = busiest(ten);
    assert.deepEqual([alone.coins, alone.rows.length, alone.impossible], [10, 30, 0]);
    for (const window of WINDOWS) {
      for (const field of FIELDS) {
        const bad = with_(50, window, field, OVER, 99);
        for (const coins of [[bad, ...ten], [...ten, bad]]) {
          assert.deepEqual(busiest(coins), { ...alone, impossible: 1 }, `${field} of ${window}`);
        }
      }
    }
    const three = [with_(50, 'one', 'buyLamports', OVER, 99), with_(51, 'fifteen', 'sellLamports', 2n ** 70n), with_(52, 'five', 'medianBuyLamports', OVER, 0)];
    assert.deepEqual(busiest([...three, ...ten]), { ...alone, impossible: 3 });
  });

  it('one coin with several such sums is one; a coin without a median is no such coin (P: counted by window; null refused)', () => {
    const all = Object.fromEntries(FIELDS.map((f) => [f, OVER]));
    assert.equal(busiest([minuteOf(1, 3, 9, { one: all, five: all, fifteen: all })]).impossible, 1);
    const none = { medianBuyLamports: null };
    const got = busiest([minuteOf(1, 3, 9, { one: none, five: none, fifteen: none })]);
    assert.deepEqual([got.coins, got.rows.length, got.impossible], [1, 3, 0]);
  });

  it('a coin with no leg in 5 minutes and such a sum in 15 is counted, though it would have had no row (R503)', () => {
    const quiet = minuteOf(1, 0, 0, { fifteen: { buyLamports: OVER } });
    assert.deepEqual(busiest([quiet, minuteOf(2, 0, 1)]), { ...busiest([minuteOf(2, 0, 1)]), impossible: 1 });
  });

  it("the real flow book gives such a sum from two trades at 2^64 - 1 each, which a server may invent: the coin is left out", () => {
    const book = createFlowBook();
    const at = 1_000_000;
    for (const [mint, lamports] of [[0, U64_MAX], [0, U64_MAX], [1, U64_MAX], [2, 5n]] as const) {
      book.add(leg({ mint, at, user: mint, lamports }));
    }
    const coins = book.mints().map((m) => minuteRecordOf(book.snapshot(m, at + 20_000, context()) ?? assert.fail('a snapshot')));
    assert.equal(coins.length, 3);
    const got = busiest(coins);
    assert.deepEqual([got.coins, got.impossible, [...mintsOf(got.rows)].sort()], [2, 1, [mintOf(1), mintOf(2)].sort()]);
  });
});

describe('verdict(v)', () => {
  it('a pass and a reject: true, one transaction and one row each, at the clock\'s time (P: the time of the vet)', () => {
    const w = recordsWorld();
    assert.equal(w.r.verdict(verdictOf()), true);
    w.pass(1_000);
    assert.equal(w.r.verdict(rejectOf('too-young', {}, 1)), true);
    assert.deepEqual(w.rows('SELECT at, mint, verdict, reason, failed_check FROM safety_verdicts ORDER BY id'), [
      { at: BigInt(T), mint: vetMint(0), verdict: 'pass', reason: null, failed_check: null },
      { at: BigInt(T + 1_000), mint: vetMint(1), verdict: 'reject', reason: 'too-young', failed_check: 'age' },
    ]);
    assert.equal(w.begun(), 2);
    assert.deepEqual(w.asked, [T, T + 1_000], 'the guard is asked about the very time that is written');
    assert.equal(w.r.counts().verdicts, 2);
  });

  it('the same object twice is one row; the same coin in a second object is a second row (P: remembered by the mint; not remembered)', () => {
    const w = recordsWorld();
    const v = verdictOf();
    assert.deepEqual([w.r.verdict(v), w.r.verdict(v), w.r.verdict({ ...v }), w.r.verdict(v)], [true, true, true, true]);
    assert.deepEqual([rowsIn(w)[0], w.begun(), w.r.counts().verdicts], [2, 2, 2]);
  });

  it('a busy answer: false, and nothing is asked, written or counted (P: a busy answer stored)', () => {
    const w = recordsWorld();
    const before = w.r.counts();
    for (const busy of ['queue-full', 'voided'] as const) {
      assert.equal(w.r.verdict(rejectOf('too-young', { reason: 'busy', busy })), false);
      assert.equal(w.r.verdict(verdictOf({ busy })), false, 'busy alone decides');
    }
    assert.deepEqual([w.begun(), w.asked, w.r.counts()], [0, [], before]);
  });

  it('true only after the commit: a fault at the insert or at the COMMIT is false and leaves no row, and the object is not remembered (P: true before the commit; remembered before it)', () => {
    for (const at of [1, 'commit'] as const) {
      const w = recordsWorld({ fail: { at, code: 'constraint' } });
      const v = verdictOf();
      assert.equal(w.r.verdict(v), false);
      assert.deepEqual([rowsIn(w)[0], w.r.counts().verdicts, w.r.counts().failed], [0, 0, 1]);
      w.k.fail = null;
      w.pass(PAUSE);
      assert.equal(w.r.verdict(v), true, 'tried again: a pass from the cache is the same object');
      assert.equal(rowsIn(w)[0], 1);
    }
  });

  it('false in a pause, with a clock that is not trusted, and after close; a pass refused in a pause is stored after it (P: a refused one remembered as stored)', () => {
    const w = recordsWorld({ flushMs: 251 });
    const [first, v] = [verdictOf(), verdictOf({}, 1)];
    assert.equal(w.r.verdict(first), true);
    w.k.flushMs = 0;
    assert.equal(w.r.verdict(v), false, 'in the pause');
    assert.equal(w.r.verdict(first), true, 'R460');
    assert.equal(w.r.counts().paused, 1);
    w.pass(PAUSE);
    w.k.trusted = false;
    assert.equal(w.r.verdict(v), false, 'not trusted');
    assert.equal(w.r.counts().noClock, 1);
    w.k.trusted = true;
    assert.equal(w.r.verdict(v), true);
    w.r.close();
    const counts = w.r.counts();
    assert.equal(w.r.verdict(verdictOf({}, 2)), false, 'closed');
    assert.deepEqual([rowsIn(w)[0], w.r.counts()], [2, counts], 'silently');
  });

  it("its creator's tag and its pool are in no cell of the file (C19, C112)", () => {
    const w = recordsWorld();
    const v = verdictOf();
    assert.equal(w.r.verdict(v), true);
    const text = everyCell(w.db);
    assert.ok(text.includes(v.mint), 'the scan sees the row');
    assert.ok(!text.includes(TAG) && !text.includes(v.pool));
  });
});

describe('sample(coins)', () => {
  /** One old row in each of the three tables, each past what is kept. */
  const old = (w: RecordsWorld): void => {
    w.db.transaction((tx) => {
      addVerdict(tx, verdictRecordOf(rejectOf(), T - VERDICT_KEEP_MS - 1));
      addFlowSample(tx, { at: T - FLOW_KEEP_MS - 1, coins: 1, rows: busiest([minuteOf(7)]).rows });
      addHour(tx, hourOf(T - HOUR_KEEP_MS, 1));
    });
  };

  it('one transaction: the rows at one time with the count of all coins, and the pruning of the three tables (P: three transactions; no pruning of the verdicts)', () => {
    const w = recordsWorld();
    old(w);
    assert.deepEqual(rowsIn(w), [1, 3, 1]);
    w.r.sample(Array.from({ length: 12 }, (_v, i) => minuteOf(i, 1 + i)));
    assert.equal(w.begun(), 1);
    assert.deepEqual(rowsIn(w), [0, 30, 0]);
    assert.deepEqual(w.rows('SELECT DISTINCT at, coins FROM flow_minutes'), [{ at: BigInt(T), coins: 12n }]);
    assert.deepEqual(w.rows('SELECT DISTINCT minutes FROM flow_minutes WHERE acceleration_bps IS NOT NULL'), [{ minutes: 1n }]);
    const { samples, flowRows, pruned, notLater, failed } = w.r.counts();
    assert.deepEqual({ samples, flowRows, pruned, notLater, failed }, { samples: 1, flowRows: 30, pruned: 5, notLater: 0, failed: 0 });
  });

  it('no coin left: no row, and the pruning still runs (P: an early return)', () => {
    for (const coins of [[], [minuteOf(1, 0, 0)]]) {
      const w = recordsWorld();
      old(w);
      w.r.sample(coins);
      assert.deepEqual([rowsIn(w), w.begun()], [[0, 0, 0], 1]);
      assert.deepEqual([w.r.counts().pruned, w.r.counts().flowRows, w.r.counts().notLater], [5, 0, 0]);
    }
  });

  it('an invented sum (P173): the other coins are stored with their count, the pruning runs, `impossible` counts it; no fault, no pause, no alert, and the next minute is written (P: handed to the repository, which refuses the whole sample and latches)', () => {
    const bad = (i: number): FlowMinuteRecord => minuteOf(i, 99, 9, { fifteen: { buyLamports: U64_MAX + 1n } });
    const w = recordsWorld();
    old(w);
    w.r.sample([bad(60), minuteOf(1), bad(61), minuteOf(2)]);
    assert.deepEqual(w.rows('SELECT DISTINCT mint, coins FROM flow_minutes ORDER BY mint'), [mintOf(1), mintOf(2)].sort().map((mint) => ({ mint, coins: 2n })));
    assert.deepEqual(rowsIn(w), [0, 6, 0]);
    const quiet = { verdicts: 0, hours: 0, noClock: 0, paused: 0, notLater: 0, failed: 0, slow: 0, longestMs: 0 };
    assert.deepEqual(w.r.counts(), { ...quiet, samples: 1, flowRows: 6, pruned: 5, impossible: 2 });
    w.pass(60_000);
    w.r.sample([minuteOf(1), bad(60)]);
    assert.deepEqual(w.r.counts(), { ...quiet, samples: 2, flowRows: 9, pruned: 5, impossible: 3 }, 'the next minute, not after a pause');
    assert.deepEqual([w.told, w.tx.alerts.seen, w.tx.latch.blocked()], [[], [], []]);
  });

  it('nothing but invented sums: no row, the pruning all the same, counted, no fault and no pause (R502; P: an early return; counted only when rows were stored)', () => {
    const w = recordsWorld();
    old(w);
    w.r.sample([minuteOf(60, 3, 9, { five: { sellLamports: U64_MAX + 1n } })]);
    const { pruned, impossible, flowRows, notLater, failed, paused } = w.r.counts();
    assert.deepEqual([rowsIn(w), w.begun(), { pruned, impossible, flowRows, notLater, failed, paused }], [[0, 0, 0], 1, { pruned: 5, impossible: 1, flowRows: 0, notLater: 0, failed: 0, paused: 0 }]);
    assert.deepEqual([w.told, w.tx.alerts.seen, w.tx.latch.blocked()], [[], [], []]);
    assert.equal(w.r.verdict(verdictOf()), true, 'no pause');
  });

  it('`impossible` counts only for a sample that was written: not at a clock that is not later, in a pause, without a trusted clock, after a fault or after close (P: counted before the write)', () => {
    const coins = [minuteOf(1), minuteOf(60, 3, 9, { one: { medianBuyLamports: U64_MAX + 1n } })];
    const w = recordsWorld();
    w.r.sample(coins);
    assert.equal(w.r.counts().impossible, 1);
    w.r.sample(coins);
    assert.deepEqual([w.r.counts().notLater, w.r.counts().impossible], [1, 1]);
    w.pass(1_000);
    w.k.trusted = false;
    w.r.sample(coins);
    assert.deepEqual([w.r.counts().noClock, w.r.counts().impossible], [1, 1]);
    w.k.trusted = true;
    w.k.fail = { at: 'commit', code: 'busy' };
    w.r.sample(coins);
    assert.deepEqual([w.r.counts().failed, w.r.counts().impossible], [1, 1]);
    w.k.fail = null;
    w.r.sample(coins);
    assert.deepEqual([w.r.counts().paused, w.r.counts().impossible], [1, 1]);
    w.pass(PAUSE);
    w.r.sample(coins);
    assert.deepEqual([w.r.counts().samples, w.r.counts().impossible], [2, 2]);
    w.r.close();
    w.pass(1_000);
    w.r.sample(coins);
    assert.equal(w.r.counts().impossible, 2);
  });

  it('a clock not later than the newest sample: nothing added, `notLater`, the pruning kept, no fault and no pause (P: the pruning rolled back; a pause)', () => {
    const w = recordsWorld();
    w.r.sample([minuteOf(1)]);
    for (const back of [0, -1_500]) {
      w.tx.clock.set(T + back);
      w.db.transaction((tx) => addVerdict(tx, verdictRecordOf(rejectOf(), T - VERDICT_KEEP_MS - 2_000)));
      w.r.sample([minuteOf(2)]);
      assert.equal(rowsIn(w)[0], 0, 'pruned all the same');
    }
    assert.deepEqual([w.r.counts().notLater, w.r.counts().samples, w.r.counts().flowRows, w.told.length], [2, 1, 3, 0]);
    w.tx.clock.set(T + 1);
    w.r.sample([minuteOf(3)]);
    assert.equal(rowsIn(w)[1], 6);
  });

  it('a fault at each statement and at the COMMIT leaves the file as it was (P: a sample kept without its pruning)', () => {
    const counted = recordsWorld();
    old(counted);
    counted.r.sample([minuteOf(1), minuteOf(2)]);
    assert.ok(counted.ran.length >= 9, 'six rows and three deletes');
    for (const at of [...Array.from({ length: counted.ran.length + 1 }, (_v, i) => i + 1), 'commit'] as const) {
      const w = recordsWorld();
      old(w);
      const before = everyCell(w.db);
      w.k.fail = { at, code: 'constraint' };
      w.r.sample([minuteOf(1), minuteOf(2)]);
      assert.equal(everyCell(w.db), before, `at ${at}`);
      assert.deepEqual([w.r.counts().failed, w.r.counts().samples, w.r.counts().pruned], [1, 0, 0]);
    }
  });

  it('an untrusted clock, and after close: nothing is written and nothing pruned (P166; P: the pruning before the guard)', () => {
    const w = recordsWorld({ trusted: false });
    old(w);
    w.r.sample([minuteOf(1)]);
    w.r.sample([]);
    assert.deepEqual([rowsIn(w), w.begun(), w.r.counts().noClock], [[1, 3, 1], 0, 2]);
    assert.deepEqual(w.tx.alerts.seen, [], 'the CLOCK breaker says it');
    w.k.trusted = true;
    w.r.close();
    w.r.sample([minuteOf(1)]);
    assert.deepEqual([rowsIn(w), w.begun()], [[1, 3, 1], 0]);
  });
});

describe('hours(rs) and readHours()', () => {
  const stored = (w: RecordsWorld): readonly number[] => w.rows('SELECT hour FROM flow_baselines ORDER BY hour').map((r) => Number(r['hour']));

  it('new ones only, oldest first, one transaction for all; the same list again opens none (R462; P: one transaction an hour; every call writes)', () => {
    const w = recordsWorld();
    const [h1, h2, h3] = [hourOf(T, 3), hourOf(T, 2), hourOf(T, 1)];
    w.r.hours([h2, h1]);
    assert.equal(w.begun(), 1);
    assert.deepEqual(w.ran.map((x) => x.params[0]), [h1, h2].map((h) => BigInt(h.hourUtcMs)));
    const { noClock, paused } = w.r.counts();
    w.r.hours([h1, h2]);
    w.k.trusted = false;
    w.r.hours([h1, { ...h2 }]);
    w.r.hours([]);
    w.k.trusted = true;
    assert.deepEqual([w.begun(), w.r.counts().noClock, w.r.counts().paused], [1, noClock, paused]);
    w.r.hours([h1, h2, h3]);
    assert.deepEqual([w.begun(), w.ran.length, w.r.counts().hours], [2, 3, 3], 'the new one alone');
    assert.deepEqual(w.rows('SELECT * FROM flow_baselines WHERE marker_per_min = 63'), [{ hour: BigInt(h1.hourUtcMs), marker_per_min: 63n, decode_bps: 9_900n, signer_ratio_bps: 8_803n, fee_ratio_bps: null }]);
  });

  it('a write that failed stores none of them, and they come again after the pause (P: in the set before the commit)', () => {
    for (const at of [2, 'commit'] as const) {
      const w = recordsWorld({ fail: { at, code: 'constraint' } });
      const hs = [hourOf(T, 2), hourOf(T, 1)];
      w.r.hours(hs);
      assert.deepEqual([stored(w), w.r.counts().hours, w.r.counts().failed], [[], 0, 1]);
      w.k.fail = null;
      w.r.hours(hs);
      assert.deepEqual([stored(w), w.r.counts().paused], [[], 1]);
      w.pass(PAUSE);
      w.r.hours(hs);
      assert.deepEqual(stored(w), hs.map((h) => h.hourUtcMs));
    }
  });

  it('an untrusted clock: nothing is written, and they come again (P: in the set although refused)', () => {
    const w = recordsWorld({ trusted: false });
    w.r.hours([hourOf(T, 1)]);
    assert.deepEqual([w.begun(), w.r.counts().noClock], [0, 1]);
    w.k.trusted = true;
    w.r.hours([hourOf(T, 1)]);
    assert.equal(stored(w).length, 1);
  });

  it('readHours gives the stored hours oldest first, and those are not written again (P: the set not filled by the load)', () => {
    const w = recordsWorld();
    assert.deepEqual(w.r.readHours(), []);
    const hs = [hourOf(T, 3), hourOf(T, 2, { markerPerMin: null, feeRatioBps: 5 })];
    w.db.transaction((tx) => {
      for (const h of [...hs].reverse()) {
        addHour(tx, h);
      }
    });
    assert.deepEqual(w.r.readHours(), hs);
    w.r.hours(hs);
    assert.equal(w.begun(), 0);
    w.r.hours([...hs, hourOf(T, 1)]);
    assert.deepEqual([w.ran.length, stored(w).length], [1, 3]);
  });

  it('an hour the file has already is left as it was, counts as none written, and is not tried again (R463; P: tried every 10 seconds)', () => {
    const w = recordsWorld();
    const h = hourOf(T, 2);
    w.db.transaction((tx) => addHour(tx, h));
    w.r.hours([{ ...h, markerPerMin: 999 }]);
    w.r.hours([h]);
    assert.deepEqual([w.begun(), w.r.counts().hours, w.rows('SELECT marker_per_min AS m FROM flow_baselines')], [1, 0, [{ m: BigInt(h.markerPerMin ?? 0) }]]);
  });

  it('readHours ignores a pause and asks no guard (P: [] in a pause, and the baselines are never loaded)', () => {
    const w = recordsWorld({ flushMs: 5_000 });
    w.r.hours([hourOf(T, 1)]);
    assert.equal(w.r.counts().slow, 1);
    w.k.trusted = false;
    const asked = w.asked.length;
    assert.deepEqual(w.r.readHours(), [hourOf(T, 1)]);
    assert.deepEqual([w.asked.length, w.r.counts().paused, w.r.counts().noClock], [asked, 0, 0]);
  });

  it('only the last 7 days are given: a file older than that gives none', () => {
    const w = recordsWorld();
    w.r.hours([hourOf(T, 7 * 24 + 1), hourOf(T, 5)]);
    assert.deepEqual(w.r.readHours(), [hourOf(T, 5)]);
    w.pass(8 * 24 * HOUR);
    assert.deepEqual(w.r.readHours(), []);
  });

  it('after close: hours writes nothing and readHours gives [] (R466)', () => {
    const w = recordsWorld();
    w.r.hours([hourOf(T, 2)]);
    w.r.close();
    w.r.hours([hourOf(T, 1)]);
    assert.deepEqual([w.begun(), w.r.readHours(), w.told, w.tx.alerts.seen], [1, [], [], []]);
  });
});

describe('counts() and close()', () => {
  it('starts at nothing, has the twelve numbers, and an answer does not change later (P: the live object handed out)', () => {
    const w = recordsWorld({ waitMs: 7, flushMs: 5 });
    const first = w.r.counts();
    const zero = { verdicts: 0, samples: 0, flowRows: 0, hours: 0, pruned: 0, noClock: 0, paused: 0, notLater: 0, failed: 0, slow: 0, impossible: 0, longestMs: 0 };
    assert.deepEqual(first, zero);
    w.r.verdict(verdictOf());
    w.k.flushMs = 1;
    w.r.verdict(verdictOf({}, 1));
    assert.deepEqual(first, zero);
    assert.deepEqual(w.r.counts(), { ...zero, verdicts: 2, longestMs: 12 }, "the longest write, the lock's wait included");
  });

  it('close twice, and every function after it: silent, and the database is not touched (P: a write into a closed database, which latches)', () => {
    const w = recordsWorld();
    w.r.close();
    w.r.close();
    w.db.close();
    w.r.sample([minuteOf(1)]);
    w.r.hours([hourOf(T, 1)]);
    assert.deepEqual([w.r.verdict(verdictOf()), w.r.readHours(), w.begun(), w.told, w.tx.alerts.seen, w.tx.latch.blocked()], [false, [], 0, [], [], []]);
  });
});
