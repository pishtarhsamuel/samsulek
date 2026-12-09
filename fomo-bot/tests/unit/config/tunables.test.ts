// The tunables (RISK_POLICY.md s.12; TEST_PLAN.md s.3 item 5): every value /set and the AI may change.
// The rules (safer direction, AI rule, /set rule) and the defaults are pinned to the policy here, and
// the checks are strict: a whole set has exactly the known fields (no mode, hard cap or address can
// ride along), each the right kind of number and inside its bounds; a typed value is digits only; the
// stored form round-trips exactly.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { TUNABLE_BOUNDS } from '../../../src/config/caps.ts';
import {
  ConfigError,
  DEFAULT_TUNABLES,
  RULES,
  TUNABLE_PATHS,
  boundsOf,
  changeSafety,
  changedPaths,
  checkTunables,
  decodeTunables,
  encodeTunables,
  groupOf,
  inBounds,
  isTunablePath,
  parseTunableValue,
  strategyOf,
  valueAt,
  withValue,
  type TunablePath,
  type TunableValue,
} from '../../../src/config/tunables.ts';

/** A plain, mutable copy (as JSON.parse would make it, bigints kept). */
function raw(): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [group, params] of Object.entries(DEFAULT_TUNABLES)) {
    out[group] = { ...(params as Record<string, unknown>) };
  }
  return out;
}

function rawWith(path: TunablePath, value: unknown): Record<string, Record<string, unknown>> {
  const copy = raw();
  const [group, name] = path.split('.') as [string, string];
  copy[group]![name] = value;
  return copy;
}

// RISK_POLICY.md s.12, written out once more here: [the safer direction, the AI rule, the /set rule].
const POLICY_RULES: Readonly<Record<TunablePath, readonly ['down' | 'up' | 'none', 'safer' | 'either' | 'never', 'either' | 'safer']>> = {
  'risk.tradePctBps': ['down', 'safer', 'either'],
  'risk.openPositions': ['down', 'safer', 'either'],
  'risk.exposurePctBps': ['down', 'safer', 'either'],
  'risk.entriesPerDay': ['down', 'safer', 'either'],
  'risk.costRuleBps': ['down', 'safer', 'either'],
  'risk.poolShareBps': ['down', 'safer', 'either'],
  'risk.priceCrossCheckBps': ['down', 'safer', 'either'],
  'risk.dailyStopBps': ['down', 'safer', 'either'],
  'risk.peakHaltBps': ['down', 'safer', 'either'],
  'risk.buySlippageBps': ['down', 'safer', 'either'],
  'risk.sellSlippageBps': ['down', 'safer', 'either'],
  'risk.landingSpendBps': ['down', 'either', 'either'],
  'risk.tokenAgeMs': ['up', 'never', 'either'],
  'risk.curveProgressBps': ['down', 'never', 'either'],
  'crowdflow.minDistinctBuyers5m': ['up', 'safer', 'either'],
  'crowdflow.minCompletenessBps': ['up', 'safer', 'either'],
  'crowdflow.maxTopBuyerShareBps': ['down', 'safer', 'either'],
  'crowdflow.maxSameSlotShareBps': ['down', 'safer', 'either'],
  'crowdflow.maxIdenticalSizeShareBps': ['down', 'safer', 'either'],
  'crowdflow.minAccelerationBps': ['none', 'either', 'either'],
  'crowdflow.maxRun15mBps': ['none', 'either', 'either'],
  'momentum.minAgeMs': ['up', 'safer', 'either'],
  'momentum.minLiquidityLamports': ['up', 'safer', 'either'],
  'momentum.pullbackBps': ['none', 'either', 'either'],
  'launch.minHolders': ['up', 'safer', 'either'],
  'launch.maxTop10ShareBps': ['down', 'safer', 'either'],
  'launch.maxCreatorShareBps': ['down', 'safer', 'either'],
  'launch.curveProgressWindowBps': ['none', 'either', 'either'],
  'exits.hardStopBps': ['down', 'safer', 'either'],
  'exits.takeProfitBps': ['none', 'either', 'either'],
  'exits.trailBps': ['none', 'either', 'either'],
  'exits.timeStopMin': ['none', 'either', 'either'],
  'exits.timeStopMinGainBps': ['none', 'either', 'either'],
  'paper.pFailBps': ['up', 'never', 'safer'],
  'paper.extraLatencyMs': ['up', 'never', 'safer'],
  'paper.competitionBpsPerLeg': ['up', 'never', 'safer'],
  // 3d-1 (PHASE3_DESIGN s.17.5): the safety thresholds, AI only the safer way, /set either way
  'safety.maxTop10ShareBps': ['down', 'safer', 'either'],
  'safety.maxCreatorShareBps': ['down', 'safer', 'either'],
  'safety.minLiquidityLamports': ['up', 'safer', 'either'],
  'safety.maxProbeLossBps': ['down', 'safer', 'either'],
};

describe('the table of tunables (RISK_POLICY.md s.12)', () => {
  it('one rule and one bound per tunable, in a fixed order', () => {
    assert.equal(TUNABLE_PATHS.length, 40); // 36, then the 4 safety ones of 3d-1
    assert.deepEqual([...TUNABLE_PATHS].sort(), Object.keys(RULES).sort());
    assert.deepEqual([...TUNABLE_PATHS].sort(), Object.keys(POLICY_RULES).sort());
    for (const [group, params] of Object.entries(TUNABLE_BOUNDS)) {
      for (const name of Object.keys(params)) {
        assert.ok(isTunablePath(`${group}.${name}`), `${group}.${name}`);
      }
    }
    assert.equal(TUNABLE_PATHS[0], 'risk.tradePctBps');
    assert.ok(Object.isFrozen(TUNABLE_PATHS) && Object.isFrozen(RULES));
  });

  it('each rule is the policy\'s: the safer way, what the AI may do, what /set may do', () => {
    for (const path of TUNABLE_PATHS) {
      const [safer, ai, set] = POLICY_RULES[path];
      assert.deepEqual({ ...RULES[path] }, { safer, ai, set }, path);
      assert.ok(Object.isFrozen(RULES[path]), path);
    }
  });

  it('the AI never touches the paper model; the paper model only becomes more pessimistic', () => {
    for (const path of TUNABLE_PATHS.filter((p) => p.startsWith('paper.'))) {
      assert.equal(RULES[path].ai, 'never');
      assert.equal(RULES[path].set, 'safer');
      assert.equal(RULES[path].safer, 'up');
    }
  });

  it('names that are not tunables: modes, hard caps, addresses, inherited names', () => {
    for (const name of ['mode', 'crowdflow.mode', 'modes.crowdflow', 'risk.positionLamports', 'withdrawAddress', 'ai.model', 'risk', 'risk.', '.tradePctBps', 'risk.tradepctbps', 'toString', '__proto__', '', 42, null]) {
      assert.equal(isTunablePath(name), false, String(name));
    }
    assert.throws(() => boundsOf('risk.mode' as TunablePath), ConfigError);
  });
});

describe('the defaults (the first version)', () => {
  it('are inside every bound, frozen, and the policy\'s numbers for risk, exits and the paper model', () => {
    assert.deepEqual(checkTunables(DEFAULT_TUNABLES), DEFAULT_TUNABLES);
    assert.ok(Object.isFrozen(DEFAULT_TUNABLES) && Object.isFrozen(DEFAULT_TUNABLES.risk) && Object.isFrozen(DEFAULT_TUNABLES.paper));
    assert.deepEqual({ ...DEFAULT_TUNABLES.risk }, {
      tradePctBps: 1_000, // limit 1: 10%
      openPositions: 4,
      exposurePctBps: 5_000,
      entriesPerDay: 8, // limit 13 (P)
      costRuleBps: 500,
      poolShareBps: 50,
      priceCrossCheckBps: 300, // limit 21: D 3%
      dailyStopBps: 3_000,
      peakHaltBps: 5_000,
      buySlippageBps: 200, // limit 16: 2% (P)
      sellSlippageBps: 300, // limit 17: 3% (P)
      landingSpendBps: 20, // limit 18: 0.2% (P)
      tokenAgeMs: 180_000, // limit 22: the 3-minute floor
      curveProgressBps: 9_000, // limit 23: 90% (P)
    });
    assert.deepEqual({ ...DEFAULT_TUNABLES.exits }, { hardStopBps: 3_500, takeProfitBps: 10_000, trailBps: 3_000, timeStopMin: 30, timeStopMinGainBps: 1_000 }); // P1
    assert.deepEqual({ ...DEFAULT_TUNABLES.paper }, { pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }); // limit 29's floors
    assert.equal(DEFAULT_TUNABLES.momentum.minAgeMs, 86_400_000); // limit 22: momentum 24 h
  });
});

describe('checkTunables: exactly the known fields, the right kind of number, inside the bounds', () => {
  it('returns a frozen copy, never the input itself', () => {
    const input = raw();
    const checked = checkTunables(input);
    assert.notEqual(checked, input);
    assert.ok(Object.isFrozen(checked) && Object.isFrozen(checked.risk));
    input['risk']!['tradePctBps'] = 999_999;
    assert.equal(checked.risk.tradePctBps, 1_000);
  });

  it('every tunable at its min and its max is accepted; one past either is refused', () => {
    for (const path of TUNABLE_PATHS) {
      const [min, max] = boundsOf(path);
      assert.equal(valueAt(checkTunables(rawWith(path, min)), path), min, path);
      assert.equal(valueAt(checkTunables(rawWith(path, max)), path), max, path);
      const one = typeof min === 'bigint' ? 1n : 1;
      assert.throws(() => checkTunables(rawWith(path, (max as number) + (one as number))), ConfigError, `${path} above max`);
      if ((min as number) > 0 || (min as bigint) > 0n) {
        assert.throws(() => checkTunables(rawWith(path, (min as number) - (one as number))), ConfigError, `${path} below min`);
      }
    }
  });

  it('refuses the wrong kind of number: a fraction, NaN, text, a bigint where a number belongs and the reverse', () => {
    for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY, '500', 500n, null, undefined, true]) {
      assert.throws(() => checkTunables(rawWith('risk.tradePctBps', bad)), ConfigError, String(bad));
    }
    for (const bad of [50_000_000_000, '50000000000', -1n]) {
      assert.throws(() => checkTunables(rawWith('momentum.minLiquidityLamports', bad)), ConfigError, String(bad));
    }
  });

  it('refuses anything extra or missing: no mode, hard cap or address can ride along', () => {
    const withMode = raw();
    withMode['crowdflow']!['mode'] = 'live';
    const withModes = { ...raw(), modes: { crowdflow: 'live' } };
    const withCap = raw();
    withCap['risk']!['positionLamports'] = 1_000_000_000n;
    const missing = raw();
    delete missing['risk']!['tradePctBps'];
    const noGroup: Record<string, unknown> = raw();
    delete noGroup['paper'];
    for (const bad of [withMode, withModes, withCap, missing, noGroup, { ...raw(), withdrawAddress: 'Someone' }]) {
      assert.throws(() => checkTunables(bad), ConfigError);
    }
  });

  it('refuses what is not plain data: lists, null, class instances, other prototypes, symbol keys, getters', () => {
    class Box {
      readonly risk: unknown;
      constructor(risk: unknown) {
        this.risk = risk;
      }
    }
    const withSymbol = raw();
    (withSymbol['risk'] as Record<symbol, unknown>)[Symbol('x')] = 1;
    const withGetter = raw();
    Object.defineProperty(withGetter['risk'], 'tradePctBps', { get: () => 500, enumerable: true });
    const hidden = raw();
    Object.defineProperty(hidden['risk'], 'mode', { value: 'live', enumerable: false });
    const inherited = Object.create(raw()) as unknown;
    for (const bad of [[], null, 'text', new Box(raw()['risk']), inherited, Object.assign(Object.create({ evil: 1 }), raw()), withSymbol, withGetter, hidden]) {
      assert.throws(() => checkTunables(bad), ConfigError);
    }
    const nullProto = Object.assign(Object.create(null), raw()) as unknown;
    assert.deepEqual(checkTunables(nullProto), DEFAULT_TUNABLES); // a null prototype is plain enough
    // a getter is refused as such, and never run (it could answer differently each time it is read)
    let reads = 0;
    const counting = raw();
    Object.defineProperty(counting['risk'], 'tradePctBps', { get: () => ((reads += 1), 500), enumerable: true });
    assert.throws(() => checkTunables(counting), /risk\.tradePctBps must be a plain value/);
    assert.equal(reads, 0);
  });
});

describe('values as the owner types them (/set) or the AI writes them', () => {
  it('digits in the base unit, or a JSON whole number', () => {
    assert.deepEqual(parseTunableValue('risk.tradePctBps', '500'), { ok: true, value: 500 });
    assert.deepEqual(parseTunableValue('risk.tradePctBps', 500), { ok: true, value: 500 });
    assert.deepEqual(parseTunableValue('momentum.minLiquidityLamports', '20000000000'), { ok: true, value: 20_000_000_000n });
    assert.deepEqual(parseTunableValue('momentum.minLiquidityLamports', 20_000_000_000), { ok: true, value: 20_000_000_000n });
    assert.deepEqual(parseTunableValue('momentum.minLiquidityLamports', 20_000_000_000n), { ok: true, value: 20_000_000_000n });
  });

  it('nothing else: no sign, point, exponent, space, leading zero, bigint for a count, or fraction', () => {
    for (const bad of ['-5', '+5', '5.0', '5e2', ' 5', '5 ', '', '0500', '0x10', '5%', 1.5, -1, Number.NaN, 500n, null, true, ['500']]) {
      assert.deepEqual(parseTunableValue('risk.tradePctBps', bad), { ok: false, reason: 'not-a-number' }, String(bad));
    }
    assert.deepEqual(parseTunableValue('momentum.minLiquidityLamports', -1n), { ok: false, reason: 'not-a-number' });
  });

  it('then the bounds, exactly', () => {
    assert.deepEqual(parseTunableValue('risk.tradePctBps', '1000'), { ok: true, value: 1_000 });
    assert.deepEqual(parseTunableValue('risk.tradePctBps', '1001'), { ok: false, reason: 'out-of-bounds' });
    assert.deepEqual(parseTunableValue('risk.tradePctBps', '99'), { ok: false, reason: 'out-of-bounds' });
    assert.deepEqual(parseTunableValue('risk.tradePctBps', '99999999999999999999'), { ok: false, reason: 'out-of-bounds' }); // past 2^53
    assert.deepEqual(parseTunableValue('momentum.minLiquidityLamports', '19999999999'), { ok: false, reason: 'out-of-bounds' });
    assert.equal(inBounds('risk.tradePctBps', 1_000), true);
    assert.equal(inBounds('risk.tradePctBps', 1_000n), false);
    assert.equal(inBounds('momentum.minLiquidityLamports', 2_000_000_000_001n), false);
  });
});

describe('the safety of a change', () => {
  it('lower is safer for a cap, higher for a floor, neither for the tunables without a safer way', () => {
    assert.equal(changeSafety('risk.tradePctBps', 1_000, 500), 'safer');
    assert.equal(changeSafety('risk.tradePctBps', 500, 1_000), 'riskier');
    assert.equal(changeSafety('risk.tokenAgeMs', 180_000, 600_000), 'safer');
    assert.equal(changeSafety('momentum.minLiquidityLamports', 50_000_000_000n, 40_000_000_000n), 'riskier');
    assert.equal(changeSafety('paper.pFailBps', 2_000, 3_000), 'safer'); // more pessimistic
    assert.equal(changeSafety('exits.takeProfitBps', 10_000, 20_000), 'neutral');
    assert.equal(changeSafety('risk.tradePctBps', 500, 500), 'neutral');
  });
});

describe('the stored form', () => {
  it('round-trips exactly, lamports as decimal text, in a fixed order', () => {
    const text = encodeTunables(DEFAULT_TUNABLES);
    assert.ok(text.includes('"minLiquidityLamports":"50000000000"'));
    assert.ok(text.startsWith('{"risk":{"tradePctBps":1000,'));
    assert.deepEqual(decodeTunables(text), DEFAULT_TUNABLES);
    assert.equal(encodeTunables(decodeTunables(text)), text);
  });

  it('refuses a stored form that is not exactly right', () => {
    const good = JSON.parse(encodeTunables(DEFAULT_TUNABLES)) as Record<string, Record<string, unknown>>;
    const asNumber = structuredClone(good);
    asNumber['momentum']!['minLiquidityLamports'] = 50_000_000_000;
    const extra = { ...structuredClone(good), modes: {} };
    const outOfBounds = structuredClone(good);
    outOfBounds['risk']!['tradePctBps'] = 5_000;
    for (const bad of ['{', '', 'null', '[]', JSON.stringify(asNumber), JSON.stringify(extra), JSON.stringify(outOfBounds), '{"risk":1}']) {
      assert.throws(() => decodeTunables(bad), ConfigError, bad.slice(0, 40));
    }
    assert.throws(() => decodeTunables(5 as unknown as string), ConfigError);
    assert.throws(() => encodeTunables({ ...DEFAULT_TUNABLES, modes: {} } as unknown as typeof DEFAULT_TUNABLES), ConfigError);
  });
});

describe('helpers', () => {
  it('groups, strategies, reading and replacing one value', () => {
    assert.equal(groupOf('crowdflow.maxRun15mBps'), 'crowdflow');
    assert.equal(strategyOf('crowdflow.maxRun15mBps'), 'crowdflow');
    assert.equal(strategyOf('launch.minHolders'), 'launch');
    assert.equal(strategyOf('momentum.pullbackBps'), 'momentum');
    assert.equal(strategyOf('exits.trailBps'), null);
    assert.equal(strategyOf('risk.tradePctBps'), null);
    const changed = withValue(DEFAULT_TUNABLES, 'risk.tradePctBps', 500);
    assert.equal(changed.risk.tradePctBps, 500);
    assert.equal(DEFAULT_TUNABLES.risk.tradePctBps, 1_000); // the original is untouched
    assert.ok(Object.isFrozen(changed) && Object.isFrozen(changed.risk));
    assert.deepEqual(changedPaths(DEFAULT_TUNABLES, changed), ['risk.tradePctBps']);
    assert.deepEqual(changedPaths(DEFAULT_TUNABLES, DEFAULT_TUNABLES), []);
    assert.throws(() => withValue(DEFAULT_TUNABLES, 'risk.tradePctBps', 1_001), ConfigError);
    assert.throws(() => withValue(DEFAULT_TUNABLES, 'momentum.minLiquidityLamports', 50 as TunableValue), ConfigError);
  });
});

// Phase 3 step 3d-1 (PHASE3_DESIGN s.17.5 and s.17.7, P34): the `safety` group. Each test names the
// planted bug of s.17.7 it is aimed at (P).
const SOL = 1_000_000_000n;
const SAFETY_PATHS = ['safety.maxTop10ShareBps', 'safety.maxCreatorShareBps', 'safety.minLiquidityLamports', 'safety.maxProbeLossBps'] as const;
const LOWER_IS_SAFER = ['safety.maxTop10ShareBps', 'safety.maxCreatorShareBps', 'safety.maxProbeLossBps'] as const;
/** The stored form of the defaults' safety group, exactly: lamports as decimal digits in a string. */
const SAFETY_JSON = '"safety":{"maxTop10ShareBps":3000,"maxCreatorShareBps":500,"minLiquidityLamports":"5000000000","maxProbeLossBps":100}';

/** The stored form of the defaults as a plain, mutable object (what JSON.parse gives). */
function stored(): Record<string, Record<string, unknown>> {
  return JSON.parse(encodeTunables(DEFAULT_TUNABLES)) as Record<string, Record<string, unknown>>;
}

describe('the safety group (3d-1, PHASE3_DESIGN s.17.5)', () => {
  it('its four paths are the last ones, in the order of s.17.5, in the group `safety`', () => {
    assert.deepEqual(TUNABLE_PATHS.slice(-4), [...SAFETY_PATHS]);
    assert.equal(TUNABLE_PATHS.filter((p) => p.startsWith('safety.')).length, 4);
    for (const path of SAFETY_PATHS) {
      assert.ok(isTunablePath(path), path);
      assert.equal(groupOf(path), 'safety', path);
    }
    for (const name of ['safety', 'safety.', 'safety.transferFeeBps', 'safety.maxtop10sharebps', 'safety.minLiquiditySol', 'safety.mode']) {
      assert.equal(isTunablePath(name), false, name);
    }
  });

  it('the rules: the shares and the probe loss lower only, the liquidity raise only; /set either way (P: RAISE_ONLY on a share, LOWER_ONLY on the liquidity)', () => {
    for (const path of LOWER_IS_SAFER) {
      assert.deepEqual({ ...RULES[path] }, { safer: 'down', ai: 'safer', set: 'either' }, path);
    }
    assert.deepEqual({ ...RULES['safety.minLiquidityLamports'] }, { safer: 'up', ai: 'safer', set: 'either' });
    for (const path of SAFETY_PATHS) {
      assert.ok(Object.isFrozen(RULES[path]), path);
    }
  });

  it('the defaults are the placeholders of s.17.5 (D2), each inside its bounds (P: a default outside)', () => {
    assert.deepEqual({ ...DEFAULT_TUNABLES.safety }, {
      maxTop10ShareBps: 3_000, // 30%
      maxCreatorShareBps: 500, // 5%
      minLiquidityLamports: 5n * SOL,
      maxProbeLossBps: 100, // 1%
    });
    assert.equal(typeof DEFAULT_TUNABLES.safety.minLiquidityLamports, 'bigint');
    assert.ok(Object.isFrozen(DEFAULT_TUNABLES.safety));
    for (const path of SAFETY_PATHS) {
      const value = valueAt(DEFAULT_TUNABLES, path);
      const [min, max] = boundsOf(path);
      assert.equal(typeof value, typeof min, path);
      assert.ok(min <= value && value <= max, `${path}: ${String(value)} outside [${String(min)}, ${String(max)}]`);
      assert.equal(inBounds(path, value), true, path);
    }
    assert.deepEqual(checkTunables(DEFAULT_TUNABLES).safety, DEFAULT_TUNABLES.safety);
    // the bounds as boundsOf gives them are the ones of caps.ts
    assert.deepEqual(boundsOf('safety.maxTop10ShareBps'), [1_000, 5_000]);
    assert.deepEqual(boundsOf('safety.maxCreatorShareBps'), [0, 1_000]);
    assert.deepEqual(boundsOf('safety.minLiquidityLamports'), [1n * SOL, 2_000n * SOL]);
    assert.deepEqual(boundsOf('safety.maxProbeLossBps'), [0, 500]);
  });

  it('strategyOf is null for every safety path: a shared group, no strategy owns it', () => {
    for (const path of SAFETY_PATHS) {
      assert.equal(strategyOf(path), null, path);
    }
  });

  it('changeSafety per direction: a lower share or loss is safer, a higher liquidity is safer, equal is neutral', () => {
    assert.equal(changeSafety('safety.maxTop10ShareBps', 3_000, 2_999), 'safer');
    assert.equal(changeSafety('safety.maxTop10ShareBps', 3_000, 3_001), 'riskier');
    assert.equal(changeSafety('safety.maxTop10ShareBps', 3_000, 3_000), 'neutral');
    assert.equal(changeSafety('safety.maxCreatorShareBps', 500, 0), 'safer');
    assert.equal(changeSafety('safety.maxCreatorShareBps', 500, 1_000), 'riskier');
    assert.equal(changeSafety('safety.maxCreatorShareBps', 500, 500), 'neutral');
    assert.equal(changeSafety('safety.maxProbeLossBps', 100, 99), 'safer');
    assert.equal(changeSafety('safety.maxProbeLossBps', 100, 101), 'riskier');
    assert.equal(changeSafety('safety.maxProbeLossBps', 100, 100), 'neutral');
    assert.equal(changeSafety('safety.minLiquidityLamports', 5n * SOL, 5n * SOL + 1n), 'safer');
    assert.equal(changeSafety('safety.minLiquidityLamports', 5n * SOL, 5n * SOL - 1n), 'riskier');
    assert.equal(changeSafety('safety.minLiquidityLamports', 5n * SOL, 5n * SOL), 'neutral');
  });

  it('changeSafety per direction, as a property over every pair of values inside the bounds', () => {
    const numberPath = fc.constantFrom(...LOWER_IS_SAFER);
    fc.assert(
      fc.property(numberPath, fc.nat(), fc.nat(), (path, a, b) => {
        const [min, max] = boundsOf(path) as readonly [number, number];
        const from = min + (a % (max - min + 1));
        const to = min + (b % (max - min + 1));
        const expected = to < from ? 'safer' : to > from ? 'riskier' : 'neutral';
        assert.equal(changeSafety(path, from, to), expected);
      }),
      { numRuns: 500 },
    );
    fc.assert(
      fc.property(fc.bigInt({ min: 1n * SOL, max: 2_000n * SOL }), fc.bigInt({ min: 1n * SOL, max: 2_000n * SOL }), (from, to) => {
        const expected = to > from ? 'safer' : to < from ? 'riskier' : 'neutral';
        assert.equal(changeSafety('safety.minLiquidityLamports', from, to), expected);
      }),
      { numRuns: 500 },
    );
  });

  it('checkTunables and /set take each safety value at its min and max and refuse one past either (P: a max raised by one, a min lowered by one)', () => {
    const edges: ReadonlyArray<readonly [(typeof SAFETY_PATHS)[number], TunableValue, TunableValue]> = [
      ['safety.maxTop10ShareBps', 1_000, 5_000],
      ['safety.maxCreatorShareBps', 0, 1_000],
      ['safety.minLiquidityLamports', 1n * SOL, 2_000n * SOL],
      ['safety.maxProbeLossBps', 0, 500],
    ];
    for (const [path, min, max] of edges) {
      const one = typeof min === 'bigint' ? 1n : 1;
      const above = typeof max === 'bigint' ? max + 1n : (max as number) + 1;
      assert.equal(valueAt(checkTunables(rawWith(path, min)), path), min, path);
      assert.equal(valueAt(checkTunables(rawWith(path, max)), path), max, path);
      assert.throws(() => checkTunables(rawWith(path, above)), ConfigError, `${path} above max`);
      assert.deepEqual(parseTunableValue(path, String(min)), { ok: true, value: min }, path);
      assert.deepEqual(parseTunableValue(path, String(max)), { ok: true, value: max }, path);
      assert.deepEqual(parseTunableValue(path, String(above)), { ok: false, reason: 'out-of-bounds' }, `${path} above max`);
      assert.equal(inBounds(path, above), false, path);
      if (min !== 0) {
        const below = typeof min === 'bigint' ? min - (one as bigint) : (min as number) - 1;
        assert.throws(() => checkTunables(rawWith(path, below)), ConfigError, `${path} below min`);
        assert.deepEqual(parseTunableValue(path, String(below)), { ok: false, reason: 'out-of-bounds' }, `${path} below min`);
        assert.equal(inBounds(path, below), false, path);
      } else {
        // a min of 0: no lower value exists as digits; a sign is not a number
        assert.deepEqual(parseTunableValue(path, '-1'), { ok: false, reason: 'not-a-number' }, path);
        assert.throws(() => checkTunables(rawWith(path, -1)), ConfigError, `${path} below 0`);
      }
    }
  });

  it('the kind of number: bps are numbers, the liquidity bigint lamports; the other kind is refused', () => {
    for (const bad of [5_000_000_000, '5000000000', 5.5e9, -1n, null]) {
      assert.throws(() => checkTunables(rawWith('safety.minLiquidityLamports', bad)), ConfigError, String(bad));
      assert.equal(inBounds('safety.minLiquidityLamports', bad), false, String(bad));
    }
    for (const path of LOWER_IS_SAFER) {
      for (const bad of [100n, '100', 100.5, Number.NaN, null]) {
        assert.throws(() => checkTunables(rawWith(path, bad)), ConfigError, `${path} ${String(bad)}`);
        assert.equal(inBounds(path, bad), false, `${path} ${String(bad)}`);
      }
    }
    // /set: lamports typed as digits become bigint; a count typed as a bigint is not a number
    assert.deepEqual(parseTunableValue('safety.minLiquidityLamports', '5000000000'), { ok: true, value: 5n * SOL });
    assert.deepEqual(parseTunableValue('safety.minLiquidityLamports', 5_000_000_000), { ok: true, value: 5n * SOL });
    assert.deepEqual(parseTunableValue('safety.maxTop10ShareBps', 3_000n), { ok: false, reason: 'not-a-number' });
    for (const bad of ['5 SOL', '5e9', '5000000000.0', '05000000000', ' 5000000000', '0x12a05f200', '-5000000000']) {
      assert.deepEqual(parseTunableValue('safety.minLiquidityLamports', bad), { ok: false, reason: 'not-a-number' }, bad);
    }
  });

  it('a set without the safety group, or with a key missing or extra in it, is refused: fail closed (P: a set without `safety` accepted)', () => {
    const noSafety: Record<string, unknown> = raw();
    delete noSafety['safety'];
    assert.throws(() => checkTunables(noSafety), ConfigError);
    for (const [name, bad] of [['null', null], ['empty', {}], ['a list', []], ['a number', 1], ['text', 'safety']] as const) {
      assert.throws(() => checkTunables({ ...raw(), safety: bad }), ConfigError, name);
    }
    for (const path of SAFETY_PATHS) {
      const missing = raw();
      delete missing['safety']![path.slice('safety.'.length)];
      assert.throws(() => checkTunables(missing), ConfigError, `without ${path}`);
    }
    for (const extraKey of ['transferFeeBps', 'mode', 'minHolders', 'maxtop10sharebps']) {
      const extra = raw();
      extra['safety']![extraKey] = 100;
      assert.throws(() => checkTunables(extra), ConfigError, `with ${extraKey}`);
    }
    // a safety value cannot ride along in another group, nor another group's value in safety
    const misplaced = raw();
    misplaced['launch']!['maxProbeLossBps'] = 100;
    assert.throws(() => checkTunables(misplaced), ConfigError);
    const borrowed = raw();
    borrowed['safety']!['minAgeMs'] = 86_400_000;
    assert.throws(() => checkTunables(borrowed), ConfigError);
  });

  it('the stored form: the group last, the lamports as decimal digits, a round trip exact (P: lamports not as digits)', () => {
    const text = encodeTunables(DEFAULT_TUNABLES);
    assert.ok(text.endsWith(`,${SAFETY_JSON}}`), text.slice(-160));
    assert.ok(text.startsWith('{"risk":{"tradePctBps":1000,')); // every earlier group keeps its place
    const back = decodeTunables(text);
    assert.deepEqual(back, DEFAULT_TUNABLES);
    assert.equal(typeof back.safety.minLiquidityLamports, 'bigint');
    assert.equal(encodeTunables(back), text);
    // at the bounds' ends, the lamports past 2^53 included
    const top = withValue(withValue(DEFAULT_TUNABLES, 'safety.minLiquidityLamports', 2_000n * SOL), 'safety.maxCreatorShareBps', 0);
    const topText = encodeTunables(top);
    assert.ok(topText.includes('"minLiquidityLamports":"2000000000000","maxProbeLossBps":100}}'), topText.slice(-120));
    assert.ok(topText.includes('"maxCreatorShareBps":0,'));
    assert.deepEqual(decodeTunables(topText), top);
  });

  it('the stored form round-trips for any safety values inside the bounds (property)', () => {
    const arb = fc.record({
      maxTop10ShareBps: fc.integer({ min: 1_000, max: 5_000 }),
      maxCreatorShareBps: fc.integer({ min: 0, max: 1_000 }),
      minLiquidityLamports: fc.bigInt({ min: 1n * SOL, max: 2_000n * SOL }),
      maxProbeLossBps: fc.integer({ min: 0, max: 500 }),
    });
    fc.assert(
      fc.property(arb, (safety) => {
        const values = checkTunables({ ...raw(), safety: { ...safety } });
        const text = encodeTunables(values);
        assert.ok(text.endsWith(`"minLiquidityLamports":"${safety.minLiquidityLamports.toString()}","maxProbeLossBps":${safety.maxProbeLossBps}}}`), text.slice(-120));
        const back = decodeTunables(text);
        assert.deepEqual(back, values);
        assert.equal(encodeTunables(back), text);
      }),
      { numRuns: 300 },
    );
  });

  it('a stored set or server file without safety, with a value outside, an extra key or lamports not as digits is refused (fail closed)', () => {
    // a set stored before 3d-1 (the 36 tunables, no safety group) does not load
    const before = stored();
    delete before['safety'];
    assert.throws(() => decodeTunables(JSON.stringify(before)), ConfigError);
    const empty = { ...stored(), safety: {} };
    assert.throws(() => decodeTunables(JSON.stringify(empty)), ConfigError);
    const outside: Array<readonly [string, unknown]> = [
      ['maxTop10ShareBps', 5_001],
      ['maxTop10ShareBps', 999],
      ['maxCreatorShareBps', 1_001],
      ['minLiquidityLamports', '2000000000001'],
      ['minLiquidityLamports', '999999999'],
      ['maxProbeLossBps', 501],
    ];
    for (const [name, value] of outside) {
      const bad = stored();
      bad['safety']![name] = value;
      assert.throws(() => decodeTunables(JSON.stringify(bad)), ConfigError, `${name} ${String(value)}`);
    }
    const extra = stored();
    extra['safety']!['transferFeeBps'] = 0;
    assert.throws(() => decodeTunables(JSON.stringify(extra)), ConfigError);
    for (const notDigits of [5_000_000_000, '5e9', '5000000000.0', '05000000000', ' 5000000000', '0x12a05f200', '-1', '', null]) {
      const bad = stored();
      bad['safety']!['minLiquidityLamports'] = notDigits;
      assert.throws(() => decodeTunables(JSON.stringify(bad)), ConfigError, String(notDigits));
    }
    // a share stored as text is refused too (only the lamports are strings)
    const textShare = stored();
    textShare['safety']!['maxTop10ShareBps'] = '3000';
    assert.throws(() => decodeTunables(JSON.stringify(textShare)), ConfigError);
    // the encoder refuses a set without the group as well
    const { safety, ...withoutSafety } = DEFAULT_TUNABLES;
    void safety;
    assert.throws(() => encodeTunables(withoutSafety as unknown as typeof DEFAULT_TUNABLES), ConfigError);
  });

  it('withValue and changedPaths see the safety values like any other', () => {
    const changed = withValue(DEFAULT_TUNABLES, 'safety.minLiquidityLamports', 10n * SOL);
    assert.equal(changed.safety.minLiquidityLamports, 10n * SOL);
    assert.equal(DEFAULT_TUNABLES.safety.minLiquidityLamports, 5n * SOL);
    assert.ok(Object.isFrozen(changed.safety));
    assert.deepEqual(changedPaths(DEFAULT_TUNABLES, changed), ['safety.minLiquidityLamports']);
    assert.throws(() => withValue(DEFAULT_TUNABLES, 'safety.minLiquidityLamports', 10 as TunableValue), ConfigError);
    assert.throws(() => withValue(DEFAULT_TUNABLES, 'safety.maxProbeLossBps', 501), ConfigError);
    assert.throws(() => withValue(DEFAULT_TUNABLES, 'safety.maxTop10ShareBps', 999), ConfigError);
  });
});
