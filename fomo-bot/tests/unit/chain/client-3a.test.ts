// Step 3a's amendments to the read client (PHASE3_DESIGN s.3 "chain/ amendments", C6, C29, C49): classifyFailure
// says what a failure means for the call that met it. 'BUG' for our own bug at any priority; 'UNCOUNTED' for every
// other P3 and P4 result (a shadow's or a crowd-flow read never feeds a breaker or a counter); 'TOKEN' (a refusal
// of this token, never a breaker) exactly for simulateTransaction or getTransaction refused for 'lines' (more than
// MAX_LOG_LINES log lines) and getProgramAccounts 'too-large' for the safety checks; everything else FAILURE_RULES
// as before. Written before the change to src/chain/client.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, FAILURE_RULES, FEATURES, type Feature } from '../../../src/chain/client.ts';
import { METHOD_TABLE, PRIORITIES, type Priority, type ReadMethod } from '../../../src/chain/limits.ts';
import type { ChainFailure } from '../../../src/chain/rpc.ts';
import { slot } from '../../../src/core/solana.ts';

/** One failure of every kind (the bad responses each code). */
const FAILURES: readonly ChainFailure[] = [
  { kind: 'unverified' },
  { kind: 'wrong-cluster' },
  { kind: 'blocked' },
  { kind: 'shutdown' },
  { kind: 'timeout' },
  { kind: 'transport' },
  { kind: 'too-large' },
  { kind: 'denied', reason: 'shed', retryAtMs: 1 },
  { kind: 'rate-limited', retryAtMs: 1 },
  { kind: 'http', status: 502 },
  ...(['content-type', 'utf8', 'json', 'envelope', 'id', 'shape', 'count', 'went-back', 'ahead', 'lines'] as const).map((code): ChainFailure => ({ kind: 'bad-response', code })),
  { kind: 'our-bug', code: -32602 },
  { kind: 'node-behind', code: -32016, nodeSlot: slot(5n) },
  { kind: 'not-readable', code: -32009, permanent: true },
  { kind: 'stale', contextSlot: slot(5n) },
  { kind: 'rpc', code: -32603 },
];
const METHODS = Object.keys(METHOD_TABLE) as ReadMethod[];
const isLines = (f: ChainFailure): boolean => f.kind === 'bad-response' && f.code === 'lines';

describe('classifyFailure (step 3a)', () => {
  it('covers every failure kind, as the list above does', () => {
    assert.deepEqual([...new Set(FAILURES.map((f) => f.kind))].sort(), Object.keys(FAILURE_RULES).sort());
  });

  it('every method, feature and priority: BUG for our bug; UNCOUNTED at P3 and P4; TOKEN exactly for its three cases; else FAILURE_RULES', () => {
    let tokens = 0;
    for (const f of FAILURES) {
      for (const method of METHODS) {
        for (const feature of FEATURES) {
          for (const priority of PRIORITIES) {
            const got = classifyFailure(f, { method, feature, priority });
            const token =
              ((method === 'simulateTransaction' || method === 'getTransaction') && isLines(f)) || (method === 'getProgramAccounts' && f.kind === 'too-large' && feature === 'safety');
            const want = f.kind === 'our-bug' ? 'BUG' : priority === 'P3' || priority === 'P4' ? 'UNCOUNTED' : token ? 'TOKEN' : FAILURE_RULES[f.kind];
            assert.equal(got, want, `${f.kind} ${f.kind === 'bad-response' ? f.code : ''} ${method} ${feature} ${priority}`);
            tokens += got === 'TOKEN' ? 1 : 0;
          }
        }
      }
    }
    // 2 methods x 3 priorities x every feature for 'lines', and 3 priorities for getProgramAccounts' safety
    assert.equal(tokens, 2 * 3 * FEATURES.length + 3);
  });

  it('the cases that are easy to get wrong, one by one', () => {
    const at = (f: ChainFailure, method: ReadMethod, priority: Priority = 'P1', feature: Feature = 'safety') => classifyFailure(f, { method, feature, priority });
    assert.equal(at({ kind: 'bad-response', code: 'lines' }, 'simulateTransaction'), 'TOKEN');
    assert.equal(at({ kind: 'bad-response', code: 'lines' }, 'getTransaction', 'P0', 'exit-marks'), 'TOKEN');
    assert.equal(at({ kind: 'bad-response', code: 'lines' }, 'getMultipleAccounts'), 'RPC_ERRORS', "'lines' from any other method is no token's fault");
    assert.equal(at({ kind: 'bad-response', code: 'shape' }, 'simulateTransaction'), 'RPC_ERRORS');
    assert.equal(at({ kind: 'too-large' }, 'getProgramAccounts'), 'TOKEN', 'a token with very many holders');
    assert.equal(at({ kind: 'too-large' }, 'getProgramAccounts', 'P1', 'launch'), 'RPC_ERRORS', 'only the safety checks');
    assert.equal(at({ kind: 'too-large' }, 'getMultipleAccounts'), 'RPC_ERRORS');
    assert.equal(at({ kind: 'too-large' }, 'getProgramAccounts', 'P3'), 'UNCOUNTED', 'P3 first');
    assert.equal(at({ kind: 'our-bug', code: 400 }, 'getMultipleAccounts', 'P4', 'twins'), 'BUG', 'a bug of ours at any priority');
    assert.equal(at({ kind: 'blocked' }, 'getMultipleAccounts', 'P3', 'crowdflow'), 'UNCOUNTED', "the client's own state counts the block (3h), never a P3 read");
    assert.equal(at({ kind: 'denied', reason: 'shed', retryAtMs: 1 }, 'getMultipleAccounts', 'P2', 'momentum'), 'RPC_ERRORS');
    assert.equal(at({ kind: 'stale', contextSlot: slot(1n) }, 'getMultipleAccounts', 'P0', 'exit-marks'), 'DATA_STALE');
  });

  it('a call or a failure it does not know is a TypeError', () => {
    const f: ChainFailure = { kind: 'timeout' };
    for (const call of [
      { method: 'getTokenLargestAccounts', feature: 'safety', priority: 'P1' },
      { method: 'getSlot', feature: 'nothing', priority: 'P1' },
      { method: 'getSlot', feature: 'safety', priority: 'P5' },
      null,
    ]) {
      assert.throws(() => classifyFailure(f, call as unknown as Parameters<typeof classifyFailure>[1]), TypeError, JSON.stringify(call));
    }
    for (const bad of [{ kind: 'nothing' }, { kind: 'toString' }, null, {}]) {
      assert.throws(() => classifyFailure(bad as unknown as ChainFailure, { method: 'getSlot', feature: 'safety', priority: 'P0' }), TypeError, JSON.stringify(bad));
    }
  });
});
