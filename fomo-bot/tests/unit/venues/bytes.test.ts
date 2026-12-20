// venues/bytes.ts accountBytes and the decoders' "never throws" (review R2, part 2, security 1): a view whose buffer is
// detached or shrunk under it, and a Proxy of a Uint8Array, make `new Uint8Array(data)` throw; accountBytes answers
// null instead, so every decoder that copies through it answers null (malformed) and never throws. Only our own code
// can hand these in today; the decoders' contract is "never throws" on any input.
//
// Review R3's fix round, tests first (D14; security 2 of the R3 security-auditor row in docs/REVIEWS.md): a Proxy of a
// Uint8Array passes `instanceof`, and one whose get trap supplies its own Symbol.iterator (or hides it and supplies
// `length` and the indexes) made `new Uint8Array(data)` copy bytes the trap chose. accountBytes now answers null for any
// Proxy (whatever its traps supply: an iterator, length, buffer, byteLength), and for any object that is not a real
// typed-array view (one made from Uint8Array.prototype with its own iterator passes `instanceof` too), and for a view of
// another element type; it still copies a real Uint8Array by its own bytes (whatever its own iterator or length
// property say), a subarray, a Buffer and a real subclass, always into a buffer of its own; never a throw.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Address } from '../../../src/core/solana.ts';
import { accountBytes } from '../../../src/venues/bytes.ts';
import { decodeCurveTradeEvent, decodeSwapSellEvent } from '../../../src/venues/events.ts';
import { decodeFeeConfig } from '../../../src/venues/fee-config.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { decodeCurve, decodePumpGlobal } from '../../../src/venues/pump-curve.ts';
import { decodeSwapGlobalConfig, decodeSwapPool } from '../../../src/venues/pumpswap.ts';
import { decodeMintBase, decodeTokenAccountBase } from '../../../src/venues/spl.ts';
import { buildSellEvent, buildTradeEvent } from './event-layouts.ts';
import { buildCurve, buildFeeConfig, buildMint, buildPumpGlobal, buildSwapGlobalConfig, buildSwapPool, buildTokenAccount } from './layouts.ts';

/** A view of 200 bytes whose buffer has been moved away (detached). */
function detached(): Uint8Array {
  const buffer = new ArrayBuffer(200);
  const view = new Uint8Array(buffer);
  buffer.transfer(); // the old buffer is detached: its views read as length 0 and refuse to be copied
  return view;
}

/** A view of 100 bytes at offset 50 of a resizable buffer that then shrinks to 60 bytes (out of bounds). */
function outOfBounds(): Uint8Array {
  const buffer = new ArrayBuffer(200, { maxByteLength: 400 });
  const view = new Uint8Array(buffer, 50, 100);
  buffer.resize(60);
  return view;
}

/** A Proxy of a 200-byte Uint8Array: `instanceof Uint8Array` holds, but it is not a typed array to copy. */
const proxied = (): Uint8Array => new Proxy(new Uint8Array(200), {});

const HOSTILE: readonly (readonly [string, () => Uint8Array])[] = [
  ['a detached view', detached],
  ['an out-of-bounds view of a shrunk resizable buffer', outOfBounds],
  ['a Proxy of a Uint8Array', proxied],
];

/** A Proxy whose getPrototypeOf trap throws: `instanceof Uint8Array` itself throws on it (review R2 part 4, security 1). */
const protoThrows = (): Uint8Array =>
  new Proxy(new Uint8Array(200), {
    getPrototypeOf(): never {
      throw new Error('proto');
    },
  });

describe('accountBytes: a copy, or null; never a throw (R2 security 1)', () => {
  for (const [what, make] of HOSTILE) {
    it(`${what} is null, not a throw (and copying it directly does throw: the case is real)`, () => {
      const data = make();
      assert.ok(data instanceof Uint8Array);
      assert.throws(() => new Uint8Array(data), TypeError);
      assert.equal(accountBytes(data), null);
    });
  }

  it('a plain view is copied (equal bytes, a new buffer); a view into a larger buffer is its own bytes', () => {
    const plain = Uint8Array.of(1, 2, 3);
    const copy = accountBytes(plain);
    assert.deepEqual(copy, plain);
    assert.notEqual(copy?.buffer, plain.buffer);
    const big = Uint8Array.of(9, 9, 4, 5, 9);
    assert.deepEqual(accountBytes(big.subarray(2, 4)), Uint8Array.of(4, 5));
  });

  it('a Buffer and an in-bounds view of a resizable buffer are copied', () => {
    assert.deepEqual(accountBytes(Buffer.from([7, 8])), Uint8Array.of(7, 8));
    const buffer = new ArrayBuffer(8, { maxByteLength: 16 });
    new Uint8Array(buffer).set([1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(accountBytes(new Uint8Array(buffer, 2, 3)), Uint8Array.of(3, 4, 5));
  });

  it('a Proxy whose getPrototypeOf throws is null, not a throw (and `instanceof` itself throws: the case is real)', () => {
    const data = protoThrows();
    assert.throws(() => data instanceof Uint8Array, /proto/);
    assert.equal(accountBytes(data), null);
  });

  it('not a Uint8Array: null (an array, an ArrayBuffer, a DataView, a string, undefined)', () => {
    for (const bad of [[1, 2], new ArrayBuffer(4), new DataView(new ArrayBuffer(4)), 'ab', undefined]) {
      assert.equal(accountBytes(bad), null);
    }
  });
});

describe('every decoder answers null on those views, never a throw (R2 security 1)', () => {
  const decoders: readonly (readonly [string, (owner: Address, data: Uint8Array) => unknown, Address])[] = [
    ['decodeMintBase', decodeMintBase, PROGRAMS['token-2022']],
    ['decodeTokenAccountBase', decodeTokenAccountBase, PROGRAMS['token-2022']],
    ['decodeCurve', decodeCurve, PROGRAMS.pump],
    ['decodePumpGlobal', decodePumpGlobal, PROGRAMS.pump],
    ['decodeSwapPool', decodeSwapPool, PROGRAMS.pumpswap],
    ['decodeSwapGlobalConfig', decodeSwapGlobalConfig, PROGRAMS.pumpswap],
    ['decodeFeeConfig', decodeFeeConfig, PROGRAMS['pump-fees']],
  ];
  for (const [name, decode, owner] of decoders) {
    for (const [what, make] of [...HOSTILE, ['a Proxy whose getPrototypeOf throws', protoThrows] as const]) {
      it(`${name}: ${what} is null`, () => {
        assert.equal(decode(owner, make()), null);
      });
    }
  }
});

// ---------------------------------------------------------------- review R3, security 2 (tests first)

/** A Proxy of `target` whose get trap supplies its own iterator over `bytes`: `instanceof Uint8Array` holds. */
const ownIterator = (bytes: readonly number[], target: Uint8Array = new Uint8Array(4)): Uint8Array =>
  new Proxy(target, {
    get(t, k): unknown {
      if (k === Symbol.iterator) {
        return function* (): Generator<number> {
          yield* bytes;
        };
      }
      return Reflect.get(t, k) as unknown;
    },
  });

/** A Proxy that hides the iterator and supplies `length` and the indexes: `new Uint8Array` reads it as an array-like. */
const arrayLike = (bytes: readonly number[]): Uint8Array =>
  new Proxy(new Uint8Array(4), {
    get(t, k): unknown {
      if (k === Symbol.iterator) {
        return undefined;
      }
      if (k === 'length') {
        return bytes.length;
      }
      if (typeof k === 'string' && /^[0-9]+$/.test(k)) {
        return bytes[Number(k)];
      }
      return Reflect.get(t, k) as unknown;
    },
  });

/** A Proxy that supplies a view's fields (buffer, byteLength, byteOffset, length) over another buffer. */
const viewFields = (withIterator: boolean): Uint8Array => {
  const other = Uint8Array.of(6, 6, 6);
  return new Proxy(new Uint8Array(4), {
    get(t, k): unknown {
      switch (k) {
        case 'buffer':
          return other.buffer;
        case 'byteLength':
        case 'length':
          return 3;
        case 'byteOffset':
          return 0;
        case Symbol.iterator:
          return withIterator ? other[Symbol.iterator].bind(other) : (Reflect.get(t, k) as unknown);
        default:
          return Reflect.get(t, k) as unknown;
      }
    },
  });
};

/** A Proxy whose get trap throws on every key. */
const getThrows = (): Uint8Array =>
  new Proxy(new Uint8Array(4), {
    get(): never {
      throw new Error('trap');
    },
  });

/** Not a Proxy, not a view: an object made from Uint8Array.prototype (`instanceof` holds) with its own iterator. */
function protoObject(own: PropertyDescriptorMap): Uint8Array {
  return Object.create(Uint8Array.prototype, own) as Uint8Array;
}
const protoWithIterator = (): Uint8Array =>
  protoObject({
    [Symbol.iterator]: {
      value: function* (): Generator<number> {
        yield 9;
        yield 8;
      },
    },
  });
const protoArrayLike = (): Uint8Array => protoObject({ [Symbol.iterator]: { value: undefined }, length: { value: 2 }, 0: { value: 7 }, 1: { value: 5 } });
const protoIteratorThrows = (): Uint8Array =>
  protoObject({
    [Symbol.iterator]: {
      get(): never {
        throw new Error('iterator');
      },
    },
  });

describe('accountBytes: null for any Proxy and any non-view, whatever it supplies (review R3, security 2)', () => {
  const chosen: readonly (readonly [string, () => Uint8Array, readonly number[]])[] = [
    ['a Proxy whose get trap supplies its own Symbol.iterator', () => ownIterator([1, 2, 3]), [1, 2, 3]],
    ['a Proxy of a Buffer with its own Symbol.iterator', () => ownIterator([4, 5], Buffer.from([0, 0, 0])), [4, 5]],
    ['a Proxy that hides the iterator and supplies length and indexes', () => arrayLike([7, 7]), [7, 7]],
    ['a Proxy that supplies buffer, byteLength, byteOffset, length and an iterator', () => viewFields(true), [6, 6, 6]],
    ['an object from Uint8Array.prototype with its own iterator (no Proxy)', protoWithIterator, [9, 8]],
    ['an object from Uint8Array.prototype with length and indexes (no Proxy)', protoArrayLike, [7, 5]],
  ];
  for (const [what, make, bytes] of chosen) {
    it(`${what} is null (and a plain copy takes the bytes it chose: the case is real; P: instanceof alone)`, () => {
      const data = make();
      assert.ok(data instanceof Uint8Array, 'it passes instanceof');
      assert.deepEqual(new Uint8Array(data), Uint8Array.from(bytes), 'new Uint8Array copies what it supplies');
      assert.equal(accountBytes(data), null);
    });
  }

  it('a Proxy that supplies the view fields with the real iterator, a Proxy whose get trap throws, an iterator getter that throws: null, never a throw', () => {
    for (const [what, make] of [
      ['view fields, the real iterator', () => viewFields(false)],
      ['a throwing get trap', getThrows],
      ['a throwing iterator getter', protoIteratorThrows],
    ] as const) {
      const data = make();
      assert.ok(data instanceof Uint8Array, what);
      assert.doesNotThrow(() => accountBytes(data), what);
      assert.equal(accountBytes(data), null, what);
    }
  });

  it('a real view whose prototype chain holds a Proxy whose getPrototypeOf throws: null, never a throw (`instanceof` throws on it: the case is real)', () => {
    const real = Uint8Array.of(1, 2, 3);
    Object.setPrototypeOf(
      real,
      new Proxy(Object.create(null) as object, {
        getPrototypeOf(): never {
          throw new Error('proto');
        },
      }),
    );
    assert.ok(ArrayBuffer.isView(real), 'still a real view');
    assert.throws(() => real instanceof Uint8Array, /proto/);
    assert.doesNotThrow(() => accountBytes(real));
    assert.equal(accountBytes(real), null);
  });

  it('a view of another element type is null: Int8Array, Uint8ClampedArray, Uint16Array, Float64Array, BigUint64Array, DataView (P: isView alone)', () => {
    const buffer = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8).buffer;
    for (const view of [new Int8Array(buffer), new Uint8ClampedArray(buffer), new Uint16Array(buffer), new Float64Array(buffer), new BigUint64Array(buffer), new DataView(buffer)]) {
      assert.ok(ArrayBuffer.isView(view));
      assert.equal(accountBytes(view), null, view.constructor.name);
    }
  });

  it("a real Uint8Array is copied by its own bytes, whatever its own iterator or length property say", () => {
    const real = Uint8Array.of(1, 2, 3);
    Object.defineProperty(real, Symbol.iterator, {
      value: function* (): Generator<number> {
        yield 9;
      },
    });
    Object.defineProperty(real, 'length', { value: 1 });
    const copy = accountBytes(real);
    assert.deepEqual(copy, Uint8Array.of(1, 2, 3));
    assert.equal(copy === null ? null : Object.getPrototypeOf(copy), Uint8Array.prototype, 'a plain Uint8Array');
  });

  it('a real subclass of Uint8Array (as Buffer is) is copied by its own bytes into a plain Uint8Array', () => {
    class Sub extends Uint8Array {}
    Object.defineProperty(Sub.prototype, 'length', { get: (): number => 1 });
    const sub = new Sub(3);
    sub.set([4, 5, 6]);
    const copy = accountBytes(sub);
    assert.deepEqual(copy, Uint8Array.of(4, 5, 6));
    assert.equal(copy === null ? null : Object.getPrototypeOf(copy), Uint8Array.prototype);
  });

  it("a Buffer's subarray (a view into the shared pool) is copied into a buffer of its own", () => {
    const pooled = Buffer.from('abcdef').subarray(1, 4);
    assert.ok(pooled.buffer.byteLength > pooled.length, 'the source is a view into a larger buffer');
    const copy = accountBytes(pooled);
    assert.deepEqual(copy, Uint8Array.of(0x62, 0x63, 0x64));
    assert.equal(copy?.byteOffset, 0);
    assert.equal(copy?.buffer.byteLength, 3);
    assert.notEqual(copy?.buffer, pooled.buffer);
  });
});

describe("every decoder refuses a Proxy that supplies a good account's bytes through its own iterator (review R3, security 2)", () => {
  type Decode = (data: Uint8Array) => unknown;
  const ok = (v: unknown): boolean => v !== null && v !== 'newer' && !(typeof v === 'object' && (v as { readonly ok?: unknown }).ok === false);
  const cases: readonly (readonly [string, Decode, Uint8Array])[] = [
    ['decodeCurve', (d) => decodeCurve(PROGRAMS.pump, d), buildCurve(206)],
    ['decodePumpGlobal', (d) => decodePumpGlobal(PROGRAMS.pump, d), buildPumpGlobal()],
    ['decodeSwapPool', (d) => decodeSwapPool(PROGRAMS.pumpswap, d), buildSwapPool()],
    ['decodeSwapGlobalConfig', (d) => decodeSwapGlobalConfig(PROGRAMS.pumpswap, d), buildSwapGlobalConfig()],
    ['decodeMintBase', (d) => decodeMintBase(PROGRAMS['spl-token'], d), buildMint()],
    ['decodeTokenAccountBase', (d) => decodeTokenAccountBase(PROGRAMS['spl-token'], d), buildTokenAccount()],
    ['decodeFeeConfig', (d) => decodeFeeConfig(PROGRAMS['pump-fees'], d), buildFeeConfig()],
    ['decodeCurveTradeEvent', decodeCurveTradeEvent, buildTradeEvent()],
    ['decodeSwapSellEvent', decodeSwapSellEvent, buildSellEvent()],
  ];
  for (const [name, decode, good] of cases) {
    it(`${name}: the real bytes decode; the same bytes through a Proxy's own iterator are refused, never a throw`, () => {
      assert.ok(ok(decode(good.slice())), 'the fixture decodes');
      const proxied = ownIterator(Array.from(good));
      assert.deepEqual(new Uint8Array(proxied), good, 'a plain copy would take them');
      const got = decode(proxied);
      assert.equal(ok(got), false, `refused: ${JSON.stringify(got, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x))}`);
      assert.ok(got === null || (typeof got === 'object' && (got as { readonly why?: unknown }).why === 'malformed'), 'null, or the events\' malformed');
    });
  }
});
