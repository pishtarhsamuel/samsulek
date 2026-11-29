// The chain's time and provable expiry (docs/CHAIN_DESIGN.md s.3, s.8 and s.13, step 7g): a reading of
// block time is a recorded time from 2020 to 2200, in whole seconds, with the wall and monotonic times
// read on receipt; null, anything outside that range, or clocks of ours that give no usable number are no
// reading, never an estimate. A transaction is provably expired only once the finalized block height is
// above its last valid height. Written before src/chain/time.ts and src/chain/expiry.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { provablyExpired } from '../../../src/chain/expiry.ts';
import { CHAIN_TIME_RULES, toChainTime } from '../../../src/chain/time.ts';
import { MAX_TIMESTAMP_MS } from '../../../src/core/time.ts';
import { blockHeight, slot, type BlockHeight } from '../../../src/core/solana.ts';

const S = slot(473_300_561n);
const WALL = 1_795_513_830_000;
const MONO = 12_345.678;

describe('toChainTime: a recorded block time from 2020 to 2200, never an estimate (s.8)', () => {
  it('a plausible time is a reading in milliseconds, with the times of ours read on receipt; frozen', () => {
    const r = toChainTime(S, 1_795_513_826n, WALL, MONO);
    assert.deepEqual(r, { kind: 'time', slot: S, blockTimeMs: 1_795_513_826_000, wallAtMs: WALL, monoAtMs: MONO });
    assert.ok(Object.isFrozen(r));
  });

  it('null is no reading: a rooted block whose time was not recorded', () => {
    const r = toChainTime(S, null, WALL, MONO);
    assert.deepEqual(r, { kind: 'none', why: 'null-time' });
    assert.ok(Object.isFrozen(r));
  });

  it('the bounds: 2020-01-01 and 2200-01-01 are in, a second outside either is implausible (P)', () => {
    assert.equal(CHAIN_TIME_RULES.minBlockTimeMs, Date.UTC(2020, 0, 1));
    assert.equal(CHAIN_TIME_RULES.maxBlockTimeMs, MAX_TIMESTAMP_MS);
    assert.equal(MAX_TIMESTAMP_MS, Date.UTC(2200, 0, 1));
    const lo = BigInt(Date.UTC(2020, 0, 1) / 1_000);
    const hi = BigInt(MAX_TIMESTAMP_MS / 1_000);
    assert.equal(toChainTime(S, lo, WALL, MONO).kind, 'time');
    assert.equal(toChainTime(S, hi, WALL, MONO).kind, 'time');
    for (const bad of [lo - 1n, hi + 1n, 0n, -1n, (1n << 63n) - 1n, -(1n << 63n)]) {
      assert.deepEqual(toChainTime(S, bad, WALL, MONO), { kind: 'none', why: 'implausible' }, String(bad));
    }
  });

  it('a wall time that is no whole number, or a monotonic time that is not finite, cannot be compared: implausible, never a reading (P)', () => {
    for (const wall of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1, 2 ** 53]) {
      assert.deepEqual(toChainTime(S, 1_795_513_826n, wall, MONO), { kind: 'none', why: 'implausible' }, String(wall));
    }
    for (const mono of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.deepEqual(toChainTime(S, 1_795_513_826n, WALL, mono), { kind: 'none', why: 'implausible' }, String(mono));
    }
    // a wall clock far from the block time is still a reading: the guard compares, and halts (D16)
    assert.equal(toChainTime(S, 1_795_513_826n, 0, MONO).kind, 'time');
    assert.equal(toChainTime(S, 1_795_513_826n, MAX_TIMESTAMP_MS + 1_000, MONO).kind, 'time');
    assert.equal(toChainTime(S, 1_795_513_826n, WALL, -5).kind, 'time', 'a monotonic time may be any finite number');
  });

  it('a block time that is not a bigint is implausible, never read as a number', () => {
    for (const bad of [1_795_513_826, '1795513826', undefined] as unknown[]) {
      assert.deepEqual(toChainTime(S, bad as bigint, WALL, MONO), { kind: 'none', why: 'implausible' }, String(bad));
    }
  });

  it('the slot must be a slot', () => {
    for (const bad of [-1n, 1n << 63n, 5, null] as unknown[]) {
      assert.throws(() => toChainTime(bad as typeof S, 1_795_513_826n, WALL, MONO), TypeError);
    }
  });

  it('the rules are frozen', () => {
    assert.ok(Object.isFrozen(CHAIN_TIME_RULES));
  });
});

describe('provablyExpired: only once the finalized height is above the last valid one (s.8; VERIFIED_FACTS s.4)', () => {
  const h = (n: bigint): BlockHeight => blockHeight(n);
  it('equal is not expired; one above is (P)', () => {
    assert.equal(provablyExpired(h(1_000n), h(999n)), false);
    assert.equal(provablyExpired(h(1_000n), h(1_000n)), false);
    assert.equal(provablyExpired(h(1_000n), h(1_001n)), true);
    assert.equal(provablyExpired(h(0n), h(0n)), false);
    assert.equal(provablyExpired(h(0n), h((1n << 63n) - 1n)), true);
  });

  it('anything that is not a block height is refused, never read as expired', () => {
    for (const bad of [-1n, 1n << 63n, 5, '5', null, undefined] as unknown[]) {
      assert.throws(() => provablyExpired(bad as BlockHeight, h(1n)), TypeError, String(bad));
      assert.throws(() => provablyExpired(h(1n), bad as BlockHeight), TypeError, String(bad));
    }
  });
});
