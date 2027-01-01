// chain/tx-wire.ts (PHASE3_DESIGN s.24.39): a transaction's own signature and whether it names a key, from its bytes.
// Version 1 has its signatures at the end, with no length before them (VERIFIED_FACTS s.11, U18): only a walk over the
// message that ends exactly where they begin shows that they were taken from the right place. Synthetic bytes only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { readWire, versionHolds, type WireTx } from '../../../src/chain/tx-wire.ts';
import { keyBytes, sigText, txOld, txV1, type TxParts } from './block-fixtures.ts';

const WANTED = keyBytes(3);
const OTHER = keyBytes(77);
const v1 = (parts: TxParts = {}): Uint8Array => txV1(parts);
const edit = (b: Uint8Array, at: number, value: number): Uint8Array => {
  const out = Uint8Array.from(b);
  out[at] = value;
  return out;
};
const grown = (b: Uint8Array, ...more: number[]): Uint8Array => Uint8Array.from([...b, ...more]);
const wire = (signature: string, names: boolean): WireTx => ({ signature: signature as WireTx['signature'], names });

describe('readWire, version 1', () => {
  it('the first of the signatures at the end, never the last one nor the bytes at the start (P: bytes 1 to 65; the last 64)', () => {
    assert.deepEqual(readWire(v1({ sigs: [1, 2] }), 1, WANTED), wire(sigText(1), true));
    assert.deepEqual(readWire(v1({ sigs: [5] }), 1, WANTED), wire(sigText(5), true));
    assert.deepEqual(readWire(v1({ sigs: [4, 1, 2] }), 1, WANTED), wire(sigText(4), true));
    assert.ok(Object.isFrozen(readWire(v1(), 1, WANTED)));
  });

  it('names: among the transaction\'s keys, the first and the last too; not in the blockhash, the data or the signatures', () => {
    for (const at of [0, 1, 2]) {
      const keys = [OTHER, OTHER, OTHER].map((k, i) => (i === at ? WANTED : k));
      assert.equal(readWire(v1({ keys }), 1, WANTED)?.names, true, String(at));
    }
    assert.equal(readWire(v1({ sigs: [1], keys: [OTHER] }), 1, WANTED)?.names, false);
    const almost = edit(WANTED, 31, 0);
    assert.equal(readWire(v1({ keys: [almost, edit(WANTED, 0, 1)] }), 1, WANTED)?.names, false, 'every byte counts');
    assert.equal(readWire(v1({ keys: [OTHER, OTHER] }), 1, Uint8Array.from({ length: 32 }, () => 7))?.names, false, 'the blockhash is no key');
    assert.equal(readWire(v1({ keys: [OTHER, OTHER] }), 1, Uint8Array.from({ length: 32 }, () => 0xee))?.names, false, 'nor is the data');
  });

  it('the walk must end exactly where the signatures begin: one byte more or less anywhere is refused (P: the end not compared)', () => {
    const good = v1();
    assert.equal(readWire(grown(good, 0), 1, WANTED), null);
    assert.equal(readWire(good.subarray(0, -1), 1, WANTED), null);
    assert.equal(readWire(edit(good, 1, 1), 1, WANTED), null, 'one signature claimed, two there');
    assert.equal(readWire(edit(good, 1, 3), 1, WANTED), null);
    assert.equal(readWire(edit(good, 40, 2), 1, WANTED), null, 'one instruction fewer');
    assert.equal(readWire(edit(good, 40, 4), 1, WANTED), null);
    assert.equal(readWire(edit(good, 41, 2), 1, WANTED), null, 'one key fewer');
    assert.equal(readWire(edit(good, 41, 4), 1, WANTED), null);
    const heads = 42 + 3 * 32 + 4 * 4;
    assert.equal(readWire(edit(good, heads + 1, 3), 1, WANTED), null, 'one account more in the first instruction');
    assert.equal(readWire(edit(good, heads + 2, 6), 1, WANTED), null, 'one data byte more');
    assert.equal(readWire(edit(good, heads + 8 + 3, 2), 1, WANTED), null, 'the high byte of a data length counts');
  });

  it('the config values: four bytes for each bit; the price has two bits or none; a bit nobody knows is refused', () => {
    for (const mask of [0, 3, 4, 8, 16, 15, 31, 28]) {
      assert.deepEqual(readWire(v1({ mask }), 1, WANTED), wire(sigText(1), true), `mask ${mask}`);
    }
    for (const mask of [1, 2, 5, 30, 32, 63, 0x0100, 0x8000_0000]) {
      assert.equal(readWire(v1({ mask }), 1, WANTED), null, `mask ${mask}`);
    }
    for (const at of [5, 6, 7]) {
      assert.equal(readWire(edit(v1({ mask: 0 }), at, 1), 1, WANTED), null, `a bit in byte ${at}, with no value for it`);
    }
  });

  it('the bounds of SIMD-0385: 1 to 12 signatures, 1 to 64 keys, at most 64 instructions; no more signers than keys', () => {
    const some = (n: number): Uint8Array[] => Array.from({ length: n }, (_v, i) => keyBytes(100 + i));
    const sigs = (n: number): number[] => Array.from({ length: n }, (_v, i) => i + 1);
    assert.ok(readWire(v1({ sigs: sigs(12), keys: some(12) }), 1, WANTED));
    assert.equal(readWire(v1({ sigs: sigs(13), keys: some(13) }), 1, WANTED), null);
    assert.equal(readWire(v1({ sigs: [] }), 1, WANTED), null);
    assert.ok(readWire(v1({ keys: some(64) }), 1, WANTED));
    assert.equal(readWire(v1({ keys: some(65) }), 1, WANTED), null);
    assert.ok(readWire(v1({ ix: new Array<readonly [number, number]>(64).fill([1, 1]) }), 1, WANTED));
    assert.equal(readWire(v1({ ix: new Array<readonly [number, number]>(65).fill([1, 1]) }), 1, WANTED), null);
    assert.ok(readWire(v1({ ix: [] }), 1, WANTED));
    assert.equal(readWire(v1({ sigs: [1, 2], keys: some(1) }), 1, WANTED), null);
    assert.ok(readWire(v1({ sigs: [1, 2], keys: some(2) }), 1, WANTED));
  });
});

describe('readWire, legacy and version 0', () => {
  it('the signature at the start and the keys after the header', () => {
    for (const version of ['legacy', 0] as const) {
      assert.deepEqual(readWire(txOld(version), version, WANTED), wire(sigText(1), true));
      assert.deepEqual(readWire(txOld(version, { sigs: [6] }), version, WANTED), wire(sigText(6), true));
      assert.deepEqual(readWire(txOld(version, { keys: [WANTED, OTHER] }), version, WANTED), wire(sigText(1), true));
      assert.deepEqual(readWire(txOld(version, { keys: [OTHER] }), version, WANTED), wire(sigText(1), false));
    }
  });

  it('a list of keys that is empty, too long for its bytes or not there is refused', () => {
    for (const version of ['legacy', 0] as const) {
      const good = txOld(version, { sigs: [1], keys: [OTHER] });
      const count = 1 + 64 + (version === 0 ? 1 : 0) + 3;
      assert.equal(good[count], 1);
      assert.equal(readWire(edit(good, count, 0), version, WANTED), null);
      assert.equal(readWire(edit(good, count, 0x80), version, WANTED), null, 'a count of two bytes never fits 1,232');
      assert.equal(readWire(good.subarray(0, count + 1 + 31), version, WANTED), null);
      assert.ok(readWire(good.subarray(0, count + 1 + 32), version, WANTED));
      assert.equal(readWire(good.subarray(0, count), version, WANTED), null);
    }
  });
});

describe('the version told and the version in the bytes', () => {
  it('readWire refuses each of them under another one\'s name (P: the version taken from the JSON alone)', () => {
    const made = { legacy: txOld('legacy'), 0: txOld(0), 1: v1() } as const;
    for (const told of ['legacy', 0, 1] as const) {
      for (const real of ['legacy', 0, 1] as const) {
        assert.equal(readWire(made[real], told, WANTED) !== null, told === real, `${real} told as ${told}`);
      }
    }
    assert.equal(readWire(edit(v1(), 0, 0x82), 1, WANTED), null);
    assert.equal(readWire(new Uint8Array(0), 1, WANTED), null);
    assert.equal(readWire(new Uint8Array(0), 'legacy', WANTED), null);
  });

  it('versionHolds is decode.ts\'s own look at the first bytes, moved here', () => {
    assert.equal(versionHolds(txOld('legacy'), 'legacy'), true);
    assert.equal(versionHolds(txOld(0), 0), true);
    assert.equal(versionHolds(txOld(0), 'legacy'), false);
    assert.equal(versionHolds(txOld('legacy'), 0), false);
    assert.equal(versionHolds(Uint8Array.of(0), 'legacy'), false);
    assert.equal(versionHolds(Uint8Array.of(1), 'legacy'), false);
  });
});

describe('any bytes (property)', () => {
  const any = fc.oneof(
    fc.uint8Array({ maxLength: 300 }),
    fc.tuple(fc.nat(4_000), fc.nat(255), fc.nat(4_000)).map(([at, value, end]) => edit(v1(), at % v1().length, value).subarray(0, end)),
    fc.uint8Array({ maxLength: 200 }).map((b) => Uint8Array.from([0x81, 1, ...b])),
  );
  it('never throws, never reads past the end, and what it gives for version 1 is the 64 bytes where the message ends', () => {
    fc.assert(
      fc.property(any, fc.constantFrom('legacy' as const, 0 as const, 1 as const), (b, version) => {
        const r = readWire(b, version, WANTED);
        if (r === null) {
          return;
        }
        assert.ok(b.length >= 65);
        if (version === 1) {
          assert.equal(b[0], 0x81);
          const n = Number(b[1]);
          assert.equal(readWire(grown(b, 0), version, WANTED), null);
          assert.deepEqual(readWire(Uint8Array.from([...b.subarray(0, b.length - 64 * n), ...new Uint8Array(64 * n)]), version, WANTED), wire('1'.repeat(64), r.names), 'the signature is nowhere else');
        }
      }),
      { numRuns: 2_000 },
    );
  });
});
