// core/rng.ts's newBootKey (step 3g-2, PHASE3_DESIGN s.20.1 and s.20.12): the per-boot key of the tagger (app/tags.ts
// bootTagger), 32 bytes "through the same draw and filter as newApprovalKey": a plain array of its own, never all zero,
// a new one each call; a draw that is all zero or not 32 bytes is drawn once more, and two in a row fail closed with
// rng-zero-key; every array the source returned is wiped once it is copied. Written before newBootKey existed (D14).
//
// The filter is checked by replacing node:crypto's randomBytes for one call (its CommonJS export, then
// syncBuiltinESMExports, so core/rng.ts's named import sees it), and putting it back afterwards: newApprovalKey runs the
// same scripted draws as a control, so the two must answer alike (P: a zero key passes).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { hexOf } from '../../../src/core/encode.ts';
import { RngError, newApprovalKey, newBootKey } from '../../../src/core/rng.ts';

/** What one scripted run of a key maker gave: its key or its error, the sizes it asked for and the arrays it got. */
interface Scripted {
  readonly key: Uint8Array | null;
  readonly error: unknown;
  readonly asked: readonly unknown[];
  readonly given: readonly Uint8Array[];
}

/** Runs `make` with randomBytes answering `draws` in order (an empty array once they run out), then restores it. */
function scripted(make: () => Uint8Array, draws: readonly Uint8Array[]): Scripted {
  const asked: unknown[] = [];
  const given: Uint8Array[] = [];
  const exportsObject = crypto as unknown as { randomBytes: unknown };
  const original = exportsObject.randomBytes;
  exportsObject.randomBytes = (size: unknown): Buffer => {
    asked.push(size);
    const d = Buffer.from(draws[given.length] ?? new Uint8Array(0));
    given.push(d);
    return d;
  };
  syncBuiltinESMExports();
  try {
    return { key: make(), error: null, asked, given };
  } catch (e) {
    return { key: null, error: e, asked, given };
  } finally {
    exportsObject.randomBytes = original;
    syncBuiltinESMExports();
  }
}

const PATTERN = Uint8Array.from({ length: 32 }, (_v, i) => 200 - i);
const OTHER = Uint8Array.from({ length: 32 }, (_v, i) => (i * 7 + 1) & 255);
const ZERO = new Uint8Array(32);

describe('newBootKey: the per-boot tag key (s.20.1, s.20.12)', () => {
  it('32 bytes, a plain array of its own (not a pooled Buffer), a new one each call, never all zero', () => {
    const a: Uint8Array = newBootKey();
    const b: Uint8Array = newBootKey();
    assert.ok(a instanceof Uint8Array);
    assert.equal(a.length, 32);
    assert.equal(Object.getPrototypeOf(a), Uint8Array.prototype);
    assert.equal(a.byteOffset, 0);
    assert.equal(a.buffer.byteLength, 32, 'its own buffer, not a view into a pool');
    assert.notEqual(a, b);
    assert.notDeepEqual([...a], [...b]);
    assert.ok(a.some((x) => x !== 0) && b.some((x) => x !== 0));
  });

  it('500 draws: all 32 bytes, none all zero, all different, and none equal to an approval key drawn beside them', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const k: Uint8Array = newBootKey();
      assert.equal(k.length, 32);
      assert.ok(k.some((x) => x !== 0));
      seen.add(hexOf(k));
    }
    assert.equal(seen.size, 500);
    for (let i = 0; i < 50; i += 1) {
      assert.ok(!seen.has(hexOf(newApprovalKey())), 'the boot key and the approval key are separate draws');
    }
  });

  it('the draw: one call asks randomBytes for 32 bytes, keeps a copy and wipes the source array', () => {
    for (const make of [newBootKey, newApprovalKey]) {
      const r = scripted(make, [PATTERN]);
      assert.equal(r.error, null);
      assert.deepEqual(r.asked, [32]);
      assert.ok(r.key !== null);
      assert.deepEqual([...r.key], [...PATTERN], 'the drawn bytes');
      assert.notEqual(r.key, r.given[0], 'a copy, not the source array');
      assert.equal(Object.getPrototypeOf(r.key), Uint8Array.prototype);
      assert.ok(r.given.every((d) => d.every((x) => x === 0)), 'the source array is wiped after its copy');
    }
  });

  it('the filter: an all-zero draw is drawn once more, and so is a short or a long one; two unusable draws throw rng-zero-key after exactly two draws (P: a zero key passes)', () => {
    const cases: readonly (readonly [string, readonly Uint8Array[], Uint8Array | null])[] = [
      ['zero, then a key', [ZERO, PATTERN], PATTERN],
      ['short (16 bytes), then a key', [PATTERN.subarray(0, 16), OTHER], OTHER],
      ['31 bytes, then a key', [OTHER.subarray(0, 31), PATTERN], PATTERN],
      ['33 bytes, then a key', [Uint8Array.from({ length: 33 }, (_v, i) => i + 1), OTHER], OTHER],
      ['zero twice', [ZERO, ZERO], null],
      ['zero, then short', [ZERO, OTHER.subarray(0, 8)], null],
      ['empty twice', [new Uint8Array(0), new Uint8Array(0)], null],
      ['zero twice, a key third (never asked for)', [ZERO, ZERO, PATTERN], null],
    ];
    for (const [name, draws, want] of cases) {
      const boot = scripted(newBootKey, draws);
      const approval = scripted(newApprovalKey, draws);
      for (const [who, r] of [
        ['newBootKey', boot],
        ['newApprovalKey', approval],
      ] as const) {
        if (want === null) {
          assert.ok(r.error instanceof RngError, `${who}, ${name}: an RngError, got ${String(r.error)}`);
          assert.equal(r.error.code, 'rng-zero-key', `${who}, ${name}`);
          assert.equal(r.key, null);
        } else {
          assert.equal(r.error, null, `${who}, ${name}`);
          assert.deepEqual([...(r.key ?? [])], [...want], `${who}, ${name}`);
        }
        assert.deepEqual(r.asked, [32, 32], `${who}, ${name}: two draws of 32 bytes, never a third`);
        assert.ok(r.given.every((d) => d.every((x) => x === 0)), `${who}, ${name}: every source array wiped`);
      }
    }
  });

  it('after a scripted run randomBytes is node\'s own again (the harness leaves nothing behind)', () => {
    const a: Uint8Array = newBootKey();
    assert.notDeepEqual([...a], [...PATTERN]);
    assert.notDeepEqual([...a], [...OTHER]);
  });
});
