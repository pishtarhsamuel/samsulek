// The address scan of plain data (PHASE3_DESIGN s.5.9, step 3b; C22, D13): assertNoAddress walks a value the bot is
// about to persist, log or alert, and refuses it when any string in it (a key included) looks like an address (step
// 8b's addressLike: a base58 run of 32 or more characters, or text over the scan's cap), unless the whole string is one
// of the record's own addresses named in `allow`. Anything it cannot see into (a log line, bytes, a map, a getter) is
// no plain data and is refused too; so is a value too deep or too large to walk. The error names the caller's label
// and the problem, never the text. Synthetic addresses built from bytes (the fixture scan). Written before the code.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Of } from '../../../src/core/encode.ts';
import { ADDRESS_SCAN_RULES, AddressError, MAX_SCAN_CHARS, assertNoAddress, type AddressProblem } from '../../../src/core/redact.ts';
import { decodeLogsResult, type UntrustedText } from '../../../src/chain/decode.ts';
import { parseLossless } from '../../../src/core/json.ts';

const key = (n: number): string => base58Of(Uint8Array.from({ length: 32 }, (_v, i) => (i * 7 + n) & 255));
const MINT = key(1);
const POOL = key(2);
const OTHER = key(3);
const SIG = base58Of(Uint8Array.from({ length: 64 }, (_v, i) => (i * 13 + 5) & 255));

/** The problem assertNoAddress refused with, or null when it passed. */
function problemOf(value: unknown, allow: readonly string[] = []): AddressProblem | null {
  try {
    assertNoAddress(value, allow, 'test row');
    return null;
  } catch (e) {
    assert.ok(e instanceof AddressError, `an AddressError, not ${String(e)}`);
    return e.problem;
  }
}

/** A log line as chain/decode.ts makes it: no plain data. */
function logLine(text: string): UntrustedText {
  const sig = base58Of(new Uint8Array(64).fill(9));
  const d = decodeLogsResult(parseLossless(`{"context":{"slot":5},"value":{"signature":"${sig}","err":null,"logs":${JSON.stringify([text])}}}`));
  assert.ok(d.ok);
  const line = d.value.logs[0];
  assert.ok(line !== undefined);
  return line;
}

describe('assertNoAddress: plain data without another address (D13; C22)', () => {
  it('numbers, booleans, null, bigints, short strings and codes pass, nested in arrays and objects, frozen or not, with or without a prototype', () => {
    const verdict = Object.freeze({
      verdict: 'reject',
      checks: Object.freeze([
        Object.freeze({ name: 'holders', result: 'reject', code: 'top10-high', numbers: Object.freeze({ top10Bps: 4_100, supply: '1000000000000000' }) }),
        { name: 'sell-probe', result: 'pass', code: null, numbers: {} },
      ]),
      slot: 385_000_000n,
      ruleVersion: 'v1',
      creatorKey: 'AbCdEfGhIjKlMnOpQrStUv', // a 22-character tag
      probe: { method: 'holder-sim', outcome: 'pass', attempts: 1, lossBps: 120, simSlot: 385_000_001n },
      ok: true,
      none: null,
      big: (1n << 64n) - 1n,
      neg: -3,
      float: 0.5,
    });
    for (const v of [verdict, [], {}, Object.create(null) as object, 0, true, null, 'reject', [[[1]]], { a: { b: { c: 'x' } } }]) {
      assert.equal(problemOf(v), null, JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x)));
    }
  });

  it('an address anywhere is refused: alone, in an object, in an array, deep down, or as a key (P)', () => {
    for (const v of [MINT, { mint: MINT }, [1, 2, MINT], { a: [{ b: { c: [OTHER] } }] }, { [OTHER]: 1 }, { a: { [MINT]: true } }, [{ x: SIG }]]) {
      assert.equal(problemOf(v), 'address');
    }
  });

  it('a 32-byte value inside text is refused, and so is any base58 run of 32 or more characters (P)', () => {
    for (const v of [`mint=${MINT};`, { note: `a ${OTHER} b` }, [`${SIG}`], { s: 'x'.repeat(32) }, { s: `${MINT}${MINT}` }]) {
      assert.equal(problemOf(v), 'address');
    }
    assert.equal(problemOf({ s: 'x'.repeat(31) }), null, '31 base58 characters are not an address');
    assert.equal(problemOf({ s: `${'x'.repeat(31)}-${'y'.repeat(31)}` }), null);
  });

  it('text over the scan\'s cap is refused unread (fail closed)', () => {
    assert.equal(problemOf({ s: '-'.repeat(MAX_SCAN_CHARS + 1) }), 'address');
    assert.equal(problemOf({ s: '-'.repeat(MAX_SCAN_CHARS) }), null);
  });

  it('a bigint is scanned as its decimal text: 32 or more base58 digits in a row are refused (fail closed)', () => {
    assert.equal(problemOf({ n: BigInt('1'.repeat(40)) }), 'address');
    assert.equal(problemOf({ n: BigInt(`1${'0'.repeat(40)}`) }), null, 'a zero is no base58 digit');
    assert.equal(problemOf({ n: (1n << 64n) - 1n }), null);
  });
});

describe('assertNoAddress: the record\'s own addresses (allow)', () => {
  it('the exact mint and pool pass as whole values; the same mint inside text, as a key, or another address does not (P)', () => {
    assert.equal(problemOf({ mint: MINT, pool: POOL, n: 1 }, [MINT, POOL]), null);
    assert.equal(problemOf([MINT, { pool: POOL }], [MINT, POOL]), null);
    assert.equal(problemOf({ mint: MINT, other: OTHER }, [MINT]), 'address');
    assert.equal(problemOf({ note: `mint ${MINT}` }, [MINT]), 'address', 'only the whole string');
    assert.equal(problemOf({ [MINT]: 1 }, [MINT]), 'address', 'never as a key');
    assert.equal(problemOf({ mint: `${MINT} ` }, [MINT]), 'address');
  });

  it('allow is a list of at most 4 canonical addresses: anything else is a TypeError that repeats none of it (P)', () => {
    assert.equal(ADDRESS_SCAN_RULES.maxAllow, 4);
    for (const allow of [['reject'], [MINT, 'x'.repeat(40)], [MINT, MINT.slice(0, 40)], [key(1), key(2), key(3), key(4), key(5)], [7], 'x', null, undefined]) {
      assert.throws(
        () => assertNoAddress({ n: 1 }, allow as unknown as readonly string[], 'test row'),
        (e: unknown) => e instanceof TypeError && !String((e as Error).message).includes('x'.repeat(40)),
      );
    }
    assert.doesNotThrow(() => assertNoAddress({ n: 1 }, [key(1), key(2), key(3), key(4)], 'test row'));
  });
});

describe('assertNoAddress: only plain data (the scan must see all of it)', () => {
  it('a log line (UntrustedText) is no plain data, whatever it holds (P)', () => {
    assert.equal(problemOf(logLine('Program log: ok')), 'not-plain');
    assert.equal(problemOf({ logs: [logLine(`Program log: ${MINT}`)] }), 'not-plain');
  });

  it('bytes, maps, sets, dates, class instances, functions, symbols and undefined are refused', () => {
    class Row {
      readonly n = 1;
    }
    for (const v of [new Uint8Array(32), new Map(), new Set([1]), new Date(0), new Row(), () => 1, Symbol('s'), undefined, { a: undefined }, [undefined], { f: () => 1 }]) {
      assert.equal(problemOf(v), 'not-plain', String(v));
    }
  });

  it("an array is plain only with Array's own prototype: a subclass (whose toJSON could write an address) or no prototype is refused (P)", () => {
    class Listed extends Array<string> {
      toJSON(): string {
        return MINT;
      }
    }
    const sub = Listed.from(['ok']);
    assert.equal(JSON.stringify({ v: sub }), JSON.stringify({ v: MINT }), 'what a writer would print');
    assert.equal(problemOf(sub), 'not-plain');
    assert.equal(problemOf({ list: sub }), 'not-plain');
    assert.equal(problemOf(Object.setPrototypeOf(['ok'], null)), 'not-plain');
    assert.equal(problemOf(['ok']), null);
  });

  it('an array longer than the budget is too large before its names are listed, a sparse one too (P)', () => {
    assert.equal(problemOf(new Array<number>(2 ** 32 - 1)), 'too-large');
    assert.equal(problemOf({ list: new Array<number>(ADDRESS_SCAN_RULES.maxValues) }), 'too-large');
    assert.equal(problemOf(new Array<number>(3)), 'not-plain', 'a short sparse array: its holes');
  });

  it('a getter is refused even when it returns clean text, and a symbol key, a hole or an extra array property too (P)', () => {
    const getter = Object.defineProperty({}, 'mint', { get: () => 'ok', enumerable: true });
    const symbolKey = { [Symbol('k')]: MINT };
    const hole = [1, , 3];
    const extra = Object.assign([1, 2], { more: 'x' });
    for (const v of [getter, symbolKey, hole, extra]) {
      assert.equal(problemOf(v), 'not-plain');
    }
  });

  it('an array\'s names are its indexes below its length and `length`, nothing else: a hole beside an extra key is refused, whatever the key (R1 security 1) (P)', () => {
    // one hole and one extra key keep the count of names at length + 1, so a count alone cannot see them
    const holed = (name: string, value: unknown): unknown[] => {
      const a: unknown[] = [1, 2, 3];
      delete a[1];
      Object.defineProperty(a, name, { value, enumerable: false, writable: true, configurable: true });
      assert.equal(Object.getOwnPropertyNames(a).length, a.length + 1, 'the count is unchanged');
      return a;
    };
    for (const name of [MINT, 'more', '01', '1.0', '-0', '+1', ' 1', '4294967295', 'NaN', 'Infinity']) {
      assert.equal(problemOf(holed(name, 'x')), 'not-plain', name.length > 20 ? 'an address as the key' : name);
      assert.equal(problemOf({ list: holed(name, 0) }), 'not-plain', `nested: ${name.length > 20 ? 'an address' : name}`);
    }
    // the canonical indexes of a whole array pass, a long one included
    assert.equal(problemOf(Array.from({ length: 12 }, (_v, i) => i)), null);
    assert.equal(problemOf([]), null);
  });

  it('a hidden (non-enumerable) property is scanned like any other', () => {
    const hidden = Object.defineProperty({ n: 1 }, 'h', { value: MINT, enumerable: false });
    assert.equal(problemOf(hidden), 'address');
    assert.equal(problemOf(Object.defineProperty({ n: 1 }, 'h', { value: 2, enumerable: false })), null);
  });
});

describe('assertNoAddress: bounded work', () => {
  it('at most 16 containers deep: 16 pass, 17 are refused; a cycle is refused (P)', () => {
    assert.equal(ADDRESS_SCAN_RULES.maxDepth, 16);
    const nest = (n: number): unknown => (n === 0 ? 1 : [nest(n - 1)]);
    assert.equal(problemOf(nest(16)), null);
    assert.equal(problemOf(nest(17)), 'too-large');
    const cycle: Record<string, unknown> = { n: 1 };
    cycle['self'] = cycle;
    assert.equal(problemOf(cycle), 'too-large');
  });

  it('at most 8,192 values, keys included: an array of 8,191 passes, 8,192 do not; a shared child counts each time it is reached (P)', () => {
    assert.equal(ADDRESS_SCAN_RULES.maxValues, 8_192);
    assert.equal(problemOf(new Array<number>(8_191).fill(0)), null);
    assert.equal(problemOf(new Array<number>(8_192).fill(0)), 'too-large');
    const keys = (n: number, v: unknown): Record<string, unknown> => Object.fromEntries(Array.from({ length: n }, (_x, i) => [`k${i}`, v]));
    assert.equal(problemOf(keys(4_095, 0)), null, '1 + 4,095 keys + 4,095 values');
    assert.equal(problemOf(keys(4_096, 0)), 'too-large');
    const leaf = keys(64, 0);
    assert.equal(problemOf(keys(64, keys(64, leaf))), 'too-large', 'a wide shared tree is walked, not trusted');
  });
});

describe('assertNoAddress: the error', () => {
  it('names the caller\'s label and the problem, never the text; the label is a fixed code-like text (P)', () => {
    let caught: unknown = null;
    try {
      assertNoAddress({ mint: MINT }, [], 'vet verdict');
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof AddressError);
    assert.equal(caught.name, 'AddressError');
    assert.equal(caught.problem, 'address');
    assert.ok(caught.message.includes('vet verdict'));
    assert.ok(!caught.message.includes(MINT) && !caught.message.includes(MINT.slice(0, 8)));
    for (const label of [MINT, '', 'Vet', 'a'.repeat(65), 'a\nb', 7]) {
      assert.throws(
        () => assertNoAddress({ n: 1 }, [], label as string),
        (e: unknown) => e instanceof TypeError && !(e as Error).message.includes(MINT),
      );
    }
  });
});
