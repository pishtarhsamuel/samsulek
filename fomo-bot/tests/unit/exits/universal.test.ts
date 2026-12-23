// exits/universal.ts (docs/PHASE3_DESIGN.md s.24.22, step 3k-4; conditions C1, C2, C54 in part): the rules that hold for every
// position whatever strategy bought it: the owner's order, the rest of a sale, the liquidity drop, the hard stop, no mark for
// 60 s, the time stop. Each rule at its exact edge with all else quiet, their order over every mix of rules, an unknown value,
// the holding time on two clocks, and each malformed field and setting. Written before src/exits/universal.ts; the numbers are
// worked out by hand. (P: ...) names the planted bug a test is there for. Readings:
// - R572: a `now` that is a number but no timestamp (a fraction, below 0, after 2200) cannot be read, like null: the wall
//   clock's holding time is left out.
// - R573: an `openedAt` that is no number is left out in the same way (null - and text - would otherwise count as 1970).
// - R574: "a number below 0" is the difference: an `openedAt` in the future leaves the wall clock's part out, it is not 0.
// - R575: an owner that is no object, or an object of another kind, is no owner: the other rules go on.
// - R576: "never throws" is for values, malformed ones too; a getter that throws is not one.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as universalFile from '../../../src/exits/universal.ts';
import { EXIT_RULES, exitCall, liquidityDropped, type ExitCall, type ExitReason, type ExitSettings, type HeldFacts } from '../../../src/exits/universal.ts';

const T = Date.UTC(2026, 11, 20, 12);
const MIN = 60_000;
const SOL = 1_000_000_000n;
const SETTINGS: ExitSettings = Object.freeze({ hardStopBps: 3_500, timeStopMin: 30, timeStopMinGainBps: 1_000 });
/** All quiet: bought for 40,000,000 lamports a minute ago, worth 41,000,000, a mark 5 s old, a full pool, no order. */
const QUIET: HeldFacts = Object.freeze({
  status: 'open',
  costBasis: 40_000_000n,
  openedAt: T - MIN,
  now: T,
  watchedMs: 59_000,
  value: 41_000_000n,
  unmarkedMs: 5_000,
  reserveNow: 100n * SOL,
  reserveHigh60s: 100n * SOL,
  owner: null,
});
type Loose<X> = { readonly [K in keyof X]?: unknown };
const call = (over: Loose<HeldFacts> = {}, settings: Loose<ExitSettings> = {}): ExitCall | null =>
  exitCall({ ...QUIET, ...over } as HeldFacts, { ...SETTINGS, ...settings } as ExitSettings);
const reason = (over: Loose<HeldFacts> = {}, settings: Loose<ExitSettings> = {}): ExitReason | null => call(over, settings)?.reason ?? null;
const OLD = Object.freeze({ openedAt: T - 30 * MIN, watchedMs: 30 * MIN });

/** Each rule's answer, in the order of the table. */
const ANSWERS: Readonly<Record<ExitReason, ExitCall['urgency']>> = {
  'owner-panic': 'emergency',
  'owner-sell': 'protective',
  'close-rest': 'normal',
  'liquidity-drop': 'emergency',
  'hard-stop': 'protective',
  'marks-stale': 'protective',
  'time-stop': 'normal',
};

describe('the exit rules file', () => {
  it('exports the one rule constant, the drop and the call only; 30% stands there once', () => {
    assert.deepEqual(Object.keys(universalFile).sort(), ['EXIT_RULES', 'exitCall', 'liquidityDropped']);
    assert.deepEqual({ ...EXIT_RULES }, { liquidityDropBps: 3_000 });
    assert.ok(Object.isFrozen(EXIT_RULES));
  });

  it('a quiet position is not sold; each answer is one frozen constant with its own urgency', () => {
    assert.equal(call(), null);
    const cases: readonly (readonly [ExitReason, Loose<HeldFacts>])[] = [
      ['owner-panic', { owner: { kind: 'panic', requestId: 1 } }],
      ['owner-sell', { owner: { kind: 'sell', requestId: 2 } }],
      ['close-rest', { status: 'exiting' }],
      ['liquidity-drop', { reserveNow: 1n }],
      ['hard-stop', { value: 1n }],
      ['marks-stale', { unmarkedMs: 60_001 }],
      ['time-stop', OLD],
    ];
    for (const [name, over] of cases) {
      const got = call(over);
      assert.deepEqual({ ...got }, { urgency: ANSWERS[name], reason: name });
      assert.ok(Object.isFrozen(got));
      assert.equal(call(over), got, `${name}: the same constant each time`);
    }
  });
});

describe('each rule at its edge, all else quiet', () => {
  it('the hard stop: at exactly 35% below the cost it sells, one lamport above it does not (P: < for <=)', () => {
    assert.equal(reason({ value: 26_000_000n }), 'hard-stop');
    assert.equal(reason({ value: 26_000_001n }), null);
  });

  it('the hard stop does not round: a cost of 40,000,001 gives the same two answers (P: a division that rounds)', () => {
    // 65% of 40,000,001 is 26,000,000.65: 26,000,000 is below it, 26,000,001 is not
    assert.equal(reason({ costBasis: 40_000_001n, value: 26_000_000n }), 'hard-stop');
    assert.equal(reason({ costBasis: 40_000_001n, value: 26_000_001n }), null);
  });

  it('the hard stop uses the setting inside its bounds as it is, both ends included', () => {
    assert.equal(reason({ value: 36_000_000n }, { hardStopBps: 1_000 }), 'hard-stop');
    assert.equal(reason({ value: 36_000_001n }, { hardStopBps: 1_000 }), null);
    assert.equal(reason({ value: 24_000_000n }, { hardStopBps: 4_000 }), 'hard-stop');
    assert.equal(reason({ value: 24_000_001n }, { hardStopBps: 4_000 }), null);
  });

  it('the hard stop is exact above 2^53 (P: a Number)', () => {
    const costBasis = 20_000_000_000_000_000_000n; // 65%: 13,000,000,000,000,000,000
    assert.equal(reason({ costBasis, value: 13_000_000_000_000_000_000n }), 'hard-stop');
    assert.equal(reason({ costBasis, value: 13_000_000_000_000_000_001n }, { timeStopMin: 240 }), null);
  });

  it('the liquidity drop: 70 SOL under a high of 100 is none, one lamport less is one (P: <=)', () => {
    assert.equal(reason({ reserveNow: 70n * SOL }), null);
    assert.equal(reason({ reserveNow: 70n * SOL - 1n }), 'liquidity-drop');
  });

  it('liquidityDropped is exact with small and with very large numbers (P: <=; P: a Number)', () => {
    assert.equal(liquidityDropped(7n, 10n), false);
    assert.equal(liquidityDropped(6n, 10n), true);
    // 70% of 2^64 - 1 is 12,912,720,851,596,686,130.5
    const high = 18_446_744_073_709_551_615n;
    assert.equal(liquidityDropped(12_912_720_851_596_686_131n, high), false);
    assert.equal(liquidityDropped(12_912_720_851_596_686_130n, high), true);
  });

  it('liquidityDropped is false when either side is null, negative or no bigint; nothing under nothing is no drop', () => {
    for (const bad of [null, undefined, -1n, 5, '5', NaN, {}] as unknown[]) {
      assert.equal(liquidityDropped(bad as bigint, 100n), false, `now ${String(bad)}`);
      assert.equal(liquidityDropped(1n, bad as bigint), false, `high ${String(bad)}`);
    }
    assert.equal(liquidityDropped(0n, 0n), false);
    assert.equal(liquidityDropped(0n, 1n), true);
  });

  it('no mark: at 60,000 ms the position is kept, at 60,001 it is sold (P: >=)', () => {
    assert.equal(reason({ unmarkedMs: 60_000 }), null);
    assert.equal(reason({ unmarkedMs: 60_001 }), 'marks-stale');
  });

  it('the time stop: at 1,799,999 ms the position is kept, at 1,800,000 it is sold, on either clock (P: > for >=)', () => {
    assert.equal(reason({ openedAt: T - 1_799_999, watchedMs: 1_799_999 }), null);
    assert.equal(reason({ openedAt: T - 1_800_000, watchedMs: 0 }), 'time-stop');
    assert.equal(reason({ openedAt: T, watchedMs: 1_800_000 }), 'time-stop');
  });

  it('the time stop: at 30 minutes a gain below 10% sells, a gain of exactly 10% does not (P: <=)', () => {
    assert.equal(reason({ ...OLD, value: 43_999_999n }), 'time-stop');
    assert.equal(reason({ ...OLD, value: 44_000_000n }), null);
  });

  it('the time stop does not round: 110% of 40,000,001 is 44,000,001.1, so 44,000,001 sells (P: a division that rounds)', () => {
    assert.equal(reason({ ...OLD, costBasis: 40_000_001n, value: 44_000_001n }), 'time-stop');
    assert.equal(reason({ ...OLD, costBasis: 40_000_001n, value: 44_000_002n }), null);
  });

  it('the time stop uses its settings inside their bounds as they are, both ends included', () => {
    assert.equal(reason({ openedAt: T - 299_999, watchedMs: 0 }, { timeStopMin: 5 }), null);
    assert.equal(reason({ openedAt: T - 300_000, watchedMs: 0 }, { timeStopMin: 5 }), 'time-stop');
    assert.equal(reason({ openedAt: T - 14_399_999, watchedMs: 0 }, { timeStopMin: 240 }), null);
    assert.equal(reason({ openedAt: T - 14_400_000, watchedMs: 0 }, { timeStopMin: 240 }), 'time-stop');
    assert.equal(reason({ ...OLD, value: 40_000_000n }, { timeStopMinGainBps: 0 }), null);
    assert.equal(reason({ ...OLD, value: 39_999_999n }, { timeStopMinGainBps: 0 }), 'time-stop');
    assert.equal(reason({ ...OLD, value: 47_999_999n }, { timeStopMinGainBps: 2_000 }), 'time-stop');
    assert.equal(reason({ ...OLD, value: 48_000_000n }, { timeStopMinGainBps: 2_000 }), null);
  });
});

describe('the order of the rules', () => {
  it('in every mix of rules that hold together the earliest one answers (P: any two neighbours swapped)', () => {
    const on = [false, true];
    let mixes = 0;
    for (const owner of ['panic', 'sell', null] as const) {
      for (const rest of on) {
        for (const drop of on) {
          for (const loss of on) {
            for (const stale of on) {
              for (const time of on) {
                const holds: Readonly<Record<ExitReason, boolean>> = {
                  'owner-panic': owner === 'panic',
                  'owner-sell': owner === 'sell',
                  'close-rest': rest,
                  'liquidity-drop': drop,
                  'hard-stop': loss,
                  'marks-stale': stale,
                  'time-stop': time,
                };
                const first = (Object.keys(ANSWERS) as ExitReason[]).find((r) => holds[r]) ?? null;
                const got = call({
                  owner: owner === null ? null : { kind: owner, requestId: 7 },
                  status: rest ? 'exiting' : 'open',
                  reserveNow: drop ? 1n : 100n * SOL,
                  value: loss ? 20_000_000n : 41_000_000n, // 41,000,000 is no loss, and below the 10% of the time stop
                  unmarkedMs: stale ? 90_000 : 0,
                  openedAt: time ? T - 40 * MIN : T - MIN,
                });
                assert.deepEqual(got === null ? null : { ...got }, first === null ? null : { urgency: ANSWERS[first], reason: first }, JSON.stringify(holds));
                mixes += 1;
              }
            }
          }
        }
      }
    }
    assert.equal(mixes, 96);
  });

  it('the owner\'s order counts on an exiting position and with every other fact malformed (P: the owner after another rule)', () => {
    const broken: Loose<HeldFacts> = { costBasis: 'x', openedAt: NaN, now: 'noon', watchedMs: -1, value: 1.5, unmarkedMs: undefined, reserveNow: {}, reserveHigh60s: -1n, status: 'sold' };
    for (const rest of [{ status: 'exiting' }, broken]) {
      assert.equal(reason({ ...rest, owner: { kind: 'panic', requestId: 1 } }, { hardStopBps: 'x' }), 'owner-panic');
      assert.equal(reason({ ...rest, owner: { kind: 'sell', requestId: 1 } }, { hardStopBps: 'x' }), 'owner-sell');
    }
  });
});

describe('an unknown value is neither a loss nor a gain (P218)', () => {
  it('the hard stop stays quiet (P: null read as 0)', () => {
    assert.equal(reason({ value: null }), null);
  });

  it('the time stop sells at its time, and not before (P: null read as a profit)', () => {
    assert.equal(reason({ ...OLD, value: null }), 'time-stop');
    assert.equal(reason({ value: null, openedAt: T - 1_799_999, watchedMs: 0 }), null);
  });

  it('the rule for no mark goes by its own time, and the drop of liquidity does not need a value', () => {
    assert.equal(reason({ value: null, unmarkedMs: 60_000 }), null);
    assert.equal(reason({ value: null, unmarkedMs: 60_001 }), 'marks-stale');
    assert.equal(reason({ value: null, reserveNow: 69n * SOL }), 'liquidity-drop');
  });

  it('a value of 0 is known: a total loss is the hard stop (P: 0 read as unknown)', () => {
    assert.equal(reason({ value: 0n }), 'hard-stop');
    assert.equal(reason({ value: 0n, costBasis: 0n }), 'hard-stop');
  });

  it('a high of 0 or null is no drop; an empty pool under a high is an emergency', () => {
    assert.equal(reason({ reserveNow: 0n, reserveHigh60s: 0n }), null);
    assert.equal(reason({ reserveNow: 0n, reserveHigh60s: null }), null);
    assert.equal(reason({ reserveNow: null, reserveHigh60s: 100n * SOL }), null);
    assert.equal(reason({ reserveNow: null, reserveHigh60s: null }), null);
    assert.deepEqual({ ...call({ reserveNow: 0n }) }, { urgency: 'emergency', reason: 'liquidity-drop' });
  });
});

describe('the holding time is the longer of the two clocks (P217)', () => {
  it('a wall clock put back an hour does not put off the time stop (P: the wall clock alone)', () => {
    assert.equal(reason({ openedAt: T, now: T - 60 * MIN, watchedMs: 30 * MIN }), 'time-stop');
    assert.equal(reason({ openedAt: T, now: T - 60 * MIN, watchedMs: 30 * MIN - 1 }), null);
  });

  it('after a restart the time since the position was opened counts (P: the watched time alone)', () => {
    assert.equal(reason({ openedAt: T - 30 * MIN, watchedMs: 0 }), 'time-stop');
  });

  it('the two times are never added (P: a sum)', () => {
    assert.equal(reason({ openedAt: T - 20 * MIN, watchedMs: 20 * MIN }), null);
  });

  it('a wall clock that gives no time leaves the watched time to decide', () => {
    for (const now of [null, undefined, NaN, Infinity, -1, T + 0.5, 7_258_118_400_001, String(T), 5n]) {
      assert.equal(reason({ now, openedAt: T - 60 * MIN, watchedMs: 30 * MIN }), 'time-stop', String(now));
      assert.equal(reason({ now, openedAt: T - 60 * MIN, watchedMs: 30 * MIN - 1 }), null, `R572: ${String(now)}`);
    }
  });

  it('a watched time that cannot be read leaves the wall clock to decide', () => {
    for (const watchedMs of [null, undefined, NaN, Infinity, -Infinity, -1, '1800000', 1_800_000n]) {
      assert.equal(reason({ watchedMs }), null, String(watchedMs));
      assert.equal(reason({ watchedMs, openedAt: T - 30 * MIN }), 'time-stop', String(watchedMs));
    }
  });

  it('an openedAt in the future, or one that is no number, leaves the watched time to decide', () => {
    for (const openedAt of [T + 1, T + 60 * MIN, NaN, Infinity, null, undefined, '0', 0n]) {
      assert.equal(reason({ openedAt, watchedMs: 30 * MIN }), 'time-stop', String(openedAt));
      assert.equal(reason({ openedAt, watchedMs: 30 * MIN - 1 }), null, `R573: ${String(openedAt)}`);
    }
  });

  it('when neither can be read the time counts as reached; a gain of 10% still keeps the position (P: unreadable read as just opened)', () => {
    for (const over of [
      { now: null, watchedMs: NaN },
      { openedAt: T + 1, watchedMs: -1 },
      { openedAt: NaN, watchedMs: Infinity },
    ]) {
      assert.equal(reason(over), 'time-stop');
      assert.equal(reason({ ...over, value: null }), 'time-stop');
      assert.equal(reason({ ...over, value: 44_000_000n }), null);
    }
  });
});

describe('malformed facts and settings: never a throw, never a gain', () => {
  it('a value or a cost basis that is no bigint from 0 makes the value unknown: no hard stop, and the time stop at its time', () => {
    for (const bad of [undefined, -1n, 0, 1, 99_000_000, NaN, '26000000', {}, true]) {
      for (const over of [{ value: bad }, { costBasis: bad }, { costBasis: bad, value: 0n }]) {
        const name = `${Object.keys(over).join()} ${String(bad)}`;
        assert.equal(reason(over), null, name);
        assert.equal(reason({ ...over, ...OLD }), 'time-stop', name);
      }
      assert.equal(reason({ value: 10n ** 12n, costBasis: bad, ...OLD }), 'time-stop', `a large value over a bad cost basis ${String(bad)}`);
    }
    assert.equal(reason({ costBasis: null }), null);
    assert.equal(reason({ costBasis: null, ...OLD }), 'time-stop');
  });

  it('an unmarked time that is not finite or is below 0 counts as over 60 s', () => {
    for (const unmarkedMs of [NaN, Infinity, -Infinity, -1, null, undefined, '5000', 5_000n]) {
      assert.equal(reason({ unmarkedMs }), 'marks-stale', String(unmarkedMs));
    }
  });

  it('a reserve or a high that is no bigint from 0 is no drop', () => {
    for (const bad of [undefined, -1n, 0, 1, NaN, '1', {}]) {
      assert.equal(reason({ reserveNow: bad }), null, `now ${String(bad)}`);
      assert.equal(reason({ reserveNow: 1n, reserveHigh60s: bad }), null, `high ${String(bad)}`);
    }
  });

  it('an owner of another kind is no owner; a status nobody knows is judged as open', () => {
    for (const owner of [undefined, 'panic', 5, {}, { kind: 'Panic', requestId: 1 }, { kind: null }, ['panic']]) {
      assert.equal(reason({ owner }), null, 'R575');
      assert.equal(reason({ owner, value: 0n }), 'hard-stop');
    }
    for (const status of [undefined, null, 'closed', 'Exiting', 5]) {
      assert.equal(reason({ status }), null, String(status));
      assert.equal(reason({ status, value: 0n }), 'hard-stop', String(status));
    }
  });

  it('a setting that is no whole number inside its bounds is the bound that sells first: 1,000 bps, 5 minutes, a gain of 2,000 bps', () => {
    const wrong = [undefined, null, NaN, Infinity, -Infinity, 1_500.5, -1, '3500', 3_500n, {}];
    for (const hardStopBps of [...wrong, 0, 999, 4_001, 10_000]) {
      assert.equal(reason({ value: 36_000_000n }, { hardStopBps }), 'hard-stop', String(hardStopBps));
      assert.equal(reason({ value: 36_000_001n }, { hardStopBps }), null, String(hardStopBps));
    }
    for (const timeStopMin of [...wrong, 0, 4, 241, 5.5]) {
      assert.equal(reason({ openedAt: T - 300_000, watchedMs: 0 }, { timeStopMin }), 'time-stop', String(timeStopMin));
      assert.equal(reason({ openedAt: T - 299_999, watchedMs: 0 }, { timeStopMin }), null, String(timeStopMin));
    }
    for (const timeStopMinGainBps of [...wrong, 2_001]) {
      assert.equal(reason({ ...OLD, value: 47_999_999n }, { timeStopMinGainBps }), 'time-stop', String(timeStopMinGainBps));
      assert.equal(reason({ ...OLD, value: 48_000_000n }, { timeStopMinGainBps }), null, String(timeStopMinGainBps));
    }
  });
});
