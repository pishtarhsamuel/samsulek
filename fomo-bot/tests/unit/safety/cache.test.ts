// Step 3e-3 (PHASE3_DESIGN s.18.1, s.18.9; P54, P55, P56): safety/cache.ts, the verdict cache (TTLs, venue and version,
// a wall clock stepped back, voids and generations, 2,048 entries) and the service (the request check, the rule
// snapshot, hits, joins, the queue of 20, FIFO, a vet voided while it runs). Written from the design text before
// src/safety/cache.ts exists (D14). Every key is synthetic.
//
// Readings (vet-reads.test.ts's R1 to R9 apply); this file adds:
// - R16 put's "expired" is judged at the new verdict's checkedAt (the cache has no clock); tests keep away from it.
// - R17 the service's internal reject (a snapshot that throws) is pinned only as verdict 'reject', reason 'internal',
//   busy null, and uncached (the next call reads the snapshot and runs the vet).
// - R18 a busy verdict carries the request's mint, venue and pool; queue-full has checks [] (s.18.9 step 4); voided
//   keeps the vet's checks (step 5).
// - R19 safety/cache.ts exports at run time exactly CACHE_RULES, createSafetyService, createVerdictCache and ttlOf.
// - R20 "one running and 20 waiting": 21 different keys in flight; the 22nd gets queue-full.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as cacheFile from '../../../src/safety/cache.ts';
import { CACHE_RULES, createSafetyService, createVerdictCache, ttlOf, type SafetyService, type VerdictCache } from '../../../src/safety/cache.ts';
import type { DeployWatch } from '../../../src/safety/deploy.ts';
import { checkResult, type CheckResult } from '../../../src/safety/policy.ts';
import type { RuleSnapshot, VetDeps, VetRequest, VetVerdict } from '../../../src/safety/vet.ts';
import type { Venue } from '../../../src/risk/plan.ts';
import {
  VERSION,
  WALL_NOW,
  VSALT,
  deepFrozen,
  mintOf,
  recorder,
  rejectOf,
  rules,
  show,
  vetDeps,
  verdictOf,
  world,
  type Clocks,
  type DepsOpts,
  type World,
} from './vet-fixtures.ts';
import { synthKey } from '../ingest/pool-fixtures.ts';

const settle = async (n = 30): Promise<void> => {
  for (let i = 0; i < n; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

/**
 * The promise's value once it has settled within `rounds` event-loop turns; a failure naming `label` if it is still
 * pending (a gated vet that never ends must fail the test, not hang it: a missing join or a queue that took the
 * request leaves a promise waiting at the closed deploy watch).
 */
async function within<T>(p: Promise<T>, label: string, rounds = 60): Promise<T> {
  const box: { state: 'pending' | 'ok' | 'err'; value?: T; error?: unknown } = { state: 'pending' };
  p.then(
    (value) => {
      box.state = 'ok';
      box.value = value;
    },
    (error: unknown) => {
      box.state = 'err';
      box.error = error;
    },
  );
  for (let i = 0; i < rounds && box.state === 'pending'; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (box.state === 'err') {
    throw box.error;
  }
  assert.equal(box.state, 'ok', `${label}: still pending after ${rounds} event-loop turns`);
  return box.value as T;
}

describe('safety/cache.ts: the file (R19)', () => {
  it('exports at run time exactly CACHE_RULES, createSafetyService, createVerdictCache and ttlOf', () => {
    assert.deepEqual(Object.keys(cacheFile).sort(), ['CACHE_RULES', 'createSafetyService', 'createVerdictCache', 'ttlOf']);
  });

  it('CACHE_RULES: pass 60 s, reject 300 s, error 30 s, a queue of 20, 2,048 entries, frozen', () => {
    assert.deepEqual({ ...CACHE_RULES }, { passMs: 60_000, rejectMs: 300_000, errorMs: 30_000, queue: 20, maxEntries: 2_048 });
    assert.ok(Object.isFrozen(CACHE_RULES));
  });
});

describe('ttlOf (s.18.9, s.5.8)', () => {
  it('pass 60,000; an error among the checks 30,000; reason internal 30,000; any other reject 300,000; busy null (P each)', () => {
    assert.equal(ttlOf(verdictOf()), 60_000);
    assert.equal(ttlOf(rejectOf('read-failed')), 30_000);
    assert.equal(ttlOf(rejectOf('internal')), 30_000);
    assert.equal(ttlOf(rejectOf('internal', { checks: [] })), 30_000, 'reason internal alone');
    assert.equal(ttlOf(rejectOf('too-young')), 300_000);
    // an error after a reject still counts (any result 'error')
    const mixed = rejectOf('too-young', { checks: [checkResult('deploy', 'pass', null, {}), checkResult('venue', 'reject', 'curve-complete', {}), checkResult('age', 'error', 'internal', {})] });
    assert.equal(ttlOf(mixed), 30_000);
    for (const busy of ['queue-full', 'voided'] as const) {
      assert.equal(ttlOf(rejectOf('too-young', { reason: 'busy', busy })), null);
    }
  });
});

describe('createVerdictCache (s.18.9)', () => {
  const POOL_B = synthKey(1, VSALT.other);

  it('a pass is served from checkedAt to checkedAt + 59,999 and not at + 60,000 (P: <= expiresAt)', () => {
    const c = createVerdictCache();
    const v = verdictOf();
    c.put(v);
    assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW, VERSION), v);
    assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW + 59_999, VERSION), v);
    assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW + 60_000, VERSION), null);
  });

  it('each TTL at its edge: an error 29,999 / 30,000, another reject 299,999 / 300,000', () => {
    for (const [v, life] of [
      [rejectOf('read-failed'), 30_000],
      [rejectOf('internal'), 30_000],
      [rejectOf('too-young'), 300_000],
    ] as const) {
      const c = createVerdictCache();
      c.put(v);
      assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW + life - 1, VERSION), v, show(v.reason));
      assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW + life, VERSION), null);
    }
  });

  it('a wall clock stepped back before checkedAt is a miss (P: only expiresAt checked)', () => {
    const c = createVerdictCache();
    const v = verdictOf();
    c.put(v);
    assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW - 1, VERSION), null);
  });

  it('another version or another venue is a miss (P: the version ignored, the venue ignored)', () => {
    const c = createVerdictCache();
    const v = verdictOf();
    c.put(v);
    assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW, 'r1-0000000000000000'), null);
    assert.equal(c.get(v.mint, v.pool, 'pump-curve', WALL_NOW, VERSION), null);
    assert.equal(c.get(v.mint, POOL_B, 'pumpswap', WALL_NOW, VERSION), null, 'keyed by mint and pool');
    assert.equal(c.get(mintOf(9), v.pool, 'pumpswap', WALL_NOW, VERSION), null);
  });

  it('busy verdicts are never stored (P)', () => {
    const c = createVerdictCache();
    for (const busy of ['queue-full', 'voided'] as const) {
      const v = rejectOf('too-young', { reason: 'busy', busy, expiresAt: WALL_NOW + 300_000 });
      c.put(v);
      assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW, VERSION), null);
    }
  });

  it('a later put of the same mint and pool replaces the entry', () => {
    const c = createVerdictCache();
    c.put(rejectOf('too-young'));
    const v = verdictOf({ checkedAt: WALL_NOW + 10 });
    c.put(v);
    assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW + 20, VERSION), v);
  });

  it('voidVenue drops only that venue\'s entries and raises only its generation; voidAll drops all and raises the global one (P: every venue voided)', () => {
    const c = createVerdictCache();
    const swap = verdictOf({}, 0);
    const curve = verdictOf({ venue: 'pump-curve' }, 1);
    c.put(swap);
    c.put(curve);
    assert.deepEqual(c.generation('pumpswap'), { venue: 0, all: 0 });
    c.voidVenue('pumpswap');
    assert.equal(c.get(swap.mint, swap.pool, 'pumpswap', WALL_NOW, VERSION), null);
    assert.equal(c.get(curve.mint, curve.pool, 'pump-curve', WALL_NOW, VERSION), curve);
    assert.deepEqual([c.generation('pumpswap'), c.generation('pump-curve')], [
      { venue: 1, all: 0 },
      { venue: 0, all: 0 },
    ]);
    c.voidAll();
    assert.equal(c.get(curve.mint, curve.pool, 'pump-curve', WALL_NOW, VERSION), null);
    assert.deepEqual([c.generation('pumpswap'), c.generation('pump-curve')], [
      { venue: 1, all: 1 },
      { venue: 0, all: 1 },
    ]);
  });

  it('2,048 entries: the 2,049th evicts the oldest only (P: unbounded, the newest evicted)', () => {
    const c = createVerdictCache();
    const all: VetVerdict[] = [];
    for (let i = 0; i < 2_048; i += 1) {
      const v = verdictOf({ pool: synthKey(i, VSALT.other) }, i);
      all.push(v);
      c.put(v);
    }
    const live = (v: VetVerdict): boolean => c.get(v.mint, v.pool, 'pumpswap', WALL_NOW + 1, VERSION) === v;
    assert.ok(all.every(live));
    const extra = verdictOf({ pool: synthKey(5_000, VSALT.other) }, 5_000);
    c.put(extra);
    assert.ok(live(extra));
    assert.equal(live(all[0] as VetVerdict), false);
    assert.ok(all.slice(1).every(live));
  });

  // (main session, for coverage) hostile input never throws out of ttlOf, get or put
  it('hostile input: ttlOf null on a non-verdict or a throwing field; get and put never throw, and a hostile put stores nothing', () => {
    assert.equal(ttlOf({ ...verdictOf(), verdict: 'maybe' } as unknown as VetVerdict), null);
    assert.equal(ttlOf({ ...rejectOf('too-young'), checks: 'x' } as unknown as VetVerdict), null);
    const throwing = Object.defineProperty({ ...verdictOf() }, 'verdict', {
      get: () => {
        throw new Error('verdict');
      },
    });
    assert.equal(ttlOf(throwing as unknown as VetVerdict), null);
    const c = createVerdictCache();
    const badKey = {
      [Symbol.toPrimitive]: () => {
        throw new Error('key');
      },
    };
    assert.equal(c.get(badKey as unknown as VetVerdict['mint'], badKey as unknown as VetVerdict['pool'], 'pumpswap', WALL_NOW, VERSION), null);
    const v = verdictOf();
    const hostile = Object.defineProperty({ ...v }, 'mint', {
      get: () => {
        throw new Error('mint');
      },
    });
    assert.doesNotThrow(() => c.put(hostile as unknown as VetVerdict));
    assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW, VERSION), null, 'nothing stored');
    c.put(v);
    assert.equal(c.get(v.mint, v.pool, 'pumpswap', WALL_NOW, VERSION), v);
  });

  it('put drops expired entries before evicting a live one (R16)', () => {
    // (main session, after the planted-bug run: with the expired entry also the oldest, evicting the oldest looked the
    // same) the oldest entry is live (a 300 s reject); the expired one (30 s) comes second
    const c = createVerdictCache();
    const first = rejectOf('too-young', { pool: synthKey(0, VSALT.other) }, 0); // live until WALL_NOW + 300,000
    c.put(first);
    const old = rejectOf('read-failed', { pool: synthKey(1, VSALT.other), checkedAt: WALL_NOW + 1 }, 1); // 30 s
    c.put(old);
    const later = WALL_NOW + 100_000;
    const rest: VetVerdict[] = [first];
    for (let i = 2; i < 2_048; i += 1) {
      const v = verdictOf({ pool: synthKey(i, VSALT.other), checkedAt: later }, i);
      rest.push(v);
      c.put(v);
    }
    const extra = verdictOf({ pool: synthKey(6_000, VSALT.other), checkedAt: later }, 6_000);
    c.put(extra);
    assert.ok([...rest, extra].every((v) => c.get(v.mint, v.pool, 'pumpswap', later + 1, VERSION) === v), 'no live entry evicted');
  });
});

// ---------------------------------------------------------------- the service

interface Gate {
  readonly deploy: DeployWatch;
  readonly asked: Venue[];
  waiting(): number;
  release(result?: CheckResult): void;
}

/** A deploy watch whose checks wait until released, one by one in order (a vet held at its first step). */
function gate(): Gate {
  const waiters: ((r: CheckResult) => void)[] = [];
  const asked: Venue[] = [];
  return {
    asked,
    deploy: {
      check: (venue) => {
        asked.push(venue);
        return new Promise<CheckResult>((resolve) => waiters.push(resolve));
      },
      latched: () => Object.freeze([]),
    },
    waiting: () => waiters.length,
    release: (result = checkResult('deploy', 'pass', null, { programs: 3 })) => {
      const next = waiters.shift();
      assert.ok(next !== undefined, 'release: no vet is waiting at the deploy watch (the next vet never started)');
      next(result);
    },
  };
}

interface Svc {
  readonly service: SafetyService;
  readonly cache: VerdictCache;
  readonly worlds: World[];
  readonly g: Gate;
  readonly snapshots: { n: number; throws: boolean; version: string };
  readonly clocks: Clocks;
  readonly order: string[];
  readonly rec: ReturnType<typeof recorder>;
  req(i: number, venue?: 'pump-curve' | 'pumpswap'): VetRequest;
}

/**
 * A service over worlds 0..n-1 (curves by default; PumpSwap pools when asked), one recording client over all of them,
 * a gated deploy watch, first-seen null by default (every vet ends at 'age', cacheable for 300 s) and a counting rule
 * source. `order` lists the mints in the order their vets reached 'age' (one at a time, so the run order).
 */
function svc(n: number, o: DepsOpts & { readonly gated?: boolean; readonly venue?: 'pump-curve' | 'pumpswap' } = {}): Svc {
  const venue = o.venue ?? 'pump-curve';
  const worlds = Array.from({ length: n }, (_v, i) => world({ venue, index: i }));
  const first = worlds[0] as World;
  const merged = new Map(worlds.flatMap((w) => [...w.chain]));
  const rec = recorder({ ...first, chain: merged });
  const g = gate();
  const order: string[] = [];
  const clocks = o.clocks ?? { mono: 10_000_000, wall: WALL_NOW };
  const d = vetDeps(
    first,
    {
      ...(o.gated === false ? {} : { deploy: g.deploy }),
      clocks,
      firstSeen: (mint) => {
        order.push(mint);
        return o.firstSeen === undefined ? null : o.firstSeen(mint);
      },
      ...(o.probe === undefined ? {} : { probe: o.probe }),
      ...(o.layoutNewer === undefined ? {} : { layoutNewer: o.layoutNewer }),
    },
    rec,
  );
  const { voidVenues: _ours, ...rest } = d.deps; // the service brings its own (s.18.9)
  void _ours;
  const snapshots = { n: 0, throws: false, version: VERSION };
  const cache = createVerdictCache();
  const service = createSafetyService(rest as Omit<VetDeps, 'voidVenues'>, {
    snapshot: (): RuleSnapshot => {
      snapshots.n += 1;
      if (snapshots.throws) {
        throw new Error('settings unreadable');
      }
      return rules(undefined, snapshots.version);
    },
  }, cache);
  return { service, cache, worlds, g, snapshots, clocks, order, rec, req: (i, v = venue) => (worlds[i] as World).request.venue === v ? (worlds[i] as World).request : { ...(worlds[i] as World).request, venue: v } };
}

const isVerdict = (x: VetVerdict | 'bad-request'): x is VetVerdict => typeof x === 'object';

describe('the service: the request, the snapshot, hits (s.18.9 steps 1 and 2; P56)', () => {
  it('a malformed request is \'bad-request\', before the snapshot and any read (P56)', async () => {
    const s = svc(1, { gated: false });
    const good = s.req(0);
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
      assert.equal(await s.service.vet(r as VetRequest), 'bad-request', show(r));
    }
    assert.equal(s.snapshots.n, 0);
    assert.deepEqual(s.rec.calls, []);
  });

  it('a snapshot that throws: a reject \'internal\', uncached; the next call reads it again and vets (R17)', async () => {
    const s = svc(1, { gated: false });
    s.snapshots.throws = true;
    const v = await s.service.vet(s.req(0));
    assert.ok(isVerdict(v));
    assert.deepEqual([v.verdict, v.reason, v.busy], ['reject', 'internal', null]);
    assert.deepEqual(s.rec.calls, []);
    s.snapshots.throws = false;
    const again = await s.service.vet(s.req(0));
    assert.ok(isVerdict(again));
    assert.equal(again.reason, 'too-young');
    assert.equal(s.snapshots.n, 2);
  });

  it('a hit returns the same object at once, with no vet; the snapshot is read on each call (P: no hit, the version not checked)', async () => {
    const s = svc(1, { gated: false });
    const v = await s.service.vet(s.req(0));
    const calls = s.rec.calls.length;
    s.clocks.wall += 299_999;
    const hit = await s.service.vet(s.req(0));
    assert.equal(hit, v);
    assert.equal(s.rec.calls.length, calls);
    assert.equal(s.snapshots.n, 2);
    s.snapshots.version = 'r1-1111111111111111';
    const changed = await s.service.vet(s.req(0));
    assert.ok(isVerdict(changed) && changed !== v && changed.ruleVersion === 'r1-1111111111111111');
  });

  it('a verdict is cached only by its TTL: a pass for 60 s (with the stub probe and a first-seen)', async () => {
    const s = svc(1, { gated: false, firstSeen: () => 1_000 });
    const v = await s.service.vet(s.req(0));
    assert.ok(isVerdict(v) && v.verdict === 'pass', show(isVerdict(v) ? v.checks : v));
    s.clocks.wall += 59_999;
    assert.equal(await s.service.vet(s.req(0)), v);
    s.clocks.wall += 1;
    assert.notEqual(await s.service.vet(s.req(0)), v);
  });
});

describe('the service: joins, the queue, FIFO (s.18.9 steps 3 to 5)', () => {
  it('the same request while it runs joins it: one vet, the same object (P: two vets)', async () => {
    const s = svc(1);
    const a = s.service.vet(s.req(0));
    const b = s.service.vet(s.req(0));
    await settle();
    assert.equal(s.g.waiting(), 1);
    s.g.release();
    const va = await within(a, 'the running vet');
    const vb = await within(b, 'the second call (P: two vets, the second queued behind the first)');
    assert.equal(va, vb);
    assert.deepEqual(s.order, [s.worlds[0]?.mint]);
    assert.equal(s.g.waiting(), 0);
  });

  it('one running and 20 waiting: the next new request is busy queue-full, checks [], uncached; a join still joins (R20; P: joins take a slot, 19 or 21)', async () => {
    const s = svc(23);
    const running = Array.from({ length: 21 }, (_v, i) => s.service.vet(s.req(i)));
    await settle();
    assert.equal(s.g.waiting(), 1, 'one vet at a time');
    const joined = s.service.vet(s.req(20)); // the last waiting one: joins, takes no slot
    const full = await within(s.service.vet(s.req(21)), 'the 22nd request (P: a queue of 21 took it)');
    assert.ok(isVerdict(full));
    assert.deepEqual([full.verdict, full.reason, full.busy, full.checks, full.expiresAt === full.checkedAt], ['reject', 'busy', 'queue-full', [], true]);
    assert.deepEqual([full.mint, full.pool, full.venue], [s.worlds[21]?.mint, s.worlds[21]?.pool, 'pump-curve']);
    for (let i = 0; i < 21; i += 1) {
      s.g.release();
      await settle();
    }
    const out = await within(Promise.all(running), 'the 21 vets');
    assert.equal(await within(joined, 'the join of a queued request'), out[20]);
    // FIFO: the vets ran in the order they were asked
    assert.deepEqual(
      s.order,
      s.worlds.slice(0, 21).map((w) => w.mint),
    );
    // queue-full was not cached: the same request now runs a vet
    const again = s.service.vet(s.req(21));
    await settle();
    s.g.release();
    const v = await within(again, 'the uncached request\'s vet');
    assert.ok(isVerdict(v) && v.reason === 'too-young' && v.busy === null);
  });

  it('a verdict\'s checkedAt is when its vet starts running, not when it was queued (P54)', async () => {
    const s = svc(2);
    const a = s.service.vet(s.req(0));
    const b = s.service.vet(s.req(1));
    await settle();
    s.clocks.wall += 5_000;
    s.g.release();
    await settle();
    s.clocks.wall += 7_000;
    s.g.release();
    const [va, vb] = await within(Promise.all([a, b]), 'both vets');
    assert.ok(isVerdict(va) && isVerdict(vb));
    assert.equal(va.checkedAt, WALL_NOW);
    assert.equal(vb.checkedAt, WALL_NOW + 5_000);
  });

  it('the service never throws and never rejects, whatever the deps do', async () => {
    const s = svc(1, { gated: false });
    const broken = createSafetyService(
      {
        ...(vetDeps(world()).deps as Omit<VetDeps, 'voidVenues'>),
        client: {
          accounts: () => {
            throw new Error('x');
          },
          programAccounts: () => {
            throw new Error('y');
          },
        },
        wall: {
          now: () => {
            throw new Error('clock');
          },
        },
      } as Omit<VetDeps, 'voidVenues'>,
      {
        snapshot: () => {
          throw new Error('rules');
        },
      },
      s.cache,
    );
    const v = await broken.vet(s.req(0));
    assert.ok(isVerdict(v) && v.verdict === 'reject');
  });

  // (main session, after the planted-bug run: a cache that throws inside the runner left the queue stuck)
  it('a cache that throws while a vet runs: that vet is a reject \'internal\' and the next vet still runs (P: the throw escapes the runner)', async () => {
    const s = svc(2, { gated: false });
    let gens = 0;
    const hostile: VerdictCache = {
      get: () => null,
      put: () => undefined,
      voidVenue: () => undefined,
      voidAll: () => undefined,
      generation: () => {
        gens += 1;
        throw new Error('cache broken');
      },
    };
    const { voidVenues: _ours, ...rest } = vetDeps(s.worlds[0] as World, { clocks: s.clocks }, s.rec).deps;
    void _ours;
    const service = createSafetyService(rest as Omit<VetDeps, 'voidVenues'>, { snapshot: () => rules(undefined, VERSION) }, hostile);
    for (const i of [0, 1]) {
      const v = await within(service.vet(s.req(i)), `vet ${i} (P: the runner stopped)`);
      assert.ok(isVerdict(v), show(v));
      assert.deepEqual([v.verdict, v.reason, v.busy, v.checks], ['reject', 'internal', null, []], show(v));
    }
    assert.equal(gens, 2, 'each vet reached the runner');
  });

  // (main session, for coverage) the service's other guards
  it('a cache whose get or voids throw, or a snapshot version that is no string: a reject \'internal\' with no read; voidVenue and voidAll never throw', async () => {
    const s = svc(1, { gated: false });
    const hostile: VerdictCache = {
      get: () => {
        throw new Error('get');
      },
      put: () => undefined,
      voidVenue: () => {
        throw new Error('void');
      },
      voidAll: () => {
        throw new Error('all');
      },
      generation: () => Object.freeze({ venue: 0, all: 0 }),
    };
    const { voidVenues: _ours, ...rest } = vetDeps(s.worlds[0] as World, { clocks: s.clocks }, s.rec).deps;
    void _ours;
    const deps = rest as Omit<VetDeps, 'voidVenues'>;
    const service = createSafetyService(deps, { snapshot: () => rules(undefined, VERSION) }, hostile);
    const v = await within(service.vet(s.req(0)), 'a throwing get');
    assert.ok(isVerdict(v), show(v));
    assert.deepEqual([v.verdict, v.reason, v.busy, v.checks, v.ruleVersion], ['reject', 'internal', null, [], VERSION]);
    assert.doesNotThrow(() => {
      service.voidVenue('pumpswap');
      service.voidAll();
    });
    const odd = createSafetyService(deps, { snapshot: () => ({ ...rules(undefined, VERSION), version: 7 as unknown as string }) }, createVerdictCache());
    const w = await within(odd.vet(s.req(0)), 'a version that is no string');
    assert.ok(isVerdict(w), show(w));
    assert.deepEqual([w.verdict, w.reason, w.checks, w.ruleVersion], ['reject', 'internal', [], '']);
    assert.deepEqual(s.rec.calls, []);
  });

  // (main session, after the planted-bug run) the internal verdict of an unreadable snapshot is not cached: it must
  // not replace the entry of the same mint and pool that was there
  it('a snapshot that throws does not replace a cached verdict: the next normal call is still a hit (P: the internal verdict cached)', async () => {
    const s = svc(1, { gated: false });
    const v = await s.service.vet(s.req(0));
    assert.ok(isVerdict(v) && v.reason === 'too-young', show(v));
    const calls = s.rec.calls.length;
    s.snapshots.throws = true;
    const failed = await s.service.vet(s.req(0));
    assert.ok(isVerdict(failed) && failed.reason === 'internal');
    s.snapshots.throws = false;
    s.clocks.wall += 1_000;
    assert.equal(await s.service.vet(s.req(0)), v);
    assert.equal(s.rec.calls.length, calls, 'no new read');
  });
});

describe('the service: a vet voided while it runs (s.18.9 step 5, P55)', () => {
  it('voidVenue of its venue during the vet: busy voided for it and every joiner (the same object), expiresAt = checkedAt, checks kept, uncached', async () => {
    const s = svc(1);
    const a = s.service.vet(s.req(0));
    const b = s.service.vet(s.req(0));
    await settle();
    s.service.voidVenue('pump-curve');
    s.g.release();
    const va = await within(a, 'the voided vet');
    const vb = await within(b, 'its joiner (P: no join)');
    assert.ok(isVerdict(va));
    assert.equal(va, vb);
    assert.deepEqual([va.verdict, va.reason, va.busy, va.expiresAt], ['reject', 'busy', 'voided', va.checkedAt]);
    assert.ok(va.checks.some((c) => c.name === 'age' && c.code === 'too-young'), 'the vet\'s checks kept for the counts');
    assert.ok(deepFrozen(va));
    const again = s.service.vet(s.req(0));
    await settle();
    assert.equal(s.g.waiting(), 1, 'not cached: a new vet');
    s.g.release();
    assert.equal(((await within(again, 'the new vet')) as VetVerdict).busy, null);
  });

  it('voidAll during the vet voids it too; a void of the other venue does not (P: any void, the global one ignored)', async () => {
    const s = svc(1);
    const a = s.service.vet(s.req(0));
    await settle();
    s.service.voidVenue('pumpswap');
    s.g.release();
    assert.equal(((await within(a, 'the vet')) as VetVerdict).busy, null);
    s.clocks.wall += 400_000; // past the cached reject
    const b = s.service.vet(s.req(0));
    await settle();
    s.service.voidAll();
    s.g.release();
    assert.equal(((await within(b, 'the vet')) as VetVerdict).busy, 'voided');
  });

  it('the generations are read when the vet starts: a void while it waits in the queue does not void it (P: read at queue time)', async () => {
    const s = svc(2);
    const a = s.service.vet(s.req(0));
    const b = s.service.vet(s.req(1));
    await settle();
    s.service.voidVenue('pump-curve'); // a runs: voided; b waits: not
    s.g.release();
    await settle();
    s.g.release();
    const [va, vb] = await within(Promise.all([a, b]), 'both vets');
    assert.deepEqual([(va as VetVerdict).busy, (vb as VetVerdict).busy], ['voided', null]);
  });

  it('the vet\'s own voidVenues (a newer layout) go to the cache: its venue\'s entries dropped, the vet itself returned voided', async () => {
    const s = svc(2, { gated: false });
    const cached = await s.service.vet(s.req(1));
    assert.ok(isVerdict(cached) && cached.reason === 'too-young');
    // world 0 becomes a curve of a newer layout
    const newer = world({ venue: 'pump-curve', index: 0, curveLen: 207 });
    for (const [k, a] of newer.chain) {
      s.rec.w.chain.set(k, a);
    }
    const v = await s.service.vet(s.req(0));
    assert.ok(isVerdict(v));
    assert.deepEqual([v.busy, v.reason], ['voided', 'busy']);
    assert.ok(v.checks.some((c) => c.code === 'layout-newer'));
    assert.notEqual(await s.service.vet(s.req(1)), cached, 'the curve venue\'s entries were dropped');
  });

  it('a cached verdict of one venue is not served after voidVenue of it', async () => {
    const s = svc(1, { gated: false });
    const v = await s.service.vet(s.req(0));
    s.service.voidVenue('pump-curve');
    assert.notEqual(await s.service.vet(s.req(0)), v);
  });
});
