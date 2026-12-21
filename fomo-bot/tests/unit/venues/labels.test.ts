// venues/labels.ts, step 3g-1 (PHASE3_DESIGN s.20.1, decision 1; VERIFIED_FACTS s.19): the two router labels, DFlow's
// and the OKX-labelled router's program ids, each MEDIUM, as labels only: they name a frame for reporting and the
// no-user rule, and never touch money (A4: only ingest/logs.ts imports the file at run time; A8: the ids are written
// only there). The ids' values are pinned by the fixture scan (tests/architecture/fixture-scan.test.ts, the one test
// file that may write them); this file checks the module's shape. Written before the file exists (D14).
//
// Reading (R1 to R10 and R12 are the other 3g-1 files'):
// - R11 the module exports one value at run time, ROUTER_LABELS (the type RouterLabel is erased).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Exact } from '../../../src/core/encode.ts';
import * as labelsFile from '../../../src/venues/labels.ts';
import { ROUTER_LABELS } from '../../../src/venues/labels.ts';
import { PROGRAMS, WSOL } from '../../../src/venues/programs.ts';

describe('venues/labels.ts: ROUTER_LABELS (s.20.1)', () => {
  it('is frozen, with exactly the keys dflow and okx-router, in that order', () => {
    assert.ok(Object.isFrozen(ROUTER_LABELS));
    assert.deepEqual(Object.keys(ROUTER_LABELS), ['dflow', 'okx-router']);
  });

  it('each value is a canonical 32-byte address, the two differ, and neither is a program venues/programs.ts names or WSOL', () => {
    const values = Object.values(ROUTER_LABELS) as string[];
    for (const v of values) {
      assert.equal(typeof v, 'string');
      assert.ok(base58Exact(v, 32) !== null, 'canonical base58 of 32 bytes');
    }
    assert.equal(new Set(values).size, 2);
    const named = new Set<string>([...Object.values(PROGRAMS), WSOL]);
    assert.ok(values.every((v) => !named.has(v)));
  });

  it('R11: the module exports ROUTER_LABELS and no other value', () => {
    assert.deepEqual(Object.keys(labelsFile).sort(), ['ROUTER_LABELS']);
  });
});
