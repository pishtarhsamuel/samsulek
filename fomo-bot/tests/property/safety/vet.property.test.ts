// Property tests of safety/vet.ts, step 3e-3 (PHASE3_DESIGN s.18.4, s.18.8; C87, C88, P59). Written from the design
// text before the code exists (D14). Three properties:
// (1) C87 over every pass and reject path of the fixtures (random venue, program, index and one fault from a list of
//     ~30 that covers each stage's results, with the stub pass probe): the verdict passes
//     assertNoAddress(verdict, [mint, pool], 'vet-verdict'); every argument the notes, voidVenues, rent and kept-rent
//     deps receive passes assertNoAddress(arg, [], ...); firstSeen gets only the request's mint; no holder account,
//     owner or creator address and no thrown message appears anywhere in the verdict as text; and C88's shape holds
//     (verdict 'pass' exactly when passed(checks), reason the first non-pass code, each name at most once and in
//     VET_CHECKS order, the TTL of R13, frozen);
// (2) passed() against an oracle on lists made from the 13 passes by drops, duplicates, changed results and codes,
//     nulls and extra entries (R14);
// (3) never a throw and never a rejected promise on hostile deps and answers (fast-check's anything() for answers,
//     clocks, tunables and dep results; deps that throw): a frozen reject or a pass that passed() accepts, scanned.
// Readings: vet-reads.test.ts's R1 to R9, vet-stages.test.ts's R10 to R15. fast-check prints the seed and the case.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { checkResult, type CheckResult, type SafetyCheck } from '../../../src/safety/policy.ts';
import { NOT_BUILT, VET_CHECKS, passed, vetOnce, type VetVerdict } from '../../../src/safety/vet.ts';
import { FAILURE_KINDS, holderFailure, type FailureKind, type Holding } from '../../unit/safety/holder-fixtures.ts';
import { authorityKey, concat, createV2Tlv, tlvEntry, transferFeeConfig } from '../../unit/safety/mint-fixtures.ts';
import {
  MONO_NOW,
  NAMES,
  SOL,
  deepFrozen,
  holderAccountOf,
  holderOwnerOf,
  passChecks,
  passingDeploy,
  rules,
  show,
  stringsIn,
  stubProbe,
  testTagger,
  tunablesWith,
  vetDeps,
  world,
  type DepsOpts,
  type Program,
  type VetVenue,
  type World,
  type WorldSpec,
} from '../../unit/safety/vet-fixtures.ts';
import { FAILURES } from '../../unit/safety/holder-fixtures.ts';

fc.configureGlobal({ numRuns: 200 });

const MESSAGE = 'a thrown message that must never be kept';

interface Fault {
  readonly name: string;
  readonly spec?: (venue: VetVenue, program: Program, w0: World) => Partial<WorldSpec>;
  readonly opts?: (w: World) => DepsOpts;
  readonly tunables?: Parameters<typeof tunablesWith>[0];
  readonly script?: (w: World, kind: FailureKind) => Partial<Record<'pool' | 'batch' | 'holders-1' | 'holders-2', () => unknown>>;
}

const thrower = (): never => {
  throw new Error(MESSAGE);
};

const holdingsFor = (w0: World, creator: bigint, others: readonly bigint[]): Holding[] => {
  const rest = w0.supply - creator - others.reduce((a, b) => a + b, 0n);
  const out: Holding[] = [{ owner: w0.pool, amount: rest, pubkey: holderAccountOf(900) }];
  if (w0.creator !== null && creator > 0n) {
    out.push({ owner: w0.creator, amount: creator, pubkey: holderAccountOf(901) });
  }
  others.forEach((a, j) => out.push({ owner: holderOwnerOf(1_000 + j), amount: a, pubkey: holderAccountOf(1_000 + j) }));
  return out;
};

const FAULTS: readonly Fault[] = [
  { name: 'none' },
  { name: 'holder-fail', script: (_w, kind) => ({ 'holders-1': () => holderFailure(kind) }) },
  { name: 'batch-fail', script: (_w, kind) => ({ batch: () => ({ ok: false, failure: FAILURES[kind] }) }) },
  { name: 'mint-authority', spec: () => ({ mint: { mintAuthority: authorityKey(7) } }) },
  { name: 'freeze-authority', spec: () => ({ mint: { freezeAuthority: authorityKey(8) } }) },
  {
    name: 'transfer-fee',
    spec: (_v, program, w0) => (program === 'spl' ? {} : { mint: { tlv: concat(tlvEntry(1, transferFeeConfig()), createV2Tlv({ pointer: { address: w0.mint }, metadata: { mint: w0.mint } })) } }),
  },
  { name: 'unseen', opts: () => ({ firstSeen: () => null }) },
  { name: 'young', opts: () => ({ firstSeen: () => MONO_NOW - 1_000 }) },
  { name: 'thin', tunables: { safety: { minLiquidityLamports: 1_000n * SOL } } },
  { name: 'metaplex-absent', spec: () => ({ metaplex: 'absent' }) },
  { name: 'metaplex-present', spec: () => ({ metaplex: {} }) },
  { name: 'metaplex-mutable', spec: () => ({ metaplex: { isMutable: 1 } }) },
  { name: 'complete', spec: () => ({ curve: { complete: 1 } }) },
  { name: 'progress', spec: () => ({ curve: { realToken: 50_000_000_000_000n } }) },
  { name: 'newer', spec: (venue) => (venue === 'pump-curve' ? { curveLen: 207 } : { poolLen: 302 }) },
  { name: 'disabled', spec: () => ({ globalConfig: { disableFlags: 1 } }) },
  { name: 'mayhem', spec: () => ({ curve: { mayhem: 1 }, pool: { mayhem: 1 } }) },
  { name: 'creator-null', spec: () => ({ creator: null }) },
  { name: 'kept-rent-unknown', opts: () => ({ keptRent: () => null }) },
  { name: 'rent-unknown', opts: () => ({ rent: () => null }) },
  { name: 'rent-throws', opts: () => ({ rent: thrower }) },
  { name: 'top10-high', spec: (_v, _p, w0) => ({ holdings: holdingsFor(w0, 2_000_000_000_000n, [350_000_000_000_000n, ...Array.from({ length: 19 }, () => 2_000_000_000_000n)]) }) },
  { name: 'creator-high', spec: (_v, _p, w0) => ({ holdings: holdingsFor(w0, 60_000_000_000_000n, Array.from({ length: 20 }, () => 12_000_000_000_000n)) }) },
  { name: 'probe-reject', opts: () => ({ probe: NOT_BUILT }) },
  { name: 'probe-throws', opts: () => ({ probe: stubProbe(thrower) }) },
  { name: 'tagger-throws', opts: () => ({ tagger: { tag: thrower } }) },
  { name: 'tagger-address', opts: (w) => ({ tagger: testTagger(() => (w.holderAddresses[0] ?? '') as never) }) },
  { name: 'deploy-reject', opts: () => ({ deploy: passingDeploy(checkResult('deploy', 'reject', 'venue-changed', { program: 'pump', why: 'slot', known: '1', read: '2' })) }) },
  { name: 'first-seen-throws', opts: () => ({ firstSeen: thrower }) },
  { name: 'batch-throws', script: () => ({ batch: () => Promise.reject(new Error(MESSAGE)) }) },
  { name: 'pool-throws', script: () => ({ pool: () => Promise.reject(new Error(MESSAGE)) }) },
  { name: 'holders-throw', script: () => ({ 'holders-1': () => Promise.reject(new Error(MESSAGE)) }) },
];

const worlds = new Map<string, World>();
function worldOf(venue: VetVenue, program: Program, index: number, fault: Fault): World {
  const key = `${venue}|${program}|${index}|${fault.name}`;
  let w = worlds.get(key);
  if (w === undefined) {
    const w0 = world({ venue, program, index });
    w = fault.spec === undefined ? w0 : world({ venue, program, index, ...fault.spec(venue, program, w0) });
    worlds.set(key, w);
  }
  return w;
}

/** C88's shape of any verdict of vetOnce. */
function shapeHolds(v: VetVerdict): void {
  assert.equal(v.verdict === 'pass', passed(v.checks), 'pass exactly when passed()');
  const first = v.checks.find((c) => c.result !== 'pass');
  assert.equal(v.reason, v.verdict === 'pass' ? null : (first?.code ?? null), 'reason: the first non-pass code');
  assert.notEqual(v.verdict === 'reject' && v.reason, null);
  const names = v.checks.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, 'each name at most once');
  const order = names.map((n) => VET_CHECKS.indexOf(n));
  assert.ok(
    order.every((i, j) => i >= 0 && (j === 0 || i > (order[j - 1] ?? -1))),
    `run order: ${show(names)}`,
  );
  for (const c of v.checks) {
    assert.deepEqual(checkResult(c.name, c.result, c.code, c.numbers), c, 'each a CheckResult as checkResult makes');
  }
  const ttl = v.verdict === 'pass' ? 60_000 : v.reason === 'internal' || v.checks.some((c) => c.result === 'error') ? 30_000 : 300_000;
  assert.equal(v.expiresAt - v.checkedAt, ttl, 'R13');
  assert.equal(v.busy, null);
  assert.ok(deepFrozen(v), 'frozen');
}

describe('vetOnce: C87 and C88 over every path of the fixtures (s.18.8)', () => {
  it('no third-party address, no thrown message, no address-like dep argument; the C88 shape', async () => {
    const seen = new Set<string>();
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<VetVenue>('pump-curve', 'pumpswap'),
        fc.constantFrom<Program>('spl', 'token-2022'),
        fc.integer({ min: 0, max: 2 }),
        fc.constantFrom(...FAULTS),
        fc.constantFrom<FailureKind>(...FAILURE_KINDS),
        async (venue, program, index, fault, kind) => {
          const w = worldOf(venue, program, index, fault);
          const d = vetDeps(w, fault.opts?.(w) ?? {});
          for (const [k, f] of Object.entries(fault.script?.(w, kind) ?? {})) {
            d.rec.script[k as 'pool'] = f;
          }
          const snap = rules(fault.tunables === undefined ? undefined : tunablesWith(fault.tunables));
          const v = await vetOnce(d.deps, w.request, snap);
          seen.add(`${fault.name}:${v.verdict}`);
          assertNoAddress(v, [w.mint, w.pool], 'vet-verdict');
          const text = stringsIn(v);
          for (const a of [...w.holderAddresses, w.creator ?? '']) {
            assert.ok(a === '' || !text.some((s) => s.includes(a)), `${fault.name}: an address in the verdict`);
          }
          assert.ok(!text.some((s) => s.includes(MESSAGE)), `${fault.name}: a thrown message kept`);
          for (const arg of [...d.seen.notes, ...d.seen.voids, ...d.seen.rent, ...d.seen.keptRent]) {
            assertNoAddress(arg, [], 'vet-dep-arg');
          }
          assert.ok(d.seen.firstSeen.every((m) => m === w.mint), 'firstSeen: the request\'s mint only');
          assert.ok(d.seen.firstSeen.length <= 1);
          assert.deepEqual([v.mint, v.pool, v.venue], [w.mint, w.pool, venue]);
          shapeHolds(v);
          assert.ok(d.rec.maxInFlight() <= 1, 'one call at a time (C59)');
        },
      ),
    );
    assert.ok(seen.has('none:pass'), `the pass path was reached: ${[...seen].join(' ')}`);
  });

  it('every fault, once on each venue and program: the fault\'s path is reached (no fixture silently passes)', async () => {
    const passes: string[] = [];
    for (const fault of FAULTS) {
      for (const venue of ['pump-curve', 'pumpswap'] as const) {
        for (const program of ['spl', 'token-2022'] as const) {
          const w = worldOf(venue, program, 0, fault);
          const d = vetDeps(w, fault.opts?.(w) ?? {});
          for (const [k, f] of Object.entries(fault.script?.(w, 'timeout') ?? {})) {
            d.rec.script[k as 'pool'] = f;
          }
          const v = await vetOnce(d.deps, w.request, rules(fault.tunables === undefined ? undefined : tunablesWith(fault.tunables)));
          shapeHolds(v);
          if (v.verdict === 'pass') {
            passes.push(`${fault.name}/${venue}/${program}`);
          }
        }
      }
    }
    // the faults that do not apply to a venue or a program leave the default world, which passes
    const expected = [
      'none/pump-curve/spl',
      'none/pump-curve/token-2022',
      'none/pumpswap/spl',
      'none/pumpswap/token-2022',
      'transfer-fee/pump-curve/spl',
      'transfer-fee/pumpswap/spl',
      'metaplex-absent/pump-curve/token-2022',
      'metaplex-absent/pumpswap/token-2022',
      'metaplex-present/pump-curve/spl',
      'metaplex-present/pumpswap/spl',
      'complete/pumpswap/spl',
      'complete/pumpswap/token-2022',
      'progress/pumpswap/spl',
      'progress/pumpswap/token-2022',
      'disabled/pump-curve/spl',
      'disabled/pump-curve/token-2022',
      'pool-throws/pump-curve/spl',
      'pool-throws/pump-curve/token-2022',
    ];
    assert.deepEqual(passes.sort(), expected.sort());
  });
});

describe('passed() against an oracle (C88, R14)', () => {
  type Mutation = { readonly kind: 'drop' | 'dup' | 'reject' | 'error' | 'code' | 'null' | 'extra'; readonly at: number };
  const mutation = fc.record({ kind: fc.constantFrom<Mutation['kind']>('drop', 'dup', 'reject', 'error', 'code', 'null', 'extra'), at: fc.integer({ min: 0, max: 12 }) });

  it('true exactly for the 13 names once each, every one a pass with code null', () => {
    fc.assert(
      fc.property(fc.array(mutation, { maxLength: 3 }), (ms) => {
        const list: unknown[] = [...passChecks()];
        for (const m of ms) {
          const i = Math.min(m.at, Math.max(0, list.length - 1));
          const at = list[i] as CheckResult | null | undefined;
          const name = (at?.name ?? 'deploy') as SafetyCheck;
          switch (m.kind) {
            case 'drop':
              list.splice(i, 1);
              break;
            case 'dup':
              list.splice(i, 0, at);
              break;
            case 'reject':
              list[i] = checkResult(name, 'reject', 'internal', {});
              break;
            case 'error':
              list[i] = checkResult(name, 'error', 'read-failed', {});
              break;
            case 'code':
              list[i] = { name, result: 'pass', code: 'busy', numbers: {} };
              break;
            case 'null':
              list[i] = null;
              break;
            case 'extra':
              list.splice(i, 0, { name: 'deployment', result: 'pass', code: null, numbers: {} });
              break;
          }
        }
        const counts = new Map<string, number>();
        let allPass = true;
        for (const c of list) {
          if (c === null || typeof c !== 'object') {
            allPass = false;
            continue;
          }
          const { name, result, code } = c as CheckResult;
          counts.set(name, (counts.get(name) ?? 0) + 1);
          allPass &&= result === 'pass' && code === null && NAMES.includes(name);
        }
        const oracle = list.length === 13 && allPass && NAMES.every((n) => counts.get(n) === 1);
        assert.equal(passed(list as CheckResult[]), oracle, show(ms));
      }),
      { numRuns: 2_000 },
    );
  });
});

describe('vetOnce: never a throw on hostile deps and answers (s.18.1, s.18.11)', () => {
  const junk = fc.oneof(fc.anything(), fc.constant(undefined), fc.constant(Number.NaN), fc.constant(-1), fc.constant(2n ** 70n));
  const roles = ['batch', 'pool', 'holders-1', 'holders-2', 'deploy', 'wall', 'mono', 'firstSeen', 'rent', 'tagger', 'probe', 'keptRent', 'tunables', 'rules'] as const;

  it('any of the deps or answers replaced by junk or a throw: a verdict (never a rejected promise), scanned, C88\'s shape where it is well formed', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<VetVenue>('pump-curve', 'pumpswap'),
        fc.constantFrom<Program>('spl', 'token-2022'),
        fc.uniqueArray(fc.constantFrom(...roles), { minLength: 1, maxLength: 4 }),
        junk,
        fc.boolean(),
        async (venue, program, broken, value, throws) => {
          const w = worldOf(venue, program, 0, FAULTS[0] as Fault);
          const answer = (): unknown => {
            if (throws) {
              throw new Error(MESSAGE);
            }
            return value;
          };
          const has = (r: (typeof roles)[number]): boolean => broken.includes(r);
          const o: DepsOpts = {
            ...(has('wall') ? { wall: { now: answer as () => number } } : {}),
            ...(has('mono') ? { mono: { nowMs: answer as () => number } } : {}),
            ...(has('firstSeen') ? { firstSeen: answer as () => number } : {}),
            ...(has('rent') ? { rent: answer as () => never } : {}),
            ...(has('tagger') ? { tagger: { tag: answer as () => never } } : {}),
            ...(has('probe') ? { probe: stubProbe(answer) } : {}),
            ...(has('keptRent') ? { keptRent: answer as () => never } : {}),
            ...(has('deploy') ? { deploy: { check: () => Promise.resolve().then(answer), latched: () => [] } as never } : {}),
          };
          const d = vetDeps(w, o);
          for (const r of ['batch', 'pool', 'holders-1', 'holders-2'] as const) {
            if (has(r)) {
              d.rec.script[r] = answer;
            }
          }
          let snap = rules();
          if (has('tunables')) {
            snap = rules(tunablesWith({ safety: { minLiquidityLamports: value, maxTop10ShareBps: value }, risk: { tokenAgeMs: value, curveProgressBps: value, costRuleBps: value }, paper: { pFailBps: value } }));
          }
          if (has('rules')) {
            snap = Object.defineProperty({}, 'tunables', { get: answer }) as never;
          }
          let v: VetVerdict | undefined;
          try {
            v = await vetOnce(d.deps, w.request, snap);
          } catch (e) {
            assert.fail(`vetOnce threw: ${String(e)}`);
          }
          assert.ok(v !== undefined && typeof v === 'object');
          assertNoAddress(v, [w.mint, w.pool], 'vet-verdict');
          assert.ok(!stringsIn(v).some((s) => s.includes(MESSAGE)));
          assert.equal(v.verdict === 'pass', passed(v.checks));
          if (v.verdict === 'pass') {
            assert.ok(!has('probe') || (typeof value === 'object' && value !== null), 'a junk probe answer never passes');
          }
          assert.ok(new Set(v.checks.map((c) => c.name)).size === v.checks.length);
        },
      ),
      { numRuns: 300 },
    );
  });
});
