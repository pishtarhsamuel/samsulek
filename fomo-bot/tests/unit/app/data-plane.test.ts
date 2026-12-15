// Step 3e-3 (PHASE3_DESIGN s.18.1, s.18.8, s.18.9; P50, P52, P53, C93, C98): app/data-plane.ts. ruleVersionOf (its
// shape, each listed input changes it and nothing else does), entryVerdictOf (each of its seven conditions removed in
// turn, its fields, 3,380,000 at today's caps, wsolHelper on a curve), entryCostOf (costAt with the tunables in force
// and today's null kept rent: null), and createSafety (NEVER_SEEN and NOT_BUILT wired, so every vet over the fixtures
// rejects; a deploy change of pump-fees voids both venues; the version in force). Tests import app/data-plane.ts
// directly (A4 scans src/ only). Written from the design text before the file exists (D14). Every key is synthetic.
//
// Readings (vet-reads.test.ts's R1 to R9 apply); this file adds:
// - R21 app/data-plane.ts exports at run time createSafety, entryCostOf, entryVerdictOf and ruleVersionOf, and at most
//   NEVER_SEEN beside them (s.18.13 names it among the file's contents).
// - R22 what createSafety fixes inside and ruleVersionOf hashes cannot all be seen by behaviour (every vet stops at
//   'age' first; the constants are frozen), so the file's source is parsed (the TypeScript parser, identifiers only,
//   comments ignored): NOT_BUILT, exactQuote, COST_RULES and keptRentLamports appear, and each of the 12 constants of
//   s.18.9 appears at least twice (imported and used). The exact JSON layout of the hash input is not pinned.
// - R23 newPositionP95ExitCost is pinned by value (positionExitBudget(reserve), computed here): the import-graph rule
//   C2 (review L) refuses positionExitBudget by name outside risk/, so the file cannot call it (a conflict reported).
// - R24 entryVerdictOf reads each field of the verdict at most once (s.18.8 "each read once") and never throws.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { buyCapsOf } from '../../../src/app/caps.ts';
import * as planeFile from '../../../src/app/data-plane.ts';
import { createSafety, entryCostOf, entryVerdictOf, ruleVersionOf, type SafetyWiring } from '../../../src/app/data-plane.ts';
import type { SafetyVerdict } from '../../../src/app/entry-step.ts';
import { DEFAULT_TUNABLES, type Tunables } from '../../../src/config/tunables.ts';
import { lamports, type Lamports } from '../../../src/core/units.ts';
import { positionExitBudget, type ReserveCaps } from '../../../src/risk/reserve.ts';
import { DEPLOY_SLOTS } from '../../../src/safety/deploy.ts';
import type { VetVerdict } from '../../../src/safety/vet.ts';
import { checkResult } from '../../../src/safety/policy.ts';
import {
  PROGRAM_DATA_KEYS,
  RENT_165,
  RENT_170,
  TAG,
  VERSION,
  WALL_NOW,
  passChecks,
  programDataAccount,
  readOf,
  recorder,
  show,
  testTagger,
  tunablesWith,
  verdictOf,
  world,
  type World,
} from '../safety/vet-fixtures.ts';

const SOURCE = path.resolve(import.meta.dirname, '../../../src/app/data-plane.ts');
const WSOL = 'So11111111111111111111111111111111111111112';
const RESERVE: ReserveCaps = buyCapsOf(DEFAULT_TUNABLES, RENT_165).reserve;

/** Every identifier in the file's code (comments and strings left out), with its count. */
function identifiers(): Map<string, number> {
  const text = readFileSync(SOURCE, 'utf8');
  const source = ts.createSourceFile('data-plane.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = new Map<string, number>();
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      out.set(n.text, (out.get(n.text) ?? 0) + 1);
    }
    ts.forEachChild(n, walk);
  };
  walk(source);
  return out;
}

describe('app/data-plane.ts: the file (R21, R22)', () => {
  it('exports createSafety, entryCostOf, entryVerdictOf, ruleVersionOf, and at most NEVER_SEEN beside them (P: a stub probe exported)', () => {
    const names = Object.keys(planeFile).sort();
    const core = ['createSafety', 'entryCostOf', 'entryVerdictOf', 'ruleVersionOf'];
    assert.ok(core.every((n) => names.includes(n)), show(names));
    assert.ok(
      names.every((n) => core.includes(n) || n === 'NEVER_SEEN'),
      show(names),
    );
  });

  it('createSafety fixes NOT_BUILT, the pricer (paper-model\'s exactQuote) and COST_RULES\' kept rent inside (P50, C93, C98; P: a stub wired)', () => {
    const ids = identifiers();
    // imported and used: a name only imported (the use replaced by a stub) is not enough
    for (const n of ['NOT_BUILT', 'exactQuote', 'COST_RULES']) {
      assert.ok((ids.get(n) ?? 0) >= 2, `${n}: ${ids.get(n) ?? 0}`);
    }
    assert.ok((ids.get('keptRentLamports') ?? 0) >= 1);
    // and no probe or first-seen of a test's making: nothing named like the stubs
    for (const n of ids.keys()) {
      assert.ok(!/stub|fake|pass(?:ing)?Probe/i.test(n), n);
    }
  });

  // (main session, after the planted-bug run: every vet through createSafety stops at 'age' today, so a kept rent of
  // 0 wired in place of COST_RULES' could not be seen by behaviour; the wiring itself is pinned here)
  it('createSafety\'s service gets firstSeen NEVER_SEEN, probe NOT_BUILT, the paper pricer and COST_RULES\' kept rent, each a constant of this file (P: a stub kept rent)', () => {
    const text = readFileSync(SOURCE, 'utf8');
    const source = ts.createSourceFile('data-plane.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const consts = new Map<string, string>();
    const wired: Record<string, string>[] = [];
    const walk = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
        consts.set(n.name.text, n.initializer.getText(source).replace(/\s+/g, ''));
      }
      if (ts.isCallExpression(n) && n.expression.getText(source) === 'createSafetyService') {
        const first = n.arguments[0];
        assert.ok(first !== undefined && ts.isObjectLiteralExpression(first), 'the deps are an object literal');
        const props: Record<string, string> = {};
        for (const p of first.properties) {
          if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) {
            props[p.name.text] = p.initializer.getText(source);
          }
        }
        wired.push(props);
      }
      ts.forEachChild(n, walk);
    };
    walk(source);
    assert.equal(wired.length, 1, 'one service is built');
    const w = wired[0] as Record<string, string>;
    assert.deepEqual([w['firstSeen'], w['probe'], w['pricer'], w['keptRent']], ['NEVER_SEEN', 'NOT_BUILT', 'PAPER_PRICER', 'COST_KEPT_RENT'], show(w));
    assert.match(consts.get('COST_KEPT_RENT') ?? '', /keptRentFor:\(venue[^)]*\)=>COST_RULES\.keptRentLamports\[venue\]/);
    assert.match(consts.get('PAPER_PRICER') ?? '', /^Object\.freeze\(\{exactQuote\}\)|^\{exactQuote\}/);
    assert.match(consts.get('NEVER_SEEN') ?? '', /firstSeenMono:\(\)(?::null)?=>null/);
  });

  it('ruleVersionOf\'s 12 constants each appear (imported and used) (P: one left out)', () => {
    const ids = identifiers();
    const constants = ['HOLDER_RULES', 'MINT_RULES', 'EXTENSION_POLICY', 'PUMP_SUPPLY', 'METAPLEX_RULES', 'PROGRAM_DATA_RULES', 'DEPLOY_SLOTS', 'DEPLOY_RULES', 'COST_RULES', 'CACHE_RULES', 'VET_CHECKS', 'FEE_RULES'];
    for (const n of constants) {
      assert.ok((ids.get(n) ?? 0) >= 2, `${n}: ${ids.get(n) ?? 0}`);
    }
  });
});

describe('ruleVersionOf (s.18.9)', () => {
  /** Every tunable path with a value changed in a way the type allows (a number + 1, a bigint + 1). */
  function paths(): { path: string; changed: Tunables }[] {
    const out: { path: string; changed: Tunables }[] = [];
    for (const [group, values] of Object.entries(DEFAULT_TUNABLES)) {
      for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
        const next = typeof value === 'number' ? value + 1 : typeof value === 'bigint' ? value + 1n : null;
        assert.ok(next !== null, `${group}.${key}: a number or a bigint`);
        out.push({ path: `${group}.${key}`, changed: tunablesWith({ [group]: { [key]: next } } as Parameters<typeof tunablesWith>[0]) });
      }
    }
    return out;
  }
  const LISTED = new Set(['safety.maxTop10ShareBps', 'safety.maxCreatorShareBps', 'safety.minLiquidityLamports', 'safety.maxProbeLossBps', 'risk.tokenAgeMs', 'risk.curveProgressBps', 'risk.costRuleBps', 'paper.pFailBps']);

  it('"r1-" and 16 lower-case hex characters, the same for equal tunables', () => {
    const v = ruleVersionOf(DEFAULT_TUNABLES);
    assert.match(v, /^r1-[0-9a-f]{16}$/);
    assert.equal(ruleVersionOf(tunablesWith({})), v);
    assert.equal(ruleVersionOf(DEFAULT_TUNABLES), v);
  });

  it('changes with each listed tunable: safety.*, risk.tokenAgeMs, curveProgressBps, costRuleBps, paper.pFailBps (P: one left out)', () => {
    const base = ruleVersionOf(DEFAULT_TUNABLES);
    const listed = paths().filter((p) => LISTED.has(p.path));
    assert.equal(listed.length, LISTED.size);
    const seen = new Set<string>([base]);
    for (const p of listed) {
      const v = ruleVersionOf(p.changed);
      assert.notEqual(v, base, p.path);
      seen.add(v);
    }
    assert.equal(seen.size, listed.length + 1, 'each change its own version');
  });

  it('does not change with any other tunable (P: the whole tunables hashed)', () => {
    const base = ruleVersionOf(DEFAULT_TUNABLES);
    for (const p of paths().filter((x) => !LISTED.has(x.path))) {
      assert.equal(ruleVersionOf(p.changed), base, p.path);
    }
  });
});

describe('entryVerdictOf (s.18.8, P53)', () => {
  const NOW = WALL_NOW + 1;
  const ok = (v: VetVerdict, now = NOW, version = VERSION, reserve = RESERVE): SafetyVerdict | null => entryVerdictOf(v, now, version, reserve);

  it('a fresh pass: {pool: {id, venue, quoteMint: wSOL}, poolMinTrade, newPositionP95ExitCost 3,380,000, wsolHelper true, tokenAccountBytes}, frozen', () => {
    const v = verdictOf();
    const s = ok(v);
    assert.deepEqual(s, {
      pool: { id: v.pool, venue: 'pumpswap', quoteMint: WSOL },
      poolMinTrade: 13_604_020n,
      newPositionP95ExitCost: 3_380_000n,
      wsolHelper: true,
      tokenAccountBytes: 170,
    });
    assert.ok(s !== null && Object.isFrozen(s) && Object.isFrozen(s.pool));
    assert.equal(positionExitBudget(RESERVE), 3_380_000n, '27 x 125,000 + 5,000');
  });

  it('a curve coin on SPL: wsolHelper true too (P52), 165 B', () => {
    const v = verdictOf({ venue: 'pump-curve', tokenProgram: 'spl', tokenAccountBytes: 165, extensionTypes: [] });
    assert.deepEqual(ok(v)?.pool.venue, 'pump-curve');
    assert.deepEqual([ok(v)?.wsolHelper, ok(v)?.tokenAccountBytes], [true, 165]);
  });

  it('newPositionP95ExitCost is positionExitBudget of the reserve given: a raised config raises it (R23; P: a constant)', () => {
    const raised: ReserveCaps = { ...RESERVE, exitSignatures: 2, retryWindows: 10, landedTipMax: lamports(9_000n) };
    assert.equal(ok(verdictOf(), NOW, VERSION, raised)?.newPositionP95ExitCost, positionExitBudget(raised));
    assert.notEqual(positionExitBudget(raised), 3_380_000n);
  });

  it('condition 1: verdict, reason, busy and passed(checks) each break it (P each)', () => {
    const missing = passChecks().filter((c) => c.name !== 'mayhem');
    const rejected = passChecks().map((c) => (c.name === 'holders' ? checkResult('holders', 'reject', 'top10-high', {}) : c));
    for (const patch of [{ verdict: 'reject' }, { reason: 'internal' }, { busy: 'voided' }, { busy: 'queue-full' }, { checks: missing }, { checks: rejected }, { checks: [...passChecks(), passChecks()[0]] }]) {
      assert.equal(ok(verdictOf(patch)), null, show(patch));
    }
  });

  it('condition 2: checkedAt <= now < expiresAt, and a life of at most 60,000 (P: a clock stepped back, <= expiresAt, a 300 s pass)', () => {
    const v = verdictOf();
    assert.ok(ok(v, WALL_NOW) !== null, 'at checkedAt');
    assert.ok(ok(v, WALL_NOW + 59_999) !== null);
    assert.equal(ok(v, WALL_NOW + 60_000), null, 'at expiresAt');
    assert.equal(ok(v, WALL_NOW - 1), null, 'before checkedAt');
    assert.equal(ok(verdictOf({ expiresAt: WALL_NOW + 60_001 })), null, 'a life over 60 s');
    assert.ok(ok(verdictOf({ expiresAt: WALL_NOW + 30_000 })) !== null, 'a shorter life is fine');
  });

  it('condition 3: the version in force (P: the verdict\'s own version trusted)', () => {
    assert.equal(ok(verdictOf(), NOW, 'r1-ffffffffffffffff'), null);
    assert.equal(ok(verdictOf({ ruleVersion: 'r1-ffffffffffffffff' })), null);
  });

  it('condition 4: venue pump-curve or pumpswap, mint and pool canonical (P each)', () => {
    for (const patch of [{ venue: 'raydium-cpmm' }, { venue: 'pump' }, { mint: 'MintA' }, { pool: 'PoolA' }, { pool: `${verdictOf().pool}x` }]) {
      assert.equal(ok(verdictOf(patch)), null, show(patch));
    }
  });

  it('condition 5: poolMinTrade set, within [HARD floor 10,000,000, HARD cap 60,000,000] (P: an edge off by one)', () => {
    assert.ok(ok(verdictOf({ poolMinTrade: lamports(10_000_000n) })) !== null);
    assert.ok(ok(verdictOf({ poolMinTrade: lamports(60_000_000n) })) !== null);
    for (const poolMinTrade of [null, 9_999_999n, 60_000_001n, 0n, 20_000_000]) {
      assert.equal(ok(verdictOf({ poolMinTrade })), null, show(poolMinTrade));
    }
  });

  it('condition 6: 165 with spl, 170 with token-2022, nothing else (C39; P: 165 on Token-2022)', () => {
    for (const patch of [
      { tokenAccountBytes: 165, tokenProgram: 'token-2022' },
      { tokenAccountBytes: 170, tokenProgram: 'spl' },
      { tokenAccountBytes: null },
      { tokenAccountBytes: 182 },
      { tokenProgram: null },
    ]) {
      assert.equal(ok(verdictOf(patch)), null, show(patch));
    }
  });

  it('condition 7: a creatorKey and a probe that passed (P: a null creator, NOT_BUILT\'s summary taken)', () => {
    assert.equal(ok(verdictOf({ creatorKey: null })), null);
    for (const outcome of ['inconclusive', 'honeypot', 'loss-high']) {
      assert.equal(ok(verdictOf({ probe: { method: 'holder-sim', instruction: 'sell-v3', outcome, attempts: 1, lossBps: 12, simSlot: 1_003n } })), null, outcome);
    }
    assert.ok(ok(verdictOf({ creatorKey: TAG })) !== null);
  });

  it('each field read at most once; hostile verdicts are null, never a throw (R24)', () => {
    const counts = new Map<string | symbol, number>();
    const v = new Proxy(verdictOf(), {
      get: (t, k, r) => {
        counts.set(k, (counts.get(k) ?? 0) + 1);
        return Reflect.get(t, k, r) as unknown;
      },
    });
    assert.ok(ok(v) !== null);
    for (const [k, n] of counts) {
      assert.ok(n <= 1, `${String(k)} read ${n} times`);
    }
    const throwing = new Proxy(verdictOf(), {
      get: () => {
        throw new Error('hostile');
      },
    });
    for (const bad of [throwing, null, undefined, 'pass', {}]) {
      assert.equal(entryVerdictOf(bad as unknown as VetVerdict, NOW, VERSION, RESERVE), null);
    }
    assert.equal(entryVerdictOf(verdictOf(), Number.NaN, VERSION, RESERVE), null);
  });
});

describe('entryCostOf (s.18.7, 3e-4; C93)', () => {
  it('null on both venues at every size and rent today: COST_RULES\' kept rent is null (P: kept rent read as 0)', () => {
    let reads = 0;
    const cost = entryCostOf(() => {
      reads += 1;
      return DEFAULT_TUNABLES;
    });
    let calls = 0;
    for (const w of [world({ venue: 'pump-curve' }), world({ venue: 'pumpswap' })]) {
      for (const size of [10_000_000n, 13_604_020n, 30_000_000n, 60_000_000n]) {
        for (const rent of [RENT_165, RENT_170]) {
          assert.equal(cost.costBpsAt(readOf(w), lamports(size), rent), null, `${w.venue} ${size}`);
          calls += 1;
        }
      }
    }
    assert.equal(reads, calls, 'the tunables in force, read on each call');
  });

  it('never a throw on a hostile read, size, rent or tunables', () => {
    const cost = entryCostOf(() => {
      throw new Error('settings');
    });
    const r = readOf(world({ venue: 'pumpswap' }));
    assert.equal(cost.costBpsAt(r, lamports(20_000_000n), RENT_170), null);
    const fine = entryCostOf(() => DEFAULT_TUNABLES);
    for (const [read, size, rent] of [
      [null, 1n, 1n],
      [{ ...r, quoteReserve: -1n }, 20_000_000n, RENT_170],
      [r, -5n, RENT_170],
      [r, 20_000_000n, 'x'],
    ] as const) {
      assert.equal(fine.costBpsAt(read as never, size as Lamports, rent as Lamports), null);
    }
    // (main session, for coverage) a venue the cost rule has no kept rent for is null before any pricing
    assert.equal(fine.costBpsAt({ ...r, venue: 'raydium-cpmm' } as never, lamports(20_000_000n), RENT_165), null);
  });
});

// ---------------------------------------------------------------- createSafety

interface Plane {
  readonly service: ReturnType<typeof createSafety>;
  readonly rec: ReturnType<typeof recorder>;
  readonly clocks: { mono: number; wall: number };
  readonly notes: unknown[][];
  readonly tunables: { value: Tunables };
  readonly worlds: World[];
}

/** createSafety over worlds (one recording client), today's rents, a test tagger; clocks the test moves. */
function plane(worlds: World[]): Plane {
  const merged = new Map(worlds.flatMap((w) => [...w.chain]));
  const rec = recorder({ ...(worlds[0] as World), chain: merged });
  const clocks = { mono: 50_000_000, wall: WALL_NOW };
  const notes: unknown[][] = [];
  const tunables = { value: DEFAULT_TUNABLES };
  const wiring: SafetyWiring = {
    client: rec.client,
    mono: { nowMs: () => clocks.mono },
    wall: { now: () => clocks.wall },
    rent: { rentFor: (bytes) => (bytes === 165 ? RENT_165 : bytes === 170 ? RENT_170 : null) },
    tagger: testTagger(),
    tunables: () => tunables.value,
    notes: {
      layoutNewer: (venue) => void notes.push(['layoutNewer', venue]),
      deployChanged: (venue, program) => void notes.push(['deployChanged', venue, program]),
    },
  };
  return { service: createSafety(wiring), rec, clocks, notes, tunables, worlds };
}

describe('createSafety (s.18.1, s.18.9; P44, P57)', () => {
  it('NEVER_SEEN is wired: every default fixture, which passes with a stub, rejects too-young {why: unseen}, with no holder read (P: a stub first-seen wired)', async () => {
    const worlds = [world({ venue: 'pump-curve', program: 'spl', index: 0 }), world({ venue: 'pump-curve', program: 'token-2022', index: 1 }), world({ venue: 'pumpswap', program: 'spl', index: 2 }), world({ venue: 'pumpswap', program: 'token-2022', index: 3 })];
    const p = plane(worlds);
    for (const w of worlds) {
      const v = await p.service.vet(w.request);
      assert.ok(typeof v === 'object', show(v));
      assert.deepEqual([v.verdict, v.reason], ['reject', 'too-young'], show(v.checks));
      assert.deepEqual(v.checks.find((c) => c.name === 'age')?.numbers, { why: 'unseen', limitMs: 180_000 });
      assert.equal(v.ruleVersion, ruleVersionOf(DEFAULT_TUNABLES), 'the version of the tunables in force');
      assert.ok(!v.checks.some((c) => c.name === 'sell-probe'));
    }
    assert.ok(!p.rec.calls.some((c) => c.method === 'programAccounts'));
    assert.equal(p.rec.maxInFlight(), 1);
  });

  it('the real deploy watch reads through the wiring\'s client first, once per 10 minutes', async () => {
    const w = world({ venue: 'pumpswap' });
    const p = plane([w]);
    await p.service.vet(w.request);
    assert.deepEqual(
      p.rec.calls.map((c) => c.kind),
      ['deploy', 'pool', 'batch'],
    );
    assert.deepEqual(p.rec.calls[0]?.keys, PROGRAM_DATA_KEYS);
  });

  it('a settings change: the next vet runs under the new version and misses the cached verdict', async () => {
    const w = world();
    const p = plane([w]);
    const a = await p.service.vet(w.request);
    p.tunables.value = tunablesWith({ risk: { tokenAgeMs: 600_000 } });
    const b = await p.service.vet(w.request);
    assert.ok(typeof a === 'object' && typeof b === 'object');
    assert.notEqual(a, b);
    assert.equal(b.ruleVersion, ruleVersionOf(p.tunables.value));
    assert.deepEqual(b.checks.find((c) => c.name === 'age')?.numbers, { why: 'unseen', limitMs: 600_000 });
  });

  it('a pump-fees redeploy voids both venues\' cached verdicts, notes both, and latches (P: one venue voided, voids not wired to the cache)', async () => {
    const curve = world({ venue: 'pump-curve', index: 0 });
    const pool = world({ venue: 'pumpswap', index: 1 });
    const third = world({ venue: 'pump-curve', index: 2 });
    const p = plane([curve, pool, third]);
    const a = await p.service.vet(curve.request);
    const b = await p.service.vet(pool.request);
    assert.ok(typeof a === 'object' && typeof b === 'object');
    assert.equal(await p.service.vet(curve.request), a, 'cached (300 s)');
    p.clocks.mono += 600_000; // the deploy check is due; the wall clock has not moved, so the cached rejects are live
    p.rec.w.chain.set(PROGRAM_DATA_KEYS[2] as string, programDataAccount('pump-fees', DEPLOY_SLOTS['pump-fees'] + 1n));
    const c = await p.service.vet(third.request);
    assert.ok(typeof c === 'object');
    assert.deepEqual(c.checks[0], checkResult('deploy', 'reject', 'venue-changed', { program: 'pump-fees', why: 'slot', known: '471854409', read: '471854410' }));
    assert.equal(c.busy, 'voided', 'its own run saw the void');
    const notes = p.notes.filter((n) => n[0] === 'deployChanged');
    assert.deepEqual(
      notes.map((n) => n.slice(1)).sort(),
      [
        ['pump-curve', 'pump-fees'],
        ['pumpswap', 'pump-fees'],
      ],
    );
    for (const [w, before] of [
      [curve, a],
      [pool, b],
    ] as const) {
      const v = await p.service.vet(w.request);
      assert.ok(typeof v === 'object');
      assert.notEqual(v, before, `${w.venue}: voided`);
      assert.deepEqual([v.reason, v.checks[0]?.code], ['venue-changed', 'venue-changed']);
    }
  });

  it('a newer layout reaches the wiring\'s notes (venue names only)', async () => {
    const w = world({ venue: 'pump-curve', curveLen: 207 });
    const p = plane([w]);
    await p.service.vet(w.request);
    assert.deepEqual(
      p.notes.filter((n) => n[0] === 'layoutNewer'),
      [['layoutNewer', 'pump-curve']],
    );
  });
});
