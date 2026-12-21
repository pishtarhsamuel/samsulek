// fomo/addresses.ts (step 3g-2, PHASE3_DESIGN s.20.1; C35): FOMO's three infrastructure addresses (VERIFIED_FACTS s.1
// rows 1 to 3: the trade marker, the signer and fee payer, the fee account) and the stream's log subscription, which is
// the marker alone. The literal values are pinned in tests/architecture/fixture-scan.test.ts against the A8 scan's own
// list: by rule A8 no other file, this test included, may write them. Written before the code (D14).
//
// Planted bug (s.20.19): the signer subscribed.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Exact } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import * as addressesFile from '../../../src/fomo/addresses.ts';
import { FOMO, STREAM_LOGS } from '../../../src/fomo/addresses.ts';

describe('fomo/addresses.ts (s.20.1)', () => {
  it('exports FOMO and STREAM_LOGS and nothing else', () => {
    assert.deepEqual(Object.keys(addressesFile).sort(), ['FOMO', 'STREAM_LOGS']);
  });

  it('FOMO is frozen and holds exactly marker, signer and feeAccount: three different addresses', () => {
    assert.ok(Object.isFrozen(FOMO));
    assert.deepEqual(Object.keys(FOMO).sort(), ['feeAccount', 'marker', 'signer']);
    const values: readonly Address[] = [FOMO.marker, FOMO.signer, FOMO.feeAccount];
    for (const v of values) {
      assert.equal(typeof v, 'string');
      assert.ok(base58Exact(v, 32) !== null, 'the canonical base58 of 32 bytes');
      assert.equal(address(v), v);
    }
    assert.equal(new Set(values).size, 3);
    assert.throws(() => {
      (FOMO as unknown as { marker: string }).marker = FOMO.signer;
    }, TypeError);
    assert.equal(FOMO.marker, values[0]);
  });

  it('STREAM_LOGS is exactly [FOMO.marker], frozen: the signer and the fee account are never subscribed (C35; P: the signer subscribed)', () => {
    assert.ok(Array.isArray(STREAM_LOGS));
    assert.ok(Object.isFrozen(STREAM_LOGS));
    assert.deepEqual([...STREAM_LOGS], [FOMO.marker]);
    assert.equal(STREAM_LOGS.length, 1);
    assert.ok(!STREAM_LOGS.includes(FOMO.signer));
    assert.ok(!STREAM_LOGS.includes(FOMO.feeAccount));
    assert.throws(() => (STREAM_LOGS as Address[]).push(FOMO.signer), TypeError);
    assert.throws(() => {
      (STREAM_LOGS as Address[])[0] = FOMO.signer;
    }, TypeError);
    assert.deepEqual([...STREAM_LOGS], [FOMO.marker]);
  });
});
