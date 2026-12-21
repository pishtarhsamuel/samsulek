// fomo/first-seen.ts (step 3g-2, PHASE3_DESIGN s.20.1 and s.20.11): the stream's first-seen source for the vet's age
// check. The book stamps its own clock's reading the first time it sees a mint; later sees only refresh the mint's place
// in the eviction order. A reading that is not a finite number at or after the last one is ignored (that mint stays
// unseen, fail closed). At most FIRST_SEEN_RULES.maxMints (20,000) mints: the least recently seen is evicted and is
// unseen again. isBook is true only for a real book (an ES private field, never a throw). Written before the code
// (D14). Mints are synthetic (tests/unit/fomo/flow-fixtures.ts synth, D13).
//
// Planted bugs (s.20.19, "P:"): the latest see kept instead of the first; a clock going back or NaN stamped anyway; the
// oldest stamped evicted instead of the least recently seen; recency not refreshed by a later see; a duck-typed isBook.
// The random sequences (monotonic, going back, NaN) are in tests/property/fomo/first-seen.property.test.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as firstSeenFile from '../../../src/fomo/first-seen.ts';
import { FIRST_SEEN_RULES, FirstSeenBook } from '../../../src/fomo/first-seen.ts';
import type { MonoClock } from '../../../src/core/clock.ts';
import type { Address } from '../../../src/core/solana.ts';
import type { FirstSeen } from '../../../src/safety/vet.ts';
import { addr, synth } from './flow-fixtures.ts';

/** A monotonic clock the test sets; any value, so a broken clock can be played. */
class FakeMono implements MonoClock {
  reading: unknown = 0;
  nowMs(): number {
    return this.reading as number;
  }
}

const CAP = 20_000;
const MINTS: Address[] = [];
/** The i-th synthetic mint (built once, kept: the eviction tests use 20,000 and more). */
function mintAt(i: number): Address {
  while (MINTS.length <= i) {
    MINTS.push(addr(synth('first-seen-mint', MINTS.length)));
  }
  return MINTS[i] as Address;
}

/** A book at `at`, with mints 0 .. n-1 seen at at, at + 1, ... (each a new millisecond). */
function filled(clock: FakeMono, n: number, at = 1_000): FirstSeenBook {
  const book = new FirstSeenBook(clock);
  for (let i = 0; i < n; i += 1) {
    clock.reading = at + i;
    book.see(mintAt(i));
  }
  return book;
}

describe('fomo/first-seen.ts: the module (s.20.1)', () => {
  it('exports FIRST_SEEN_RULES and FirstSeenBook and nothing else; the rules are exactly { maxMints: 20,000 }, frozen', () => {
    assert.deepEqual(Object.keys(firstSeenFile).sort(), ['FIRST_SEEN_RULES', 'FirstSeenBook']);
    assert.deepEqual({ ...FIRST_SEEN_RULES }, { maxMints: 20_000 });
    assert.ok(Object.isFrozen(FIRST_SEEN_RULES));
  });

  it('a book fits safety/vet.ts\'s FirstSeen, and no literal fits a FirstSeenBook (types; the type check is the test)', () => {
    const book = new FirstSeenBook(new FakeMono());
    const asVetSource: FirstSeen = book;
    assert.equal(asVetSource.firstSeenMono(mintAt(0)), null);
    // @ts-expect-error an ES private field makes the type nominal: a literal with the same members is no book
    const forged: FirstSeenBook = { see: (_m: Address): void => undefined, firstSeenMono: (_m: Address): number | null => 0, size: (): number => 0 };
    assert.equal(typeof forged, 'object');
  });
});

describe('FirstSeenBook: stamps (s.20.11)', () => {
  it('an unseen mint is null, and an empty book has size 0', () => {
    const book = new FirstSeenBook(new FakeMono());
    assert.equal(book.size(), 0);
    assert.equal(book.firstSeenMono(mintAt(0)), null);
    assert.equal(book.size(), 0, 'a lookup adds nothing');
  });

  it('the first see stamps the clock\'s reading at that see, exactly (a fraction kept); a later see keeps it (P: the latest kept); each mint counts once', () => {
    const clock = new FakeMono();
    clock.reading = 1_000;
    const book = new FirstSeenBook(clock);
    clock.reading = 1_234.5;
    book.see(mintAt(0));
    clock.reading = 5_000_000;
    assert.equal(book.firstSeenMono(mintAt(0)), 1_234.5, 'the see\'s reading, not the construction\'s or the lookup\'s');
    clock.reading = 99_999;
    book.see(mintAt(0));
    clock.reading = 7_000_000;
    book.see(mintAt(0));
    assert.equal(book.firstSeenMono(mintAt(0)), 1_234.5);
    assert.equal(book.size(), 1);
    clock.reading = 7_000_001;
    book.see(mintAt(1));
    assert.equal(book.firstSeenMono(mintAt(1)), 7_000_001);
    assert.equal(book.firstSeenMono(mintAt(0)), 1_234.5);
    assert.equal(book.size(), 2);
  });

  it('two mints in the same millisecond are both stamped (a reading at the last one is accepted)', () => {
    const clock = new FakeMono();
    const book = new FirstSeenBook(clock);
    clock.reading = 42;
    book.see(mintAt(0));
    book.see(mintAt(1));
    assert.equal(book.firstSeenMono(mintAt(0)), 42);
    assert.equal(book.firstSeenMono(mintAt(1)), 42);
    clock.reading = 0;
    const fromZero = new FirstSeenBook(clock);
    fromZero.see(mintAt(2));
    assert.equal(fromZero.firstSeenMono(mintAt(2)), 0, 'a first reading of 0 is a reading');
  });

  it('a clock going back is ignored: that mint stays unseen, the stamps already made stay (P: stamped anyway)', () => {
    const clock = new FakeMono();
    const book = new FirstSeenBook(clock);
    clock.reading = 5_000;
    book.see(mintAt(0));
    clock.reading = 4_999;
    book.see(mintAt(1));
    assert.equal(book.firstSeenMono(mintAt(1)), null);
    assert.equal(book.firstSeenMono(mintAt(0)), 5_000);
    assert.equal(book.size(), 1);
    clock.reading = 5_000;
    book.see(mintAt(1));
    assert.equal(book.firstSeenMono(mintAt(1)), 5_000, 'seen again at a good reading, it is stamped then');
  });

  it('after a reading that went back, a later one still below the highest stamp is ignored too: the book never stamps earlier than a time it already stamped (reading R14)', () => {
    const clock = new FakeMono();
    const book = new FirstSeenBook(clock);
    clock.reading = 5_000;
    book.see(mintAt(0));
    clock.reading = 4_000;
    book.see(mintAt(1));
    clock.reading = 4_500;
    book.see(mintAt(2));
    assert.equal(book.firstSeenMono(mintAt(1)), null);
    assert.equal(book.firstSeenMono(mintAt(2)), null);
    clock.reading = Number.NaN;
    book.see(mintAt(3));
    clock.reading = 10;
    book.see(mintAt(3));
    assert.equal(book.firstSeenMono(mintAt(3)), null, 'a NaN in between does not reset the mark');
    clock.reading = 5_001;
    book.see(mintAt(2));
    assert.equal(book.firstSeenMono(mintAt(2)), 5_001);
    assert.equal(book.size(), 2);
  });

  it('a reading that is not a finite number is ignored, and see never throws on it: NaN, Infinity, -Infinity, a numeric string, a bigint, undefined, null, an object (P: stamped anyway)', () => {
    const bad: readonly unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '6000', 6_000n, undefined, null, { valueOf: (): number => 6_000 }, [6_000], true];
    const clock = new FakeMono();
    const book = new FirstSeenBook(clock);
    clock.reading = 5_000;
    book.see(mintAt(0));
    bad.forEach((reading, i) => {
      clock.reading = reading;
      assert.doesNotThrow(() => book.see(mintAt(10 + i)));
      assert.equal(book.firstSeenMono(mintAt(10 + i)), null, `reading ${typeof reading}: ${String(reading)}`);
      assert.doesNotThrow(() => book.see(mintAt(0)));
      assert.equal(book.firstSeenMono(mintAt(0)), 5_000, 'an existing stamp is never moved by a bad reading');
    });
    assert.equal(book.size(), 1);
    clock.reading = 6_000;
    book.see(mintAt(10));
    assert.equal(book.firstSeenMono(mintAt(10)), 6_000);
    assert.equal(book.size(), 2);
  });

  it('a later see with a clock gone back or broken never changes an existing stamp', () => {
    const clock = new FakeMono();
    const book = new FirstSeenBook(clock);
    clock.reading = 5_000;
    book.see(mintAt(0));
    for (const reading of [1, 0, Number.NaN, 4_999.999, Number.POSITIVE_INFINITY, 9_000]) {
      clock.reading = reading;
      book.see(mintAt(0));
      assert.equal(book.firstSeenMono(mintAt(0)), 5_000);
    }
  });

  it('books are independent: two books on one clock keep their own stamps', () => {
    const clock = new FakeMono();
    const a = new FirstSeenBook(clock);
    const b = new FirstSeenBook(clock);
    clock.reading = 100;
    a.see(mintAt(0));
    clock.reading = 200;
    b.see(mintAt(0));
    assert.equal(a.firstSeenMono(mintAt(0)), 100);
    assert.equal(b.firstSeenMono(mintAt(0)), 200);
    assert.equal(a.firstSeenMono(mintAt(1)), null);
  });
});

describe('FirstSeenBook: at most 20,000 mints, the least recently seen evicted (s.20.11)', () => {
  it('20,000 fit; one more evicts the least recently seen (here also the oldest), which is unseen again; size stays 20,000', () => {
    const clock = new FakeMono();
    const book = filled(clock, CAP);
    assert.equal(book.size(), CAP);
    clock.reading = 50_000;
    book.see(mintAt(CAP));
    assert.equal(book.size(), CAP);
    assert.equal(book.firstSeenMono(mintAt(0)), null);
    assert.equal(book.firstSeenMono(mintAt(CAP)), 50_000);
    assert.equal(book.firstSeenMono(mintAt(1)), 1_001);
    assert.equal(book.firstSeenMono(mintAt(CAP - 1)), 1_000 + CAP - 1);
  });

  it('a later see refreshes recency: the oldest stamp, seen again, stays with its first stamp and the next least recent goes (P: oldest stamped evicted; recency not refreshed)', () => {
    const clock = new FakeMono();
    const book = filled(clock, CAP);
    clock.reading = 40_000;
    book.see(mintAt(0)); // the oldest stamp, now the most recently seen
    clock.reading = 50_000;
    book.see(mintAt(CAP));
    assert.equal(book.size(), CAP);
    assert.equal(book.firstSeenMono(mintAt(0)), 1_000, 'kept, with its first stamp');
    assert.equal(book.firstSeenMono(mintAt(1)), null, 'the least recently seen is gone');
    assert.equal(book.firstSeenMono(mintAt(2)), 1_002);
    clock.reading = 50_001;
    book.see(mintAt(CAP + 1));
    assert.equal(book.firstSeenMono(mintAt(2)), null, 'then the next one');
    assert.equal(book.firstSeenMono(mintAt(0)), 1_000);
  });

  it('500 more new mints: size stays 20,000 and exactly the 500 least recently seen are gone, in order', () => {
    const clock = new FakeMono();
    const book = filled(clock, CAP);
    // refresh every tenth of the first 1,000: they leave last
    clock.reading = 30_000;
    for (let i = 0; i < 1_000; i += 10) {
      book.see(mintAt(i));
    }
    for (let j = 0; j < 500; j += 1) {
      clock.reading = 40_000 + j;
      book.see(mintAt(CAP + j));
      assert.equal(book.size(), CAP);
    }
    // the order of leaving: the 900 unrefreshed of 0..999 first (oldest first), so 500 of those
    const unrefreshed = Array.from({ length: 1_000 }, (_v, i) => i).filter((i) => i % 10 !== 0);
    const gone = new Set(unrefreshed.slice(0, 500));
    for (let i = 0; i < 1_000; i += 1) {
      assert.equal(book.firstSeenMono(mintAt(i)), gone.has(i) ? null : 1_000 + i, `mint ${String(i)}`);
    }
    for (let j = 0; j < 500; j += 1) {
      assert.equal(book.firstSeenMono(mintAt(CAP + j)), 40_000 + j);
    }
  });

  it('at the cap, a new mint seen with a bad reading changes nothing: no eviction, the mint unseen (reading R15)', () => {
    const clock = new FakeMono();
    const book = filled(clock, CAP);
    for (const reading of [Number.NaN, 500, Number.POSITIVE_INFINITY]) {
      clock.reading = reading;
      book.see(mintAt(CAP));
      assert.equal(book.size(), CAP);
      assert.equal(book.firstSeenMono(mintAt(CAP)), null);
      assert.equal(book.firstSeenMono(mintAt(0)), 1_000, 'the least recently seen is still there');
    }
  });

  it('an evicted mint seen again is stamped anew at that see (it was unseen: too-young again)', () => {
    const clock = new FakeMono();
    const book = filled(clock, CAP);
    clock.reading = 50_000;
    book.see(mintAt(CAP)); // evicts mint 0
    assert.equal(book.firstSeenMono(mintAt(0)), null);
    clock.reading = 60_000;
    book.see(mintAt(0)); // evicts mint 1, and mint 0 comes back with a new stamp
    assert.equal(book.firstSeenMono(mintAt(0)), 60_000);
    assert.equal(book.firstSeenMono(mintAt(1)), null);
    assert.equal(book.size(), CAP);
  });
});

describe('FirstSeenBook.isBook: a real book only, never a throw (s.20.1, s.20.11)', () => {
  it('true for a real book; false for a literal with the same members, a proxy of a book, an object on its prototype, null and every other value, and never a throw (P: a duck-typed check)', () => {
    const book = new FirstSeenBook(new FakeMono());
    assert.equal(FirstSeenBook.isBook(book), true);
    const lookalike = { see: (_m: Address): void => undefined, firstSeenMono: (_m: Address): number | null => 0, size: (): number => 0 };
    const revocable = Proxy.revocable(book, {});
    revocable.revoke();
    const hostile = new Proxy(
      {},
      {
        get: (): never => {
          throw new Error('get');
        },
        has: (): never => {
          throw new Error('has');
        },
        getPrototypeOf: (): never => {
          throw new Error('getPrototypeOf');
        },
        ownKeys: (): never => {
          throw new Error('ownKeys');
        },
      },
    );
    const throwingGetters = Object.defineProperty({}, 'see', {
      get: (): never => {
        throw new Error('see');
      },
    });
    const notBooks: readonly (readonly [string, unknown])[] = [
      ['a literal with the same members', lookalike],
      ['an object on its prototype', Object.create(FirstSeenBook.prototype)],
      ['an object on its prototype with the same members', Object.assign(Object.create(FirstSeenBook.prototype) as object, lookalike)],
      ['an object whose prototype is a book', Object.create(book)],
      ['a proxy of a book', new Proxy(book, {})],
      ['a proxy of a book that claims its prototype', new Proxy(book, { getPrototypeOf: () => FirstSeenBook.prototype, has: () => true })],
      ['a revoked proxy of a book', revocable.proxy],
      ['a proxy whose traps throw', hostile],
      ['an object whose getter throws', throwingGetters],
      ['the class itself', FirstSeenBook],
      ['its prototype', FirstSeenBook.prototype],
      ['a function returning a book', (): FirstSeenBook => book],
      ['an array holding a book', [book]],
      ['an object holding a book', { book }],
      ['null', null],
      ['undefined', undefined],
      ['a number', 0],
      ['a bigint', 1n],
      ['a string', 'book'],
      ['a boolean', true],
      ['a symbol', Symbol('book')],
    ];
    for (const [what, x] of notBooks) {
      let answer: unknown = 'threw';
      assert.doesNotThrow(() => {
        answer = FirstSeenBook.isBook(x);
      }, what);
      assert.equal(answer, false, what);
    }
  });

  // main session, reading R18: a subclass holds the private field too, and its override would answer the vet's age check
  it('false for a subclass of the book, whatever it overrides: its answer could be earlier than the first see (P: the private field checked alone)', () => {
    class Earlier extends FirstSeenBook {
      override firstSeenMono(_mint: Address): number | null {
        return 0;
      }
    }
    class Plain extends FirstSeenBook {}
    const earlier: FirstSeenBook = new Earlier(new FakeMono());
    assert.equal(earlier.firstSeenMono(mintAt(0)), 0, 'the override answers');
    assert.equal(FirstSeenBook.isBook(earlier), false);
    assert.equal(FirstSeenBook.isBook(new Plain(new FakeMono())), false);
    assert.equal(FirstSeenBook.isBook(new FirstSeenBook(new FakeMono())), true);
  });

  it('a book is frozen: no member can be replaced or added and its prototype cannot be swapped (s.20.1: every returned object is frozen; reading R17)', () => {
    const book = new FirstSeenBook(new FakeMono());
    assert.ok(Object.isFrozen(book));
    assert.throws(() => {
      (book as unknown as { firstSeenMono: unknown }).firstSeenMono = (): number => 0;
    }, TypeError);
    assert.throws(() => Object.setPrototypeOf(book, { firstSeenMono: (): number => 0 }), TypeError);
    assert.equal(book.firstSeenMono(mintAt(0)), null);
    assert.equal(FirstSeenBook.isBook(book), true, 'a frozen book is still a book');
  });
});
