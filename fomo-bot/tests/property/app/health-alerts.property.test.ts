// Property tests of step 3h-3 (PHASE3_DESIGN s.21.7, s.21.8, s.21.12): app/health-alerts.ts's limiter, health.ts's breaker
// messages and app/vet-tally.ts. Written before the code (D14). Synthetic keys only, hand clocks, no network.
// 1. the limiter equals a model at any mix of keys, times, unreadable clocks and sinks that throw: never two messages of
//    a key within 600,000 ms, every held one counted, a sink's throw always in the latch (P: limited by code, `>`);
// 2. for any history the breaker messages are the change log's trips, told once each: an open for the first line of a trip,
//    a clear for its end, never one of the start's five that closed before 900,000 ms (P: a re-opening told again);
// 3. a verdict with addresses, signatures or tags in every text there is leaves none of them in counts() (P: a part taken
//    as it is). Since P151 a text of 22 characters never fits, so a tag of small letters and digits only is one of them.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { createAlertLimiter, type AlertKey } from '../../../src/app/health-alerts.ts';
import { createHealth, type BreakerKey, type Health } from '../../../src/app/health.ts';
import { createVetTally } from '../../../src/app/vet-tally.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { VetRequest, VetVerdict } from '../../../src/safety/vet.ts';
import { CLOSED, DENIED, KEYS, M0, OPEN, STALE, calm, counts, event, goodWorld, outcome, sourcesOf, type World } from '../../unit/app/health-fixtures.ts';
import { NAMES, creatorOf, holderOwnerOf, mintOf, verdictOf } from '../../unit/safety/vet-fixtures.ts';

const EVERY = 600_000;

// ---------------------------------------------------------------- 1. the limiter

describe('1. the limiter equals its model', () => {
  const KEYED: readonly (readonly [AlertKey, AlertKey])[] = [
    ['chain-p0-blind', 'chain-p0-blind:getSlot'],
    ['chain-p0-blind', 'chain-p0-blind:getMultipleAccounts'],
    ['logs-missing', 'logs-missing'],
  ];
  type Op =
    | { readonly do: 'send'; readonly which: number; readonly bare: boolean }
    | { readonly do: 'pass'; readonly ms: number }
    | { readonly do: 'clock'; readonly to: 'reads' | 'throws' | 'NaN' }
    | { readonly do: 'sink'; readonly throws: boolean };
  const op: fc.Arbitrary<Op> = fc.oneof(
    { weight: 6, arbitrary: fc.record({ do: fc.constant('send' as const), which: fc.nat({ max: 2 }), bare: fc.boolean() }) },
    { weight: 4, arbitrary: fc.record({ do: fc.constant('pass' as const), ms: fc.oneof(fc.constantFrom(1, EVERY - 1, EVERY), fc.integer({ min: 0, max: EVERY + 10 })) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant('clock' as const), to: fc.constantFrom('reads' as const, 'reads' as const, 'throws' as const, 'NaN' as const) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant('sink' as const), throws: fc.boolean() }) },
  );

  it('any mix of keys, times, clocks and throws', () => {
    fc.assert(
      fc.property(fc.array(op, { minLength: 1, maxLength: 80 }), (ops) => {
        let mono = M0;
        let clock: 'reads' | 'throws' | 'NaN' = 'reads';
        let sinkThrows = false;
        let got = 0;
        let latched = 0;
        const l = createAlertLimiter({
          mono: {
            nowMs: () => {
              if (clock === 'throws') {
                throw new Error('no clock');
              }
              return clock === 'NaN' ? Number.NaN : mono;
            },
          },
          alerts: {
            alert: () => {
              got += 1;
              if (sinkThrows) {
                throw new Error('no sink');
              }
            },
          },
          latch: { set: () => void (latched += 1) },
        });
        /** Per key: when its count began; null while no readable clock has begun it. */
        const since = new Map<AlertKey, number | null>();
        let held = 0;
        let thrown = 0;
        for (const o of ops) {
          if (o.do === 'pass') {
            mono += o.ms;
          } else if (o.do === 'clock') {
            clock = o.to;
          } else if (o.do === 'sink') {
            sinkThrows = o.throws;
          } else {
            const [code, given] = KEYED[o.which] as (typeof KEYED)[number];
            const key = o.bare ? code : given;
            const now: number | null = clock === 'reads' ? mono : null;
            const from: number | null | undefined = since.get(key);
            const goes: boolean = from === undefined || (from !== null && now !== null && now - from >= EVERY);
            if (goes) {
              since.set(key, now);
            } else if (from === null && now !== null) {
              since.set(key, now);
            }
            const before = got;
            const answer = o.bare ? l.send({ code, severity: 'warn' }) : l.send({ code, severity: 'warn' }, key);
            assert.equal(got - before, goes ? 1 : 0, `${key} at ${mono - M0}`);
            assert.equal(answer, goes && !sinkThrows);
            held += goes ? 0 : 1;
            thrown += goes && sinkThrows ? 1 : 0;
          }
          assert.equal(l.suppressed(), held);
          assert.equal(latched, thrown);
        }
      }),
      { numRuns: 1_000, examples: [[[{ do: 'send', which: 0, bare: false }, { do: 'send', which: 1, bare: false }, { do: 'pass', ms: EVERY - 1 }, { do: 'send', which: 0, bare: false }, { do: 'pass', ms: 1 }, { do: 'send', which: 0, bare: false }]]] },
    );
  });
});

// ---------------------------------------------------------------- 2. the breakers' messages

describe('2. each trip of the change log is told once: its open, then its clear', () => {
  const START: readonly BreakerKey[] = ['data-stale', 'fomo-signal', 'rpc-errors', 'cluster', 'clock'];
  /** What can happen; each by its number, so that a run shrinks well. */
  const DO: readonly (readonly [string, (w: World, h: Health) => void])[] = [
    ['blocked', (_w, h) => h.event(event('chain-blocked'))],
    ['unblocked', (_w, h) => h.event(event('chain-unblocked'))],
    ['cluster ok', (_w, h) => h.clusterOk()],
    ['signal open', (_w, h) => h.signal(OPEN)],
    ['signal closed', (_w, h) => h.signal(CLOSED)],
    ['layout newer', (_w, h) => h.notes.layoutNewer('pumpswap')],
    ['builder suspect', (_w, h) => h.notes.builderSuspect('pump-curve')],
    ['feed unknown', (_w, h) => h.ingested(counts(), true, false)],
    ['no leg read', (_w, h) => h.ingested(counts({ legs: 10 }), true, true)],
    ['legs read', (_w, h) => h.ingested(counts({ legs: 10, decoded: 10 }), true, true)],
    ['unknown event', (_w, h) => h.ingested(counts({ pump: 1 }), true, true)], // one opens VENUE_CHANGED (P143)
    ['over the limit', (_w, h) => h.ingested(counts({ notes: 100, legs: 10, decoded: 10, over: 1 }), true, true)], // the limiter's (P147), no breaker's
    ['p0 denied', (_w, h) => h.outcomes.outcome(outcome(DENIED, 'P0'))],
    ['stale answer', (_w, h) => h.outcomes.outcome(outcome(STALE))],
    ['answers', (_w, h) => { for (let i = 0; i < 20; i += 1) { h.outcomes.outcome(outcome(null)); } }],
    ['threw', (_w, h) => h.threw('tick')],
    ['stream down', (w) => { w.state = 'backoff'; }],
    ['stream up', (w) => { w.state = 'live'; }],
    ['clock wrong', (w) => { w.verdict = 'wall-mono-drift'; }],
    ['clock right', (w) => { w.verdict = 'trusted'; }],
  ];
  type Ev = { readonly pass: number; readonly what: number; readonly look: 'step' | 'breakers' | 'none' };
  const ev: fc.Arbitrary<Ev> = fc.record({
    pass: fc.oneof({ weight: 3, arbitrary: fc.integer({ min: 0, max: 5_000 }) }, { weight: 3, arbitrary: fc.constantFrom(60_000, 299_999, 300_000, 600_000) }, { weight: 1, arbitrary: fc.constantFrom(1_800_000, 2_100_000) }),
    what: fc.nat({ max: DO.length - 1 }),
    look: fc.constantFrom('step' as const, 'step' as const, 'breakers' as const, 'none' as const),
  });
  const at = (name: string): number => DO.findIndex(([n]) => n === name);
  const cycleExample: readonly Ev[] = [
    { pass: 0, what: at('layout newer'), look: 'step' },
    { pass: 1_900_000, what: at('layout newer'), look: 'step' }, // quiet, then open again: the same trip
    { pass: 2_100_000, what: at('legs read'), look: 'step' },
    { pass: 1_000, what: at('layout newer'), look: 'step' },
  ];

  /** The change log as trips: [first why, whether it ended]. */
  const tripsOf = (w: World, key: BreakerKey): readonly { readonly why: string; ended: boolean }[] => {
    const trips: { why: string; ended: boolean }[] = [];
    let inTrip = false;
    for (const c of w.log) {
      const name = c.breaker.toLowerCase().replaceAll('_', '-');
      if ((c.venue === null ? name : `${name}:${c.venue}`) !== key) {
        continue;
      }
      if (c.to === 'open' && !inTrip) {
        trips.push({ why: c.why, ended: false });
        inTrip = true;
      } else if (c.to === 'closed') {
        inTrip = false;
        const last = trips.at(-1);
        if (last !== undefined) {
          last.ended = true;
        }
      }
    }
    return trips;
  };
  const messagesOf = (w: World, key: BreakerKey): readonly (readonly [string, readonly string[]])[] =>
    w.alerts.filter((a) => a.code === `breaker-open:${key}` || a.code === `breaker-clear:${key}`).map((a) => [a.code.startsWith('breaker-open:') ? 'open' : 'clear', a.codes ?? []]);
  const wanted = (trips: readonly { readonly why: string; readonly ended: boolean }[]): readonly (readonly [string, readonly string[]])[] =>
    trips.flatMap((t) => [['open', [t.why]] as const, ...(t.ended ? [['clear', []] as const] : [])]);

  const play = (w: World, h: Health, events: readonly Ev[]): void => {
    for (const e of events) {
      w.pass(e.pass);
      DO[e.what]?.[1](w, h);
      if (e.look !== 'none') {
        h[e.look]();
      }
    }
    h.step();
  };

  it('from ten good minutes on: exactly the trips, in order, with the reason of their first line; nothing else straight to the sink', () => {
    fc.assert(
      fc.property(fc.array(ev, { minLength: 1, maxLength: 40 }), (events) => {
        const { w, h } = calm();
        play(w, h, events);
        for (const key of KEYS) {
          assert.deepEqual(messagesOf(w, key), wanted(tripsOf(w, key)), key);
        }
        assert.ok(w.alerts.every((a) => a.code.startsWith('breaker-')));
        assert.ok(w.sent.every((s) => !s.alert.code.startsWith('breaker-')));
      }),
      { numRuns: 400, examples: [[cycleExample as Ev[]]] },
    );
  });

  it("from the start: a start breaker's first trip is told only when it was open at 900,000 ms or later; every later trip as any other", () => {
    let toldLate = 0;
    let neverTold = 0;
    fc.assert(
      fc.property(fc.array(ev, { minLength: 1, maxLength: 40 }), fc.constantFrom('good' as const, 'bad' as const), (events, start) => {
        const w = goodWorld();
        if (start === 'bad') {
          w.verdict = 'no-reading';
        }
        const h = createHealth(sourcesOf(w));
        const openLate = new Set<BreakerKey>(); // open after a look at 900,000 ms or later, still in the first trip
        const between = new Set<BreakerKey>(); // open and quiet again within one such look: said or not, both are right
        const lines = new Map<BreakerKey, number>(START.map((key) => [key, 1])); // the start's own line
        const note = (): void => {
          for (const key of START) {
            const mine = w.log.filter((c) => `${c.breaker.toLowerCase().replaceAll('_', '-')}` === key && c.venue === null);
            const seen = lines.get(key) ?? 0;
            lines.set(key, mine.length);
            if (mine.some((c) => c.to === 'closed')) {
              continue; // its first trip is over
            }
            if (w.mono >= M0 + 900_000 && mine.at(-1)?.to === 'open') {
              openLate.add(key);
            } else if (w.mono >= M0 + 900_000 && mine.slice(seen).some((c) => c.to === 'open')) {
              between.add(key);
            }
          }
        };
        for (const e of events) {
          const to = M0 + 900_000 - w.mono;
          if (to > 0 && to <= e.pass) {
            w.pass(to); // the health loop looks every second: here at least at the moment that decides
            h.step();
            note();
            w.pass(e.pass - to);
          } else {
            w.pass(e.pass);
          }
          DO[e.what]?.[1](w, h);
          if (e.look !== 'none') {
            h[e.look]();
            note();
          }
        }
        h.step();
        note();
        for (const key of KEYS) {
          const got = messagesOf(w, key);
          const trips = tripsOf(w, key);
          if (!START.includes(key)) {
            assert.deepEqual(got, wanted(trips), key);
            continue;
          }
          const [first, ...rest] = trips;
          assert.ok(first !== undefined, `${key} begins open`);
          const later = wanted(rest);
          const own = got.slice(0, got.length - later.length);
          assert.deepEqual(got.slice(own.length), later, `${key}: its later trips`);
          if (openLate.has(key)) {
            assert.deepEqual(own.map(([k]) => k), first.ended ? ['open', 'clear'] : ['open'], `${key}: open at 900,000 ms or later`);
            toldLate += 1;
          } else if (between.has(key)) {
            assert.deepEqual(own.map(([k]) => k), ['open', 'clear'].slice(0, own.length), `${key}: at most its open and its clear`);
          } else {
            assert.deepEqual(own, [], `${key}: never open from 900,000 ms on`);
            neverTold += 1;
          }
        }
      }),
      { numRuns: 400, examples: [[[{ pass: 950_000, what: at('answers'), look: 'step' }], 'bad'], [[{ pass: 10_000, what: at('cluster ok'), look: 'step' }], 'good']] },
    );
    assert.ok(toldLate > 0 && neverTold > 0, `${toldLate} told, ${neverTold} not`);
  });
});

// ---------------------------------------------------------------- 3. no address in the counts

describe('3. counts() holds no address, signature or tag, whatever the verdicts hold', () => {
  const index = fc.nat({ max: 5_000 });
  const secretly: fc.Arbitrary<string> = fc.oneof(
    index.map((i) => mintOf(i) as string),
    index.map((i) => creatorOf(i) as string),
    index.map((i) => holderOwnerOf(i) as string),
    fc.uint8Array({ minLength: 64, maxLength: 64 }).map((b) => base58Of(Uint8Array.from(b, (x) => (x === 0 ? 1 : x)))), // a signature's form
    fc.uint8Array({ minLength: 16, maxLength: 16 }).map((b) => Buffer.from(b).toString('base64url')), // a tag's
    fc.tuple(fc.string({ unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789-'), minLength: 21, maxLength: 21 }), fc.constantFrom('g', 'w')).map(([t, end]) => `${t}${end}`), // about 5 tags in a million
  );
  const mixed = fc.oneof({ weight: 3, arbitrary: secretly }, { weight: 1, arbitrary: fc.constantFrom('batch', 'timeout', 'none-fit', 'header') });
  const numbers = fc.record({
    program: mixed, source: mixed, read: mixed, why: mixed, refused: mixed, type: mixed, code: mixed, mayhem: mixed, lossBps: fc.oneof(mixed, fc.integer({ min: -20_000, max: 20_000 })),
    moveBps: mixed, bytes: fc.constantFrom(357, 356),
  }, { requiredKeys: [] });
  const check = fc.record({
    name: fc.constantFrom(...NAMES),
    result: fc.constantFrom('pass', 'reject', 'error'),
    code: fc.oneof({ weight: 2, arbitrary: fc.constantFrom('probe-no-holder', 'read-failed', 'tlv-malformed') }, { weight: 1, arbitrary: secretly }),
    numbers: fc.tuple(numbers, fc.dictionary(secretly, fc.integer({ min: 0, max: 30 }), { maxKeys: 3 })).map(([n, extra]) => ({ ...extra, ...n })),
  });
  const verdict = fc.record({
    texts: fc.array(secretly, { minLength: 5, maxLength: 5 }),
    checks: fc.array(check, { maxLength: 5 }),
    busy: fc.oneof({ weight: 5, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: secretly }),
  });
  const KEY = /^[a-z0-9-]{1,21}(:[a-z0-9-]{1,21})*$/;

  it('addresses, signatures and tags as texts, codes, busy words and the names of numbers', async () => {
    let keys = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(verdict, { minLength: 1, maxLength: 8 }), async (verdicts) => {
        const tally = createVetTally({ mono: { nowMs: () => M0 } });
        const answers = verdicts.map(({ texts, checks, busy }, i) =>
          verdictOf({ mint: texts[0], pool: texts[1], creatorKey: texts[2], reason: texts[3], ruleVersion: texts[4], verdict: 'reject', busy, checks: Object.freeze(checks.map((c) => Object.freeze({ ...c, numbers: Object.freeze(c.numbers) }))) }, i),
        );
        let at = 0;
        const s = tally.wrap({ vet: () => Promise.resolve(answers[at++] as VetVerdict), voidVenue: () => undefined, voidAll: () => undefined });
        for (const a of answers) {
          assert.equal(await s.vet({} as VetRequest), a);
        }
        const got = tally.counts();
        assert.equal(got.vets, answers.length);
        assertNoAddress(got, [], 'the vet counts');
        const text = JSON.stringify(got);
        const planted = verdicts.flatMap(({ texts, checks, busy }) => [
          ...texts, ...(busy === null ? [] : [busy]), ...checks.flatMap((c) => [c.code, ...Object.keys(c.numbers), ...Object.values(c.numbers).filter((v) => typeof v === 'string')]),
        ]);
        for (const p of planted.filter((x) => x.length > 20)) {
          assert.ok(!text.includes(p), `${p.slice(0, 6)}... is in the counts`);
        }
        for (const k of Object.keys(got.codes)) {
          assert.match(k, KEY);
          keys += 1;
        }
        for (const n of [got.lossBps.highest, got.moveBps.highest]) {
          assert.ok(n === null || (Number.isInteger(n) && Math.abs(n) <= 10_000));
        }
      }),
      { numRuns: 300 },
    );
    assert.ok(keys > 0, 'some were counted');
  });
});
