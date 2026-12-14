// venues/bytes.ts accountBytes and the decoders' "never throws" (review R2, part 2, security 1): a view whose buffer is
// detached or shrunk under it, and a Proxy of a Uint8Array, make `new Uint8Array(data)` throw; accountBytes answers
// null instead, so every decoder that copies through it answers null (malformed) and never throws. Only our own code
// can hand these in today; the decoders' contract is "never throws" on any input.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Address } from '../../../src/core/solana.ts';
import { accountBytes } from '../../../src/venues/bytes.ts';
import { decodeFeeConfig } from '../../../src/venues/fee-config.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { decodeCurve, decodePumpGlobal } from '../../../src/venues/pump-curve.ts';
import { decodeSwapGlobalConfig, decodeSwapPool } from '../../../src/venues/pumpswap.ts';
import { decodeMintBase, decodeTokenAccountBase } from '../../../src/venues/spl.ts';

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
