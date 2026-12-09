// findPda's bump loop (venues/pda.ts; the contract as CHANGED 2026-12-08, VERIFIED_FACTS s.14 "PDA rules in the
// runtime"): bumps 255 down to 1, the first off-curve candidate wins, bump 0 is NEVER tried, and no off-curve bump from
// 255 to 1 is an Error. No real sha256 lets a test choose which candidates are on the curve (all of 255..1 on it has
// probability 2^-255), so this file, in its own process (node --test runs each file in one), swaps node:crypto for
// pda.ts alone with tests/unit/venues/fake-sha256.ts through a module resolve hook, then imports pda.ts. Only the hash
// is fake: pda.ts's own isOnCurve judges each fake digest (y = 1 on the curve, y = 2 off, both s.14 vectors).
// Written before the code, without reading it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { base58Of } from '../../../src/core/encode.ts';
import { control, reset } from './fake-sha256.ts';
import { PROGRAM, keyBytes } from './layouts.ts';
import { utf8 } from './pda-ref.ts';

const FAKE = new URL('./fake-sha256.ts', import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromPda = context.parentURL !== undefined && /\/src\/venues\/pda\.ts$/.test(context.parentURL);
    if (fromPda && (specifier === 'node:crypto' || specifier === 'crypto')) {
      return { url: FAKE, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { findPda, isOnCurve } = await import('../../../src/venues/pda.ts');
hook.deregister(); // pda.ts is loaded and keeps the fake; nothing else in this process is touched

const SEEDS = [utf8('bonding-curve'), keyBytes(9)];
const down = (from: number, to: number): number[] => Array.from({ length: from - to + 1 }, (_v, i) => from - i);

describe('findPda with a hash whose off-curve bumps the test chooses (the bump loop alone)', () => {
  it('the fake is the one pda.ts uses, and pda.ts judges its digests (y = 1 on the curve, y = 2 off)', () => {
    reset([200]);
    const r = findPda(SEEDS, PROGRAM.pump);
    assert.equal(r.bump, 200);
    assert.ok(control.seen.length > 0, 'pda.ts took its digests from the fake');
    assert.equal(control.malformed, 0, 'every hashed input ended with the program and "ProgramDerivedAddress"');
    const y1 = new Uint8Array(32);
    y1[0] = 1;
    const y2 = new Uint8Array(32);
    y2[0] = 2;
    assert.equal(isOnCurve(y1), true);
    assert.equal(isOnCurve(y2), false);
  });

  it('only bump 255 off the curve: bump 255, one digest', () => {
    reset([255]);
    assert.equal(findPda(SEEDS, PROGRAM.pump).bump, 255);
    assert.deepEqual(control.seen, [255]);
  });

  it('bumps 7 and 3 off the curve: bump 7 (the first from the top), after trying 255 down to 7 in order, each once', () => {
    reset([7, 3]);
    assert.equal(findPda(SEEDS, PROGRAM.pump).bump, 7);
    assert.deepEqual(control.seen, down(255, 7));
  });

  it('only bump 1 off the curve: bump 1, after trying every bump from 255 down to 1', () => {
    reset([1]);
    assert.equal(findPda(SEEDS, PROGRAM.pump).bump, 1);
    assert.deepEqual(control.seen, down(255, 1));
  });

  it('only bump 0 off the curve: an Error, never bump 0 (the runtime stops at 1); 255 down to 1 tried, 0 never hashed', () => {
    reset([0]);
    assert.throws(() => findPda(SEEDS, PROGRAM.pump), Error);
    assert.deepEqual(control.seen, down(255, 1));
    assert.ok(!control.seen.includes(0));
  });

  it('no bump off the curve: an Error after 255 tries', () => {
    reset([]);
    assert.throws(() => findPda(SEEDS, PROGRAM.pump), Error);
    assert.equal(control.seen.length, 255);
  });

  it('the address returned is the off-curve digest itself (base58 of y = 2: "2" then 31 zero bytes)', () => {
    reset([128]);
    const r = findPda(SEEDS, PROGRAM.pump);
    assert.equal(r.bump, 128);
    const y2 = new Uint8Array(32);
    y2[0] = 2;
    assert.equal(r.address, base58Of(y2));
  });
});
