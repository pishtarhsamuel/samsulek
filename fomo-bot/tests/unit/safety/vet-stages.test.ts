// Step 3e-3 (PHASE3_DESIGN s.18.4 to s.18.8; C31, C39, C88, P54, P59): the vet's stages and their stop rules, the
// checks of stage D (all run), age, liquidity, the creator and its tag, the cost rule, the holder reads, the probe
// step and NOT_BUILT, passed() and `reason`, throws inside the vet and the final address scan, and the verdict's
// fields. Written from the design text before src/safety/vet.ts exists (D14). Every key is synthetic.
//
// Readings (R1 to R9 are vet-reads.test.ts's, named where used); this file adds:
// - R10 a negative age is checked before 'young' (else it could never be reached): 'age' error internal.
// - R11 a throwing tagger is 'creator' error internal and ends the vet: no 'sell-probe' result, creatorKey null.
// - R12 a cost-rule reject is result 'reject', code 'cost-rule', and only numbers.why is pinned.
// - R13 every verdict of vetOnce has expiresAt = checkedAt + its TTL (pass 60,000; an error or 'internal' 30,000;
//   any other reject 300,000), as safety/cache.ts's ttlOf gives (cache.test.ts pins ttlOf itself).
// - R14 passed() is false for any list that is not exactly the 13 names once each, all passes (a 14th entry of any
//   kind, a non-array, a throwing entry included); the order of the 13 is not pinned.
// - R15 a creatorKey is not pinned on a cost-rule reject (the tag may be taken before or after the cost rule).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TUNABLE_BOUNDS } from '../../../src/config/caps.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { lamports } from '../../../src/core/units.ts';
import { exactQuote } from '../../../src/execution/paper-model.ts';
import { poolCost } from '../../../src/safety/cost.ts';
import { checkResult, type CheckResult } from '../../../src/safety/policy.ts';
import { NOT_BUILT, VET_CHECKS, passed, vetOnce, type ProbeContext, type VetVerdict } from '../../../src/safety/vet.ts';
import { concat, createV2Tlv, tlvEntry, transferFeeConfig, authorityKey } from './mint-fixtures.ts';
import type { Holding } from './holder-fixtures.ts';
import {
  FIRST_SEEN,
  MONO_NOW,
  NAMES,
  PASS_SUMMARY,
  RENT_165,
  RENT_170,
  SOL,
  WALL_NOW,
  checkNamed,
  deepFrozen,
  holderAccountOf,
  holderOwnerOf,
  holdersOfWorld,
  namesOf,
  passChecks,
  readOf,
  rules,
  show,
  stringsIn,
  stubProbe,
  tagOf,
  testTagger,
  tunablesWith,
  vetDeps,
  world,
  type DepsOpts,
  type Program,
  type VetVenue,
  type World,
  type WorldSpec,
} from './vet-fixtures.ts';
import { FAILURE_KINDS, holderFailure } from './holder-fixtures.ts';

const COMBOS: readonly (readonly [VetVenue, Program])[] = [
  ['pump-curve', 'spl'],
  ['pump-curve', 'token-2022'],
  ['pumpswap', 'spl'],
  ['pumpswap', 'token-2022'],
];
const D_NAMES = ['token-program', 'extensions', 'authorities', 'metadata', 'mayhem', 'age', 'liquidity'];
const NONE_SUMMARY = { method: 'none', instruction: null, outcome: 'inconclusive', attempts: 0, lossBps: null, simSlot: null };

async function vetWorld(w: World, o: DepsOpts = {}, snap = rules()): Promise<{ v: VetVerdict; d: ReturnType<typeof vetDeps> }> {
  const d = vetDeps(w, o);
  const v = await vetOnce(d.deps, w.request, snap);
  return { v, d };
}

const ttl = (v: VetVerdict): number => v.expiresAt - v.checkedAt;
const holderCalls = (d: ReturnType<typeof vetDeps>): number => d.rec.calls.filter((c) => c.method === 'programAccounts').length;

/** R8: the summary of a vet that ended before stage G. */
function noProbe(v: VetVerdict): void {
  assert.equal(v.probe.method, 'none');
  assert.equal(v.probe.attempts, 0);
  assert.notEqual(v.probe.outcome, 'pass');
  assert.deepEqual([v.probe.lossBps, v.probe.simSlot], [null, null]);
}

/** A world whose holders are: the venue the rest, the creator `creator`, then `others` (one owner each). */
function withHoldings(spec: WorldSpec, creator: bigint, others: readonly bigint[]): World {
  const w0 = world(spec);
  const rest = w0.supply - creator - others.reduce((a, b) => a + b, 0n);
  const out: Holding[] = [{ owner: w0.pool, amount: rest, pubkey: holderAccountOf(900) }];
  if (w0.creator !== null && creator > 0n) {
    out.push({ owner: w0.creator, amount: creator, pubkey: holderAccountOf(901) });
  }
  others.forEach((a, j) => out.push({ owner: holderOwnerOf(1_000 + j), amount: a, pubkey: holderAccountOf(1_000 + j) }));
  return world({ ...spec, holdings: out });
}

describe('VET_CHECKS and passed() (C88)', () => {
  it('VET_CHECKS is the 13 names in run order, frozen (P: holders before cost-rule, a name missing)', () => {
    assert.deepEqual([...VET_CHECKS], NAMES);
    assert.ok(Object.isFrozen(VET_CHECKS));
  });

  it('all 13 once, each a pass with code null: true', () => {
    assert.equal(passed(passChecks()), true);
  });

  it('each name missing in turn: false (P: a missing name, as an extension-* reject has no authorities)', () => {
    for (const n of NAMES) {
      assert.equal(passed(passChecks().filter((c) => c.name !== n)), false, n);
    }
  });

  it('a duplicate in place of any name, or beside the 13: false (P: a duplicate counted)', () => {
    const all = passChecks();
    for (let i = 0; i < all.length; i += 1) {
      const dup = all.map((c, j) => (j === i ? (all[(i + 1) % all.length] as CheckResult) : c));
      assert.equal(passed(dup), false, `${i}`);
    }
    assert.equal(passed([...all, all[0] as CheckResult]), false);
  });

  it('a reject, an error, or a pass carrying a code: false (P: result only, code only)', () => {
    for (const n of NAMES) {
      const swap = (c: CheckResult): CheckResult[] => passChecks().map((x) => (x.name === n ? c : x));
      assert.equal(passed(swap(checkResult(n, 'reject', 'internal', {}))), false);
      assert.equal(passed(swap(checkResult(n, 'error', 'read-failed', {}))), false);
      assert.equal(passed(swap({ name: n, result: 'pass', code: 'internal', numbers: {} })), false);
    }
  });

  it('SPL\'s null (an entry that is null), an unknown name, a 14th entry, hostile input: false, never a throw (R14)', () => {
    const all = passChecks();
    const withNull = all.map((c) => (c.name === 'metadata' ? null : c)) as unknown as CheckResult[];
    assert.equal(passed(withNull), false);
    assert.equal(passed([...all.slice(0, 12), { name: 'probe', result: 'pass', code: null, numbers: {} } as unknown as CheckResult]), false);
    assert.equal(passed([...all, { name: 'extra', result: 'pass', code: null, numbers: {} } as unknown as CheckResult]), false);
    const getterThrows = Object.defineProperty({}, 'name', {
      get: () => {
        throw new Error('x');
      },
    });
    for (const bad of [null, undefined, 'deploy', 13, {}, [getterThrows], new Proxy([], { get: () => { throw new Error('p'); } })]) {
      assert.equal(passed(bad as unknown as CheckResult[]), false, show(bad));
    }
  });
});

describe('NOT_BUILT (s.18.4 stage G, P57)', () => {
  it('answers \'sell-probe\' reject probe-inconclusive {why: not-built} and the none summary, frozen, with no read', async () => {
    const out = await NOT_BUILT.run({} as ProbeContext);
    assert.deepEqual(out.check, { name: 'sell-probe', result: 'reject', code: 'probe-inconclusive', numbers: { why: 'not-built' } });
    assert.deepEqual(out.summary, NONE_SUMMARY);
    assert.ok(deepFrozen(out.check) && deepFrozen(out.summary));
  });

  it('through vetOnce: 12 passes, then probe-inconclusive; reason probe-inconclusive, the none summary, TTL 300,000', async () => {
    for (const [venue, program] of COMBOS) {
      const w = world({ venue, program });
      const { v, d } = await vetWorld(w, { probe: NOT_BUILT });
      assert.deepEqual(namesOf(v.checks), NAMES);
      assert.deepEqual(
        v.checks.slice(0, 12).map((c) => c.result),
        Array.from({ length: 12 }, () => 'pass'),
      );
      assert.deepEqual(v.checks[12], { name: 'sell-probe', result: 'reject', code: 'probe-inconclusive', numbers: { why: 'not-built' } });
      assert.deepEqual([v.verdict, v.reason, v.busy], ['reject', 'probe-inconclusive', null]);
      assert.deepEqual(v.probe, NONE_SUMMARY);
      assert.equal(ttl(v), 300_000);
      assert.equal(holderCalls(d), program === 'spl' ? 1 : 2);
    }
  });
});

describe('stage D: every check runs, then the stop (s.18.4, C78)', () => {
  it('a mint authority, an unseen token and a thin pool: all seven D results, reason the first (mint-authority), no cost rule, no gPA (P: stops at the first)', async () => {
    const w = world({ venue: 'pumpswap', program: 'spl', mint: { mintAuthority: authorityKey(7) } });
    const snap = rules(tunablesWith({ safety: { minLiquidityLamports: 100n * SOL } }));
    const { v, d } = await vetWorld(w, { firstSeen: () => null }, snap);
    assert.deepEqual(namesOf(v.checks), ['deploy', 'venue', ...D_NAMES]);
    assert.deepEqual(
      v.checks.map((c) => [c.name, c.code]).filter(([, code]) => code !== null),
      [
        ['authorities', 'mint-authority'],
        ['age', 'too-young'],
        ['liquidity', 'liquidity-low'],
      ],
    );
    assert.equal(v.reason, 'mint-authority');
    assert.equal(holderCalls(d), 0);
    assert.deepEqual([v.poolMinTrade, v.holders, v.creatorKey], [null, null, null]);
    noProbe(v);
    assert.equal(ttl(v), 300_000);
  });

  it('an extension-rejected mint (TransferFeeConfig): no authorities result, metadata and mayhem still run (P: metadata skipped)', async () => {
    const w0 = world({ program: 'token-2022' });
    const tlv = concat(tlvEntry(1, transferFeeConfig()), createV2Tlv({ pointer: { address: w0.mint }, metadata: { mint: w0.mint } }));
    const w = world({ program: 'token-2022', mint: { tlv } });
    const { v, d } = await vetWorld(w);
    assert.deepEqual(namesOf(v.checks), ['deploy', 'venue', 'token-program', 'extensions', 'metadata', 'mayhem', 'age', 'liquidity']);
    assert.deepEqual([checkNamed(v, 'extensions')?.code, checkNamed(v, 'extensions')?.numbers['type']], ['extension-rejected', 1]);
    assert.equal(v.reason, 'extension-rejected');
    assert.equal(v.tokenAccountBytes, null, 'no size for a rejected mint (C39)');
    assert.deepEqual(v.extensionTypes, [1, 18, 19]);
    assert.equal(holderCalls(d), 0);
  });

  it('a null mint account: token-program reject mint-malformed {bytes: 0, why: missing}; no metadata or mayhem; age and liquidity run (C4)', async () => {
    const w = world({ venue: 'pump-curve', mintAccount: null });
    const { v } = await vetWorld(w);
    assert.deepEqual(namesOf(v.checks), ['deploy', 'venue', 'token-program', 'age', 'liquidity']);
    assert.deepEqual(checkNamed(v, 'token-program'), { name: 'token-program', result: 'reject', code: 'mint-malformed', numbers: { bytes: 0, why: 'missing' } });
    assert.deepEqual([v.tokenProgram, v.tokenAccountBytes, v.extensionTypes], [null, null, []]);
  });

  it('a mint whose TLV does not parse: token-program pass, extensions tlv-malformed, then age and liquidity only', async () => {
    const w = world({ program: 'token-2022', mint: { tlv: Uint8Array.of(18, 0, 200, 0, 1, 2) } });
    const { v } = await vetWorld(w);
    assert.deepEqual(namesOf(v.checks), ['deploy', 'venue', 'token-program', 'extensions', 'age', 'liquidity']);
    assert.equal(checkNamed(v, 'extensions')?.code, 'tlv-malformed');
  });

  it('metadata: SPL with nothing at the PDA, SPL mutable, Token-2022 with any account at the PDA (s.18.5)', async () => {
    const cases: [WorldSpec, string, Record<string, unknown>][] = [
      [{ program: 'spl', metaplex: 'absent' }, 'metadata-unreadable', { why: 'absent', source: 'metaplex' }],
      [{ program: 'spl', metaplex: { isMutable: 1 } }, 'metadata-mutable', { source: 'metaplex', mutable: 1 }],
      [{ program: 'token-2022', metaplex: {} }, 'metadata-unreadable', { why: 'second-metadata', source: 'token-2022' }],
    ];
    for (const [spec, code, numbers] of cases) {
      const { v, d } = await vetWorld(world(spec));
      assert.deepEqual([checkNamed(v, 'metadata')?.result, checkNamed(v, 'metadata')?.code, checkNamed(v, 'metadata')?.numbers], ['reject', code, numbers], show(v.checks));
      assert.deepEqual(namesOf(v.checks), ['deploy', 'venue', ...D_NAMES]);
      assert.equal(holderCalls(d), 0);
    }
  });

  it('mayhem from the decoded venue: a mayhem curve and a mayhem pool reject \'mayhem\' {flag: 1} (P: the flag not passed, the other venue\'s)', async () => {
    for (const spec of [{ venue: 'pump-curve', curve: { mayhem: 1 } }, { venue: 'pumpswap', pool: { mayhem: 1 } }] as const) {
      const { v } = await vetWorld(world(spec));
      const c = checkNamed(v, 'mayhem');
      assert.deepEqual([c?.result, c?.code, c?.numbers['flag']], ['reject', 'mayhem', 1], show(v.checks));
    }
  });
});

describe('age (s.18.6, P44)', () => {
  const ageOf = async (firstSeen: number | null, snap = rules()): Promise<{ v: VetVerdict; d: ReturnType<typeof vetDeps> }> => vetWorld(world(), { firstSeen: () => firstSeen }, snap);

  it('unseen: too-young {why: unseen, limitMs: 180,000}', async () => {
    const { v } = await ageOf(null);
    assert.deepEqual(checkNamed(v, 'age'), { name: 'age', result: 'reject', code: 'too-young', numbers: { why: 'unseen', limitMs: 180_000 } });
  });

  it('at the limit passes {ageMs, limitMs}; one ms under is too-young {why: young} (P: <= for <, the wall clock for the monotonic)', async () => {
    const at = await ageOf(MONO_NOW - 180_000);
    assert.deepEqual(checkNamed(at.v, 'age'), { name: 'age', result: 'pass', code: null, numbers: { ageMs: 180_000, limitMs: 180_000 } });
    const under = await ageOf(MONO_NOW - 179_999);
    assert.deepEqual(checkNamed(under.v, 'age'), { name: 'age', result: 'reject', code: 'too-young', numbers: { why: 'young', ageMs: 179_999, limitMs: 180_000 } });
  });

  it('the limit is max(the tunable, HARD 180,000): 600,000 is 600,000; 60,000 is 180,000 (P: the tunable below HARD used)', async () => {
    const long = await ageOf(MONO_NOW - 599_999, rules(tunablesWith({ risk: { tokenAgeMs: 600_000 } })));
    assert.deepEqual(checkNamed(long.v, 'age')?.numbers, { why: 'young', ageMs: 599_999, limitMs: 600_000 });
    const short = await ageOf(MONO_NOW - 100_000, rules(tunablesWith({ risk: { tokenAgeMs: 60_000 } })));
    assert.deepEqual(checkNamed(short.v, 'age')?.numbers, { why: 'young', ageMs: 100_000, limitMs: 180_000 });
  });

  it('a first-seen after the monotonic now: \'age\' error internal (R10)', async () => {
    const { v } = await ageOf(MONO_NOW + 1);
    assert.deepEqual([checkNamed(v, 'age')?.result, checkNamed(v, 'age')?.code], ['error', 'internal']);
    assert.equal(ttl(v), 30_000);
  });

  it('firstSeen is asked for the request\'s mint only, once per vet (C87)', async () => {
    const w = world({ venue: 'pumpswap' });
    const { d } = await vetWorld(w);
    assert.deepEqual(d.seen.firstSeen, [w.mint]);
  });

  it('a firstSeen that throws, or a clock that is not a number: \'age\' error internal, never a throw', async () => {
    const thrown = await vetWorld(world(), {
      firstSeen: () => {
        throw new Error('stream gone');
      },
    });
    assert.deepEqual([checkNamed(thrown.v, 'age')?.result, checkNamed(thrown.v, 'age')?.code], ['error', 'internal']);
    const nan = await vetWorld(world(), { mono: { nowMs: () => Number.NaN } });
    assert.deepEqual([checkNamed(nan.v, 'age')?.result, checkNamed(nan.v, 'age')?.code], ['error', 'internal']);
    assert.equal(nan.v.verdict, 'reject');
  });
});

describe('liquidity (s.18.6, C71)', () => {
  it('on the pool\'s quoteReserve (84.8 SOL payable), not its effective quote (88 SOL): at the limit passes, one over rejects (P: effectiveQuote)', async () => {
    const w = world({ venue: 'pumpswap' });
    const r = readOf(w);
    assert.equal(r.quoteReserve, 84_800_000_000n);
    assert.equal(r.effectiveQuote, 88_000_000_000n);
    const at = await vetWorld(w, {}, rules(tunablesWith({ safety: { minLiquidityLamports: r.quoteReserve } })));
    assert.deepEqual(checkNamed(at.v, 'liquidity'), { name: 'liquidity', result: 'pass', code: null, numbers: { reserve: '84800000000', limit: '84800000000' } });
    const over = await vetWorld(w, {}, rules(tunablesWith({ safety: { minLiquidityLamports: r.quoteReserve + 1n } })));
    assert.deepEqual(checkNamed(over.v, 'liquidity'), { name: 'liquidity', result: 'reject', code: 'liquidity-low', numbers: { reserve: '84800000000', limit: '84800000001' } });
  });

  it('on a curve\'s real SOL: 5 SOL passes at the default 5 SOL, 1 lamport less rejects', async () => {
    const at = await vetWorld(world({ venue: 'pump-curve', curve: { realQuote: 5n * SOL } }));
    assert.equal(checkNamed(at.v, 'liquidity')?.result, 'pass');
    const under = await vetWorld(world({ venue: 'pump-curve', curve: { realQuote: 5n * SOL - 1n } }));
    assert.deepEqual(checkNamed(under.v, 'liquidity')?.numbers, { reserve: '4999999999', limit: '5000000000' });
  });

  it('the limit is never under the HARD lower bound of 1 SOL (P: a tunable below it used)', async () => {
    assert.equal(TUNABLE_BOUNDS.safety.minLiquidityLamports[0], SOL);
    const { v } = await vetWorld(world({ venue: 'pump-curve', curve: { realQuote: 900_000_000n } }), {}, rules(tunablesWith({ safety: { minLiquidityLamports: 500_000_000n } })));
    assert.deepEqual(checkNamed(v, 'liquidity')?.numbers, { reserve: '900000000', limit: '1000000000' });
  });

  it('liquidityLamports on the verdict is the read\'s quoteReserve', async () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const w = world({ venue });
      const { v } = await vetWorld(w);
      assert.equal(v.liquidityLamports, readOf(w).quoteReserve);
    }
  });
});

describe('stage E: the creator and the cost rule (s.18.4, s.18.6, s.18.7; C31, C93)', () => {
  it('a null creator (the zero key) on either venue: \'creator\' reject creator-unreadable {}, before any holder read; no tag, no probe (C31, P)', async () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const w = world({ venue, creator: null });
      const tagger = testTagger();
      const probe = stubProbe();
      const { v, d } = await vetWorld(w, { tagger, probe });
      assert.deepEqual(namesOf(v.checks), ['deploy', 'venue', ...D_NAMES, 'creator']);
      assert.deepEqual(checkNamed(v, 'creator'), { name: 'creator', result: 'reject', code: 'creator-unreadable', numbers: {} });
      assert.equal(holderCalls(d), 0);
      assert.deepEqual([tagger.calls.length, probe.contexts.length, v.creatorKey, v.holders], [0, 0, null, null]);
      assert.equal(v.reason, 'creator-unreadable');
      noProbe(v);
    }
  });

  it('creatorKey is the tagger\'s tag of the creator\'s 32 bytes in the domain creator, asked once (P: the mint, the address text)', async () => {
    for (const [venue, program] of COMBOS) {
      const w = world({ venue, program });
      const tagger = testTagger();
      const { v } = await vetWorld(w, { tagger });
      assert.equal(tagger.calls.length, 1);
      assert.equal(tagger.calls[0]?.domain, 'creator');
      assert.deepEqual(tagger.calls[0]?.bytes, w.creatorBytes);
      assert.equal(v.creatorKey, tagOf('creator', w.creatorBytes ?? new Uint8Array(32)));
    }
  });

  it('a throwing tagger: \'creator\' error internal, the vet ends, creatorKey null, no probe (R11)', async () => {
    const w = world();
    const probe = stubProbe();
    const { v } = await vetWorld(w, {
      probe,
      tagger: {
        tag: () => {
          throw new Error(`tagger ${w.creator ?? ''}`);
        },
      },
    });
    const c = checkNamed(v, 'creator');
    assert.deepEqual([c?.result, c?.code], ['error', 'internal'], show(v.checks));
    assert.deepEqual([v.verdict, v.creatorKey, probe.contexts.length], ['reject', null, 0]);
    assert.equal(checkNamed(v, 'sell-probe'), undefined);
    assertNoAddress(v, [w.mint, w.pool], 'vet-verdict');
  });

  it('kept rent unknown (the production value): \'cost-rule\' reject cost-rule {why: kept-rent-unknown}, no gPA, no probe (C93; P: read as 0, gPA before the cost rule)', async () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const w = world({ venue });
      const probe = stubProbe();
      const { v, d } = await vetWorld(w, { keptRent: () => null, probe });
      const c = checkNamed(v, 'cost-rule');
      assert.deepEqual([c?.result, c?.code, c?.numbers['why']], ['reject', 'cost-rule', 'kept-rent-unknown'], show(v.checks));
      assert.deepEqual(namesOf(v.checks), ['deploy', 'venue', ...D_NAMES, 'cost-rule']);
      assert.deepEqual([holderCalls(d), probe.contexts.length, v.poolMinTrade], [0, 0, null]);
      assert.deepEqual(d.seen.keptRent, [venue], 'the kept rent of the request\'s venue (R1)');
      assert.equal(v.reason, 'cost-rule');
      assert.equal(ttl(v), 300_000);
    }
  });

  it('the cost rule uses the tunables in force: costRuleBps 200 or pFailBps 9,000 pass no size (P: HARD values used, the tunable ignored)', async () => {
    for (const patch of [{ risk: { costRuleBps: 200 } }, { paper: { pFailBps: 9_000 } }] as const) {
      const { v, d } = await vetWorld(world({ venue: 'pumpswap' }), {}, rules(tunablesWith(patch)));
      const c = checkNamed(v, 'cost-rule');
      assert.deepEqual([c?.result, c?.code, c?.numbers['why']], ['reject', 'cost-rule', 'none-passes'], show(v.checks));
      assert.equal(holderCalls(d), 0);
    }
  });

  it('a pricer that throws: no-quote, a reject (the injected pricer is the one used, P50)', async () => {
    const w = world({ venue: 'pumpswap' });
    const d = vetDeps(w);
    const pricer = {
      exactQuote: () => {
        throw new Error('pricer');
      },
    };
    const v = await vetOnce({ ...d.deps, pricer }, w.request, rules());
    assert.deepEqual([checkNamed(v, 'cost-rule')?.code, checkNamed(v, 'cost-rule')?.numbers['why']], ['cost-rule', 'no-quote'], show(v.checks));
  });

  it('poolMinTrade and estCostBps are poolCost\'s at the rent of the mint\'s account size (170 or 165: C39; P: 165 for Token-2022)', async () => {
    for (const [venue, program] of COMBOS) {
      const w = world({ venue, program });
      const { v, d } = await vetWorld(w);
      const rent = program === 'spl' ? RENT_165 : RENT_170;
      assert.deepEqual(d.seen.rent, [program === 'spl' ? 165 : 170]);
      const pc = poolCost(readOf(w), { pFailBps: 2_000, costRuleBps: 500, tokenAccountRent: rent, pricer: { exactQuote }, keptRentLamports: lamports(0n) });
      assert.ok(pc.poolMinTrade !== null);
      assert.deepEqual([v.poolMinTrade, v.estCostBps.atMin, v.estCostBps.atMax], [pc.poolMinTrade, pc.atMin, pc.atMax]);
      assert.equal(v.tokenAccountBytes, program === 'spl' ? 165 : 170);
      assert.equal(checkNamed(v, 'cost-rule')?.result, 'pass');
    }
  });

  it('rent unknown: \'cost-rule\' error read-failed {why: rent}; a rent source that throws: internal; no gPA', async () => {
    const unknown = await vetWorld(world(), { rent: () => null });
    assert.deepEqual(checkNamed(unknown.v, 'cost-rule'), { name: 'cost-rule', result: 'error', code: 'read-failed', numbers: { why: 'rent' } });
    assert.equal(ttl(unknown.v), 30_000);
    assert.equal(holderCalls(unknown.d), 0);
    const thrown = await vetWorld(world(), {
      rent: () => {
        throw new Error('rent cache');
      },
    });
    assert.deepEqual([checkNamed(thrown.v, 'cost-rule')?.result, checkNamed(thrown.v, 'cost-rule')?.code], ['error', 'internal']);
    assert.equal(holderCalls(thrown.d), 0);
  });
});

describe('stage F: the holder reads and checks (s.18.4, s.17.4, C79)', () => {
  it('Token-2022: a failed first query stops before the second; its error on \'holders\' {query: 1}; no probe (P: both sent, the failure ignored)', async () => {
    for (const kind of FAILURE_KINDS) {
      const w = world({ program: 'token-2022' });
      const probe = stubProbe();
      const d = vetDeps(w, { probe });
      d.rec.script['holders-1'] = () => holderFailure(kind);
      const v = await vetOnce(d.deps, w.request, rules());
      assert.deepEqual(
        d.rec.calls.filter((c) => c.method === 'programAccounts').map((c) => c.kind),
        ['holders-1'],
      );
      const c = checkNamed(v, 'holders');
      // holdersOf's mapping (s.17.4): too-large is holders-too-many, a reject; stale stale-read; the rest read-failed
      const want = kind === 'too-large' ? ['reject', 'holders-too-many'] : ['error', kind === 'stale' ? 'stale-read' : 'read-failed'];
      assert.deepEqual([c?.result, c?.code, c?.numbers], [...want, { query: 1 }], kind);
      assert.equal(probe.contexts.length, 0);
      assert.equal(ttl(v), kind === 'too-large' ? 300_000 : 30_000);
    }
  });

  it('a failed second query: \'holders\' error {query: 2}', async () => {
    const w = world({ program: 'token-2022' });
    const d = vetDeps(w);
    d.rec.script['holders-2'] = () => holderFailure('timeout');
    const v = await vetOnce(d.deps, w.request, rules());
    assert.deepEqual(checkNamed(v, 'holders'), { name: 'holders', result: 'error', code: 'read-failed', numbers: { query: 2 } });
  });

  it('a holder read that throws: a \'holders\' error, no further read, never a throw (R6)', async () => {
    const w = world({ program: 'token-2022' });
    const d = vetDeps(w);
    d.rec.script['holders-1'] = () => Promise.reject(new Error(`gpa ${w.holderAddresses[0] ?? ''}`));
    const v = await vetOnce(d.deps, w.request, rules());
    const c = checkNamed(v, 'holders');
    assert.equal(c?.result, 'error');
    assert.ok(c?.code === 'read-failed' || c?.code === 'internal', show(c));
    assert.equal(holderCalls(d), 1);
    assertNoAddress(v, [w.mint, w.pool], 'vet-verdict');
  });

  // R669: `query: n` counts from 1, as in every other `holders` error
  it('an answer nobody could date stops the holder reads: stale-read {why: unjudged, query: n}, no next query, no creator, no probe (P284; P: a truthy judged taken, one of the two queries not looked at)', async () => {
    for (const [program, kind, n] of [['spl', 'holders-1', 1], ['token-2022', 'holders-1', 1], ['token-2022', 'holders-2', 2]] as const) {
      for (const judged of [false, 1, 'true', undefined, null]) {
        const w = world({ program });
        const probe = stubProbe();
        const d = vetDeps(w, { probe });
        d.rec.script[kind] = () => ({ ...(kind === 'holders-1' ? w.holderAnswers[1] : w.holderAnswers[2]), judged });
        const v = await vetOnce(d.deps, w.request, rules());
        assert.deepEqual(checkNamed(v, 'holders'), { name: 'holders', result: 'error', code: 'stale-read', numbers: { why: 'unjudged', query: n } }, `${program} ${kind} ${String(judged)}`);
        assert.deepEqual([holderCalls(d), checkNamed(v, 'creator'), probe.contexts.length, v.holders, ttl(v)], [n, undefined, 0, null, 30_000]);
      }
    }
  });

  // (main session, after the planted-bug run: R6 left the numbers open; as built, a thrown holder read is read-failed
  // {why: throw, query: n} like s.18.2's rule 1, with the query that threw)
  it('as built: a throw is read-failed {why: throw, query: n}, n the query that threw (P: always query 1)', async () => {
    for (const kind of ['holders-1', 'holders-2'] as const) {
      const w = world({ program: 'token-2022' });
      const d = vetDeps(w);
      d.rec.script[kind] = () => {
        throw new Error('gpa');
      };
      const v = await vetOnce(d.deps, w.request, rules());
      const c = checkNamed(v, 'holders');
      assert.deepEqual([c?.result, c?.code, c?.numbers], ['error', 'read-failed', { why: 'throw', query: kind === 'holders-1' ? 1 : 2 }], show(c));
      assert.equal(holderCalls(d), kind === 'holders-1' ? 1 : 2);
      assert.equal(checkNamed(v, 'creator'), undefined);
    }
  });

  it('the venue\'s own account is left out (excludeOwner = the request\'s pool): its 70% passes (P: the mint or the creator excluded)', async () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const w = world({ venue });
      const { v } = await vetWorld(w);
      assert.equal(checkNamed(v, 'holders')?.result, 'pass');
      assert.deepEqual(v.holders, holdersOfWorld(w).ok ? (holdersOfWorld(w) as { stats: unknown }).stats : null);
      assert.equal(v.holders?.excludedBps, 7_000);
    }
  });

  it('top10 at 35%: \'holders\' reject top10-high and no \'creator\' result; a creator at 6%: holders pass, creator reject creator-high', async () => {
    const big = withHoldings({ venue: 'pumpswap', program: 'spl' }, 2_000_000_000_000n, [350_000_000_000_000n, ...Array.from({ length: 19 }, () => 2_000_000_000_000n)]);
    const a = await vetWorld(big);
    assert.deepEqual(namesOf(a.v.checks), ['deploy', 'venue', ...D_NAMES, 'cost-rule', 'holders']);
    assert.equal(checkNamed(a.v, 'holders')?.code, 'top10-high');
    assert.ok(a.v.holders !== null, 'the stats are kept on a share reject');
    const creator = withHoldings({ venue: 'pump-curve', program: 'spl' }, 60_000_000_000_000n, Array.from({ length: 20 }, () => 12_000_000_000_000n));
    const b = await vetWorld(creator);
    assert.deepEqual(namesOf(b.v.checks), ['deploy', 'venue', ...D_NAMES, 'cost-rule', 'holders', 'creator']);
    assert.deepEqual([checkNamed(b.v, 'holders')?.result, checkNamed(b.v, 'creator')?.code, checkNamed(b.v, 'creator')?.numbers], ['pass', 'creator-high', { creatorBps: 600, limit: 500 }]);
    assert.equal(b.v.reason, 'creator-high');
  });

  it('the holder limits are the tunables in force: maxCreatorShareBps 10 rejects the default 0.2% creator (P: defaults hard-coded)', async () => {
    const { v } = await vetWorld(world(), {}, rules(tunablesWith({ safety: { maxCreatorShareBps: 10 } })));
    assert.deepEqual(checkNamed(v, 'creator')?.numbers, { creatorBps: 20, limit: 10 });
  });

  it('holders that do not add up to the supply: holders-sum-mismatch', async () => {
    const w0 = world({ program: 'spl' });
    const short: Holding[] = [{ owner: w0.pool, amount: w0.supply - 1n, pubkey: holderAccountOf(900) }];
    const { v } = await vetWorld(world({ program: 'spl', holdings: short }));
    assert.equal(checkNamed(v, 'holders')?.code, 'holders-sum-mismatch');
  });
});

describe('stage G: the probe step (s.18.4, P57)', () => {
  it('the probe gets {request, read, holders, creator} once, after the holders pass: the batch\'s read, holdersOf\'s list, the decoded creator', async () => {
    for (const [venue, program] of COMBOS) {
      const w = world({ venue, program });
      const probe = stubProbe();
      const { v } = await vetWorld(w, { probe });
      assert.equal(probe.contexts.length, 1);
      const c = probe.contexts[0];
      assert.deepEqual(c?.request, w.request);
      assert.deepEqual(c?.read, readOf(w));
      const h = holdersOfWorld(w);
      assert.ok(h.ok);
      assert.deepEqual(c?.holders, h.holders);
      assert.equal(c?.creator, w.creator);
      assert.deepEqual([v.verdict, v.reason, v.probe], ['pass', null, PASS_SUMMARY]);
      assert.equal(ttl(v), 60_000);
    }
  });

  it('a probe reject is kept with its summary: probe-honeypot, TTL 300,000 (P: the summary dropped)', async () => {
    const summary = { ...PASS_SUMMARY, outcome: 'honeypot', lossBps: null };
    const probe = stubProbe(() => ({ check: checkResult('sell-probe', 'reject', 'probe-honeypot', { attempts: 1 }), summary }));
    const { v } = await vetWorld(world(), { probe });
    assert.deepEqual([v.verdict, v.reason, v.probe], ['reject', 'probe-honeypot', summary]);
    assert.equal(ttl(v), 300_000);
  });

  it('a probe that throws, rejects or answers a malformed result: \'sell-probe\' error internal (R7; P: taken as given)', async () => {
    const w = world();
    const bad: (() => unknown)[] = [
      () => {
        throw new Error(`probe ${w.holderAddresses[0] ?? ''}`);
      },
      () => Promise.reject(new Error('sim down')),
      () => null,
      () => ({ check: checkResult('holders', 'pass', null, {}), summary: PASS_SUMMARY }),
      () => ({ check: checkResult('sell-probe', 'pass', null, {}) }),
      () => ({ check: checkResult('sell-probe', 'pass', null, {}), summary: { ...PASS_SUMMARY, method: 'magic' } }),
      () => ({ check: checkResult('sell-probe', 'pass', null, {}), summary: { ...PASS_SUMMARY, attempts: 4 } }),
      () => ({ check: { name: 'sell-probe', result: 'pass', code: null, numbers: { holder: w.holderAddresses[0] } }, summary: PASS_SUMMARY }),
      () => ({ check: { name: 'sell-probe', result: 'maybe', code: null, numbers: {} }, summary: PASS_SUMMARY }),
    ];
    for (const answer of bad) {
      const probe = stubProbe(answer);
      const { v } = await vetWorld(w, { probe });
      const c = checkNamed(v, 'sell-probe');
      assert.deepEqual([c?.result, c?.code], ['error', 'internal'], show(v.checks));
      // (main session, after the planted-bug run) s.18.4 stage G names the numbers: {why: 'probe'}, whatever went wrong
      assert.deepEqual(c?.numbers, { why: 'probe' }, show(c));
      assert.deepEqual([v.verdict, v.reason], ['reject', 'internal']);
      assertNoAddress(v, [w.mint, w.pool], 'vet-verdict');
      assert.ok(!stringsIn(v).some((s) => w.holderAddresses.some((a) => s.includes(a))));
    }
  });

  // (main session, after the planted-bug run: a summary taken as given kept a probe's own object)
  it('a probe summary is kept as a frozen copy of its six fields: an extra field and the probe\'s own object never reach the verdict', async () => {
    const w = world();
    const summary = { ...PASS_SUMMARY, note: 'kept?' };
    const probe = stubProbe(() => ({ check: checkResult('sell-probe', 'pass', null, { attempts: 1 }), summary }));
    const { v } = await vetWorld(w, { probe });
    assert.equal(v.verdict, 'pass', show(v.checks));
    assert.notEqual(v.probe, summary);
    assert.deepEqual(Object.keys(v.probe).sort(), ['attempts', 'instruction', 'lossBps', 'method', 'outcome', 'simSlot']);
    assert.deepEqual({ ...v.probe }, { ...PASS_SUMMARY });
    assert.ok(Object.isFrozen(v.probe));
  });
});

// Step 3f-3 (tests first, D14): PHASE3_DESIGN s.19.1 and P72, s.18.1 as amended. Reading R28: maxLossBps is passed
// through as the snapshot holds it; a snapshot value outside [0, 500] is not pinned here (rules() snapshots are
// validated tunables; the probe itself refuses one, probe.test.ts R13).
describe('stage G, 3f-3: the context gains tokenProgram and maxLossBps (s.19.1, P72)', () => {
  it("tokenProgram is the vet's own mint parse, on every venue and token program (P: a constant)", async () => {
    for (const [venue, program] of COMBOS) {
      const probe = stubProbe();
      await vetWorld(world({ venue, program }), { probe });
      assert.equal(probe.contexts.length, 1);
      assert.equal(probe.contexts[0]?.tokenProgram, program, `${venue} ${program}`);
    }
  });
  it("maxLossBps is tunables.safety.maxProbeLossBps of the vet's one rule snapshot (P: the default, not the snapshot)", async () => {
    const plain = stubProbe();
    await vetWorld(world(), { probe: plain });
    assert.equal(plain.contexts[0]?.maxLossBps, 100, 'the default tunable');
    for (const m of [0, 1, 50, 499, 500]) {
      const probe = stubProbe();
      await vetWorld(world({ venue: 'pumpswap', program: 'spl' }), { probe }, rules(tunablesWith({ safety: { maxProbeLossBps: m } })));
      assert.equal(probe.contexts[0]?.maxLossBps, m);
    }
  });
  it('the context holds exactly its six fields, frozen', async () => {
    const probe = stubProbe();
    await vetWorld(world(), { probe });
    const c = probe.contexts[0];
    assert.deepEqual(Object.keys(c ?? {}).sort(), ['creator', 'holders', 'maxLossBps', 'read', 'request', 'tokenProgram']);
    assert.ok(Object.isFrozen(c));
  });
});

describe('the verdict: fields, reason, checkedAt, the final scan (s.18.1, s.18.8, P54, P59)', () => {
  it('a pass: every field as s.18.8 says, frozen all the way down, the request\'s mint, venue and pool', async () => {
    for (const [venue, program] of COMBOS) {
      const w = world({ venue, program });
      const { v } = await vetWorld(w);
      assert.deepEqual([v.mint, v.venue, v.pool, v.verdict, v.reason, v.busy], [w.mint, venue, w.pool, 'pass', null, null]);
      assert.deepEqual([v.checkedAt, v.expiresAt, v.ruleVersion, v.slot], [WALL_NOW, WALL_NOW + 60_000, 'r1-0123456789abcdef', w.contextSlot]);
      assert.deepEqual([v.tokenProgram, v.extensionTypes], [program, program === 'spl' ? [] : [18, 19]]);
      assert.ok(deepFrozen(v), 'frozen');
      assertNoAddress(v, [w.mint, w.pool], 'vet-verdict');
    }
  });

  it('checkedAt is wall.now() when the vet starts, not when its reads end (P54)', async () => {
    const w = world({ venue: 'pumpswap', program: 'token-2022' });
    const clocks = { mono: MONO_NOW, wall: WALL_NOW };
    const d = vetDeps(w, { clocks });
    d.rec.onCall = () => {
      clocks.wall += 1_000;
    };
    const v = await vetOnce(d.deps, w.request, rules());
    assert.equal(v.checkedAt, WALL_NOW);
    assert.equal(v.expiresAt, WALL_NOW + 60_000);
    assert.ok(clocks.wall > WALL_NOW);
  });

  it('the rule version is the snapshot\'s (P: a version of its own)', async () => {
    const { v } = await vetWorld(world(), {}, rules(undefined, 'r1-fedcba9876543210'));
    assert.equal(v.ruleVersion, 'r1-fedcba9876543210');
  });

  it('reason is the first non-pass code in run order, whatever its kind (C88; P: the first error, the last code)', async () => {
    const { v } = await vetWorld(world({ program: 'spl', metaplex: 'absent' }), { firstSeen: () => MONO_NOW + 5 });
    // metadata reject comes before age's internal error in run order
    assert.equal(v.reason, 'metadata-unreadable');
    assert.equal(ttl(v), 30_000, 'any error among the checks: 30 s');
  });

  it('a tagger whose tag looks like an address: the final scan refuses it: a reject with error internal {why: address} (R9, P59)', async () => {
    const w = world({ venue: 'pumpswap' });
    const { v } = await vetWorld(w, { tagger: testTagger(() => (w.creator ?? '') as never) });
    assert.deepEqual([v.verdict, v.reason], ['reject', 'internal']);
    assert.ok(
      v.checks.some((c) => c.result === 'error' && c.code === 'internal' && c.numbers['why'] === 'address'),
      show(v.checks),
    );
    assert.equal(new Set(namesOf(v.checks)).size, v.checks.length, 'each name at most once');
    assertNoAddress(v, [w.mint, w.pool], 'vet-verdict');
    assert.ok(!stringsIn(v).includes(w.creator ?? ''));
    assert.equal(ttl(v), 30_000);
  });

  it('a pass path never leaves a holder\'s or the creator\'s address in the verdict (C87)', async () => {
    for (const [venue, program] of COMBOS) {
      const w = world({ venue, program });
      const { v } = await vetWorld(w);
      const text = stringsIn(v).join(' ');
      for (const a of [...w.holderAddresses, w.creator ?? '']) {
        assert.ok(!text.includes(a), `${venue} ${program}`);
      }
    }
  });

  it('first seen an hour ago by the monotonic clock (the default world): the age pass shows it', async () => {
    const { v } = await vetWorld(world());
    assert.deepEqual(checkNamed(v, 'age')?.numbers, { ageMs: MONO_NOW - FIRST_SEEN, limitMs: 180_000 });
  });
});
