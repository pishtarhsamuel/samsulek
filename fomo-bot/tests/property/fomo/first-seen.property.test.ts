// Property tests of fomo/first-seen.ts's FirstSeenBook (step 3g-2, PHASE3_DESIGN s.20.11, s.20.19). Written before the
// code (D14). Random sequences of see calls and lookups under a clock that runs forward, stands still, goes back, and
// gives NaN, infinities and non-numbers, checked after every step against a model:
// - a stamp is the reading of the mint's first accepted see and never changes while the mint is in the book;
// - a reading is accepted only when it is a finite number at or after the highest stamp so far (reading R14: the
//   "last one" of s.20.11 is the book's high-water mark, so it never stamps earlier than a time it already stamped);
// - firstSeenMono is null exactly for a mint never stamped or evicted; see never throws; size is the model's, never
//   above FIRST_SEEN_RULES.maxMints.
// The design gives no way to set a smaller cap, so the cap property fills a book to 20,000 for each run (few runs).
// Not pinned (s.20.11 is silent; the harness keeps clear of them): whether a see of a mint already in the book reads the
// clock at all (such a see gets a reading at the mark, never above it), and whether a lookup refreshes recency (the cap
// property looks only after its steps).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { MonoClock } from '../../../src/core/clock.ts';
import type { Address } from '../../../src/core/solana.ts';
import { FIRST_SEEN_RULES, FirstSeenBook } from '../../../src/fomo/first-seen.ts';
import { addr, synth } from '../../unit/fomo/flow-fixtures.ts';

class FakeMono implements MonoClock {
  reading: unknown = 0;
  nowMs(): number {
    return this.reading as number;
  }
}

const MINTS: Address[] = [];
function mintAt(i: number): Address {
  while (MINTS.length <= i) {
    MINTS.push(addr(synth('first-seen-property', MINTS.length)));
  }
  return MINTS[i] as Address;
}

const isReading = (r: unknown): r is number => typeof r === 'number' && Number.isFinite(r);

type Step = 'forward' | 'same' | 'back' | 'nan' | 'inf' | '-inf' | 'text' | 'bigint' | 'undefined';
const STEPS: readonly Step[] = ['forward', 'forward', 'forward', 'same', 'back', 'nan', 'inf', '-inf', 'text', 'bigint', 'undefined'];
const delta = fc.oneof(fc.integer({ min: 0, max: 1_000_000_000 }), fc.double({ min: 0, max: 1_000_000_000, noNaN: true }));
const POOL = 6;
const op = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('see' as const), m: fc.nat({ max: POOL - 1 }), step: fc.constantFrom(...STEPS), d: delta }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('look' as const), m: fc.nat({ max: POOL - 1 }) }) },
);

describe('FirstSeenBook: properties (s.20.11)', () => {
  it('random sees under a clock that runs, stands, goes back and breaks: stamps are the first accepted reading and never change; null exactly for never-stamped mints; size the model\'s', () => {
    fc.assert(
      fc.property(fc.array(op, { maxLength: 80 }), (ops) => {
        const clock = new FakeMono();
        const book = new FirstSeenBook(clock);
        const stamps = new Map<number, number>();
        let mark = Number.NEGATIVE_INFINITY; // the highest stamp so far
        let cur = 0; // where the clock stands
        for (const o of ops) {
          if (o.kind === 'look') {
            assert.equal(book.firstSeenMono(mintAt(o.m)), stamps.get(o.m) ?? null);
            continue;
          }
          let reading: unknown;
          switch (o.step) {
            case 'forward':
              cur += o.d;
              reading = cur;
              break;
            case 'same':
              reading = cur;
              break;
            case 'back':
              cur = Math.max(0, cur - o.d - 1);
              reading = cur;
              break;
            case 'nan':
              reading = Number.NaN;
              break;
            case 'inf':
              reading = Number.POSITIVE_INFINITY;
              break;
            case '-inf':
              reading = Number.NEGATIVE_INFINITY;
              break;
            case 'text':
              reading = String(cur);
              break;
            case 'bigint':
              reading = BigInt(Math.floor(cur));
              break;
            case 'undefined':
              reading = undefined;
              break;
          }
          const known = stamps.has(o.m);
          if (known && isReading(reading) && reading > mark) {
            reading = mark; // not pinned: whether a see of a known mint reads the clock (see the header)
          }
          clock.reading = reading;
          assert.doesNotThrow(() => book.see(mintAt(o.m)));
          if (!known && isReading(reading) && reading >= mark) {
            stamps.set(o.m, reading);
            mark = reading;
          }
          for (let m = 0; m < POOL; m += 1) {
            assert.equal(book.firstSeenMono(mintAt(m)), stamps.get(m) ?? null, `mint ${String(m)}`);
          }
          assert.equal(book.size(), stamps.size);
        }
      }),
      { numRuns: 400 },
    );
  });

  it('every stamp is a finite reading the book was given at a see of that mint, and stamps never decrease in the order they were made', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat({ max: POOL - 1 }), fc.oneof(fc.double({ min: 0, max: 1e9, noNaN: true }), fc.constant(Number.NaN))), { maxLength: 60 }), (seq) => {
        const clock = new FakeMono();
        const book = new FirstSeenBook(clock);
        const given = new Map<number, number[]>();
        const order: number[] = [];
        for (const [m, r] of seq) {
          const before = book.firstSeenMono(mintAt(m));
          clock.reading = before === null ? r : before; // a known mint: its own stamp, never above the mark (see the header)
          given.set(m, [...(given.get(m) ?? []), clock.reading as number]);
          book.see(mintAt(m));
          const after = book.firstSeenMono(mintAt(m));
          if (before === null && after !== null) {
            order.push(m);
          }
          if (before !== null) {
            assert.equal(after, before, 'a stamp never changes');
          }
        }
        const made = order.map((m) => book.firstSeenMono(mintAt(m)));
        for (let i = 0; i < made.length; i += 1) {
          const s = made[i];
          assert.ok(typeof s === 'number' && Number.isFinite(s));
          assert.ok((given.get(order[i] ?? -1) ?? []).includes(s), 'a reading given at a see of that mint');
          if (i > 0) {
            assert.ok(s >= (made[i - 1] ?? Number.NEGATIVE_INFINITY), 'never earlier than a stamp made before it');
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it(`at the cap (${String(FIRST_SEEN_RULES.maxMints)}): random new mints, sees of present and evicted mints and bad readings; null exactly for never-stamped and evicted mints, the least recently seen evicted, size never above the cap`, () => {
    const CAP = FIRST_SEEN_RULES.maxMints;
    assert.equal(CAP, 20_000);
    mintAt(CAP + 400); // build the mints once, outside the runs
    const step = fc.record({
      kind: fc.constantFrom('new', 'new', 'again', 'again', 'evicted', 'bad-new'),
      pick: fc.nat(),
      reading: fc.constantFrom('forward', 'forward', 'same', 'nan', 'back', 'inf'),
      d: fc.integer({ min: 0, max: 1_000 }),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 150, maxLength: 300 }), (steps) => {
        const clock = new FakeMono();
        const book = new FirstSeenBook(clock);
        const lru = new Map<number, number>(); // mint -> stamp, least recently seen first
        const evicted: number[] = [];
        const tried: number[] = []; // seen only with bad readings: never stamped
        let mark = Number.NEGATIVE_INFINITY;
        let next = 0;
        const accept = (m: number, r: number): void => {
          if (lru.size === CAP) {
            const [oldest] = lru.keys();
            if (oldest !== undefined) {
              lru.delete(oldest);
              evicted.push(oldest);
            }
          }
          lru.set(m, r);
          mark = r;
        };
        for (; next < CAP; next += 1) {
          clock.reading = next;
          book.see(mintAt(next));
          accept(next, next);
        }
        assert.equal(book.size(), CAP);
        for (const s of steps) {
          const present = [...lru.keys()];
          const back = evicted.filter((m) => !lru.has(m));
          let kind = s.kind;
          if (kind === 'evicted' && back.length === 0) {
            kind = 'new';
          }
          if (kind === 'again') {
            const m = present[s.pick % present.length] ?? 0;
            clock.reading = mark; // a good reading at the mark (not pinned: whether this see reads the clock)
            book.see(mintAt(m));
            const stamp = lru.get(m) ?? 0;
            lru.delete(m);
            lru.set(m, stamp);
          } else {
            const m = kind === 'evicted' ? (back[s.pick % back.length] ?? 0) : next++;
            const good = kind !== 'bad-new' && (s.reading === 'forward' || s.reading === 'same');
            const r = !good ? (s.reading === 'inf' ? Number.POSITIVE_INFINITY : s.reading === 'back' || kind === 'bad-new' ? mark - 1 - s.d : Number.NaN) : mark + (s.reading === 'forward' ? s.d : 0);
            clock.reading = r;
            book.see(mintAt(m));
            if (good) {
              accept(m, r);
            } else if (!lru.has(m) && !evicted.includes(m)) {
              tried.push(m);
            }
          }
          assert.equal(book.size(), lru.size);
          assert.ok(book.size() <= CAP);
        }
        for (let m = 0; m < next; m += 1) {
          assert.equal(book.firstSeenMono(mintAt(m)), lru.get(m) ?? null, `mint ${String(m)}`);
        }
        for (const m of [...evicted, ...tried]) {
          if (!lru.has(m)) {
            assert.equal(book.firstSeenMono(mintAt(m)), null);
          }
        }
      }),
      { numRuns: 4 },
    );
  });
});
