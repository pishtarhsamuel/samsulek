// app/data-jobs.ts (step 3h-4, PHASE3_DESIGN s.21.2, s.21.5, s.21.6, s.21.12): what the two reading loops ask for next, and
// the rents they learned. Written from the design's text before the file exists (D14). Each wait is asked for at every
// whole millisecond, so a list of "time job" pins both sides of its edge: one ms early gives nothing, on time gives the
// job. The random versions, through the real budget governor, are in tests/property/app/data-jobs.property.test.ts.
//
// Planted bugs (s.21.12, "P:", and more of the same kind) and the tests that catch them:
// - clock or rent before the first good cluster check, or while blocked: 'before the first good check', 'while blocked'
// - endless 3 s retries after 'ahead-of-feed': 'one retry after ahead-of-feed'; the clock's retry spaced as rent (15 s):
//   the same test, and the reference in the property file (the governor cannot see it: a wait too long never meets a cap)
// - rent sizes 5 s apart: 'rent: 165, 170, 0'; and 'method-cap' in the property
// - the three pages together: 'a cycle', and 'method-cap' in the property; a page timed from the start of the last one: 'the
//   spacing runs from the end of each page' (10 s and more apart, so no cap sees it)
// - a late cycle made up, or counted from the time it was due: 'a late cycle'
// - pools before a due page: 'a due page goes before pools'
// - the ladder under 100, two steps for one page, a second try in the cycle, 'failed' counted as good or as a reset, the
//   good pages at 1,000 counted, the signer's 'too-large' taken for the marker's: 'the ladder'
// - a rent given out at 25 h, asked for again at 25 h, or one age for all three sizes: 'rent' and 'createRentBook'
// - P150: `>` for `>=` at the tenth, one floor for all sizes, a refused value that ends or renews the one known, an answer
//   that says yes to it, or a size nobody asked for that makes the formula throw: 'a tenth of the formula ...'
//
// Readings (R180 on) where the design is silent, for the main session:
// - R180: a clock try that gave no reading because the read failed may come back as 'none' or as 'failed': both wait alike
//   (15,000 ms before the first 'time' reading of the run, 60,000 ms after it).
// - R181: 'one try 3,000 ms later' is one for each ordinary try. The retry earns none; the ordinary try after its wait does.
// - R182: the rent size asked is the first of 165, 170, 0 that is due (never answered, or 24 h old), so a failed 165 is
//   asked again before 170 (no entry is possible without it: T1 needs wsolHelperRent). An age runs from `done`'s time.
// - R183: `blocked` is a level: the same value again changes nothing, and blocked(false) with no block before it is no unblock.
// - R184: the cluster's wait is judged at the call: 60,000 ms from the end of its last try while blocked, 15,000 ms from that
//   same end once the block is over; with no try in that time the check goes at once.
// - R185: 'no other job before the first good check' is about the run's first one. After an unblock, clock and rent go on
//   between the cluster tries even before the next good check (the CLUSTER breaker holds entries meanwhile).
// - R186: for 'cluster' and 'rent' only 'ok' is good; the other three results (the type allows them) are a failed try.
// - R187: a retryAtMs that is null, not finite (the governor's Infinity for a method it will never grant) or already past
//   changes nothing. A denial holds back its own kind only, for rent every size.
// - R188: the first P3 cycle begins at the first call with `ready`. A cycle's start is the time of the `next` that gave its
//   marker, not the time it was due.
// - R189: each page is asked once a cycle, whatever its result; the cycle goes on after a failed one.
// - R190: a cycle still running when the next is due is finished first, and the next marker too waits 15,000 ms after the
//   last page's end (s.21.6 says so for the signer and the fee account only; its table says 'never two within 15 s', and
//   without it a marker right after a late page is refused by the governor).
// - R191: the pools' 5,000 ms run from the end of the last pools read, whatever its result; the first goes at once.
// - R192: only the marker's results move or feed the ladder; 'too-large' for the signer, the fee account or pools is a
//   failed read and nothing more.
// - R193: the ten good pages are counted anew after every step, up or down, and after a 'too-large' at 100 (which moves
//   nothing). Good pages at 1,000 count for nothing. markerLimit() shows the new step from `done` on.
// - R194: `next` is not asked between a job and its `done` here (one job at a time). The data plane must call `done` for
//   every job given, also when the read threw.
// - R195: a rent book whose clock throws or gives no finite number gives null, and a size other than 0, 165, 170 (a cast) is
//   never kept: after construction nothing here throws (s.21.2).
// - R365 (s.21.20, P150): `learn` says false for a size other than 0, 165, 170 too. What it says while its clock cannot be
//   read is not pinned (such a value is not given out either way); a value above the formula is kept, however high.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LAG_RULES, P0_RULES, TIP_RULES, createLagWatch, createP0Plan, createP3Plan, createRentBook, createTipPlan } from '../../../src/app/data-jobs.ts';
import type { P0Job, P0Plan, P0Result, P3Job, P3Plan, TipJob, TipPlan } from '../../../src/app/data-jobs.ts';
import { SLOT_FEED_DEFAULTS } from '../../../src/app/slots.ts';
import { AHEAD_RULES } from '../../../src/chain/client.ts';
import { BUDGET_RULES, METHOD_TABLE } from '../../../src/chain/limits.ts';
import { AUDIT_RULES } from '../../../src/fomo/audit.ts';
import { lamports, type Lamports } from '../../../src/core/units.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------- the P0 plan, asked at every millisecond

const nameOf = (j: P0Job): string => {
  assert.ok(Object.isFrozen(j), 'a job is frozen');
  assert.deepEqual(Object.keys(j).sort(), j.kind === 'rent' ? ['bytes', 'kind'] : ['kind']);
  return j.kind === 'rent' ? `rent-${String(j.bytes)}` : j.kind;
};

/** One answer: a result alone comes at once with no denial. */
type Answer = P0Result | { readonly r: P0Result; readonly took?: number; readonly retryAtMs?: (end: number) => number };
/** The answers of each kind, in order; 'ok' at once when they are used up. */
type Script = { readonly [K in P0Job['kind']]?: readonly Answer[] };

interface P0Run {
  readonly from: number;
  readonly to: number;
  readonly script?: Script;
  readonly clusterDue?: (now: number) => boolean;
  /** The wait between two calls: 1 ms, or the loop's 100. */
  readonly every?: number;
  /** The slot polls run and are listed too; else they are kept out of the way. */
  readonly polls?: boolean;
}

/**
 * The next job that is no poll, so that the other waits show to the ms. A poll given is over at once, as one that began the
 * whole spacing ago (the clock need not wait for it), and is held for a minute.
 */
function nextButPolls(plan: P0Plan, now: number, clusterDue: boolean): P0Job | null {
  const j = plan.next(now, clusterDue);
  if (j?.kind !== 'slot') {
    return j;
  }
  plan.done(j, 'failed', now, now + 60_000, now - P0_RULES.slotEveryMs);
  return null; // a poll is last in the order
}

/** Asks for a job at every step from `from` to `to`, answers it and lists it as "time job". */
function p0Run(plan: P0Plan, { from, to, script = {}, clusterDue = () => false, every = 1, polls = false }: P0Run): readonly string[] {
  const left = { slot: [...(script.slot ?? [])], cluster: [...(script.cluster ?? [])], clock: [...(script.clock ?? [])], rent: [...(script.rent ?? [])] };
  const log: string[] = [];
  let now = from;
  while (now <= to) {
    const j = polls ? plan.next(now, clusterDue(now)) : nextButPolls(plan, now, clusterDue(now));
    if (j !== null) {
      log.push(`${String(now)} ${nameOf(j)}`);
      assert.ok(log.length <= 200, `the plan gives job after job: ${log.slice(-5).join(', ')}`);
      const a = left[j.kind].shift() ?? 'ok';
      const began = now;
      const { r, took = 0, retryAtMs } = typeof a === 'string' ? { r: a } : a;
      now += took;
      plan.done(j, r, now, retryAtMs === undefined ? null : retryAtMs(now), began);
    }
    now += j !== null && every === 1 ? 0 : every; // at 1 ms: the same ms again after a job, so nothing hides behind it
  }
  return log;
}
const only = (log: readonly string[], kind: string): readonly number[] => log.filter((l) => l.split(' ')[1]?.startsWith(kind)).map((l) => Number(l.split(' ')[0]));

/** Everything answered by 30,000: the clock is next due at 300,000, the rents a day after their answers. */
function settled(): P0Plan {
  const plan = createP0Plan();
  assert.deepEqual(p0Run(plan, { from: 0, to: 299_999 }), ['0 cluster', '0 clock', '0 rent-165', '15000 rent-170', '30000 rent-0']);
  return plan;
}

describe('the P0 plan: order, and the first minutes', () => {
  it('ranks cluster, clock, rent; then each on its own wait', () => {
    assert.deepEqual(p0Run(createP0Plan(), { from: 0, to: 700_000 }), ['0 cluster', '0 clock', '0 rent-165', '15000 rent-170', '30000 rent-0', '300000 clock', '600000 clock']);
  });

  it('every wait runs from the end of the last try of its kind, not from its start', () => {
    const script: Script = { cluster: [{ r: 'ok', took: 700 }], clock: [{ r: 'ok', took: 1_200 }], rent: [{ r: 'ok', took: 400 }, { r: 'ok', took: 5_000 }] };
    assert.deepEqual(p0Run(createP0Plan(), { from: 0, to: 310_000, script }), ['0 cluster', '700 clock', '1900 rent-165', '17300 rent-170', '37300 rent-0', '301900 clock']);
  });

  it("s.21.5's first minutes with the 100 ms loop and the polls: the first poll waits for the clock try, the clock's reading at about 16 s, all three rents within the first minute", () => {
    const quick = { r: 'ok', took: 200 } as const;
    const script: Script = { cluster: [quick], clock: ['none', { r: 'ok', took: 400 }], rent: [quick, quick, quick] }; // the first clock try finds no slot yet
    const log = p0Run(createP0Plan(), { from: 0, to: 60_000, script, every: 100, polls: true });
    assert.deepEqual(log.slice(0, 5), ['0 cluster', '300 clock', '400 rent-165', '2000 slot', '3700 slot']);
    assert.deepEqual(log.filter((l) => !l.endsWith('slot')), ['0 cluster', '300 clock', '400 rent-165', '15600 clock', '16100 rent-170', '31300 rent-0']);
  });

  it('all three due at one moment: cluster, then clock, then rent', () => {
    const plan = settled();
    const log = p0Run(plan, { from: DAY + 30_000, to: DAY + 30_000, clusterDue: () => true, script: { cluster: ['failed'], clock: ['failed'], rent: ['failed'] } });
    assert.deepEqual(log, [`${String(DAY + 30_000)} cluster`, `${String(DAY + 30_000)} clock`, `${String(DAY + 30_000)} rent-165`]);
  });

  it('two plans share nothing, and a plan is frozen', () => {
    const a = settled();
    const b = createP0Plan();
    assert.ok(Object.isFrozen(a) && Object.isFrozen(b));
    assert.deepEqual(p0Run(b, { from: 1_000, to: 1_000 }), ['1000 cluster', '1000 clock', '1000 rent-165']);
    a.blocked(true);
    assert.deepEqual(p0Run(b, { from: 16_000, to: 16_000 }), ['16000 rent-170']);
  });
});

describe('the P0 plan: the cluster check', () => {
  it('before the first good check nothing else runs: at once, then 15,000 ms after each end', () => {
    const slow = { r: 'failed', took: 5_000 } as const;
    // clusterDue is true before the first check (the client says so); the plan does not need to be told
    for (const due of [true, false]) {
      const log = p0Run(createP0Plan(), { from: 0, to: 60_000, script: { cluster: [slow, slow, 'failed'] }, clusterDue: (now) => due && now < 55_000 });
      assert.deepEqual(log, ['0 cluster', '20000 cluster', '40000 cluster', '55000 cluster', '55000 clock', '55000 rent-165']);
    }
  });

  it("only 'ok' is a good check (R186)", () => {
    for (const r of ['failed', 'none', 'ahead-of-feed'] as const) {
      assert.deepEqual(p0Run(createP0Plan(), { from: 0, to: 30_000, script: { cluster: [r, r, r] } }), ['0 cluster', '15000 cluster', '30000 cluster'], r);
    }
  });

  it('the hourly check: at once when it falls due, every 15,000 ms while it does not come good; the clock goes on between', () => {
    const plan = settled();
    assert.deepEqual(p0Run(plan, { from: 300_000, to: 300_000 }), ['300000 clock']);
    const log = p0Run(plan, { from: 590_000, to: 640_000, clusterDue: (now) => now >= 595_000 && now <= 625_000, script: { cluster: ['failed', 'failed', 'ok'] } });
    assert.deepEqual(log, ['595000 cluster', '600000 clock', '610000 cluster', '625000 cluster']);
    assert.deepEqual(p0Run(plan, { from: 640_001, to: 899_999 }), [], 'good again: nothing until the clock');
  });

  it('while clusterDue stays true every 15,000 ms, a good answer included', () => {
    const log = p0Run(settled(), { from: 100_000, to: 130_000, clusterDue: () => true });
    assert.deepEqual(log, ['100000 cluster', '115000 cluster', '130000 cluster']);
  });
});

describe('the P0 plan: blocked', () => {
  it('while blocked the cluster check is the only job, every 60,000 ms, with clock and rent long due', () => {
    const plan = settled();
    plan.blocked(true);
    const no = { r: 'failed', took: 500 } as const;
    const from = DAY + 100_000;
    const log = p0Run(plan, { from, to: from + 181_500, script: { cluster: [no, no, no, no] } });
    assert.deepEqual(log, [`${String(from)} cluster`, `${String(from + 60_500)} cluster`, `${String(from + 121_000)} cluster`, `${String(from + 181_500)} cluster`]);
  });

  it('a block soon after a try: 60,000 ms from that try; over again: 15,000 ms from it (R184)', () => {
    const blockedAt = (at: number): P0Plan => {
      const plan = createP0Plan();
      assert.deepEqual(p0Run(plan, { from: 0, to: at - 1, script: { cluster: ['ok'], rent: ['failed'] } }).slice(0, 3), ['0 cluster', '0 clock', '0 rent-165']);
      plan.blocked(true);
      return plan;
    };
    assert.deepEqual(p0Run(blockedAt(10_000), { from: 10_000, to: 60_000 }), ['60000 cluster']);
    const early = blockedAt(5_000);
    assert.deepEqual(p0Run(early, { from: 5_000, to: 8_000 }), []);
    early.blocked(false);
    assert.deepEqual(p0Run(early, { from: 8_001, to: 15_000 }).slice(0, 1), ['15000 cluster'], '15,000 ms after the last try');
    const late = blockedAt(14_000);
    assert.deepEqual(p0Run(late, { from: 14_000, to: 40_000 }), []);
    late.blocked(false);
    assert.equal(p0Run(late, { from: 40_001, to: 40_001 })[0], '40001 cluster', 'the 15,000 ms are long over');
  });

  it('blocked before the first good check: every 60,000 ms, then every 15,000 again', () => {
    const plan = createP0Plan();
    plan.blocked(true);
    assert.deepEqual(p0Run(plan, { from: 0, to: 70_000, script: { cluster: ['failed', 'failed'] } }), ['0 cluster', '60000 cluster']);
    plan.blocked(false);
    assert.deepEqual(p0Run(plan, { from: 70_001, to: 90_000, script: { cluster: ['failed'] } }), ['75000 cluster', '90000 cluster', '90000 clock', '90000 rent-165']);
  });

  it('after an unblock the cluster is checked again, although it was good before; the probe itself is that check', () => {
    const plan = settled();
    plan.blocked(true);
    assert.deepEqual(p0Run(plan, { from: 100_000, to: 100_000, script: { cluster: ['failed'] } }), ['100000 cluster']);
    plan.blocked(false); // another P0 read found the provider open
    assert.deepEqual(p0Run(plan, { from: 100_001, to: 130_000, script: { cluster: ['failed'] } }), ['115000 cluster', '130000 cluster']);
    assert.deepEqual(p0Run(plan, { from: 130_001, to: 299_999 }), [], 'good since the unblock');
    // the check is the probe: the governor says 'unblocked' while it is under way, then it comes good
    plan.blocked(true);
    const probe = plan.next(299_999, false);
    assert.deepEqual(probe, { kind: 'cluster' });
    plan.blocked(false);
    plan.done(probe as P0Job, 'ok', 299_999, null, 299_999);
    assert.deepEqual(p0Run(plan, { from: 300_000, to: 599_999 }), ['300000 clock']);
  });

  it('a good check from before the unblock does not count', () => {
    const plan = settled(); // good at 0
    plan.blocked(true);
    plan.blocked(false);
    assert.deepEqual(p0Run(plan, { from: 100_000, to: 299_999 }), ['100000 cluster']);
  });

  it('after an unblock clock and rent go on between the cluster tries (R185)', () => {
    const plan = settled();
    plan.blocked(true);
    plan.blocked(false);
    const log = p0Run(plan, { from: 290_000, to: 320_000, script: { cluster: ['failed', 'failed'] } });
    assert.deepEqual(log, ['290000 cluster', '300000 clock', '305000 cluster', '320000 cluster']);
  });

  it('blocked(false) with no block, and the same value twice, change nothing (R183)', () => {
    const plan = settled();
    plan.blocked(false);
    assert.deepEqual(p0Run(plan, { from: 100_000, to: 299_999 }), []);
    plan.blocked(true);
    plan.blocked(true);
    plan.blocked(false);
    assert.deepEqual(p0Run(plan, { from: 299_999, to: 299_999 }), ['299999 cluster']);
    plan.blocked(false);
    assert.deepEqual(p0Run(plan, { from: 300_000, to: 599_999 }), ['300000 clock'], 'still good since the one unblock');
  });
});

describe('the P0 plan: the clock', () => {
  const clocks = (script: readonly Answer[], to: number): readonly number[] => only(p0Run(createP0Plan(), { from: 0, to, script: { clock: script } }), 'clock');

  it("300,000 ms after a 'time' reading; no reading: 15,000 before the first one, 60,000 ever after ('failed' as 'none', R180)", () => {
    for (const r of ['none', 'failed'] as const) {
      assert.deepEqual(clocks([r, r, r, 'ok', r, r, 'ok'], 765_000), [0, 15_000, 30_000, 45_000, 345_000, 405_000, 465_000, 765_000], r);
    }
  });

  it('the waits run from the end of the try', () => {
    const at = (r: P0Result): Answer => ({ r, took: 2_500 });
    assert.deepEqual(clocks([at('none'), at('ahead-of-feed'), at('ok'), at('none'), at('ahead-of-feed'), at('ok')], 460_000), [0, 17_500, 23_000, 325_500, 388_000, 393_500]);
  });

  it('one retry after ahead-of-feed, 3,000 ms later; a second ahead-of-feed waits as any none (R181)', () => {
    const ahead = 'ahead-of-feed';
    // no reading yet: 3,000, then 15,000; each ordinary try earns its own retry
    assert.deepEqual(clocks([ahead, ahead, ahead, ahead, ahead, ahead], 54_000), [0, 3_000, 18_000, 21_000, 36_000, 39_000, 54_000]);
    // after a reading: 3,000, then 60,000
    assert.deepEqual(clocks(['ok', ahead, ahead, ahead, ahead, 'ok'], 730_000), [0, 300_000, 303_000, 363_000, 366_000, 426_000, 726_000]);
  });

  it('whatever the retry gives ends it', () => {
    const ahead = 'ahead-of-feed';
    assert.deepEqual(clocks([ahead, 'none', ahead, 'failed', 'none'], 51_000), [0, 3_000, 18_000, 21_000, 36_000, 51_000]);
    assert.deepEqual(clocks([ahead, 'ok', ahead, 'none', 'ok'], 670_000), [0, 3_000, 303_000, 306_000, 366_000, 666_000]);
  });
});

describe('the P0 plan: rent', () => {
  it('165, 170, 0, each 15,000 ms after the last try of any size; a failed size is asked again first (R182)', () => {
    const rents = (rent: readonly Answer[], to: number): readonly string[] => p0Run(createP0Plan(), { from: 0, to, script: { rent } }).filter((l) => l.includes('rent'));
    assert.deepEqual(rents([], 200_000), ['0 rent-165', '15000 rent-170', '30000 rent-0']);
    assert.deepEqual(rents(['failed', 'ok', 'failed', 'none', 'ok', 'ahead-of-feed'], 200_000), [
      '0 rent-165',
      '15000 rent-165',
      '30000 rent-170',
      '45000 rent-170',
      '60000 rent-170',
      '75000 rent-0',
      '90000 rent-0',
    ]);
  });

  it('asked again at 86,400,000 ms old, each size by its own answer', () => {
    const plan = createP0Plan();
    const script: Script = { rent: [{ r: 'ok', took: 1_000 }, { r: 'failed', took: 5_000 }, { r: 'ok', took: 1_000 }] };
    assert.deepEqual(p0Run(plan, { from: 0, to: 60_000, script }), ['0 cluster', '0 clock', '0 rent-165', '16000 rent-170', '36000 rent-170', '52000 rent-0']);
    // the answers came at 1,000, 37,000 and 52,000
    const rents = p0Run(plan, { from: DAY - 1_000, to: DAY + 100_000 }).filter((l) => l.includes('rent'));
    assert.deepEqual(rents, [`${String(DAY + 1_000)} rent-165`, `${String(DAY + 37_000)} rent-170`, `${String(DAY + 52_000)} rent-0`]);
  });

  it('a refresh that fails is tried again 15,000 ms later, and the other sizes keep their distance', () => {
    const plan = settled();
    const rents = p0Run(plan, { from: DAY - 1_000, to: DAY + 100_000, script: { rent: ['failed', 'failed'] } }).filter((l) => l.includes('rent'));
    assert.deepEqual(rents, [`${String(DAY)} rent-165`, `${String(DAY + 15_000)} rent-165`, `${String(DAY + 30_000)} rent-165`, `${String(DAY + 45_000)} rent-170`, `${String(DAY + 60_000)} rent-0`]);
  });
});

describe('the P0 plan: a denial moves the next try of its kind', () => {
  /** What the governor said, as an offset from the end of the try, and the wait that follows, for a rule of 15,000 ms. */
  const HOLDS: readonly (readonly [number, number])[] = [
    [-5_000, 15_000],
    [0, 15_000],
    [14_999, 15_000],
    [15_001, 15_001],
    [30_000, 30_000],
    [59_999, 59_999],
    [60_000, 60_000],
    [60_001, 60_000],
    [900_000, 60_000],
    [Number.POSITIVE_INFINITY, 15_000],
    [Number.NEGATIVE_INFINITY, 15_000],
    [Number.NaN, 15_000],
  ];
  const denied = (r: P0Result, offset: number): Answer => ({ r, took: 300, retryAtMs: (end) => end + offset });

  it('cluster, rent and a clock without a reading yet: to retryAtMs, from 15,000 to 60,000 ms ahead (R187)', () => {
    for (const [offset, wait] of HOLDS) {
      const at = `retryAtMs ${String(offset)} ms after the end`;
      assert.deepEqual(p0Run(createP0Plan(), { from: 0, to: 300 + wait, script: { cluster: [denied('failed', offset), 'failed'] } }), ['0 cluster', `${String(300 + wait)} cluster`], `cluster, ${at}`);
      assert.deepEqual(only(p0Run(createP0Plan(), { from: 0, to: 300 + wait, script: { rent: [denied('failed', offset), 'failed'] } }), 'rent'), [0, 300 + wait], `rent, ${at}`);
      for (const r of ['failed', 'none'] as const) {
        assert.deepEqual(only(p0Run(createP0Plan(), { from: 0, to: 300 + wait, script: { clock: [denied(r, offset), 'failed'] } }), 'clock'), [0, 300 + wait], `clock ${r}, ${at}`);
      }
    }
  });

  it('where the rule is 60,000 ms itself (the clock after a reading, the cluster while blocked) a denial changes nothing', () => {
    for (const [offset] of HOLDS) {
      const at = `retryAtMs ${String(offset)} ms after the end`;
      assert.deepEqual(only(p0Run(createP0Plan(), { from: 0, to: 360_300, script: { clock: ['ok', denied('failed', offset), 'failed'] } }), 'clock'), [0, 300_000, 360_300], `clock, ${at}`);
      const plan = settled();
      plan.blocked(true);
      assert.deepEqual(p0Run(plan, { from: 100_000, to: 160_300, script: { cluster: [denied('failed', offset), 'failed'] } }), ['100000 cluster', '160300 cluster'], `cluster, ${at}`);
    }
  });

  it("the clock's 3 s retry denied: the wait after it is a none's, moved by the denial", () => {
    const clocks = (offset: number): readonly number[] => only(p0Run(createP0Plan(), { from: 0, to: 50_000, script: { clock: ['ahead-of-feed', denied('failed', offset), 'ok'] } }), 'clock');
    assert.deepEqual(clocks(10_000), [0, 3_000, 18_300]);
    assert.deepEqual(clocks(40_000), [0, 3_000, 43_300]);
  });

  it("holds back its own kind only, and the next try's own wait replaces it", () => {
    const log = p0Run(createP0Plan(), { from: 0, to: 100_000, script: { clock: [denied('failed', 50_000), 'none', 'none', 'ok'], rent: ['ok', denied('failed', 30_000)] } });
    assert.deepEqual(only(log, 'clock'), [0, 50_300, 65_300, 80_300]);
    assert.deepEqual(only(log, 'rent'), [300, 15_300, 45_600, 60_600]);
  });
});

describe('the P0 plan: the slot polls (P241, P242)', () => {
  const POLL: P0Job = { kind: 'slot' };
  /** Cluster, clock and rents good at 0, the clock's getSlot begun at 0: only polls are due before 300,000. `rents`: no size read yet. */
  const quiet = (rents: 'read' | 'due' = 'read'): P0Plan => {
    const plan = createP0Plan();
    const jobs: readonly P0Job[] = [{ kind: 'cluster' }, { kind: 'clock' }, ...(rents === 'read' ? ([165, 170, 0] as const).map((bytes) => ({ kind: 'rent', bytes }) as const) : [])];
    for (const j of jobs) {
      plan.done(j, 'ok', 0, null, 0);
    }
    return plan;
  };
  /** `next` is asked twice each time: it changes nothing. */
  const ask = (plan: P0Plan, now: number, clusterDue = false): string | null => {
    const [a, b] = [plan.next(now, clusterDue), plan.next(now, clusterDue)];
    assert.deepEqual(a, b, `${String(now)}: the same answer twice`);
    return a === null ? null : nameOf(a);
  };

  it('1,700 ms apart, so seven span more than the window and the cap is never met', () => {
    assert.equal(P0_RULES.slotEveryMs, 1_700);
    assert.ok(METHOD_TABLE.getSlot.capPer10s * P0_RULES.slotEveryMs > BUDGET_RULES.windowMs);
  });

  it('goes last: a due cluster check, clock and rent each go before a due poll (P: before the clock; before rent)', () => {
    const cluster = quiet();
    assert.deepEqual([ask(cluster, 100_000), ask(cluster, 100_000, true)], ['slot', 'cluster']);
    cluster.done({ kind: 'cluster' }, 'failed', 100_000, null, 100_000);
    assert.equal(ask(cluster, 100_000, true), 'slot');
    const clock = quiet();
    assert.deepEqual([ask(clock, 299_999), ask(clock, 300_000)], ['slot', 'clock']);
    const rent = quiet('due');
    assert.equal(ask(rent, 1_700), 'rent-165');
    rent.done({ kind: 'rent', bytes: 165 }, 'ok', 1_700, null, 1_700);
    assert.deepEqual([ask(rent, 1_700), ask(rent, 16_699), ask(rent, 16_700)], ['slot', 'slot', 'rent-170']);
  });

  it('none before the first good check, whatever a failed one says, nor while blocked (P); after a block they go on between the cluster tries (R185)', () => {
    for (const r of ['failed', 'none', 'ahead-of-feed'] as const) {
      assert.deepEqual(p0Run(createP0Plan(), { from: 0, to: 30_000, script: { cluster: [r, r, r] }, polls: true }), ['0 cluster', '15000 cluster', '30000 cluster'], r);
    }
    const plan = quiet();
    plan.blocked(true);
    assert.deepEqual(p0Run(plan, { from: 50_000, to: 111_000, script: { cluster: ['failed', 'failed'] }, polls: true }), ['60000 cluster']);
    plan.blocked(false);
    assert.deepEqual(p0Run(plan, { from: 111_001, to: 113_000, script: { cluster: ['failed'] }, polls: true }), ['111001 cluster', '111001 slot', '112701 slot']);
  });

  it('1,700 ms after the START of the last one, however long it took (P: from its end), and 1 ms before that nothing', () => {
    for (const took of [0, 900, 1_699]) {
      const plan = quiet();
      assert.deepEqual([ask(plan, 1_699), ask(plan, 1_700)], [null, 'slot']);
      plan.done(POLL, 'ok', 1_700 + took, null, 1_700);
      assert.deepEqual([ask(plan, 3_399), ask(plan, 3_400)], [null, 'slot'], `it took ${String(took)} ms`);
    }
  });

  it('after a poll of 5,000 ms the next is due at once, but a due rent goes first (P)', () => {
    const plan = quiet('due');
    plan.done({ kind: 'rent', bytes: 165 }, 'ok', 0, null, 0);
    plan.done(POLL, 'failed', 15_000, null, 10_000);
    assert.equal(ask(plan, 15_000), 'rent-170');
    plan.done({ kind: 'rent', bytes: 170 }, 'ok', 15_000, null, 15_000);
    assert.equal(ask(plan, 15_000), 'slot');
  });

  it('a clock due 1 ms after a poll began waits for the spacing, and no poll and no rent is put in between (P)', () => {
    const plan = quiet();
    plan.done(POLL, 'ok', 300_050, null, 299_999);
    assert.deepEqual([ask(plan, 300_050), ask(plan, 301_698), ask(plan, 301_699)], [null, null, 'clock']);
    assert.equal(ask(plan, 300_050, true), 'cluster', 'the cluster check does not wait');
    const rents = quiet('due');
    rents.done(POLL, 'ok', 300_050, null, 299_999);
    assert.deepEqual([ask(rents, 299_999), ask(rents, 300_050), ask(rents, 301_699)], ['rent-165', null, 'clock']);
  });

  it('a clock try is a getSlot too: the next poll 1,700 ms after its start, whatever it gave, also when it asked nothing', () => {
    for (const r of ['ok', 'failed', 'none', 'ahead-of-feed'] as const) {
      for (const took of [0, 400]) {
        const plan = quiet();
        plan.done({ kind: 'clock' }, r, 300_000 + took, null, 300_000);
        assert.deepEqual([ask(plan, 301_699), ask(plan, 301_700)], [null, 'slot'], `${r}, ${String(took)} ms`);
      }
    }
  });

  it("the clock's retry 3,000 ms after 'ahead-of-feed' goes at the first moment both waits allow", () => {
    // [the try's end, the starts of the polls after it, the retry]
    for (const [end, polls, retry] of [
      [300_400, [301_700], 303_400], // both at the same moment: the clock, not a third poll
      [300_400, [302_000], 303_700], // its own wait is over first
      [300_900, [301_700, 303_400], 305_100], // the spacing is over first: a poll goes, and it waits once more
    ] as const) {
      const plan = quiet();
      plan.done({ kind: 'clock' }, 'ahead-of-feed', end, null, 300_000);
      for (const at of polls) {
        assert.equal(ask(plan, at), 'slot', String(at));
        plan.done(POLL, 'ok', at + 50, null, at);
      }
      assert.notEqual(ask(plan, retry - 1), 'clock', String(retry - 1));
      assert.equal(ask(plan, retry), 'clock', String(retry));
    }
  });

  it('a failed poll has no wait of its own; a denied one waits for the time given, at most 60 s from its end and never less than the spacing, and holds back no other kind', () => {
    // [the retry time, the next poll], for a poll from 10,000 to 10,300
    for (const [retryAtMs, next] of [
      [null, 11_700],
      [5_000, 11_700],
      [11_699, 11_700],
      [11_701, 11_701],
      [40_300, 40_300],
      [70_300, 70_300],
      [310_300, 70_300],
      [Number.POSITIVE_INFINITY, 11_700],
      [Number.NaN, 11_700],
    ] as const) {
      const plan = quiet();
      plan.done(POLL, 'failed', 10_300, retryAtMs, 10_000);
      assert.deepEqual([ask(plan, next - 1), ask(plan, next)], [null, 'slot'], String(retryAtMs));
    }
    const others = quiet('due');
    others.done(POLL, 'failed', 299_000, 358_000, 298_300);
    assert.deepEqual([ask(others, 299_999), ask(others, 300_000), ask(others, 300_000, true)], ['rent-165', 'clock', 'cluster']);
    const clock = quiet();
    clock.done({ kind: 'clock' }, 'failed', 300_000, 360_000, 300_000);
    assert.equal(ask(clock, 301_700), 'slot', "the clock's denial is the clock's");
  });

  it('a `began` that is not finite: `now` counts', () => {
    for (const began of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (const j of [POLL, { kind: 'clock' }] as const) {
        const plan = quiet();
        plan.done(j, 'ok', 10_500, null, began);
        assert.deepEqual([ask(plan, 12_199), ask(plan, 12_200)], [null, 'slot'], `${j.kind}, ${String(began)}`);
      }
    }
  });

  it('of the other kinds `began` is not read: they set no spacing', () => {
    const plan = quiet();
    plan.done({ kind: 'cluster' }, 'ok', 10_000, null, 10_000);
    plan.done({ kind: 'rent', bytes: 0 }, 'ok', 10_000, null, Number.NaN);
    assert.equal(ask(plan, 10_000), 'slot');
  });
});

describe('the P0 plan: nothing throws', () => {
  it('odd times and results give null or a job', () => {
    const results: readonly P0Result[] = ['ok', 'failed', 'none', 'ahead-of-feed', 'x' as P0Result];
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0.5]) {
      const plan = createP0Plan();
      assert.doesNotThrow(() => plan.next(now, true));
      for (const r of results) {
        for (const j of [{ kind: 'cluster' }, { kind: 'clock' }, { kind: 'rent', bytes: 165 }, { kind: 'slot' }] as const) {
          assert.doesNotThrow(() => {
            plan.done(j, r, now, now, now);
            plan.next(now, false);
          });
        }
      }
    }
  });
});

describe('the plan of the second provider (s.24.39, P314)', () => {
  /** The first job from `from` on, asked at every millisecond, and when; null: none up to `to`. */
  const first = (plan: TipPlan, from: number, to: number, due = false): readonly [number, TipJob] | null => {
    for (let now = from; now <= to; now += 1) {
      const job = plan.next(now, due);
      if (job !== null) {
        return [now, job];
      }
    }
    return null;
  };
  /** A plan whose cluster was found good at 0. */
  const good = (): TipPlan => {
    const plan = createTipPlan();
    plan.done('cluster', true, 0, null, 0);
    return plan;
  };

  it('the cluster at once and no slot before it is good: a failed check again 15,000 ms after its end; then the slot at once (P: the slot of a node nobody asked its chain)', () => {
    const plan = createTipPlan();
    assert.deepEqual(first(plan, 0, 0), [0, 'cluster']);
    plan.done('cluster', false, 300, null, 0);
    assert.deepEqual(first(plan, 300, 40_000), [15_300, 'cluster']);
    plan.done('cluster', true, 15_400, null, 15_300);
    assert.deepEqual(first(plan, 15_400, 15_400), [15_400, 'slot']);
  });

  it('a slot 1,700 ms after the START of the last one, whether it was good or not; after a slow one at once (P: from its end; every 5 s)', () => {
    for (const ok of [true, false]) {
      const plan = good();
      plan.done('slot', ok, 900, null, 100);
      assert.deepEqual(first(plan, 900, 10_000), [1_800, 'slot']);
      plan.done('slot', ok, 6_800, null, 1_800);
      assert.deepEqual(first(plan, 6_800, 6_800), [6_800, 'slot']);
      plan.done('slot', ok, 7_000, null, Number.NaN); // no start known: its end counts
      assert.deepEqual(first(plan, 7_000, 10_000), [8_700, 'slot']);
    }
  });

  it('the hourly check goes before a due slot, every 15,000 ms while it stays due, and the slots go on between (P: the slots stopped by it)', () => {
    const plan = good();
    assert.deepEqual(first(plan, 20_000, 20_000, true), [20_000, 'cluster']);
    plan.done('cluster', false, 20_100, null, 20_000);
    assert.deepEqual(first(plan, 20_100, 20_100, true), [20_100, 'slot']);
    plan.done('slot', true, 20_200, null, 20_100);
    assert.deepEqual([first(plan, 20_200, 35_099, true), plan.next(35_100, true)], [[21_800, 'slot'], 'cluster']);
  });

  it('blocked: no slot, the cluster every 60,000 ms; open again, the cluster before any slot, and a good check from before the block counts no more (P)', () => {
    const plan = good();
    plan.blocked(true);
    assert.deepEqual(first(plan, 1, 200_000), [60_000, 'cluster']);
    plan.done('cluster', false, 60_100, null, 60_000);
    assert.deepEqual(first(plan, 60_100, 200_000), [120_100, 'cluster']);
    plan.blocked(false); // the provider answered the probe, with an error
    plan.done('cluster', false, 120_200, null, 120_100);
    assert.deepEqual(first(plan, 120_200, 200_000), [135_200, 'cluster']);
    plan.done('cluster', true, 135_300, null, 135_200);
    assert.deepEqual(first(plan, 135_300, 135_300), [135_300, 'slot']);
    // the probe that opened it was the good check
    const other = good();
    other.blocked(true);
    other.blocked(false);
    assert.equal(other.next(10_000, false), null, 'asked its chain again, 15,000 ms after the last time');
    other.done('cluster', true, 15_100, null, 15_000);
    assert.equal(other.next(15_100, false), 'slot');
    // a slot that was on its way when the block came says nothing about the chain
    const late = good();
    late.blocked(true);
    late.done('slot', true, 50, null, 0);
    late.blocked(false);
    assert.deepEqual(first(late, 1_700, 20_000), [15_000, 'cluster']);
  });

  it('a denial holds back its own kind to the time given, at most 60,000 ms from its end and never sooner than the rule (P: endless; both kinds)', () => {
    for (const [retryAt, next] of [[30_000, 30_000], [90_000, 60_100], [500, 1_700], [Number.POSITIVE_INFINITY, 1_700], [Number.NaN, 1_700]] as const) {
      const plan = good();
      plan.done('slot', false, 100, retryAt, 0);
      assert.deepEqual(first(plan, 100, 100_000), [next, 'slot'], String(retryAt));
      assert.equal(plan.next(15_000, true), 'cluster', 'the cluster does not wait for it');
      plan.done('slot', true, next + 50, null, next);
      assert.deepEqual(first(plan, next + 50, next + 5_000), [next + 1_700, 'slot'], 'and the next one has its own wait');
    }
    const plan = createTipPlan();
    plan.done('cluster', false, 100, 40_000, 0);
    assert.deepEqual(first(plan, 100, 100_000), [40_000, 'cluster']);
  });

  it('half a beat behind the first one (P319): not within 850 ms of its poll, by its own pace when it is later than that, and never sooner than 1,700 ms (P: no wait; a poll too early)', () => {
    assert.deepEqual({ ...TIP_RULES }, { behindMs: 850, lateMs: 1_300, pollingMs: 1_850 });
    for (const [firstAt, next] of [[1_650, 2_500], [1_000, 1_850], [800, 1_700], [400, 1_700], [1_699, 2_549]] as const) {
      const plan = good();
      plan.done('slot', true, 40, null, 0);
      plan.first(firstAt);
      assert.deepEqual(first(plan, firstAt, 10_000), [next, 'slot'], String(firstAt));
    }
    const odd = good();
    odd.done('slot', true, 40, null, 0);
    odd.first(50_000); // a start that has not come yet holds nothing back
    assert.deepEqual(first(odd, 40, 10_000), [1_700, 'slot']);
  });

  it('a poll that came over 1,300 ms after the first one\'s leaves out the rest of that beat once; not when the first is not asked any more (P: always late; each time; a wait for one that is blocked)', () => {
    const late = (behind: number, more: readonly number[]): readonly [number, TipJob] | null => {
      const plan = good();
      plan.first(10_000);
      plan.done('slot', true, 10_000 + behind + 40, null, 10_000 + behind);
      let got: readonly [number, TipJob] | null = null;
      for (let now = 10_000 + behind + 40; now < 20_000 && got === null; now += 1) {
        if (more.includes(now)) {
          plan.first(now);
        }
        got = first(plan, now, now);
      }
      if (got !== null) {
        plan.done('slot', true, got[0] + 40, null, got[0]);
        plan.first(got[0] + 850);
        assert.deepEqual(first(plan, got[0] + 850, 30_000), [got[0] + 1_700, 'slot'], 'once');
      }
      return got;
    };
    const beat = [11_700, 13_400, 15_100];
    assert.deepEqual([late(1_300, beat), late(1_301, beat), late(1_500, beat), late(1_850, beat)], [[13_000, 'slot'], [14_250, 'slot'], [14_250, 'slot'], [14_250, 'slot']]);
    assert.deepEqual(late(1_500, []), [13_200, 'slot'], 'the first fell silent: its own pace');
    assert.deepEqual(late(1_500, [11_700]), [13_551, 'slot'], 'silent later: from the moment that is seen');
    // the first one's next poll began while this one was on its way
    for (const ok of [true, false]) {
      const plan = good();
      plan.first(10_000);
      plan.first(11_700);
      plan.done('slot', ok, 11_720, null, 11_500);
      assert.equal(first(plan, 11_720, 13_399), null, 'late by the one before, whether it was good or not (P: by the one that began since)');
      plan.first(13_400);
      assert.deepEqual(first(plan, 13_400, 20_000), [14_250, 'slot']);
    }
  });

  it('with a loop of 100 ms for the first and a finer one for the second, from any start and with the first one slower now and then: within 25 s it has its place, and from then on no two polls of the two are over 1,300 ms apart, each keeps its pace, and with the first one silent for 10 s the second goes on by itself (P: in step for minutes)', () => {
    for (let start = 0; start < 1_800; start += 60) {
      const plan = good();
      const [mine, its]: [number[], number[]] = [[], []];
      const isSilent = (t: number): boolean => t >= 60_000 && t < 70_000;
      let firstDue = start;
      for (let t = 0; t < 120_000; t += 10) {
        if (t % 100 === 30 && t >= firstDue && !isSilent(t)) {
          plan.first(t);
          its.push(t);
          firstDue = t + 1_700 + (its.length % 9 === 0 ? 250 : 0);
        }
        if (t % 30 === 10 && plan.next(t, false) === 'slot') {
          plan.done('slot', true, t, null, t);
          mine.push(t);
        }
      }
      assert.ok(mine.slice(1).every((t, i) => t - (mine[i] ?? 0) >= 1_700), 'its pace');
      const all = [...mine, ...its].sort((a, b) => a - b);
      const gaps = all.slice(1).map((t, i) => ({ at: t, gap: t - (all[i] ?? 0) }));
      const most = (from: number, to: number): number => Math.max(...gaps.filter((g) => g.at >= from && g.at < to).map((g) => g.gap));
      assert.ok(most(25_000, 60_000) <= 1_300 && most(95_000, 120_000) <= 1_300, `${String(start)}: ${String(most(25_000, 60_000))} and ${String(most(95_000, 120_000))}`);
      assert.ok(most(60_000, 76_000) <= 1_900, `${String(start)}: alone ${String(most(60_000, 76_000))}`);
    }
  });

  it('frozen, two share nothing, and odd times give null or a job', () => {
    const [one, two] = [good(), createTipPlan()];
    assert.ok(Object.isFrozen(one));
    assert.deepEqual([one.next(1, false), two.next(1, false)], ['slot', 'cluster']);
    for (const now of [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, -1]) {
      for (const job of ['cluster', 'slot'] as const) {
        assert.doesNotThrow(() => {
          one.first(now);
          one.done(job, true, now, now, now);
          one.next(now, true);
        });
      }
    }
  });
});

describe('the lag watch: a stream far behind the polls is renewed (P280)', () => {
  type Stream = Parameters<ReturnType<typeof createLagWatch>['poll']>[2];
  type Poll = readonly [now: number, http: bigint | null, stream: Stream];
  /** What each poll says, in order. */
  const ask = (polls: readonly Poll[], watch = createLagWatch()): readonly boolean[] => polls.map(([now, http, stream]) => watch.poll(http, now, stream));
  /** A poll 151 slots above a stream that spoke at that moment. */
  const far = (now: number): Poll => [now, 1_151n, { slot: 1_000n, at: now }];
  const YES = [false, false, true];
  const NO = [false, false, false];

  it("its numbers are the read client's and the slot feed's, frozen", () => {
    assert.ok(Object.isFrozen(LAG_RULES));
    assert.deepEqual({ ...LAG_RULES }, { slots: 150n, freshMs: 2_000, count: 3, everyMs: 60_000 });
    assert.deepEqual({ ...LAG_RULES }, { slots: BigInt(SLOT_FEED_DEFAULTS.agreeSlots), freshMs: SLOT_FEED_DEFAULTS.maxAgeMs, count: AHEAD_RULES.count, everyMs: AHEAD_RULES.everyMs });
  });

  it('151 slots above the stream count, 150 do not, and a poll below it never does (P)', () => {
    for (const [http, want] of [[1_151n, YES], [1_150n, NO], [700n, NO]] as const) {
      assert.deepEqual(ask([0, 1_700, 3_400].map((now) => [now, http, { slot: 1_000n, at: now }])), want, String(http));
    }
  });

  it("the stream's word counts at 2,000 ms of age, not at 2,001, nor from a later time than now (P)", () => {
    for (const [age, want] of [[0, YES], [2_000, YES], [2_001, NO], [-1, NO]] as const) {
      assert.deepEqual(ask([10_000, 11_700, 13_400].map((now) => [now, 1_151n, { slot: 1_000n, at: now - age }])), want, String(age));
    }
  });

  it('three in a row: a failed poll, a silent or an old stream, one close enough or a time that is no number starts the count again (P)', () => {
    const breaks: readonly Poll[] = [
      [3_400, null, { slot: 1_000n, at: 3_400 }],
      [3_400, 1_151n, null],
      [3_400, 1_151n, { slot: 1_000n, at: 1_399 }],
      [3_400, 1_150n, { slot: 1_000n, at: 3_400 }],
      [Number.NaN, 1_151n, { slot: 1_000n, at: 3_400 }],
      [Number.POSITIVE_INFINITY, 1_151n, { slot: 1_000n, at: 3_400 }],
    ];
    breaks.forEach((b, i) => {
      assert.deepEqual(ask([far(0), far(1_700), b, far(5_100), far(6_800), far(8_500)]), [...NO, ...YES], `break ${String(i)}`);
    });
  });

  it('after a renewal none within 59,999 ms, one at 60,000 ms, counted from the renewal; the polls between go on counting (P)', () => {
    for (const [last, want] of [[63_399, false], [63_400, true]] as const) {
      const watch = createLagWatch();
      assert.deepEqual(ask([far(0), far(1_700), far(3_400)], watch), YES);
      assert.deepEqual(ask([far(5_100), far(6_800), far(8_500), far(10_200), far(last)], watch), [...NO, false, want], String(last));
    }
    // and only polls in a row: a good stream between ends the count there too
    const watch = createLagWatch();
    ask([far(0), far(1_700), far(3_400), far(5_100), far(6_800), far(8_500), [10_200, 1_000n, { slot: 1_000n, at: 10_200 }]], watch);
    assert.deepEqual(ask([far(70_000), far(71_700), far(73_400)], watch), YES);
  });

  it('a renewal starts the count again: a minute later it takes three polls (P)', () => {
    const watch = createLagWatch();
    ask([far(0), far(1_700), far(3_400)], watch);
    assert.deepEqual(ask([far(70_000), far(71_700), far(73_400)], watch), YES);
  });
});

// ---------------------------------------------------------------- the P3 plan

type P3Result = 'ok' | 'too-large' | 'failed';
type P3Answer = P3Result | { readonly r: P3Result; readonly took: number };
type P3Kind = P3Job['kind'];
type P3Script = { readonly [K in P3Kind]?: readonly P3Answer[] };

const p3Name = (j: P3Job): string => {
  assert.ok(Object.isFrozen(j), 'a job is frozen');
  assert.deepEqual(Object.keys(j).sort(), j.kind === 'pools' ? ['kind'] : ['kind', 'limit']);
  return j.kind === 'pools' ? 'pools' : `${j.kind}-${String(j.limit)}`;
};

interface P3Run {
  readonly from: number;
  readonly to: number;
  readonly script?: P3Script;
  readonly ready?: (now: number) => boolean;
  readonly pending?: (now: number) => number;
}

/** Asks at every ms from `from` to `to`, as p0Run does. */
function p3Run(plan: P3Plan, { from, to, script = {}, ready = () => true, pending = () => 0 }: P3Run): readonly string[] {
  const left: Record<P3Kind, P3Answer[]> = { marker: [...(script.marker ?? [])], signer: [...(script.signer ?? [])], 'fee-account': [...(script['fee-account'] ?? [])], pools: [...(script.pools ?? [])] };
  const log: string[] = [];
  let now = from;
  while (now <= to) {
    const j = plan.next(now, { ready: ready(now), pendingPools: pending(now) });
    if (j === null) {
      now += 1;
      continue;
    }
    log.push(`${String(now)} ${p3Name(j)}`);
    assert.ok(log.length <= 200, `the plan gives job after job: ${log.slice(-5).join(', ')}`);
    const a = left[j.kind].shift() ?? 'ok';
    now += typeof a === 'string' ? 0 : a.took;
    plan.done(j, typeof a === 'string' ? a : a.r, now);
  }
  return log;
}

describe('the P3 plan: the pages', () => {
  it('a cycle: marker, 15,000 ms later the signer, 15,000 later the fee account; the next begins 120,000 after its start', () => {
    assert.deepEqual(p3Run(createP3Plan(), { from: 0, to: 270_000 }), [
      '0 marker-1000',
      '15000 signer-100',
      '30000 fee-account-100',
      '120000 marker-1000',
      '135000 signer-100',
      '150000 fee-account-100',
      '240000 marker-1000',
      '255000 signer-100',
      '270000 fee-account-100',
    ]);
  });

  it('the spacing runs from the end of each page, the cycle from its start', () => {
    const script: P3Script = { marker: [{ r: 'ok', took: 5_000 }], signer: [{ r: 'ok', took: 1_200 }], 'fee-account': [{ r: 'ok', took: 300 }] };
    assert.deepEqual(p3Run(createP3Plan(), { from: 0, to: 135_000, script }), ['0 marker-1000', '20000 signer-100', '36200 fee-account-100', '120000 marker-1000', '135000 signer-100']);
  });

  it('each page once a cycle, whatever its result (R189)', () => {
    for (const r of ['failed', 'too-large'] as const) {
      const log = p3Run(createP3Plan(), { from: 0, to: 119_999, script: { marker: [{ r, took: 5_000 }], signer: [{ r, took: 5_000 }], 'fee-account': [{ r, took: 5_000 }] } });
      assert.deepEqual(log, ['0 marker-1000', '20000 signer-100', '40000 fee-account-100'], r);
    }
  });

  it('a late cycle begins at once, none is made up, and the next is counted from its real start (R188)', () => {
    const plan = createP3Plan();
    assert.deepEqual(p3Run(plan, { from: 0, to: 40_000 }), ['0 marker-1000', '15000 signer-100', '30000 fee-account-100']);
    assert.deepEqual(p3Run(plan, { from: 500_700, to: 740_700 }), [
      '500700 marker-1000', // due at 120,000; the ones of 240,000, 360,000 and 480,000 are gone
      '515700 signer-100',
      '530700 fee-account-100',
      '620700 marker-1000',
      '635700 signer-100',
      '650700 fee-account-100',
      '740700 marker-1000',
    ]);
  });

  it('a cycle still running when the next is due is finished first; then the marker 15,000 ms after its last page (R190)', () => {
    const slow = { r: 'ok', took: 60_000 } as const;
    assert.deepEqual(p3Run(createP3Plan(), { from: 0, to: 345_000, script: { marker: [slow], signer: [slow], 'fee-account': [slow] } }), [
      '0 marker-1000',
      '75000 signer-100',
      '150000 fee-account-100',
      '225000 marker-1000',
      '240000 signer-100',
      '255000 fee-account-100',
      '345000 marker-1000',
    ]);
  });

  it('not ready: nothing at all, pools neither; the first cycle begins with ready (R188)', () => {
    const log = p3Run(createP3Plan(), { from: 0, to: 170_000, ready: (now) => now >= 50_000, pending: (now) => (now < 50_000 ? 3 : 0) });
    assert.deepEqual(log, ['50000 marker-1000', '65000 signer-100', '80000 fee-account-100', '170000 marker-1000']);
  });

  it('ready lost in the middle of a cycle: it goes on when ready is back, and the cap is still kept', () => {
    const lost = (from: number, to: number) => (now: number): boolean => now < from || now >= to;
    assert.deepEqual(p3Run(createP3Plan(), { from: 0, to: 140_000, ready: lost(10_000, 12_000) }), ['0 marker-1000', '15000 signer-100', '30000 fee-account-100', '120000 marker-1000', '135000 signer-100']);
    assert.deepEqual(p3Run(createP3Plan(), { from: 0, to: 268_000, ready: lost(10_000, 118_000) }), [
      '0 marker-1000',
      '118000 signer-100',
      '133000 fee-account-100',
      '148000 marker-1000', // due at 120,000, but never two within 15 s
      '163000 signer-100',
      '178000 fee-account-100',
      '268000 marker-1000',
    ]);
  });

  it('two plans share nothing, and a plan is frozen', () => {
    const a = createP3Plan();
    const b = createP3Plan();
    assert.ok(Object.isFrozen(a) && Object.isFrozen(b));
    assert.deepEqual(p3Run(a, { from: 0, to: 0, script: { marker: ['too-large'] } }), ['0 marker-1000']);
    assert.deepEqual([a.markerLimit(), b.markerLimit()], [500, 1_000]);
    assert.deepEqual(p3Run(b, { from: 5, to: 5 }), ['5 marker-1000']);
  });
});

describe('the P3 plan: pools', () => {
  it('only with pools waiting, 5,000 ms after the last read (R191); in the pages\' waits they go on', () => {
    const plan = createP3Plan();
    assert.deepEqual(p3Run(plan, { from: 0, to: 29_999, pending: (now) => (now === 1_000 || now >= 7_000 ? 2 : 0) }), [
      '0 marker-1000',
      '1000 pools',
      '7000 pools',
      '12000 pools',
      '15000 signer-100',
      '17000 pools',
      '22000 pools',
      '27000 pools',
    ]);
  });

  it('a due page goes before pools; pools take the same moment only after it', () => {
    const log = p3Run(createP3Plan(), { from: 0, to: 30_000, pending: () => 1 });
    assert.deepEqual(log, ['0 marker-1000', '0 pools', '5000 pools', '10000 pools', '15000 signer-100', '15000 pools', '20000 pools', '25000 pools', '30000 fee-account-100', '30000 pools']);
    // both due at one moment after a wait: a page asked once, then pools
    const late = createP3Plan();
    p3Run(late, { from: 0, to: 40_000, pending: () => 1 });
    assert.deepEqual(p3Run(late, { from: 200_000, to: 200_000, pending: () => 1 }), ['200000 marker-1000', '200000 pools']);
  });

  it("the wait runs from the read's end, whatever its result", () => {
    for (const r of ['ok', 'failed', 'too-large'] as const) {
      const log = p3Run(createP3Plan(), { from: 0, to: 14_000, pending: () => 1, script: { pools: [{ r, took: 1_500 }, { r, took: 300 }] } });
      assert.deepEqual(log, ['0 marker-1000', '0 pools', '6500 pools', '11800 pools'], r);
    }
  });
});

describe('the P3 plan: the ladder', () => {
  /** One full cycle per letter: o 'ok', t 'too-large', f 'failed' for the marker; the limits asked, then markerLimit(). */
  function limits(markers: string, others: P3Result = 'ok'): readonly number[] {
    const plan = createP3Plan();
    const asked = [...markers].map((c, i) => {
      const from = i * 120_000;
      const r = c === 'o' ? 'ok' : c === 't' ? 'too-large' : 'failed';
      const at = (now: number, kind: P3Kind, result: P3Result): number => {
        const j = plan.next(now, { ready: true, pendingPools: 0 });
        assert.ok(j !== null && j.kind === kind && j.kind !== 'pools', `${String(now)}: ${kind}`);
        const { limit } = j;
        plan.done(j, result, now);
        return limit;
      };
      const limit = at(from, 'marker', r);
      assert.equal(at(from + 15_000, 'signer', others), 100);
      assert.equal(at(from + 30_000, 'fee-account', others), 100);
      assert.equal(plan.next(from + 119_999, { ready: true, pendingPools: 0 }), null, 'no second try in this cycle');
      return limit;
    });
    return [...asked, plan.markerLimit()];
  }
  /** [limit, how many cycles] in order. */
  const runs = (l: readonly number[]): readonly (readonly [number, number])[] =>
    l.reduce<(readonly [number, number])[]>((out, n) => {
      const last = out.at(-1);
      return last !== undefined && last[0] === n ? [...out.slice(0, -1), [n, last[1] + 1]] : [...out, [n, 1]];
    }, []);

  it("begins at fomo/audit.ts's 1,000 and steps one down for each page too large: 500, 250, 100, never under", () => {
    assert.equal(AUDIT_RULES.markerLimit, 1_000);
    assert.equal(createP3Plan().markerLimit(), 1_000);
    assert.deepEqual(limits('t'), [1_000, 500]);
    assert.deepEqual(limits('tttttt'), [1_000, 500, 250, 100, 100, 100, 100]);
  });

  it('ten good marker pages in a row at a lower step: one step up; nine are not enough', () => {
    assert.deepEqual(runs(limits(`t${'o'.repeat(9)}`)), [[1_000, 1], [500, 10]]);
    assert.deepEqual(runs(limits(`t${'o'.repeat(10)}`)), [[1_000, 1], [500, 10], [1_000, 1]]);
    assert.deepEqual(runs(limits(`ttt${'o'.repeat(45)}`)), [[1_000, 1], [500, 1], [250, 1], [100, 10], [250, 10], [500, 10], [1_000, 16]]);
  });

  it("'failed' moves nothing: it is not a good page and does not break the row", () => {
    assert.deepEqual(limits('ffffffffffff'), Array.from({ length: 13 }, () => 1_000));
    assert.deepEqual(runs(limits(`tooooo${'f'.repeat(12)}oooo`)), [[1_000, 1], [500, 22]]); // nine good ones
    assert.deepEqual(runs(limits(`tooooo${'f'.repeat(12)}ooooo`)), [[1_000, 1], [500, 22], [1_000, 1]]); // the tenth
  });

  it('the count begins anew at each step and after each page too large, at 100 too (R193)', () => {
    assert.deepEqual(runs(limits(`${'o'.repeat(30)}t${'o'.repeat(9)}`)), [[1_000, 31], [500, 10]]); // the 30 at 1,000 count for nothing
    assert.deepEqual(runs(limits(`tooooooooot${'o'.repeat(10)}`)), [[1_000, 1], [500, 10], [250, 10], [500, 1]]);
    assert.deepEqual(runs(limits(`ttt${'o'.repeat(9)}t${'o'.repeat(9)}`)), [[1_000, 1], [500, 1], [250, 1], [100, 20]]);
    assert.deepEqual(runs(limits(`ttt${'o'.repeat(9)}t${'o'.repeat(10)}`)), [[1_000, 1], [500, 1], [250, 1], [100, 20], [250, 1]]);
  });

  it('the other pages and pools neither move the ladder nor feed it (R192)', () => {
    assert.deepEqual(limits('ooo', 'too-large'), [1_000, 1_000, 1_000, 1_000]);
    assert.deepEqual(runs(limits(`t${'o'.repeat(10)}`, 'too-large')), [[1_000, 1], [500, 10], [1_000, 1]]);
    assert.deepEqual(runs(limits(`t${'f'.repeat(12)}`)), [[1_000, 1], [500, 13]], "the signer's and the fee account's good pages do not count");
    const plan = createP3Plan();
    p3Run(plan, { from: 0, to: 100_000, pending: () => 1, script: { pools: ['too-large', 'too-large'] } });
    assert.equal(plan.markerLimit(), 1_000);
  });
});

describe('the P3 plan: nothing throws', () => {
  it('odd times, counts and results give null or a job', () => {
    for (const x of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0.5]) {
      const plan = createP3Plan();
      assert.doesNotThrow(() => plan.next(x, { ready: true, pendingPools: x }));
      for (const j of [{ kind: 'marker', limit: 1_000 }, { kind: 'signer', limit: 100 }, { kind: 'fee-account', limit: 100 }, { kind: 'pools' }] as const) {
        assert.doesNotThrow(() => {
          plan.done(j, 'x' as P3Result, x);
          plan.next(x, { ready: true, pendingPools: x });
        });
      }
      assert.ok([1_000, 500, 250, 100].includes(plan.markerLimit()));
    }
  });
});

// ---------------------------------------------------------------- the rents

describe('createRentBook', () => {
  const RENT: Readonly<Record<0 | 165 | 170, Lamports>> = { 0: lamports(890_880n), 165: lamports(2_039_280n), 170: lamports(2_074_080n) };
  const at = (start = 1_000.5): { now: number; readonly nowMs: () => number } => {
    const clock = { now: start, nowMs: (): number => clock.now };
    return clock;
  };

  it('null until learned; each size alone; rentFor(165) is wsolHelperRent()', () => {
    const book = createRentBook({ mono: at() });
    const all = (): readonly (Lamports | null)[] => [book.rent.wsolHelperRent(), book.rent.rentFor(165), book.rent.rentFor(170), book.rent.rentFor(0)];
    assert.deepEqual(all(), [null, null, null, null]);
    book.learn(170, RENT[170]);
    assert.deepEqual(all(), [null, null, RENT[170], null]);
    book.learn(165, RENT[165]);
    assert.deepEqual(all(), [RENT[165], RENT[165], RENT[170], null]);
    book.learn(0, RENT[0]);
    assert.deepEqual(all(), [RENT[165], RENT[165], RENT[170], RENT[0]]);
    book.learn(165, lamports(1_000_000n)); // the chain's newest answer
    assert.deepEqual(all(), [1_000_000n, 1_000_000n, RENT[170], RENT[0]]);
  });

  it('any other size is null, also when a cast learned it (R195)', () => {
    const book = createRentBook({ mono: at() });
    for (const bytes of [0, 165, 170] as const) {
      book.learn(bytes, RENT[bytes]);
    }
    assert.doesNotThrow(() => book.learn(166 as 165, RENT[165]));
    for (const bytes of [1, 82, 164, 166, 169, 171, -1, 165.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(book.rent.rentFor(bytes), null, String(bytes));
    }
  });

  it('a rent of 0 is no rent: not kept, and the one known stays (main session, after the planted bugs; P: a 0 kept, which would make every buy look cheaper than it is)', () => {
    const book = createRentBook({ mono: at() });
    assert.equal(book.learn(165, lamports(0n)), false);
    assert.equal(book.rent.wsolHelperRent(), null);
    assert.equal(book.learn(165, RENT[165]), true);
    assert.equal(book.learn(165, lamports(0n)), false);
    assert.equal(book.rent.wsolHelperRent(), RENT[165]);
  });

  it('a tenth of the formula of its own size is kept, one lamport less is not, and `learn` says which (P150)', () => {
    // rentFormula: 754,475 for 165 bytes (a tenth is 75,447 and a half: that half lamport is left open), 767,350 for 170, 329,600 for 0
    for (const [bytes, under, tenth] of [[165, 75_446n, 75_448n], [170, 76_734n, 76_735n], [0, 32_959n, 32_960n]] as const) {
      for (const [v, kept] of [[1n, false], [under, false], [tenth, true], [tenth + 1n, true], [RENT[bytes], true], [RENT[bytes] * 100n, true], [2n ** 64n - 1n, true]] as const) {
        const book = createRentBook({ mono: at() });
        assert.equal(book.learn(bytes, lamports(v)), kept, `${String(v)} for ${String(bytes)} bytes`);
        assert.equal(book.rent.rentFor(bytes), kept ? v : null, `${String(v)} for ${String(bytes)} bytes`);
      }
    }
    for (const [v, kept] of [[50_000n, [true, false, false]], [76_000n, [true, true, false]], [80_000n, [true, true, true]]] as const) {
      const book = createRentBook({ mono: at() });
      const sizes = [0, 165, 170] as const;
      assert.deepEqual(sizes.map((b) => book.learn(b, lamports(v))), kept, String(v));
      assert.deepEqual(sizes.map((b) => book.rent.rentFor(b)), kept.map((k) => (k ? v : null)), String(v));
    }
  });

  it('a refused rent leaves the known one as it was, its age too (P: it ends it, or makes it young again)', () => {
    const mono = at();
    const book = createRentBook({ mono });
    const start = mono.now;
    assert.equal(book.learn(165, RENT[165]), true);
    for (const age of [15_000, DAY, 89_999_999]) {
      mono.now = start + age;
      assert.equal(book.learn(165, lamports(75_446n)), false);
      assert.deepEqual([book.rent.wsolHelperRent(), book.rent.rentFor(170), book.rent.rentFor(0)], [RENT[165], null, null], String(age));
    }
    mono.now = start + 90_000_000;
    assert.equal(book.rent.wsolHelperRent(), null, '25 h after the one kept');
    assert.equal(book.learn(165, lamports(75_446n)), false);
    assert.equal(book.rent.wsolHelperRent(), null);
    assert.equal(book.learn(165, lamports(75_448n)), true);
    assert.equal(book.rent.wsolHelperRent(), 75_448n);
  });

  it('a size nobody asks for: false and no throw, whatever it is (R365)', () => {
    const book = createRentBook({ mono: at() });
    for (const bytes of [166, 1, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60, '165', null]) {
      assert.equal(book.learn(bytes as 165, RENT[165]), false, String(bytes));
    }
    assert.deepEqual([book.rent.rentFor(165), book.rent.rentFor(170), book.rent.rentFor(0)], [null, null, null]);
  });

  it('given out under 90,000,000 ms old (25 h), so past the 24 h when it is asked again; then null, each size by its own age', () => {
    const mono = at();
    const book = createRentBook({ mono });
    const start = mono.now;
    book.learn(165, RENT[165]);
    mono.now = start + 15_000;
    book.learn(170, RENT[170]);
    const both = (age: number): readonly (Lamports | null)[] => {
      mono.now = start + age;
      return [book.rent.wsolHelperRent(), book.rent.rentFor(165), book.rent.rentFor(170)];
    };
    assert.deepEqual(both(DAY), [RENT[165], RENT[165], RENT[170]]);
    assert.deepEqual(both(89_999_999), [RENT[165], RENT[165], RENT[170]]);
    assert.deepEqual(both(90_000_000), [null, null, RENT[170]]);
    assert.deepEqual(both(90_014_999), [null, null, RENT[170]]);
    assert.deepEqual(both(90_015_000), [null, null, null]);
    book.learn(165, RENT[165]);
    assert.deepEqual(both(90_015_000 + 89_999_999), [RENT[165], RENT[165], null], 'a new answer begins a new age');
  });

  it("with the plan: a refresh that comes good within the hour leaves no gap; one that never does ends at 25 h", () => {
    const plan = settled();
    const mono = at(0);
    const book = createRentBook({ mono });
    book.learn(165, RENT[165]);
    const refresh = (from: number, to: number, r: P0Result): void => {
      for (mono.now = from; mono.now <= to; mono.now += 1_000) {
        const j = nextButPolls(plan, mono.now, false);
        if (j !== null) {
          const result = j.kind === 'rent' && j.bytes === 165 ? r : 'ok';
          plan.done(j, result, mono.now, null, mono.now);
          if (j.kind === 'rent' && result === 'ok') {
            book.learn(j.bytes, RENT[j.bytes]);
          }
        }
        assert.equal(book.rent.wsolHelperRent(), mono.now < 90_000_000 || r === 'ok' ? RENT[165] : null, String(mono.now));
      }
    };
    refresh(DAY - 60_000, DAY + 1_800_000, 'failed');
    refresh(DAY + 1_801_000, 90_000_000 + 60_000, 'ok');
    const late = settled();
    const lateClock = at(0);
    const lateBook = createRentBook({ mono: lateClock });
    lateBook.learn(165, RENT[165]);
    let tries = 0;
    for (lateClock.now = DAY - 60_000; lateClock.now <= 90_060_000; lateClock.now += 1_000) {
      const j = nextButPolls(late, lateClock.now, false);
      if (j !== null) {
        late.done(j, j.kind === 'rent' ? 'failed' : 'ok', lateClock.now, null, lateClock.now);
        tries += j.kind === 'rent' ? 1 : 0;
      }
      assert.equal(lateBook.rent.wsolHelperRent(), lateClock.now < 90_000_000 ? RENT[165] : null, String(lateClock.now));
    }
    // every 15 s from 24 h on: 16 tries up to 225 s; at 240 s the clock goes first, so 228 more from 241 s to 3,660 s
    assert.equal(tries, 16 + 228);
  });

  it('a clock that throws or gives no number: null and no throw; learned under such a clock: not given out (R195)', () => {
    for (const bad of [(): number => Number.NaN, (): number => Number.POSITIVE_INFINITY, (): number => Number.NEGATIVE_INFINITY, (): number => { throw new Error('clock'); }]) {
      const good = (): number => 5_000;
      const clock = { nowMs: good };
      const book = createRentBook({ mono: { nowMs: () => clock.nowMs() } });
      book.learn(165, RENT[165]);
      clock.nowMs = bad;
      assert.deepEqual([book.rent.wsolHelperRent(), book.rent.rentFor(165)], [null, null]);
      assert.equal(book.learn(170, RENT[170]), false, 'the plane asks again (P150)');
      assert.equal(book.learn(165, RENT[165]), false, 'and what was known stays');
      clock.nowMs = good;
      assert.deepEqual([book.rent.rentFor(165), book.rent.rentFor(170)], [RENT[165], null]);
    }
  });

  it('frozen, and a TypeError at construction for a missing clock', () => {
    const book = createRentBook({ mono: at() });
    assert.ok(Object.isFrozen(book) && Object.isFrozen(book.rent));
    assert.deepEqual([Object.keys(book).sort(), Object.keys(book.rent).sort()], [['learn', 'rent'], ['rentFor', 'wsolHelperRent']]);
    for (const o of [{}, { mono: null }, { mono: {} }, { mono: { nowMs: 5 } }]) {
      assert.throws(() => createRentBook(o as never), TypeError);
    }
  });

  it('handed on alone, `rent` still works (the vet and T1 hold only it)', () => {
    const book = createRentBook({ mono: at() });
    const { wsolHelperRent, rentFor } = book.rent;
    book.learn(165, RENT[165]);
    assert.deepEqual([wsolHelperRent(), rentFor(165)], [RENT[165], RENT[165]]);
  });
});
