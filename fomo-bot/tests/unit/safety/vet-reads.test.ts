// Step 3e-3 (PHASE3_DESIGN s.18.1, s.18.2, s.18.6; C59, C71): the vet's reads, their order, how every answer is
// judged, and the 'venue' check (the PoolRefusal table, the curve's progress and the second decode). Written from the
// design text before src/safety/vet.ts exists (D14). Every key is synthetic (vet-fixtures.ts); the only literals are
// public program ids and protocol PDAs. No test needs a key, sends a transaction or calls FOMO.
//
// Readings of open points (the shared ones, R1 to R9, are named in every 3e-3 test file that relies on them):
// - R1 (a question for the main session) VetDeps carries one more dep, `keptRent: { keptRentFor(venue) }`, which
//   createSafety fixes to COST_RULES.keptRentLamports[venue] and the tests set to 0n: without it no vet can pass the
//   cost rule (C93 keeps both venues null), so stages F and G, the pass path, C87 "each pass path" and C72 are
//   unreachable as s.18.1 is written. See vet-fixtures.ts.
// - R2 safety/vet.ts exports the s.3 and s.18.1 types the vet speaks (VetRequest, VetVerdict, ProbeSummary,
//   ProbeContext, ProbeStep, VetDeps, RuleSnapshot) and at run time exactly NOT_BUILT, VET_CHECKS, passed, vetOnce.
// - R3 a PumpSwap pool that is not the mint's canonical pool may be refused before or after its first read
//   (poolKeys refuses it before any read); the tests pin the result and that no batch is read.
// - R4 the 'venue' table's "a second decode fails" row is read where the decode happens: the decode is needed for the
//   curve's supply, so it comes before the progress rows. The test is adaptive: an account whose bytes change between
//   two reads gives 'venue' error internal {why: 'decode'} when the vet reads them twice, and a pass when once.
// - R5 a result the deploy watch answers that is not a 'deploy' CheckResult (another name, not an object) is 'deploy'
//   error internal: each name at most once (C88).
// - R6 a holder read that throws is a 'holders' error ('read-failed' or 'internal'); no further holder read.
// - R7 a probe that throws, rejects or answers anything but {check: a 'sell-probe' CheckResult, summary: a
//   ProbeSummary} is 'sell-probe' error internal (numbers {} or {why: 'probe'}).
// - R8 a vet that ends before stage G carries a probe summary with method 'none', attempts 0, an outcome other than
//   'pass', lossBps and simSlot null (NOT_BUILT's shape).
// - R9 (P59) the final scan's refusal is pinned loosely: a reject, reason 'internal', a check with error internal
//   {why: 'address'}, each name at most once, and the returned verdict passes the scan.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Account } from '../../../src/chain/decode.ts';
import type { ChainResult } from '../../../src/chain/rpc.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { slot } from '../../../src/core/solana.ts';
import { holderQueries } from '../../../src/safety/holders.ts';
import { createDeployWatch } from '../../../src/safety/deploy.ts';
import * as vetFile from '../../../src/safety/vet.ts';
import { vetOnce, type VetVerdict } from '../../../src/safety/vet.ts';
import { checkResult } from '../../../src/safety/policy.ts';
import { metadataPda } from '../../../src/venues/metaplex.ts';
import { curvePda } from '../../../src/venues/pda.ts';
import { FAILURES } from './holder-fixtures.ts';
import {
  CONTEXT_SLOT,
  CURVE_FEE_CONFIG_PDA,
  PROGRAM_DATA_KEYS,
  PUMP_GLOBAL_PDA,
  SUPPLY,
  SWAP_FEE_CONFIG_PDA,
  SWAP_GLOBAL_CONFIG_PDA,
  VSALT,
  checkNamed,
  okAccounts,
  passingDeploy,
  readOf,
  recorder,
  rules,
  show,
  stubProbe,
  tunablesWith,
  vetDeps,
  world,
  type DepsOpts,
  type Program,
  type VetVenue,
  type World,
} from './vet-fixtures.ts';
import { EMPTIED, synthKey } from '../ingest/pool-fixtures.ts';

const OPTS = { priority: 'P1', feature: 'safety' };
const COMBOS: readonly (readonly [VetVenue, Program])[] = [
  ['pump-curve', 'spl'],
  ['pump-curve', 'token-2022'],
  ['pumpswap', 'spl'],
  ['pumpswap', 'token-2022'],
];

async function vetWorld(w: World, o: DepsOpts = {}, snap = rules()): Promise<{ v: VetVerdict; d: ReturnType<typeof vetDeps> }> {
  const d = vetDeps(w, o);
  const v = await vetOnce(d.deps, w.request, snap);
  return { v, d };
}

/** The 'venue' result of a verdict, and that the vet stopped there (no later check, reason its code). */
function stoppedAtVenue(v: VetVerdict, result: 'reject' | 'error', code: string, numbers: Record<string, unknown>): void {
  assert.deepEqual(
    v.checks.map((c) => c.name),
    ['deploy', 'venue'],
    show(v.checks),
  );
  const c = checkNamed(v, 'venue');
  assert.deepEqual([c?.result, c?.code, c?.numbers], [result, code, numbers], show(c));
  assert.equal(v.verdict, 'reject');
  assert.equal(v.reason, code);
  assert.equal(v.expiresAt - v.checkedAt, result === 'error' || code === 'internal' ? 30_000 : 300_000);
}

describe('safety/vet.ts: the file (R2)', () => {
  it('exports at run time exactly NOT_BUILT, VET_CHECKS, passed and vetOnce (P: a stub probe or a test seam exported)', () => {
    assert.deepEqual(Object.keys(vetFile).sort(), ['NOT_BUILT', 'VET_CHECKS', 'passed', 'vetOnce']);
  });

  // (main session: the service turns a malformed request away first, so vetOnce meets one only when called directly;
  // as built it is a reject 'internal' with no check, no read and no dep asked, its addresses left empty)
  it('vetOnce on a malformed request: a reject \'internal\', checks [], empty addresses, no read and no dep asked, frozen', async () => {
    const w = world();
    const good = w.request;
    const bad: unknown[] = [
      null,
      'x',
      { ...good, mint: 'not-an-address' },
      { ...good, pool: `${good.pool}1` },
      { ...good, venue: 'raydium' },
      { ...good, priority: 'P0' },
      { ...good, feature: 'audit' },
      { mint: good.mint, pool: good.pool, venue: good.venue },
    ];
    for (const r of bad) {
      const probe = stubProbe();
      const deploy = passingDeploy();
      const d = vetDeps(w, { probe, deploy });
      const v = await vetOnce(d.deps, r as typeof good, rules());
      assert.deepEqual(
        [v.verdict, v.reason, v.busy, v.checks, v.mint, v.pool, v.ruleVersion, v.expiresAt - v.checkedAt],
        ['reject', 'internal', null, [], '', '', '', 0],
        show(r),
      );
      assert.equal(v.checkedAt, d.clocks.wall);
      assert.deepEqual(d.rec.calls, []);
      assert.deepEqual({ ...d.seen }, { firstSeen: [], rent: [], notes: [], voids: [], keptRent: [] });
      assert.deepEqual([probe.contexts, deploy.venues], [[], []]);
      assert.ok(Object.isFrozen(v) && Object.isFrozen(v.checks));
    }
  });
});

describe('vetOnce: the reads, in order, one call at a time (s.18.2, C59)', () => {
  for (const [venue, program] of COMBOS) {
    it(`${venue}, ${program}: [pool] (PumpSwap only), the batch, then the holder queries in order, each P1 safety, never two at once (P: Promise.all, P0)`, async () => {
      const w = world({ venue, program });
      const { v, d } = await vetWorld(w);
      assert.equal(v.verdict, 'pass', show(v.checks));
      const kinds = d.rec.calls.map((c) => c.kind);
      const want = [...(venue === 'pumpswap' ? ['pool'] : []), 'batch', 'holders-1', ...(program === 'token-2022' ? ['holders-2'] : [])];
      assert.deepEqual(kinds, want);
      assert.equal(d.rec.maxInFlight(), 1);
      for (const c of d.rec.calls) {
        assert.deepEqual(c.opts, OPTS, `${c.kind}: P1 safety, no slice (base64 is the client's)`);
      }
      const batch = d.rec.calls.find((c) => c.kind === 'batch');
      assert.deepEqual(batch?.keys, w.batchKeys);
      if (venue === 'pumpswap') {
        assert.deepEqual(d.rec.calls[0]?.keys, [w.pool]);
      }
      // the holder queries exactly as holderQueries makes them, in its order
      const queries = holderQueries(w.mint, program);
      assert.ok(queries !== null);
      assert.deepEqual(
        d.rec.calls.filter((c) => c.method === 'programAccounts').map((c) => c.query),
        queries,
      );
    });
  }

  it('the curve batch is [curve, curve FeeConfig, Global, mint, Metaplex PDA]: 5 keys, the mint at 3, the PDA at 4 (P: the PDA missing for Token-2022)', async () => {
    for (const program of ['spl', 'token-2022'] as const) {
      const w = world({ venue: 'pump-curve', program });
      const { d } = await vetWorld(w);
      const batch = d.rec.calls.find((c) => c.kind === 'batch');
      assert.deepEqual(batch?.keys, [curvePda(w.mint), CURVE_FEE_CONFIG_PDA, PUMP_GLOBAL_PDA, w.mint, metadataPda(w.mint)]);
    }
  });

  it('the pool batch is [pool, base vault, quote vault, mint, FeeConfig, GlobalConfig, Metaplex PDA]: 7 keys, the mint once (P: the mint twice)', async () => {
    for (const program of ['spl', 'token-2022'] as const) {
      const w = world({ venue: 'pumpswap', program });
      const { d } = await vetWorld(w);
      const batch = d.rec.calls.find((c) => c.kind === 'batch');
      const learned = w.learned;
      assert.ok(learned !== null);
      assert.deepEqual(batch?.keys, [w.pool, learned.baseVault, learned.quoteVault, w.mint, SWAP_FEE_CONFIG_PDA, SWAP_GLOBAL_CONFIG_PDA, metadataPda(w.mint)]);
      assert.equal(batch?.keys?.filter((k) => k === w.mint).length, 1);
    }
  });

  it('with the real deploy watch: its one call of the four ProgramData (slice 0..45) comes first, then the rest, one at a time', async () => {
    const w = world({ venue: 'pumpswap', program: 'token-2022' });
    const rec = recorder(w);
    const clocks = { mono: 50_000_000, wall: 1_765_000_000_000 };
    const deploy = createDeployWatch({ client: rec.client, mono: { nowMs: () => clocks.mono }, notes: { deployChanged: () => undefined }, voidVenues: () => undefined });
    const d = vetDeps(w, { deploy, clocks, firstSeen: () => clocks.mono - 3_600_000 }, rec);
    const v = await vetOnce(d.deps, w.request, rules());
    assert.equal(v.verdict, 'pass', show(v.checks));
    assert.deepEqual(
      rec.calls.map((c) => c.kind),
      ['deploy', 'pool', 'batch', 'holders-1', 'holders-2'],
    );
    assert.deepEqual(rec.calls[0]?.keys, PROGRAM_DATA_KEYS);
    assert.deepEqual(rec.calls[0]?.opts, { ...OPTS, slice: { offset: 0, length: 45 } });
    assert.equal(rec.maxInFlight(), 1);
    // the next vet within 10 minutes: no deploy read (the watch's cache), and again its own [pool] read (P39: no key memory)
    const again = await vetOnce(d.deps, w.request, rules());
    assert.equal(again.verdict, 'pass');
    assert.deepEqual(
      rec.calls.slice(5).map((c) => c.kind),
      ['pool', 'batch', 'holders-1', 'holders-2'],
    );
  });

  it('a raydium-cpmm request: one \'venue\' reject venue-unsupported {why: venue}, no deploy check, no read (s.18.2 step 1)', async () => {
    const w = world();
    const deploy = passingDeploy();
    const d = vetDeps(w, { deploy });
    const v = await vetOnce(d.deps, { ...w.request, venue: 'raydium-cpmm' }, rules());
    assert.deepEqual(
      v.checks.map((c) => [c.name, c.result, c.code, c.numbers]),
      [['venue', 'reject', 'venue-unsupported', { why: 'venue' }]],
    );
    assert.deepEqual([v.verdict, v.reason, v.venue], ['reject', 'venue-unsupported', 'raydium-cpmm']);
    assert.deepEqual(deploy.venues, []);
    assert.deepEqual(d.rec.calls, []);
  });

  it('the deploy check is asked for the request\'s venue, once (P: the other venue)', async () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const w = world({ venue });
      const deploy = passingDeploy();
      await vetWorld(w, { deploy });
      assert.deepEqual(deploy.venues, [venue]);
    }
  });

  it('a deploy result that is not a pass stops the vet before any read; its result is kept as the watch gave it (s.18.4 stage A)', async () => {
    const w = world({ venue: 'pumpswap' });
    const changed = checkResult('deploy', 'reject', 'venue-changed', { program: 'pump-fees', why: 'slot', known: '471854409', read: '471854410' });
    const failed = checkResult('deploy', 'error', 'read-failed', { why: 'timeout' });
    for (const [result, ttl] of [
      [changed, 300_000],
      [failed, 30_000],
    ] as const) {
      const { v, d } = await vetWorld(w, { deploy: passingDeploy(result) });
      assert.deepEqual(v.checks, [result]);
      assert.deepEqual(d.rec.calls, []);
      assert.deepEqual([v.verdict, v.reason, v.slot, v.expiresAt - v.checkedAt], ['reject', result.code, null, ttl]);
    }
  });

  it('a deploy watch that throws, rejects or answers something else: \'deploy\' error internal, no read (R5)', async () => {
    const w = world();
    const answers: (() => Promise<unknown>)[] = [
      () => {
        throw new Error(`boom ${w.creator ?? ''}`);
      },
      () => Promise.reject(new Error('down')),
      () => Promise.resolve(checkResult('venue', 'pass', null, {})),
      () => Promise.resolve(null),
      () => Promise.resolve({ name: 'deploy', result: 'pass', code: null }),
    ];
    for (const answer of answers) {
      const deploy = { check: answer, latched: () => [] } as unknown as ReturnType<typeof passingDeploy>;
      const { v, d } = await vetWorld(w, { deploy });
      assert.deepEqual(
        v.checks.map((c) => [c.name, c.result, c.code]),
        [['deploy', 'error', 'internal']],
        show(v.checks),
      );
      assert.deepEqual(d.rec.calls, []);
      assert.equal(v.reason, 'internal');
      assertNoAddress(v, [w.mint, w.pool], 'vet-verdict');
    }
  });
});

describe('vetOnce: how every answer is judged, in order (s.18.2, P41)', () => {
  const kinds = Object.keys(FAILURES) as (keyof typeof FAILURES)[];

  for (const read of ['pool', 'batch'] as const) {
    const n = read === 'pool' ? 1 : 7;
    const setUp = (answer: (c: unknown) => unknown): { w: World; o: DepsOpts; rec: ReturnType<typeof recorder> } => {
      const w = world({ venue: 'pumpswap' });
      const rec = recorder(w);
      rec.script[read] = answer;
      return { w, o: {}, rec };
    };
    const vetWith = async (answer: (c: unknown) => unknown): Promise<{ v: VetVerdict; calls: string[] }> => {
      const { w, o, rec } = setUp(answer);
      const d = vetDeps(w, o, rec);
      const v = await vetOnce(d.deps, w.request, rules());
      assertNoAddress(v, [w.mint, w.pool], 'vet-verdict');
      return { v, calls: rec.calls.map((c) => c.kind) };
    };
    const stopped = read === 'pool' ? ['pool'] : ['pool', 'batch'];

    it(`${read}: a rejected promise is error read-failed {read, why: throw}, its message never kept (P: the message, a retry)`, async () => {
      const w0 = world({ venue: 'pumpswap' });
      const { v, calls } = await vetWith(() => Promise.reject(new Error(`node said ${w0.holderAddresses[0] ?? ''}`)));
      stoppedAtVenue(v, 'error', 'read-failed', { read, why: 'throw' });
      assert.deepEqual(calls, stopped);
      assert.equal(v.slot, null);
    });

    it(`${read}: a client that throws at once is the same (P: the throw escapes)`, async () => {
      const w = world({ venue: 'pumpswap' });
      const rec = recorder(w);
      const d = vetDeps(w, {}, rec);
      const client = {
        accounts: (keys: readonly string[], opts: unknown) => {
          if (keys.length === n) {
            throw new Error(`sync ${w.holderAddresses[1] ?? ''}`);
          }
          return rec.client.accounts(keys as never, opts as never);
        },
        programAccounts: rec.client.programAccounts,
      };
      const v = await vetOnce({ ...d.deps, client } as typeof d.deps, w.request, rules());
      stoppedAtVenue(v, 'error', 'read-failed', { read, why: 'throw' });
    });

    it(`${read}: a failure of kind stale is stale-read {why: stale}; every other kind read-failed {why: the kind} (P each)`, async () => {
      for (const kind of kinds) {
        const failure = FAILURES[kind];
        const { v, calls } = await vetWith(() => ({ ok: false, failure }));
        if (kind === 'stale') {
          stoppedAtVenue(v, 'error', 'stale-read', { read, why: 'stale' });
        } else {
          stoppedAtVenue(v, 'error', 'read-failed', { read, why: failure.kind });
        }
        assert.deepEqual(calls, stopped, kind);
      }
    });

    it(`${read}: a kind the client does not have is read-failed {why: unknown}, its text never kept (s.21.20 point 12)`, async () => {
      const { v, calls } = await vetWith(() => ({ ok: false, failure: { kind: 'svc-gone' } }));
      stoppedAtVenue(v, 'error', 'read-failed', { read, why: 'unknown' });
      assert.deepEqual(calls, stopped);
    });

    it(`${read}: judged anything but true is stale-read {why: unjudged}, before the context slot and the length (P: judged ignored, truthy taken)`, async () => {
      for (const judged of [false, 1, 'true', undefined, null]) {
        // a null context slot and a wrong length beside it: the judgement comes first
        const { v } = await vetWith(() => ({ ok: true, value: Array.from({ length: n + 1 }, () => null), contextSlot: null, latencyMs: 3, judged }));
        stoppedAtVenue(v, 'error', 'stale-read', { read, why: 'unjudged' });
      }
    });

    it(`${read}: a null context slot is read-failed {why: no-context}, before the length (P: slot 0 taken, length first)`, async () => {
      const { v } = await vetWith(() => okAccounts([null], null));
      stoppedAtVenue(v, 'error', 'read-failed', { read, why: 'no-context' });
    });

    it(`${read}: a value that is not exactly ${n} entries is read-failed {why: length} (P: a short answer read, a long one sliced)`, async () => {
      for (const value of [Array.from({ length: n - 1 }, () => null), Array.from({ length: n + 1 }, () => null), null, {}, 'x']) {
        const { v } = await vetWith(() => ({ ok: true, value, contextSlot: slot(CONTEXT_SLOT), latencyMs: 3, judged: true }));
        stoppedAtVenue(v, 'error', 'read-failed', { read, why: 'length' });
      }
    });
  }

  it('the curve batch is judged the same way, with read: batch (P: the curve skips the judgement)', async () => {
    const w = world({ venue: 'pump-curve' });
    const cases: [unknown, string, Record<string, unknown>][] = [
      [{ ok: false, failure: FAILURES.stale }, 'stale-read', { read: 'batch', why: 'stale' }],
      [okAccounts([null, null, null, null, null], CONTEXT_SLOT, false), 'stale-read', { read: 'batch', why: 'unjudged' }],
      [okAccounts([null, null, null, null, null], null), 'read-failed', { read: 'batch', why: 'no-context' }],
      [okAccounts([null, null, null, null], CONTEXT_SLOT), 'read-failed', { read: 'batch', why: 'length' }],
      [okAccounts([null, null, null, null, null, null, null], CONTEXT_SLOT), 'read-failed', { read: 'batch', why: 'length' }],
    ];
    for (const [answer, code, numbers] of cases) {
      const rec = recorder(w);
      rec.script.batch = () => answer;
      const d = vetDeps(w, {}, rec);
      const v = await vetOnce(d.deps, w.request, rules());
      stoppedAtVenue(v, 'error', code, numbers);
      assert.deepEqual(
        rec.calls.map((c) => c.kind),
        ['batch'],
      );
    }
  });

  it('the batch\'s context slot is the verdict\'s slot (P: the holder answers\' slot, the first read\'s)', async () => {
    const w = world({ venue: 'pumpswap', contextSlot: 1_234n });
    const rec = recorder(w);
    rec.script.pool = () => okAccounts([w.chain.get(w.pool) ?? null], 1_200n);
    const d = vetDeps(w, {}, rec);
    const v = await vetOnce(d.deps, w.request, rules());
    assert.equal(v.verdict, 'pass', show(v.checks));
    assert.equal(v.slot, 1_234n);
  });
});

describe('vetOnce: the PoolRefusal table (s.18.6, C71, C4)', () => {
  it('a curve request whose pool is not the mint\'s curve: venue-unsupported {why: wrong-mint}, no batch (P: wrong-mint to venue-disabled)', async () => {
    const w = world({ venue: 'pump-curve' });
    const other = world({ venue: 'pump-curve', index: 1 });
    const d = vetDeps(w);
    const v = await vetOnce(d.deps, { ...w.request, pool: other.pool }, rules());
    stoppedAtVenue(v, 'reject', 'venue-unsupported', { why: 'wrong-mint' });
    assert.deepEqual(d.rec.calls, []);
  });

  it('a PumpSwap pool that is not the canonical pool: venue-unsupported {why: not-canonical}, no batch (R3; P: not-canonical to venue-disabled)', async () => {
    const w = world({ venue: 'pumpswap' });
    const d = vetDeps(w);
    const v = await vetOnce(d.deps, { ...w.request, pool: synthKey(0, VSALT.other) }, rules());
    stoppedAtVenue(v, 'reject', 'venue-unsupported', { why: 'not-canonical' });
    assert.ok(!d.rec.calls.some((c) => c.kind === 'batch'));
  });

  it('PumpSwap\'s first read: a null pool is missing, a short one malformed, a pool of another mint wrong-mint, another quote quote-not-sol (C4, C71)', async () => {
    const otherMint = new Uint8Array(32).fill(7);
    const cases: [World, string, Record<string, unknown>][] = [
      [withAccount(world({ venue: 'pumpswap' }), 'pool', null), 'venue-unsupported', { why: 'missing' }],
      [world({ venue: 'pumpswap', poolLen: 200 }), 'venue-unsupported', { why: 'malformed' }],
      [world({ venue: 'pumpswap', pool: { baseMint: otherMint } }), 'venue-unsupported', { why: 'wrong-mint' }],
      [world({ venue: 'pumpswap', pool: { quoteMint: otherMint } }), 'quote-not-sol', {}],
    ];
    for (const [w, code, numbers] of cases) {
      const { v, d } = await vetWorld(w);
      stoppedAtVenue(v, 'reject', code, numbers);
      assert.deepEqual(
        d.rec.calls.map((c) => c.kind),
        ['pool'],
        code,
      );
      assert.deepEqual([d.seen.notes, d.seen.voids], [[], []], 'notes and voids only for newer');
    }
  });

  it('the pool batch: a disabled venue is venue-disabled {}, a pool not canonical by index not-canonical, a vault of another owner malformed, a bad fee table fee-unexpected', async () => {
    const cases: [World, string, Record<string, unknown>][] = [
      [world({ venue: 'pumpswap', globalConfig: { disableFlags: 1 } }), 'venue-disabled', {}],
      [world({ venue: 'pumpswap', pool: { index: 1 } }), 'venue-unsupported', { why: 'not-canonical' }],
      [world({ venue: 'pumpswap', swapFee: { tiers: [[5n, 20n, 5n, 5n]] } }), 'fee-unexpected', {}],
    ];
    for (const [w, code, numbers] of cases) {
      assert.equal(typeof w.read, 'string', `the fixture is a refusal: ${code}`);
      const { v, d } = await vetWorld(w);
      stoppedAtVenue(v, 'reject', code, numbers);
      assert.deepEqual(
        d.rec.calls.map((c) => c.kind),
        ['pool', 'batch'],
      );
      // (main session, after the planted-bug run) a disabled venue is the venue's own switch, not a layout change:
      // no note and no voiding, as for every refusal but newer
      assert.deepEqual([d.seen.notes, d.seen.voids], [[], []], `notes and voids only for newer: ${code}`);
    }
    // a base vault that the pool does not own: poolReadOf's malformed
    const w = world({ venue: 'pumpswap' });
    const learned = w.learned;
    assert.ok(learned !== null);
    const vault = w.chain.get(learned.baseVault);
    assert.ok(vault !== null && vault !== undefined);
    const data = vault.data.slice();
    data.set(new Uint8Array(32).fill(9), 32);
    w.chain.set(learned.baseVault, { ...vault, data });
    const { v } = await vetWorld(w);
    stoppedAtVenue(v, 'reject', 'venue-unsupported', { why: 'malformed' });
  });

  it('the curve batch: a null curve is missing, a 115 B curve malformed (s.18.14), a quote mint quote-not-sol, an lp fee fee-unexpected', async () => {
    const cases: [World, string, Record<string, unknown>][] = [
      [withAccount(world({ venue: 'pump-curve' }), 'pool', null), 'venue-unsupported', { why: 'missing' }],
      [world({ venue: 'pump-curve', curveLen: 115 }), 'venue-unsupported', { why: 'malformed' }],
      [world({ venue: 'pump-curve', curve: { quoteMint: new Uint8Array(32).fill(3) } }), 'quote-not-sol', {}],
      [world({ venue: 'pump-curve', curveFee: { flat: [1n, 20n, 5n] } }), 'fee-unexpected', {}],
    ];
    for (const [w, code, numbers] of cases) {
      const { v, d } = await vetWorld(w);
      stoppedAtVenue(v, 'reject', code, numbers);
      assert.deepEqual(
        d.rec.calls.map((c) => c.kind),
        ['batch'],
      );
      assert.equal(v.slot, CONTEXT_SLOT, 'the batch was read: its slot is kept');
    }
  });

  it('newer: layout-newer {}, the note once, then voidVenues([venue]) once (P: no void, every venue voided)', async () => {
    for (const w of [world({ venue: 'pump-curve', curveLen: 207 }), world({ venue: 'pumpswap', poolLen: 302 })]) {
      assert.equal(w.venue === 'pumpswap' ? 'newer' : w.read, 'newer');
      const { v, d } = await vetWorld(w);
      stoppedAtVenue(v, 'reject', 'layout-newer', {});
      assert.deepEqual(d.seen.notes, [[w.venue]]);
      assert.deepEqual(d.seen.voids, [[w.venue]]);
    }
  });

  it('newer with a note that throws: the same verdict and the void still made (P: the throw ends the vet as internal)', async () => {
    const w = world({ venue: 'pump-curve', curveLen: 207 });
    const { v, d } = await vetWorld(w, {
      layoutNewer: () => {
        throw new Error('note failed');
      },
    });
    stoppedAtVenue(v, 'reject', 'layout-newer', {});
    assert.deepEqual(d.seen.voids, [['pump-curve']]);
  });

  // (main session, for coverage) the void is guarded like the note
  it('newer with a void that throws: the same verdict, the note made (P: the throw ends the vet as internal)', async () => {
    const w = world({ venue: 'pumpswap', poolLen: 302 });
    const { v, d } = await vetWorld(w, {
      voidVenues: () => {
        throw new Error('void failed');
      },
    });
    stoppedAtVenue(v, 'reject', 'layout-newer', {});
    assert.deepEqual([d.seen.notes, d.seen.voids], [[['pumpswap']], [['pumpswap']]]);
  });
});

describe('vetOnce: the curve\'s completion and progress (s.18.6, P43)', () => {
  const realFor = (bps: bigint): bigint => (SUPPLY * (10_000n - bps)) / 10_000n;

  it('a complete curve: curve-complete {} (P: completion ignored)', async () => {
    const w = world({ venue: 'pump-curve', curve: { complete: 1 } });
    const { v } = await vetWorld(w);
    stoppedAtVenue(v, 'reject', 'curve-complete', {});
  });

  it('an emptied, finished curve (P157), on each layout and for both token programs: just what a complete curve gives, curve-complete {}, after the one batch, no note, nothing voided (P: still venue-unsupported {why: malformed}; the refusal\'s name as `why`)', async () => {
    for (const program of ['spl', 'token-2022'] as const) {
      const full = await vetWorld(world({ venue: 'pump-curve', program, curve: { complete: 1 } }));
      for (const curveLen of [150, 166, 206]) {
        const { v, d } = await vetWorld(world({ venue: 'pump-curve', program, curveLen, curve: EMPTIED }));
        stoppedAtVenue(v, 'reject', 'curve-complete', {});
        assert.deepEqual(v.checks, full.v.checks, `${program}, ${curveLen} B`);
        assert.deepEqual(
          d.rec.calls.map((c) => c.kind),
          ['batch'],
        );
        assert.equal(v.slot, CONTEXT_SLOT, 'the batch was read: its slot is kept');
        assert.deepEqual([d.seen.notes, d.seen.voids], [[], []], 'notes and voids only for newer');
      }
    }
  });

  it('one reserve left in an emptied curve, all four 0 in one that is not complete, or an emptied one of 115 B: venue-unsupported {why: malformed} as before (P157)', async () => {
    const cases: readonly (readonly [string, NonNullable<Parameters<typeof world>[0]>])[] = [
      ...(['virtualToken', 'virtualQuote', 'realToken', 'realQuote'] as const).map((f) => [f, { curve: { ...EMPTIED, [f]: 1n } }] as const),
      ['not complete', { curve: { ...EMPTIED, complete: 0 } }],
      ['115 B', { curve: EMPTIED, curveLen: 115 }],
    ];
    for (const [what, spec] of cases) {
      const w = world({ venue: 'pump-curve', ...spec });
      assert.equal(w.read, 'malformed', what);
      stoppedAtVenue((await vetWorld(w)).v, 'reject', 'venue-unsupported', { why: 'malformed' });
    }
  });

  it('the pass carries {venue, sets: near\'s count, progressBps} on a curve and {venue, sets} on a pool', async () => {
    const curve = world({ venue: 'pump-curve' });
    const r = readOf(curve);
    const progress = Number(((SUPPLY - r.tokenReserve) * 10_000n + SUPPLY - 1n) / SUPPLY);
    const a = await vetWorld(curve);
    assert.deepEqual(checkNamed(a.v, 'venue')?.numbers, { venue: 'pump-curve', sets: r.fees.near.length, progressBps: progress });
    const pool = world({ venue: 'pumpswap' });
    const b = await vetWorld(pool);
    assert.deepEqual(checkNamed(b.v, 'venue')?.numbers, { venue: 'pumpswap', sets: readOf(pool).fees.near.length });
  });

  it('progress 8,999 passes, 9,000 rejects {progressBps, limit} at the default limit (P: <= for <, floor for ceil)', async () => {
    const pass = await vetWorld(world({ venue: 'pump-curve', curve: { realToken: realFor(8_999n) } }));
    assert.deepEqual([checkNamed(pass.v, 'venue')?.result, checkNamed(pass.v, 'venue')?.numbers['progressBps']], ['pass', 8_999]);
    const at = await vetWorld(world({ venue: 'pump-curve', curve: { realToken: realFor(9_000n) } }));
    stoppedAtVenue(at.v, 'reject', 'curve-progress', { progressBps: 9_000, limit: 9_000 });
    // one token unit less real reserve: 8,999.000...1 bps sold, rounded up to 9,000 (an upper bound, P43)
    const up = await vetWorld(world({ venue: 'pump-curve', curve: { realToken: realFor(8_999n) - 1n } }));
    stoppedAtVenue(up.v, 'reject', 'curve-progress', { progressBps: 9_000, limit: 9_000 });
  });

  it('the limit is min(the tunable, HARD 9,500): a tunable of 9,600 is 9,500; 5,000 is 5,000 (P: the tunable above HARD used)', async () => {
    const high = rules(tunablesWith({ risk: { curveProgressBps: 9_600 } }));
    const ok = await vetWorld(world({ venue: 'pump-curve', curve: { realToken: realFor(9_499n) } }), {}, high);
    assert.equal(checkNamed(ok.v, 'venue')?.result, 'pass', show(ok.v.checks));
    const no = await vetWorld(world({ venue: 'pump-curve', curve: { realToken: realFor(9_500n) } }), {}, high);
    stoppedAtVenue(no.v, 'reject', 'curve-progress', { progressBps: 9_500, limit: 9_500 });
    const low = rules(tunablesWith({ risk: { curveProgressBps: 5_000 } }));
    const five = await vetWorld(world({ venue: 'pump-curve', curve: { realToken: realFor(5_000n) } }), {}, low);
    stoppedAtVenue(five.v, 'reject', 'curve-progress', { progressBps: 5_000, limit: 5_000 });
  });

  // (3h-1, s.21.8, C100: the numbers gain `mayhem`, the same decoded curve's flag, so the two kinds are counted apart)
  it('a supply of 0 or a real reserve above the curve\'s supply: curve-progress {why: unreadable, mayhem: the curve\'s own flag as 0 or 1} (P: a negative progress passes; mayhem missing, or always 0)', async () => {
    for (const mayhem of [0, 1]) {
      for (const curve of [{ supply: 0n }, { supply: 700_000_000_000_000n, realToken: 700_000_000_000_001n }]) {
        const w = world({ venue: 'pump-curve', curve: { ...curve, mayhem } });
        const { v } = await vetWorld(w);
        stoppedAtVenue(v, 'reject', 'curve-progress', { why: 'unreadable', mayhem });
      }
    }
  });

  it('mayhem is on `unreadable` only: a mayhem curve past the limit, one that passes and a complete one carry the numbers they did (3h-1; P: mayhem on every curve-progress)', async () => {
    const past = await vetWorld(world({ venue: 'pump-curve', curve: { realToken: realFor(9_000n), mayhem: 1 } }));
    stoppedAtVenue(past.v, 'reject', 'curve-progress', { progressBps: 9_000, limit: 9_000 });
    const pass = await vetWorld(world({ venue: 'pump-curve', curve: { realToken: realFor(8_999n), mayhem: 1 } }));
    assert.deepEqual(Object.keys(checkNamed(pass.v, 'venue')?.numbers ?? {}).sort(), ['progressBps', 'sets', 'venue'], show(pass.v.checks));
    const done = await vetWorld(world({ venue: 'pump-curve', curve: { complete: 1, supply: 0n, mayhem: 1 } }));
    stoppedAtVenue(done.v, 'reject', 'curve-complete', {});
  });

  it('the progress uses the curve\'s own supply, not the mint\'s (P: the mint supply)', async () => {
    // the curve says 2e15 total, the mint 1e15: progress from the curve's field
    const w = world({ venue: 'pump-curve', curve: { supply: 2_000_000_000_000_000n, realToken: 1_000_000_000_000_000n } });
    const { v } = await vetWorld(w);
    assert.equal(checkNamed(v, 'venue')?.numbers['progressBps'], 5_000, show(v.checks));
  });

  it('a decode that fails after poolReadOf accepted the bytes: \'venue\' error internal {why: decode} (R4, adaptive)', async () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const w = world({ venue });
      const real = w.chain.get(w.pool);
      assert.ok(real !== null && real !== undefined);
      let reads = 0;
      const shifty = {
        lamports: real.lamports,
        owner: real.owner,
        executable: real.executable,
        rentEpoch: real.rentEpoch,
        space: real.space,
        get data(): Uint8Array {
          reads += 1;
          return venue === 'pumpswap' ? (reads <= 2 ? real.data : new Uint8Array(real.data.length)) : reads <= 1 ? real.data : new Uint8Array(real.data.length);
        },
      } as Account;
      w.chain.set(w.pool, shifty);
      const { v } = await vetWorld(w);
      const firstUse = venue === 'pumpswap' ? 2 : 1; // PumpSwap: learnPoolKeys, then poolReadOf
      const c = checkNamed(v, 'venue');
      if (reads > firstUse) {
        assert.deepEqual([c?.result, c?.code, c?.numbers], ['error', 'internal', { why: 'decode' }], `${venue}: ${show(v.checks)}`);
        assert.equal(v.verdict, 'reject');
      } else {
        assert.equal(c?.result, 'pass', `${venue}: the bytes were read once: ${show(v.checks)}`);
      }
    }
  });
});

/** A world with one of its accounts (by role) replaced. */
function withAccount(w: World, role: 'pool', a: Account | null): World {
  if (role === 'pool') {
    w.chain.set(w.pool, a);
  }
  return w;
}

describe('vetOnce: the read answers are those of the request (sanity of the fixtures)', () => {
  it('every default world passes all 13 checks with the stub probe and the kept-rent seam at 0 (R1)', async () => {
    for (const [venue, program] of COMBOS) {
      const w = world({ venue, program });
      const { v } = await vetWorld(w);
      assert.deepEqual(
        v.checks.map((c) => [c.name, c.result]),
        vetFile.VET_CHECKS.map((n) => [n, 'pass']),
        `${venue} ${program}: ${show(v.checks)}`,
      );
      assert.deepEqual([v.verdict, v.reason, v.busy], ['pass', null, null]);
    }
  });

  it('the batch answer is ChainResult-shaped (a type check of the fixture)', () => {
    const r: ChainResult<readonly (Account | null)[]> = okAccounts([], 1n);
    assert.equal(r.ok, true);
  });
});
