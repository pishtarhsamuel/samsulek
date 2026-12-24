// Property tests of app/data-jobs.ts (step 3h-4, PHASE3_DESIGN s.21.6, s.21.12, C8), written before the code (D14). 48 hours
// are simulated with both reading loops running at once over the REAL budget governor (chain/budget.ts): each job is turned
// into the requests chain/client.ts makes for it (the clock: getSlot, then getBlockTime unless the slot was ahead of the
// feed), requests take time and overlap, answers fail, time out, are refused with a 429 or a 403 (then the governor blocks
// for 15 minutes and one P0 request is the probe), the loops come late by up to ten minutes, and exits' pool reads (P0),
// vets (P1) and the stream's bytes share the governor. The governor's own events and denials (with their retryAtMs) go to
// the plans as the data plane will pass them on. The answers are drawn from a generator fixed by a seed.
//
// - The plan's own P0 reads are refused for a block or a 429 only: never 'method-cap', 'total-cap', nor anything else.
//   Planted bugs it catches: rent sizes 5 s apart; a clock retry 3 s after any 'none'; the cluster check at every step.
// - No getSignaturesForAddress of the P3 plan is refused but for shedding or a 429: never two within one window (P: the
//   three pages together; a page 15 s after the START of a slow one is still 10 s apart: the unit test catches that).
// - Every answer of both plans, null included, is the one a reference written here from s.21.6 gives (so nothing runs too
//   early, too late or in the wrong order), and the rent book gives each rent under 25 h of age and no longer.
// - The slot polls (step 3k-6a, P241, P242) run in every one of them, and in hours of their own with the P0 loop at 100 ms: any 10 s
//   hold at most 6 getSlot, counted on the requests, and a due clock is never starved. Planted bugs: the spacing from a poll's
//   end or without the clock's getSlot, a poll while the clock waits, a poll before rent or the clock, no hold after a 429.
// - A calm run never meets a denial of any kind, and has the rates of s.21.6's table.
// - A rent far too low (P150) ends its job as failed, as the data plane will do with `learn`'s answer: it is asked again
//   15 s later and the one known stays; and the rent book alone equals its model at any values, sizes and times.
// The readings R180 to R195 are those of tests/unit/app/data-jobs.test.ts. One more, left open on purpose:
// - R196: when a block ends while a 'blocked' denial still holds the cluster check back (at most 60,000 ms), the plan may
//   ask at the 15,000 ms rule or wait for the denial: both are accepted.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { createP0Plan, createP3Plan, createRentBook } from '../../../src/app/data-jobs.ts';
import type { P0Job, P0Result, P3Job } from '../../../src/app/data-jobs.ts';
import { createBudgetGovernor, type DenyReason } from '../../../src/chain/budget.ts';
import { BUDGET_RULES, METHOD_TABLE, type Priority, type ReadMethod } from '../../../src/chain/limits.ts';
import { lamports } from '../../../src/core/units.ts';

const HOUR = 3_600_000;
/** Not a whole number, as the real monotonic clock's are not; quarters keep the arithmetic exact. */
const START = 1_000_000.25;

/** A small deterministic generator (mulberry32). */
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

/** Chances in 1,000. */
interface Knobs {
  readonly seed: number;
  /** Per request: a 403, a 429, a 503 or a timeout. */
  readonly forbidden: number;
  readonly limited: number;
  readonly broken: number;
  /** Per clock try: no slot in the feed yet (nothing asked), ahead of the feed, no usable block time. */
  readonly unjudged: number;
  readonly ahead: number;
  readonly noTime: number;
  /** Per marker page. */
  readonly tooLarge: number;
  /** Per request: it takes up to 4,900 ms instead of up to 600. */
  readonly slow: number;
  /** Per step: the loop comes up to 10 minutes late. */
  readonly late: number;
  /** Per 10 s: exits read five pools at once instead of one, and half as often a vet reads too. */
  readonly busy: number;
  /** The hour from which nothing answers any more (48: never), so that the rents grow old. */
  readonly deadFrom: number;
  /** Per rent answer: it is one lamport under a tenth of the formula (P150). */
  readonly low: number;
}
const CALM: Knobs = { seed: 1, forbidden: 0, limited: 0, broken: 0, unjudged: 0, ahead: 0, noTime: 0, tooLarge: 0, slow: 0, late: 0, busy: 0, deadFrom: 48, low: 0 };

interface Refusal {
  readonly method: ReadMethod;
  readonly priority: Priority;
  readonly reason: DenyReason;
  readonly at: number;
}
interface Outcome {
  /** The plans' own requests the governor refused (not the other traffic's). */
  readonly refusals: readonly Refusal[];
  /** The first answer of a plan or the rent book that is not the reference's, or null. */
  readonly wrong: string | null;
  readonly asked: ReadonlyMap<string, number>;
  /** The most getSlot of the plan within one window of the governor. */
  readonly mostSlots: number;
  readonly seen: ReadonlySet<string>;
}

type Reply = { readonly ok: true } | { readonly ok: false; readonly retryAtMs: number | null };
/** A loop yields the ms it sleeps. */
type Sleeper<T> = Generator<number, T, void>;

const SIZES = [165, 170, 0] as const;
const RENTS = { 165: lamports(2_039_280n), 170: lamports(2_074_080n), 0: lamports(890_880n) } as const;
/** chain/decode.ts's formula, written here: what P150 takes a tenth of. */
const formula = (bytes: number): bigint => (128n + BigInt(bytes)) * 2_575n;
const LADDER = [1_000, 500, 250, 100] as const;

/** `everyMs`: the P0 loop's; the other two keep 1,000. */
function simulate(k: Knobs, hours = 48, everyMs = 1_000): Outcome {
  const random = rng(k.seed);
  const chance = (perMille: number): boolean => random() * 1_000 < perMille;
  const upTo = (ms: number): number => Math.floor(random() * ms * 4) / 4;
  let now = START;
  const mono = { nowMs: (): number => now };
  const p0 = createP0Plan();
  const p3 = createP3Plan();
  const book = createRentBook({ mono });

  const refusals: Refusal[] = [];
  const asked = new Map<string, number>();
  const seen = new Set<string>();
  /** The plan's getSlot requests of the last 10 s. */
  let slots: number[] = [];
  let mostSlots = 0;
  let wrong: string | null = null;
  const check = (ok: boolean, what: () => string): void => {
    if (!ok && wrong === null) {
      wrong = `${String(now - START)} ms after the start: ${what()}`;
    }
  };
  const count = (what: string): void => {
    asked.set(what, (asked.get(what) ?? 0) + 1);
  };

  // ---- the governor, and what the data plane knows
  let isBlocked = false;
  /** A good cluster check since the last unblock. */
  let goodNow = false;
  let everGood = false;
  let goodAt = Number.NEGATIVE_INFINITY;
  const gov = createBudgetGovernor({
    provider: 'public-mainnet',
    mono,
    events: {
      event: ({ code }) => {
        if (code === 'chain-blocked' || code === 'chain-unblocked') {
          isBlocked = code === 'chain-blocked';
          goodNow = false;
          p0.blocked(isBlocked);
          seen.add(code);
        }
      },
    },
  });

  function* request(own: boolean, method: ReadMethod, priority: Priority, bytes = 300): Sleeper<Reply> {
    const g = gov.acquire(method, priority);
    if (own) {
      count(method);
    }
    if (method === 'getSlot') {
      slots = [...slots.filter((at) => at > now - BUDGET_RULES.windowMs), now];
      mostSlots = Math.max(mostSlots, slots.length);
    }
    if (!g.ok) {
      if (own) {
        refusals.push({ method, priority, reason: g.reason, at: now - START });
        seen.add(`${priority} ${g.reason}`);
      }
      return { ok: false, retryAtMs: g.retryAtMs };
    }
    const status = now - START >= k.deadFrom * HOUR ? null : chance(k.forbidden) ? 403 : chance(k.limited) ? 429 : chance(k.broken) ? (chance(500) ? 503 : null) : 200;
    yield status === null ? METHOD_TABLE[method].timeoutMs : 20 + upTo(chance(k.slow) ? 4_880 : 580);
    const retryAfterSec = status === 429 && chance(500) ? Math.floor(random() * 90) : null;
    gov.settle(g.ticket, { decodedBytes: status === 200 ? bytes : 0, status, rate: { methodLimit: null, methodRemaining: null, retryAfterSec } });
    return status === 200 ? { ok: true } : { ok: false, retryAtMs: null };
  }
  /** The loop's wait from the end of a step, now and then sooner (as an impatient caller) or late. */
  const pause = (ms = 1_000): number => {
    if (chance(k.late)) {
      seen.add('late');
      return ms + upTo(600_000);
    }
    return chance(50) ? 0.25 + upTo(ms - 1) : ms;
  };

  // ---- the P0 loop beside its reference
  const last = {
    cluster: null as null | { readonly end: number; readonly hold: number; readonly blockedDenial: boolean },
    clock: null as null | { readonly end: number; readonly hold: number; readonly r: P0Result; readonly retry: boolean },
    rent: null as null | { readonly end: number; readonly hold: number },
  };
  /** The start of the last getSlot of either kind, and a denied poll's hold. */
  let slotAt = Number.NEGATIVE_INFINITY;
  let pollHold = Number.NEGATIVE_INFINITY;
  let timeSeen = false;
  const rentAt = new Map<number, number>();
  const holdOf = (retryAtMs: number | null): number => {
    if (retryAtMs === null || !Number.isFinite(retryAtMs)) {
      return Number.NEGATIVE_INFINITY;
    }
    if (!isBlocked && retryAtMs - now > 15_000 && retryAtMs - now < 60_000) {
      seen.add('held by a 429 past the 15 s rule');
    }
    return Math.min(retryAtMs, now + 60_000);
  };

  const clusterWait = (): 'due' | 'either' | 'not' => {
    if (!isBlocked && goodNow && now - goodAt < HOUR) {
      return 'not';
    }
    const l = last.cluster;
    if (l === null) {
      return 'due';
    }
    if (now - l.end < (isBlocked ? 60_000 : 15_000)) {
      return 'not';
    }
    return now >= l.hold ? 'due' : l.blockedDenial && !isBlocked ? 'either' : 'not'; // R196
  };
  /** When its own waits let the clock go. */
  const clockDueAt = (): number => {
    const l = last.clock;
    if (l === null) {
      return Number.NEGATIVE_INFINITY;
    }
    const wait = l.r === 'ok' ? 300_000 : l.r === 'ahead-of-feed' && !l.retry ? 3_000 : timeSeen ? 60_000 : 15_000;
    return Math.max(l.end + wait, l.hold);
  };
  const rentDue = (): 0 | 165 | 170 | undefined => {
    const l = last.rent;
    return l !== null && (now - l.end < 15_000 || now < l.hold) ? undefined : SIZES.find((b) => now - (rentAt.get(b) ?? Number.NEGATIVE_INFINITY) >= 24 * HOUR);
  };
  const show = (j: P0Job | P3Job | null): string => JSON.stringify(j);
  const judgeP0 = (j: P0Job | null): void => {
    const c = clusterWait();
    if (c === 'due' || (c === 'either' && j?.kind === 'cluster')) {
      check(j?.kind === 'cluster', () => `the cluster check is due, not ${show(j)}`);
    } else if (isBlocked || !everGood) {
      check(j === null, () => `only the cluster check may run now, not ${show(j)}`);
    } else if (now >= clockDueAt()) {
      const spaced = now - slotAt >= 1_700;
      if (!spaced) {
        seen.add('the clock waits for the spacing');
      }
      check(spaced ? j?.kind === 'clock' : j === null, () => `the clock is due${spaced ? '' : ' and waits for the spacing'}, not ${show(j)}`);
    } else {
      const bytes = rentDue();
      const poll = now - slotAt >= 1_700 && now >= pollHold;
      const want = bytes !== undefined ? `rent ${String(bytes)}` : poll ? 'a poll' : 'nothing';
      check(bytes !== undefined ? j?.kind === 'rent' && j.bytes === bytes : poll ? j?.kind === 'slot' : j === null, () => `${want} is due, not ${show(j)}`);
    }
    for (const b of SIZES) {
      const want = now - (rentAt.get(b) ?? Number.NEGATIVE_INFINITY) < 25 * HOUR ? RENTS[b] : null;
      if (want === null && rentAt.has(b)) {
        seen.add('a rent past 25 h');
      }
      check(book.rent.rentFor(b) === want && (b !== 165 || book.rent.wsolHelperRent() === want), () => `rent ${String(b)}: ${String(book.rent.rentFor(b))}, not ${String(want)}`);
    }
  };

  function* clockTry(): Sleeper<{ readonly r: P0Result; readonly retryAtMs: number | null }> {
    if (chance(k.unjudged)) {
      return { r: 'none', retryAtMs: null }; // nothing asked
    }
    const lost = (reply: Reply): { readonly r: P0Result; readonly retryAtMs: number | null } => ({ r: chance(500) ? 'none' : 'failed', retryAtMs: reply.ok ? null : reply.retryAtMs }); // R180
    const slot = yield* request(true, 'getSlot', 'P0');
    if (!slot.ok) {
      return lost(slot);
    }
    if (chance(k.ahead)) {
      return { r: 'ahead-of-feed', retryAtMs: null };
    }
    const time = yield* request(true, 'getBlockTime', 'P0');
    return !time.ok ? lost(time) : { r: chance(k.noTime) ? 'none' : 'ok', retryAtMs: null };
  }
  function* p0Loop(): Sleeper<never> {
    /** The last call, and until when something other than calls and spacing may keep the clock back: a block, a cluster check, a late loop. */
    let call = { from: now, to: now };
    let excused = Number.NEGATIVE_INFINITY;
    for (;;) {
      const j = p0.next(now, now - goodAt >= HOUR);
      const began = now;
      judgeP0(j);
      if (isBlocked || j?.kind === 'cluster') {
        excused = now;
      }
      const dueAt = clockDueAt();
      if (j?.kind === 'clock' && excused < dueAt) {
        const running = call.to > dueAt ? call.to - call.from : 0;
        check(now - dueAt <= 1_700 + running + everyMs, () => `the clock was due ${String(now - dueAt)} ms ago, the last call took ${String(running)}`);
      }
      if (j?.kind === 'cluster') {
        const reply = yield* request(true, 'getGenesisHash', 'P0');
        if (reply.ok) {
          goodAt = now;
          goodNow = true;
          everGood = true;
        }
        const retryAtMs = reply.ok ? null : reply.retryAtMs;
        last.cluster = { end: now, hold: holdOf(retryAtMs), blockedDenial: refusals.at(-1)?.reason === 'blocked' && retryAtMs !== null };
        p0.done(j, reply.ok ? 'ok' : 'failed', now, retryAtMs, began);
      } else if (j?.kind === 'clock') {
        const { r, retryAtMs } = yield* clockTry();
        const retry = last.clock?.r === 'ahead-of-feed' && !last.clock.retry;
        seen.add(`clock ${r}${retry ? ' at the retry' : ''}${timeSeen ? '' : ' before any time'}`);
        last.clock = { end: now, hold: holdOf(retryAtMs), r, retry };
        timeSeen ||= r === 'ok';
        slotAt = began;
        p0.done(j, r, now, retryAtMs, began);
      } else if (j?.kind === 'slot') {
        count('poll');
        const reply = yield* request(true, 'getSlot', 'P0');
        const retryAtMs = reply.ok ? null : reply.retryAtMs;
        if (retryAtMs !== null) {
          seen.add('a poll denied');
        }
        if (now - began > 1_700) {
          seen.add('a poll longer than the spacing');
        }
        slotAt = began;
        pollHold = holdOf(retryAtMs);
        p0.done(j, reply.ok ? 'ok' : 'failed', now, retryAtMs, began);
      } else if (j?.kind === 'rent') {
        const reply = yield* request(true, 'getMinimumBalanceForRentExemption', 'P0');
        const retryAtMs = reply.ok ? null : reply.retryAtMs;
        last.rent = { end: now, hold: holdOf(retryAtMs) };
        const low = reply.ok && k.low > 0 && chance(k.low); // no draw at 0: the other runs stay as they were
        const kept = reply.ok && book.learn(j.bytes, low ? lamports(formula(j.bytes) / 10n - 1n) : RENTS[j.bytes]);
        check(!reply.ok || kept === !low, () => `learn says ${String(kept)} for a rent ${low ? 'far too low' : 'as it should be'}`);
        if (reply.ok && !low) {
          seen.add(rentAt.has(j.bytes) ? `rent ${String(j.bytes)} again` : `rent ${String(j.bytes)}`);
          rentAt.set(j.bytes, now);
        } else if (low) {
          seen.add(rentAt.has(j.bytes) ? 'a rent refused beside a known one' : 'a rent refused');
        }
        p0.done(j, kept ? 'ok' : 'failed', now, retryAtMs, began);
      }
      call = j === null ? call : { from: began, to: now };
      const rest = pause(everyMs);
      excused = rest > everyMs ? now + rest : excused;
      yield rest;
    }
  }

  // ---- the P3 loop beside its reference
  let page: 'marker' | 'signer' | 'fee-account' = 'marker';
  let cycleAt = Number.NEGATIVE_INFINITY;
  let pageEnd = Number.NEGATIVE_INFINITY;
  let poolsEnd = Number.NEGATIVE_INFINITY;
  let pending = 0;
  let step = 0;
  let good = 0;
  function* p3Loop(): Sleeper<never> {
    for (;;) {
      const ready = everGood && !isBlocked;
      const j = p3.next(now, { ready, pendingPools: pending });
      const pageDue = ready && now - pageEnd >= 15_000 && (page !== 'marker' || now - cycleAt >= 120_000); // R188 to R190
      if (pageDue) {
        const limit = page === 'marker' ? LADDER[step] : 100;
        check(j !== null && j.kind === page && j.limit === limit, () => `the ${page} page at ${String(limit)} is due, not ${show(j)}`);
      } else if (ready && pending > 0 && now - poolsEnd >= 5_000) {
        check(j?.kind === 'pools', () => `pools are due, not ${show(j)}`);
      } else {
        check(j === null, () => `nothing is due, not ${show(j)}`);
      }
      check(p3.markerLimit() === LADDER[step], () => `markerLimit() is ${String(p3.markerLimit())}, not ${String(LADDER[step])}`);
      if (j?.kind === 'pools') {
        const reply = yield* request(true, 'getMultipleAccounts', 'P3', 5_000);
        count('pools');
        pending = reply.ok ? 0 : pending;
        poolsEnd = now;
        p3.done(j, reply.ok ? 'ok' : 'failed', now);
      } else if (j !== null) {
        if (j.kind === 'marker') {
          seen.add(now - cycleAt >= 240_000 && cycleAt > 0 ? 'a cycle later than two' : `marker at ${String(j.limit)}`);
          cycleAt = now;
        }
        const large = j.kind === 'marker' && chance(k.tooLarge);
        const reply = yield* request(true, 'getSignaturesForAddress', 'P3', j.kind === 'marker' ? (large ? 262_145 : 224_000) : 22_000);
        count(j.kind);
        const r = !reply.ok ? 'failed' : large ? 'too-large' : 'ok';
        pageEnd = now;
        page = j.kind === 'marker' ? 'signer' : j.kind === 'signer' ? 'fee-account' : 'marker';
        if (j.kind === 'marker' && r === 'too-large') {
          step = Math.min(step + 1, 3);
          good = 0;
        } else if (j.kind === 'marker' && r === 'ok' && step > 0) {
          good += 1;
          if (good === 10) {
            step -= 1;
            good = 0;
            seen.add('a step up');
          }
        }
        p3.done(j, r, now);
      }
      pending += chance(300) ? 1 + Math.floor(random() * 9) : 0;
      yield pause();
    }
  }

  // ---- the rest of the bot on the same governor: exits' pool reads, now and then a vet, the stream's bytes
  function* others(): Sleeper<never> {
    for (;;) {
      gov.chargeStream(290_000); // about 10 s of it
      for (let n = chance(k.busy) ? 5 : 1; n > 0; n -= 1) {
        yield* request(false, 'getMultipleAccounts', 'P0', 1_000);
      }
      if (chance(k.busy / 2)) {
        for (const method of ['getMultipleAccounts', 'getMultipleAccounts', 'getProgramAccounts', 'getProgramAccounts'] as const) {
          yield* request(false, method, 'P1', 100_000);
        }
      }
      yield 10_000;
    }
  }

  // ---- all three, by the time each wakes
  const loops = [p0Loop(), p3Loop(), others()].map((run, i) => ({ run, at: START + i * 0.25 }));
  const end = START + hours * HOUR;
  for (;;) {
    const first = loops.reduce((a, b) => (b.at < a.at ? b : a));
    if (first.at > end) {
      return { refusals, wrong, asked, mostSlots, seen }; // to the end also after a wrong answer: the governor judges on its own
    }
    now = first.at;
    first.at += first.run.next().value;
  }
}

/** The plans' refusals for a reason other than the listed ones, as text. */
const capped = (o: Outcome, priority: 'P0' | 'P3', may: readonly DenyReason[]): readonly string[] =>
  o.refusals.filter((r) => r.priority === priority && r.method !== 'getMultipleAccounts' && !may.includes(r.reason)).map((r) => `${r.method}: ${r.reason} at ${String(r.at)}`);
const P0_MAY: readonly DenyReason[] = ['blocked', 'retry-after'];
const P3_MAY: readonly DenyReason[] = ['shed', 'retry-after'];

const FIXED: readonly (readonly [string, Knobs])[] = [
  ['calm', CALM],
  ['a flaky node', { ...CALM, seed: 2, broken: 100, noTime: 60, ahead: 60, tooLarge: 20, slow: 100, busy: 100 }],
  ['blocked often', { ...CALM, seed: 3, forbidden: 3, broken: 30, slow: 50, busy: 100 }],
  ['429s', { ...CALM, seed: 4, limited: 15, broken: 30, tooLarge: 60, busy: 1_000 }],
  ['no reading for a long time', { ...CALM, seed: 5, unjudged: 200, ahead: 500, noTime: 700, broken: 100 }],
  ['always ahead of the feed', { ...CALM, seed: 6, ahead: 1_000 }],
  ['pages too large', { ...CALM, seed: 7, tooLarge: 120, broken: 50 }],
  ['late loops', { ...CALM, seed: 8, late: 3, slow: 300, broken: 50, forbidden: 1 }],
  ['everything', { ...CALM, seed: 9, forbidden: 2, limited: 5, broken: 150, unjudged: 50, ahead: 150, noTime: 150, tooLarge: 80, slow: 200, late: 1, busy: 200 }],
  ['nothing ever answers', { ...CALM, seed: 10, broken: 1_000 }],
  ['a 429 for every third request', { ...CALM, seed: 11, limited: 300 }],
  ['a node that dies after 20 hours', { ...CALM, seed: 12, deadFrom: 20 }],
  ['rents far too low', { ...CALM, seed: 13, low: 700, broken: 30 }],
];
const outcomes = new Map<string, Outcome>();
/** Each fixed run once for all the tests. */
const fixed = (name: string, knobs: Knobs): Outcome => {
  const o = outcomes.get(name) ?? simulate(knobs);
  outcomes.set(name, o);
  return o;
};

describe('48 hours of both plans through the real governor, fixed seeds', () => {
  it("C8: the plan's own P0 reads are refused only while the provider blocks or after a 429, never by a cap", () => {
    for (const [name, knobs] of FIXED) {
      assert.deepEqual(capped(fixed(name, knobs), 'P0', P0_MAY).slice(0, 5), [], name);
    }
  });

  it('no getSignaturesForAddress of the P3 plan is refused by a cap', () => {
    for (const [name, knobs] of FIXED) {
      assert.deepEqual(capped(fixed(name, knobs), 'P3', P3_MAY).slice(0, 5), [], name);
    }
  });

  it("every answer of the plans and the rent book is the design's, null included", () => {
    for (const [name, knobs] of FIXED) {
      assert.equal(fixed(name, knobs).wrong, null, name);
    }
  });

  it('any 10 s hold at most 6 getSlot, polls and clock tries together (P241)', () => {
    for (const [name, knobs] of FIXED) {
      assert.ok(fixed(name, knobs).mostSlots <= 6, `${name}: ${String(fixed(name, knobs).mostSlots)}`);
    }
  });

  it("calm: no denial at all, and the rates of s.21.6's table", () => {
    const { refusals, asked } = fixed('calm', CALM);
    assert.deepEqual(refusals, []);
    const n = (what: string): number => asked.get(what) ?? 0;
    const near = (what: string, from: number, to: number): void => assert.ok(n(what) >= from && n(what) <= to, `${what}: ${String(n(what))}, not ${String(from)} to ${String(to)}`);
    near('getGenesisHash', 48, 49); // 1 an hour
    near('getBlockTime', 565, 577); // 1 per 5 min, each a little late
    assert.equal(n('getSlot'), n('poll') + n('getBlockTime'));
    near('poll', 57_600, 101_648); // a loop of 1 s: from one in 3 s to one in 1.7 s
    assert.equal(n('getMinimumBalanceForRentExemption'), 6); // 3 a day: at the start and at 24 h (the next at 48 h and a little)
    near('getSignaturesForAddress', 4_230, 4_320); // 3 per 2 min
    assert.ok(n('marker') >= n('signer') && n('signer') >= n('fee-account') && n('marker') - n('fee-account') <= 1, 'whole cycles');
    near('pools', 5_000, 34_560); // at most 1 per 5 s
  });

  it('the runs together reach what they are here for', () => {
    const seen = new Set(FIXED.flatMap(([name, knobs]) => [...fixed(name, knobs).seen]));
    const wanted = [
      ...['P0 blocked', 'P0 retry-after', 'P3 shed', 'P3 retry-after', 'chain-blocked', 'chain-unblocked', 'held by a 429 past the 15 s rule', 'late', 'a cycle later than two'],
      ...['clock ok', 'clock none', 'clock failed', 'clock ahead-of-feed', 'clock ahead-of-feed at the retry', 'clock ok at the retry'],
      ...['clock none before any time', 'clock ahead-of-feed before any time', 'clock ahead-of-feed at the retry before any time'],
      ...SIZES.flatMap((b) => [`rent ${String(b)}`, `rent ${String(b)} again`]),
      ...LADDER.map((l) => `marker at ${String(l)}`),
      ...['a poll denied', 'a poll longer than the spacing', 'the clock waits for the spacing'],
      ...['a step up', 'a rent past 25 h', 'a rent refused', 'a rent refused beside a known one'],
    ];
    assert.deepEqual(wanted.filter((w) => !seen.has(w)), []);
  });
});

describe('the rent book alone (P150)', () => {
  it('keeps a value exactly from a tenth of the formula up, says so, and gives each kept one for 25 h; a refused one changes nothing', () => {
    const met = { kept: 0, refused: 0, old: 0 };
    const size = fc.constantFrom(...SIZES);
    const step = fc.oneof(
      { weight: 5, arbitrary: fc.record({ bytes: size, off: fc.oneof(fc.constantFrom(-1n, 0n, 1n), fc.bigInt({ min: -80_000n, max: 5_000_000n })) }) },
      { weight: 3, arbitrary: fc.record({ pass: fc.oneof(fc.constantFrom(1, 25 * HOUR - 1, 25 * HOUR), fc.integer({ min: 0, max: 10 * HOUR })) }) },
    );
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 60 }), (steps) => {
        let now = START;
        const book = createRentBook({ mono: { nowMs: () => now } });
        const known = new Map<number, { readonly v: bigint; readonly at: number }>();
        for (const s of steps) {
          if ('pass' in s) {
            now += s.pass;
          } else {
            const v = formula(s.bytes) / 10n + s.off;
            const inTheHalf = v * 10n < formula(s.bytes) && (v + 1n) * 10n > formula(s.bytes) && formula(s.bytes) % 10n !== 0n;
            const given = v < 0n ? 0n : inTheHalf ? v + 1n : v; // 75,447 for 165 bytes: half a lamport under the tenth, left open
            const keeps = given * 10n >= formula(s.bytes);
            assert.equal(book.learn(s.bytes, lamports(given)), keeps, `${String(given)} for ${String(s.bytes)}`);
            if (keeps) {
              known.set(s.bytes, { v: given, at: now });
            }
            met[keeps ? 'kept' : 'refused'] += 1;
          }
          for (const bytes of SIZES) {
            const k = known.get(bytes);
            const young = k !== undefined && now - k.at < 25 * HOUR;
            met.old += k !== undefined && !young ? 1 : 0;
            assert.equal(book.rent.rentFor(bytes), young ? k.v : null, String(bytes));
          }
          assert.equal(book.rent.wsolHelperRent(), book.rent.rentFor(165));
        }
      }),
      { numRuns: 500 },
    );
    assert.ok(met.kept > 0 && met.refused > 0 && met.old > 0, JSON.stringify(met));
  });
});

const knobsArb: fc.Arbitrary<Knobs> = fc.record({
  seed: fc.integer(),
  forbidden: fc.constantFrom(0, 0, 1, 5),
  limited: fc.constantFrom(0, 0, 2, 20),
  broken: fc.constantFrom(0, 20, 150, 600),
  unjudged: fc.constantFrom(0, 50, 500),
  ahead: fc.constantFrom(0, 50, 300, 900),
  noTime: fc.constantFrom(0, 50, 300, 900),
  tooLarge: fc.constantFrom(0, 20, 100, 500),
  slow: fc.constantFrom(0, 100, 1_000),
  late: fc.constantFrom(0, 0, 1, 10),
  busy: fc.constantFrom(0, 100, 1_000),
  deadFrom: fc.constantFrom(48, 48, 48, 20),
  low: fc.constantFrom(0, 0, 300, 1_000),
});

describe('48 hours of both plans through the real governor, random', () => {
  it('no cap ever refuses a plan, and every answer is the design\'s', () => {
    fc.assert(
      fc.property(knobsArb, (knobs) => {
        const o = simulate(knobs);
        assert.deepEqual([capped(o, 'P0', P0_MAY).slice(0, 5), capped(o, 'P3', P3_MAY).slice(0, 5), o.wrong], [[], [], null]);
        assert.ok(o.mostSlots <= 6, String(o.mostSlots));
      }),
      { numRuns: 25, endOnFailure: true }, // a run is 48 hours: the seed and the knobs it prints are enough, no shrinking
    );
  });
});

describe('an hour with the P0 loop at 100 ms (P242), through the real governor', () => {
  const hour = (knobs: Knobs): Outcome => simulate(knobs, 1, 100);

  it('calm: a poll every 1.7 to 1.8 s, no denial', () => {
    const { refusals, wrong, asked, mostSlots } = hour(CALM);
    assert.deepEqual([refusals, wrong, mostSlots], [[], null, 6]);
    const polls = asked.get('poll') ?? 0;
    assert.ok(polls >= 1_980 && polls <= 2_118, String(polls));
  });

  it('never above 6 getSlot in any 10 s, no cap refuses a plan, a due clock is not starved, every answer is the design\'s', () => {
    // every answer near the longest there is, or none: the calls take longer than the spacing
    const slow = [{ ...CALM, seed: 21, slow: 1_000, ahead: 300 }, { ...CALM, seed: 22, broken: 1_000 }, { ...CALM, seed: 23, slow: 300, ahead: 900, noTime: 500, low: 1_000 }];
    const judge = (knobs: Knobs): void => {
      const o = hour(knobs);
      assert.deepEqual([capped(o, 'P0', P0_MAY).slice(0, 5), capped(o, 'P3', P3_MAY).slice(0, 5), o.wrong], [[], [], null]);
      assert.ok(o.mostSlots <= 6, String(o.mostSlots));
    };
    slow.forEach(judge);
    fc.assert(fc.property(knobsArb, judge), { numRuns: 100, endOnFailure: true });
  });
});

describe('the ladder, random', () => {
  it('the limit asked is a step of the ladder, moves by one step at most, and is the count by hand', () => {
    const result = fc.oneof({ weight: 8, arbitrary: fc.constant('ok' as const) }, { weight: 1, arbitrary: fc.constant('failed' as const) }, { weight: 1, arbitrary: fc.constant('too-large' as const) });
    fc.assert(
      fc.property(fc.array(result, { maxLength: 120 }), fc.array(result, { minLength: 2, maxLength: 7 }), (markers, others) => {
        const plan = createP3Plan();
        const limits: number[] = [];
        let now = 0.5;
        markers.forEach((r, i) => {
          for (const kind of ['marker', 'signer', 'fee-account'] as const) {
            const j = plan.next(now, { ready: true, pendingPools: 0 });
            assert.ok(j !== null && j.kind === kind, `${kind} at ${String(now)}`);
            if (j.kind === 'marker') {
              limits.push(j.limit);
            } else {
              assert.equal(j.limit, 100);
            }
            plan.done(j, kind === 'marker' ? r : (others[(i + kind.length) % others.length] as 'ok' | 'failed' | 'too-large'), now);
            now += 15_000;
          }
          now += 75_000;
        });
        limits.push(plan.markerLimit());
        // by hand, looking back: the good pages at this limit since the last step or page too large
        assert.equal(limits[0], 1_000);
        for (let i = 1; i < limits.length; i += 1) {
          const before = LADDER.indexOf(limits[i - 1] as 1_000);
          const r = markers[i - 1];
          let since = i - 1;
          while (since > 0 && limits[since - 1] === limits[i - 1] && markers[since - 1] !== 'too-large') {
            since -= 1;
          }
          const good = markers.slice(since, i).filter((m) => m === 'ok').length;
          const want = r === 'too-large' ? Math.min(before + 1, 3) : r === 'ok' && before > 0 && good >= 10 ? before - 1 : before;
          assert.equal(limits[i], LADDER[want], `after page ${String(i)} of ${markers.join(' ')}`);
        }
      }),
      { numRuns: 400 },
    );
  });
});
