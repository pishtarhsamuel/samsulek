// The data plane at work (PHASE3_DESIGN s.21.2, s.21.3, s.21.6, s.21.7, s.21.12's 3h-5 list; C106, C111, P132): one of each
// part, the four loops, what they ask of the provider and what they do with it when it is late, broken or silent. The
// report and the two-hour run are in data-plane-report.test.ts. The real parts over the fake provider of
// data-plane-world.ts: a hand clock, no network, no key. Written before createDataPlane exists (D14).
//
// Planted bugs (s.21.12's P marks, and more of the kind) and the tests that catch them:
// - a read or a timer before start(), a second set of loops: 'before start()', 'a second start()';
// - work after stop(): 'stop() is final', 'stopped in its backoff';
// - two governors, two books, the wrong clock: 'one of each part';
// - simulate handed to the vet, the pool reader or a loop (C106): 'only the probe gets the whole client' (at run time) and
//   'the client's name' (in the source: a loop is a closure, so nobody outside sees what it holds);
// - notes drained and judged while the feed is null (P): 'notes that come while the feed is null wait'; a null that one tick
//   alone saw left untold (P132): 'a null that one tick alone saw';
// - `done` not called when the read threw (R194): 'a P0 read that throws', 'a P3 read that throws';
// - a P3 job on the strength of the check before the block: 'blocked';
// - an audit against the slot at the page's start, an AuditResult given to every step (P): 'the audit';
// - a settings change that leaves the cache, or a cache emptied at every look: 'a settings change';
// - a second first-seen book (C111): 'one book'; a segment, a book or a clock that crowd() does not get: 'crowd()'.
//
// Readings (from R270; the design is silent, or its words allow two things):
// - R270: "every 10 s" and "every 60 s" are counted from start(), by a loop of 1 s that can be late: 1 s of slack each.
// - R271: a read that throws is a failed job (R194) and also a throw of its loop, as s.21.14 item 3 says: DATA_STALE, and the
//   alert health-loop-bug. What the audit makes of a marker page whose read threw is not pinned.
// - R272: settings that cannot be read at the 10 s look are a throw of the health loop, no change and no void.
// - R273: a P0 page of answers can end the block and still be no good check (HTTP 200 with an error in it): the P0 plan's
//   clock and rent go on then (R185), nothing at P3 does until the next good one.
// - R274: "the last 15 minutes" of `crowd` are the flow book's: its windows end 10 s before now (settleMs), so a trade counts
//   from 10 s to 910 s after the drain that took it. In its first 10 s the coin has a snapshot, its windows still empty; at
//   899 s it has one with the trade in it; after 910 s it is null. Between 900 and 910 s both answers are accepted.
// - R275: `auditAgeMs` is the age of the last audit with a coverage, from the end of its marker page (s.5.3); null before.
// - R276: s.21.2 has the client in one const: every use of that name is the probe's field or a call of one of its reads.
// - R282: a missing part is one that is undefined, null or without the members its type names: for the slot feed both of its
//   methods. The endpoint is only looked at for being there.
// - R780: since step 3k-10 (s.24.32) `drop()` ends every connection of the group at once, so each test that lost "the
//   connection" loses the whole stream as before; one connection alone is data-plane-feeds.test.ts's. A trade comes once per
//   connection: `ingest.accepted` counts it once, `ingest.notes` each copy.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as planeFile from '../../../src/app/data-plane.ts';
import type { DataPlaneOptions } from '../../../src/app/data-plane.ts';
import type { HealthSources } from '../../../src/app/health.ts';
import type { Loop, LoopName, LoopOptions } from '../../../src/app/loops.ts';
import { rentFormula } from '../../../src/chain/decode.ts';
import { GROUP_RULES } from '../../../src/chain/ws-group.ts';
import { DEFAULT_TUNABLES } from '../../../src/config/tunables.ts';
import { slot } from '../../../src/core/solana.ts';
import { FOMO } from '../../../src/fomo/addresses.ts';
import type { SignalInput } from '../../../src/fomo/anchors.ts';
import type { AuditInput, AuditSegment, auditOf } from '../../../src/fomo/audit.ts';
import { addr } from '../fomo/flow-fixtures.ts';
import { poolAnswer, poolOf } from '../ingest/notes-fixtures.ts';
import { acct } from '../ingest/pool-fixtures.ts';
import { bytesOf, tunablesWith, world as vetWorld, type World } from '../safety/vet-fixtures.ts';
import {
  M0, MINTS, TIMEOUT, TOO_LARGE, USERS, heard, isClock, isPage, isPoll, keysAsked, nodeError, pageAsked, planeWorld, result, slotAt, spiedPlane, status, traffic, type Knobs, type Made, type PlaneWorld, type Sent,
} from './data-plane-world.ts';

const { PLANE_RULES, createDataPlane } = planeFile;
const FEEDS = GROUP_RULES.feeds;
const SIGNATURES = 'getSignaturesForAddress';
const RENT = 'getMinimumBalanceForRentExemption';
const ACCOUNTS = 'getMultipleAccounts';
/** By then every breaker of the start but FOMO_SIGNAL and RPC_ERRORS is over (s.21.5). */
const CALM = 370_000;

/** A plane that has run for `ms`. */
async function started(ms: number, over: Partial<Knobs> = {}, change?: (o: DataPlaneOptions) => DataPlaneOptions): Promise<PlaneWorld> {
  const w = planeWorld(planeFile, over, change);
  w.plane.start();
  await w.until(ms);
  return w;
}
const timesOf = (list: readonly Sent[]): readonly number[] => list.map((s) => s.at - M0);
const near = (got: number | undefined, from: number, to: number, what: string): void => {
  assert.ok(got !== undefined && got >= from && got <= to, `${what}: ${String(got)} is not from ${String(from)} to ${String(to)}`);
};
const mintAt = (i: number) => addr(MINTS[i] as Uint8Array);
/** The accounts of these vets' coins, on the chain. */
const serve = (w: PlaneWorld, ...worlds: readonly World[]): void => {
  for (const v of worlds) {
    for (const [k, a] of v.chain) {
      w.chain.set(k, a);
    }
  }
};
const vet = async (w: PlaneWorld, v: World) => {
  const p = w.plane.safety.vet(v.request);
  await w.advance(1_000);
  const got = await p;
  assert.ok(typeof got === 'object', 'a verdict');
  return got;
};

describe('PLANE_RULES and construction', () => {
  it('the numbers of s.21.3 and s.21.6, frozen', () => {
    assert.deepEqual({ ...PLANE_RULES }, { tickMs: 250, secondMs: 1_000, p0Ms: 100, tipMs: 25, notesPerTick: 100, signalMs: 10_000, sampleMs: 60_000, stuckMs: 60_000, auditsKept: 720, quietLooks: 3_600, quietToldMs: 86_400_000 });
    assert.ok(Object.isFrozen(PLANE_RULES));
  });

  it('a TypeError for each missing part, and for a part without its member; nothing was asked by then', () => {
    const w = planeWorld(planeFile);
    const good = w.options;
    assert.doesNotThrow(() => createDataPlane(good));
    const parts: readonly (keyof DataPlaneOptions)[] = ['endpoint', 'transport', 'feed', 'timers', 'mono', 'rawWall', 'clock', 'time', 'slotFeed', 'latch', 'alerts', 'log', 'tagger', 'random', 'records', 'tunables', 'openPositions'];
    assert.deepEqual([...parts].sort(), Object.keys(good).sort());
    for (const part of parts) {
      // null is an answer for the records (step 3i-4, s.22.5): nothing is stored; a forgotten one is refused
      for (const bad of [undefined, ...(part === 'records' ? [] : [null]), ...(part === 'endpoint' ? [] : [{}])]) {
        assert.throws(() => createDataPlane({ ...good, [part]: bad } as unknown as DataPlaneOptions), TypeError, `${part}: ${String(bad)}`);
      }
    }
    for (const change of [
      ...(['endpoint', 'transport', 'socket'] as const).flatMap((k) => [{ feed: { ...good.feed, [k]: undefined } }, { feed: { ...good.feed, [k]: null } }, { feed: { ...good.feed, [k]: true } }]),
      { feed: { ...good.feed, endpoint: good.endpoint } }, // two words of one node are one word
      { feed: { ...good.feed, mode: 'blocks' } },
      { timers: { after: good.timers.after } },
      { timers: { timeoutSignal: good.timers.timeoutSignal } },
      { time: { guard: good.time.guard } },
      { time: { note: good.time.note } },
      { time: { guard: {}, note: good.time.note } },
      { time: { guard: { verdict: good.time.guard.verdict }, note: good.time.note } }, // the hours are loaded only by `trusted` (s.22.6)
      { time: { guard: { trusted: good.time.guard.trusted }, note: good.time.note } },
      { slotFeed: { currentSlot: good.slotFeed.currentSlot } },
      { slotFeed: { report: good.slotFeed.report } },
      ...(['verdict', 'sample', 'hours', 'readHours'] as const).flatMap((k) => [{ records: { ...good.records, [k]: undefined } }, { records: { ...good.records, [k]: true } }]),
    ]) {
      assert.throws(() => createDataPlane({ ...good, ...change } as unknown as DataPlaneOptions), TypeError, JSON.stringify(Object.entries(change).map(([k, v]) => [k, Object.keys(v)])));
    }
    const { records: _r, ...without } = good;
    void _r;
    assert.throws(() => createDataPlane(without as unknown as DataPlaneOptions), TypeError, 'the field left out');
    assert.throws(() => createDataPlane({ ...good, records: false } as unknown as DataPlaneOptions), TypeError);
    assert.doesNotThrow(() => createDataPlane({ ...good, records: null }));
    assert.deepEqual([w.sent.length, w.tipSent.length, w.sockets.length, w.timers()], [0, 0, 0, 0]);
  });

  it('before start() nothing is asked, no timer is set and no socket opened, for ten minutes; entries are off (null beats)', async () => {
    const w = planeWorld(planeFile);
    assert.equal(w.timers(), 0);
    await w.until(600_000);
    assert.deepEqual([w.sent.length, w.tipSent.length, w.sockets.length, w.timers()], [0, 0, 0, 0]);
    assert.ok(w.open().includes('DATA_STALE'));
    const r = w.report();
    assert.deepEqual([r.runMs, r.loops.tick.steps, r.loops.health.steps, r.loops.p0.steps, r.loops.p3.steps, r.loops.tip.steps], [0, 0, 0, 0, 0, 0]);
    assert.ok(Object.isFrozen(w.plane));
  });

  it('a second start() does nothing: one group of sockets, one of each loop (P: two sets of loops)', async () => {
    const w = planeWorld(planeFile);
    w.plane.start();
    const timers = w.timers();
    w.plane.start();
    assert.equal(w.timers(), timers);
    await w.until(5_000);
    w.plane.start();
    await w.until(10_100);
    assert.equal(w.sockets.length, FEEDS);
    const { tick, health, p0, p3, tip } = w.report().loops;
    assert.deepEqual([tick.steps, health.steps], [41, 11]);
    near(p0.steps, 95, 101, 'p0'); // every 100 ms, from the end of each step
    near(p3.steps, 9, 11, 'p3');
    near(tip.steps, 380, 401, 'tip'); // every 25 ms (P319)
    assert.equal(w.asked('getGenesisHash').length, 1);
    assert.equal(w.tipSent.filter((s) => s.method === 'getGenesisHash').length, 1);
    assert.equal(w.report().runMs, 10_100, 'from the first start');
  });
});

describe('one of each part, wired together (s.21.2)', () => {
  /** A plane made by a copy that tells what it makes; the read client is seen through a proxy that keeps the names read. */
  async function told(): Promise<{ readonly w: PlaneWorld; readonly made: Made[]; readonly read: Set<string>; readonly calls: Set<string>; readonly charged: (readonly [object, number])[]; readonly of: (maker: string, n?: number, among?: number) => Made }> {
    const made: Made[] = [];
    const read = new Set<string>();
    const calls = new Set<string>();
    const charged: (readonly [object, number])[] = [];
    const copy = await spiedPlane((maker, real, args) => {
      let out = real(...args);
      if (maker === 'createReadClient') {
        const whose = (args[0] as { readonly endpoint: { readonly id: string } }).endpoint.id === 'public-mainnet' ? '' : 'tip ';
        out = new Proxy({ ...(out as object) }, {
          get: (t, k) => {
            read.add(`${whose}${String(k)}`);
            const f = Reflect.get(t, k) as unknown;
            return typeof f !== 'function'
              ? f
              : (...a: readonly unknown[]): unknown => {
                  const { priority = '-', feature = '-' } = (a.at(-1) ?? {}) as { readonly priority?: string; readonly feature?: string };
                  calls.add(`${whose}${String(k)} ${priority} ${feature}`);
                  return (f as (...x: readonly unknown[]) => unknown)(...a);
                };
          },
        });
      }
      if (maker === 'createBudgetGovernor') {
        const governor: object = heard(out as { chargeStream(n: number): boolean }, { chargeStream: (n) => void charged.push([governor, n as number]) });
        out = governor;
      }
      made.push({ maker, args, out });
      return out;
    });
    /** The nth of `among` that were made; one unless said. */
    const of = (maker: string, n = 0, among = 1): Made => {
      const all = made.filter((m) => m.maker === maker);
      assert.equal(all.length, among, `${maker}: made ${String(all.length)} times`);
      return all[n] as Made;
    };
    return { w: planeWorld(copy), made, read, calls, charged, of };
  }
  const dep = (m: Made, name: string): unknown => (m.args[0] as Readonly<Record<string, unknown>>)[name];

  it('each is made once, in the order of s.21.2, but for a governor and a client for each of the two providers (s.24.39), with one limiter, one book and the raw wall clock (P: the feed\'s bytes charged to the reads\' governor or to none, one governor for both clients, the guarded clock for a client)', async () => {
    const { w, made, charged, of } = await told();
    const order = ['createBudgetGovernor', 'createAlertLimiter', 'createHealth', 'createStreamGroup', 'createReadClient', 'createIngest', 'createRentBook', 'createSafetyService', 'createVetTally', 'createPoolReader', 'createLoop'];
    const at = order.map((m) => made.findIndex((x) => x.maker === m));
    assert.deepEqual(at, [...at].sort((a, b) => a - b), order.map((m, i) => `${m} ${String(at[i])}`).join(', '));
    const twice = ['createBudgetGovernor', 'createReadClient'];
    for (const m of [...order.slice(0, -1), 'createFlowBook', 'createBaselines', 'createFomoSignal', 'createP0Plan', 'createTipPlan', 'createP3Plan']) {
      of(m, 0, twice.includes(m) ? 2 : 1);
    }
    const loops = made.filter((m) => m.maker === 'createLoop').map((m) => m.args[0] as LoopOptions);
    assert.deepEqual(Object.fromEntries(loops.map((l) => [l.name, l.everyMs])), { tick: 250, health: 1_000, p0: 100, p3: 1_000, tip: 25 });
    assert.equal(loops.length, 5);

    const [governor, feedGovernor] = [of('createBudgetGovernor', 0, 2), of('createBudgetGovernor', 1, 2)];
    assert.deepEqual([dep(governor, 'provider'), dep(feedGovernor, 'provider')], ['public-mainnet', 'publicnode']);
    const stream = of('createStreamGroup');
    for (const [client, its, from] of [
      [of('createReadClient', 0, 2), governor, w.options],
      [of('createReadClient', 1, 2), feedGovernor, w.options.feed],
    ] as const) {
      assert.deepEqual([dep(client, 'budget'), dep(client, 'endpoint'), dep(client, 'transport')], [its.out, from.endpoint, from.transport]);
      assert.equal(dep(client, 'wall'), w.options.rawWall);
      assert.equal(dep(client, 'mono'), w.options.mono);
    }
    assert.deepEqual([dep(stream, 'endpoint'), dep(stream, 'socket'), dep(stream, 'mode')], [w.options.feed.endpoint, w.options.feed.socket, 'block']);
    assert.deepEqual(dep(stream, 'logs'), [FOMO.marker]);
    assert.equal(dep(of('createHealth'), 'limiter'), of('createAlertLimiter').out);
    const book = dep(of('createIngest'), 'firstSeen');
    assert.equal(dep(of('createSafetyService'), 'firstSeen'), book);
    assert.equal(dep(of('createSafetyService'), 'wall'), w.options.clock);
    assert.equal(dep(of('createPoolReader'), 'timers'), w.options.timers);
    w.plane.start();
    await w.until(5_000);
    assert.equal(charged.reduce((a, [, n]) => a + n, 0), w.streamBytes());
    assert.ok(charged.every(([g]) => g === feedGovernor.out), "the feed's bytes are charged to its own provider's governor, never to the reads'");
    assert.ok(w.streamBytes() > 0);
    assert.equal(made.filter((m) => /Governor|Limiter|Client|Group/.test(m.maker)).length, 6, 'and none is made later');
  });

  it('only the probe gets the whole client: the vet, the deploy watch and the pool reader get objects of their own without simulate and transaction, and no run reads those names (C106, P74; P: the client itself handed on)', async () => {
    const { w, of, read, calls } = await told();
    const client = of('createReadClient', 0, 2).out;
    for (const [maker, names] of [
      ['createSafetyService', ['accounts', 'programAccounts']],
      ['createDeployWatch', ['accounts', 'programAccounts']],
      ['createPoolReader', ['accounts']],
    ] as const) {
      const given = dep(of(maker), 'client') as object;
      assert.notEqual(given, client, maker);
      assert.deepEqual(Object.keys(given).sort(), names, maker);
      for (const name of ['simulate', 'transaction', 'blockHeight', 'finalizedBlockHeight', 'slot']) {
        assert.ok(!(name in given), `${maker} got ${name}`);
      }
    }
    assert.equal(dep(of('createProbe'), 'client'), client);

    const v = vetWorld({ index: 0 });
    serve(w, v);
    w.plane.start();
    await w.until(1_000);
    w.trade({ mint: bytesOf(v.mint) });
    w.trade({ pool: 1 });
    await w.until(190_000);
    const verdict = await vet(w, v);
    assert.equal(verdict.checks.find((c) => c.name === 'age')?.result, 'pass');
    const pool = w.plane.pools.read({ venue: v.venue, pool: v.pool, mint: v.mint }, slot(0n), 'P0');
    await w.advance(1_000);
    assert.ok((await pool) !== null);
    assert.deepEqual([...read].filter((n) => ['simulate', 'transaction', 'blockHeight', 'finalizedBlockHeight'].includes(n)), []);
    for (const used of ['verifyCluster', 'needsClusterCheck', 'chainTime', 'rentExemptMinimum', 'recentSignatures', 'accounts', 'slot']) {
      assert.ok(read.has(used), `${used} was used, so the proxy sees`);
    }
    // s.21.6: the clock, the cluster and the rent at P0; the pages and the stream's pools at P3; a vet at P1
    const said = [...calls].filter((c) => !/^(?:tip )?(?:verifyCluster|needsClusterCheck) /.test(c)).sort();
    assert.deepEqual(said, [
      'accounts P0 exit-marks', 'accounts P1 safety', 'accounts P3 crowdflow', 'chainTime P0 clock', 'recentSignatures P3 anchors', 'recentSignatures P3 audit', 'rentExemptMinimum P0 rent', 'slot P0 slot',
      'tip slot P0 slot',
    ]);
    assert.deepEqual([...read].filter((n) => n.startsWith('tip ')).sort(), ['tip needsClusterCheck', 'tip slot', 'tip verifyCluster'], 'all that is asked of the second provider (P314)');
  });

  it("the clients' names in the source: the first once as probeClient, else only a call of one of the eight reads; the second has no name, and the one helper that takes it only calls its three (C106, P314; P: a client handed to a loop or a helper; the second one kept)", () => {
    const text = readFileSync(new URL('../../../src/app/data-plane.ts', import.meta.url), 'utf8');
    const sf = ts.createSourceFile('data-plane.ts', text, ts.ScriptTarget.Latest, true);
    const nodes: ts.Node[] = [];
    const walk = (n: ts.Node): void => {
      nodes.push(n);
      ts.forEachChild(n, walk);
    };
    walk(sf);
    /** Every use of `name` inside `scope` but its own declaration and the keys and members of other things. */
    const usesOf = (name: string, scope: ts.Node, own: ts.Node | null): readonly ts.Identifier[] =>
      nodes.filter((x): x is ts.Identifier => {
        if (!ts.isIdentifier(x) || x.text !== name || x === own || x.pos < scope.pos || x.end > scope.end) {
          return false;
        }
        const p = x.parent;
        return !((ts.isPropertyAccessExpression(p) && p.name === x) || (ts.isPropertyAssignment(p) && p.name === x) || (ts.isPropertySignature(p) && p.name === x));
      });
    const isCallOf = (u: ts.Identifier, reads: readonly string[]): boolean => {
      const p = u.parent;
      return ts.isPropertyAccessExpression(p) && p.expression === u && reads.includes(p.name.text) && ts.isCallExpression(p.parent) && p.parent.expression === p;
    };
    /** The name of the const that `n` is the value of. */
    const constOf = (n: ts.Node | undefined): ts.Identifier => {
      const decl = n?.parent;
      assert.ok(decl !== undefined && ts.isVariableDeclaration(decl) && decl.initializer === n && ts.isIdentifier(decl.name) && (decl.parent.flags & ts.NodeFlags.Const) !== 0, 'the value of one const');
      return decl.name;
    };
    const made = nodes.filter((n): n is ts.CallExpression => ts.isCallExpression(n) && n.expression.getText(sf) === 'createReadClient');
    assert.equal(made.length, 2);
    const inside = nodes.find((n): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && n.name?.text === 'createDataPlane');
    assert.ok(inside !== undefined);

    const first = constOf(made[0]);
    const uses = usesOf(first.text, inside, first);
    const wholes = uses.filter((u) => ts.isPropertyAssignment(u.parent) && u.parent.initializer === u);
    assert.deepEqual(wholes.map((u) => (u.parent as ts.PropertyAssignment).name.getText(sf)), ['probeClient'], 'handed whole to the probe alone');
    for (const u of uses.filter((x) => !wholes.includes(x))) {
      assert.ok(isCallOf(u, ['accounts', 'chainTime', 'needsClusterCheck', 'programAccounts', 'recentSignatures', 'rentExemptMinimum', 'slot', 'verifyCluster']), u.parent.getText(sf));
    }
    assert.ok(uses.length >= 3);

    const THREE = ['needsClusterCheck', 'slot', 'verifyCluster'];
    const wrap = made[1]?.parent;
    assert.ok(wrap !== undefined && ts.isCallExpression(wrap) && ts.isIdentifier(wrap.expression) && wrap.arguments.length === 1 && wrap.arguments[0] === made[1], 'made inside the call that narrows it, so nothing holds it');
    const narrowed = constOf(wrap);
    const helperName = wrap.expression.text;
    const helper = nodes.find((n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === helperName);
    assert.ok(helper?.initializer !== undefined && ts.isArrowFunction(helper.initializer) && helper.initializer.parameters.length === 1);
    assert.equal(usesOf(helperName, sf, helper.name as ts.Identifier).length, 1, 'the helper takes no other client');
    const given = helper.initializer.parameters[0]?.name;
    assert.ok(given !== undefined && ts.isIdentifier(given));
    const inHelper = usesOf(given.text, helper.initializer, given);
    assert.deepEqual(inHelper.map((u) => (isCallOf(u, THREE) ? (u.parent as ts.PropertyAccessExpression).name.text : u.parent.getText(sf))).sort(), THREE);
    const inPlane = usesOf(narrowed.text, inside, narrowed);
    assert.ok(inPlane.length >= 3 && inPlane.every((u) => isCallOf(u, THREE)), 'and what is left of it is only called');
  });

  it('health is handed the live parts: the beats of the tick and the health loop, the slot reports of both channels, the outcomes (P: the beats of other loops; a reporter that tells the feed alone)', async () => {
    const { w, made, of } = await told();
    const sources = of('createHealth').args[0] as HealthSources;
    assert.deepEqual({ ...sources.beats() }, { tick: null, health: null });
    const loops = new Map(made.filter((m) => m.maker === 'createLoop').map((m) => [(m.args[0] as LoopOptions).name, m.out as Loop]));
    const beat = (n: LoopName): number | null | undefined => loops.get(n)?.beatMs();
    w.plane.start();
    await w.until(10_700);
    assert.deepEqual({ ...sources.beats() }, { tick: beat('tick'), health: beat('health') });
    assert.deepEqual([beat('tick'), beat('health')], [M0 + 10_500, M0 + 10_000]);
    assert.equal(sources.clusterDue(), false);
    assert.equal(sources.selfTest('pump-curve'), 'not-green');
    assert.equal(w.report().chain.read.answered >= 2, true);
  });
});

describe('stop()', () => {
  it('stop() is final: no timer left, every socket closed, and the late answers and messages change no count and feed no breaker (P: the loops alone stopped)', async () => {
    const w = await started(118_000);
    w.trade();
    await w.until(119_000);
    // a page at P3 and a clock try at P0 are on their way when the plane stops
    w.knobs.answer = () => 'hang';
    await w.until(301_500 + 16_000);
    assert.equal(w.hanging(), 2, w.sent.slice(-2).map((s) => s.method).join(', '));
    w.plane.stop();
    assert.equal(w.timers(), 0);
    assert.deepEqual(w.sockets.map((s) => s.terminatedAt), Array.from({ length: FEEDS }, () => w.clock.mono));
    const before = w.report();
    const [sent, alerts, changes] = [w.sent.length, w.alerts.length, w.changes.length];

    w.release(status(403)); // to a running plane: the provider is blocked
    await w.advance(0);
    for (const socket of w.sockets) {
      socket.h.message(`{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":1,"root":0,"slot":2},"subscription":${String(socket.slotSub)}}}`);
      socket.h.closed();
      socket.h.error();
    }
    await w.advance(0);
    assert.deepEqual(w.report(), before);
    assert.equal(before.health.events['chain-blocked'], 0);
    assert.ok(!w.open().includes('PROVIDER_BLOCKED'));

    w.plane.start();
    await w.advance(900_000);
    assert.deepEqual([w.sent.length, w.sockets.length, w.timers(), w.alerts.length], [sent, FEEDS, 0, alerts]);
    const after = w.report();
    assert.equal(after.runMs, before.runMs);
    assert.deepEqual([after.chain, after.health.events, after.ingest, after.gaps, after.stream, after.audits, after.loops], [before.chain, before.health.events, before.ingest, before.gaps, before.stream, before.audits, before.loops]);
    assert.ok(w.changes.length <= changes + 9, 'at most what breakers() itself saw');
  });

  it('stopped in its backoff, the stream opens no socket again; stop() before start(), and twice, is as final', async () => {
    // in the 10 ms before the first feed starts again (P300), and once it has, the others in their longer wait
    for (const [after, opened] of [[9, 0], [100, 1]] as const) {
      const w = await started(30_000);
      w.drop();
      await w.advance(after);
      assert.equal(w.sockets.length, FEEDS + opened);
      w.plane.stop();
      w.plane.stop();
      assert.equal(w.timers(), 0);
      await w.advance(60_000);
      assert.equal(w.sockets.length, FEEDS + opened, `stopped after ${String(after)} ms`);
      assert.equal(w.running().length, 0);
    }

    const never = planeWorld(planeFile);
    never.plane.stop();
    await never.until(1_000);
    never.plane.start();
    await never.until(60_000);
    assert.deepEqual([never.sent.length, never.sockets.length, never.timers(), never.report().runMs], [0, 0, 0, 0]);
  });
});

describe('the ticks', () => {
  it('notes that come while the feed is null wait in the queue; the next tick with a feed takes them all, at its own time (P132; P: drained and judged)', async () => {
    const w = await started(30_000, { hide: (m) => m - M0 >= 30_000 && m - M0 < 50_000 });
    const ticks = w.report().loops.tick.steps;
    for (let i = 0; i < 10; i += 1) {
      w.at(31_100 + i * 1_800, () => {
        w.trade({ mint: MINTS[i] as Uint8Array });
      });
    }
    await w.until(49_900);
    assert.ok(w.report().loops.tick.steps >= ticks + 79, 'the ticks went on');
    assert.equal(w.report().ingest.notes, 0);
    assert.deepEqual(w.plane.mints(), []);
    assert.ok(w.open().includes('DATA_STALE'));
    await w.until(50_000);
    const { ingest } = w.report();
    assert.deepEqual([ingest.notes, ingest.accepted, ingest.duplicates, ingest.stale], [10 * FEEDS, 10, 10 * (FEEDS - 1), 0]);
    await w.advance(10_250);
    for (let i = 0; i < 10; i += 1) {
      assert.equal(w.plane.crowd(mintAt(i))?.windows[0]?.legs, 1, 'none looks older than that drain');
      assert.equal(w.plane.crowd(mintAt(i))?.firstSeenMono, M0 + 50_000, `coin ${String(i)}`);
    }
  });

  it('a null that one tick alone saw leaves DATA_STALE open for its 60 s, and its note waits for the next tick (P132; P: the feed told as known)', async () => {
    const w = await started(CALM);
    assert.ok(!w.plane.breakers.breakers().some((b) => b.name === 'DATA_STALE'));
    w.knobs.hide = (m) => m === M0 + CALM + 250;
    w.trade();
    await w.advance(260);
    assert.equal(w.report().ingest.notes, 0, 'the note waits');
    assert.ok(w.open().includes('DATA_STALE'));
    await w.advance(240);
    assert.equal(w.report().ingest.accepted, 1);
    await w.advance(59_700);
    assert.ok(w.open().includes('DATA_STALE'));
    await w.advance(1_100);
    const quiet = w.plane.breakers.breakers().find((b) => b.name === 'DATA_STALE');
    assert.ok(quiet !== undefined && quiet.until !== null, 'then quiet');
  });

  it('every tick tells health whether the stream was live, for DATA_STALE and for the time DECODE judges (P140; main session, planted bug p27)', async () => {
    const ticks: { readonly at: number; readonly live: unknown }[] = [];
    let now = (): number => 0;
    const copy = await spiedPlane((maker, real, args) => {
      const out = real(...args) as object;
      return maker === 'createHealth' ? heard(out as { ingested(...a: unknown[]): void }, { ingested: (_c, live) => void ticks.push({ at: now(), live }) }) : out;
    });
    const w = planeWorld(copy);
    now = w.now;
    w.plane.start();
    await w.until(10_100);
    w.knobs.refuseSockets = true; // or the group is back before a second tick
    w.drop();
    await w.until(11_000);
    w.knobs.refuseSockets = false;
    await w.until(15_000);
    assert.ok(w.carries(), 'connected again');
    const between = (from: number, to: number) => new Set(ticks.filter((t) => t.at > from && t.at < to).map((t) => t.live));
    assert.deepEqual([between(1_000, 10_100), between(10_100, 11_100), between(13_000, 15_000)], [new Set([true]), new Set([false]), new Set([true])]);
  });

  it('at most 100 notes a tick (P147), of all the connections together, the rest at the next ones (P: 100 of each)', async () => {
    for (const trades of [250, 60]) {
      const w = await started(20_000, { hide: (m) => m - M0 >= 20_000 && m - M0 < 21_000 });
      w.at(20_100, () => {
        for (let i = 0; i < trades; i += 1) {
          w.trade({ user: USERS[i % USERS.length] as Uint8Array });
        }
      });
      await w.until(20_990);
      assert.equal(w.report().ingest.notes, 0);
      // every connection brought every trade
      for (let k = 1; 100 * (k - 1) < trades * FEEDS; k += 1) {
        await w.until(21_000 + (k - 1) * 250);
        assert.equal(w.report().ingest.notes, Math.min(100 * k, trades * FEEDS), `${String(trades)} trades, tick ${String(k)}`);
      }
      assert.equal(w.report().ingest.accepted, trades);
    }
  });

  it("a tick that throws: DATA_STALE, the 'bug' alert, and the next tick runs", async () => {
    const w = await started(CALM);
    w.knobs.hide = (m) => (m === M0 + CALM + 250 ? 'throw' : false);
    w.trade();
    await w.advance(260);
    assert.equal(w.report().loops.tick.throws, 1);
    assert.deepEqual(w.alertsOf('health-loop-bug:tick').map((a) => a.severity), ['bug']);
    assert.ok(w.open().includes('DATA_STALE'));
    await w.advance(240);
    assert.equal(w.report().ingest.accepted, 1);
    assert.equal(w.report().loops.tick.throws, 1);
  });

  it('settings that cannot be read are a throw of the health loop, which goes on; no vet is thrown at (R272)', async () => {
    let broken = false;
    const w = await started(CALM, {}, (o) => ({
      ...o,
      tunables: () => {
        if (broken) {
          throw new Error('no settings');
        }
        return DEFAULT_TUNABLES;
      },
    }));
    broken = true;
    await w.advance(10_500);
    broken = false;
    const { steps, throws } = w.report().loops.health;
    assert.ok(throws >= 1, 'the look threw');
    assert.deepEqual(w.alertsOf('health-loop-bug:health').map((a) => a.severity), ['bug']);
    assert.ok(w.open().includes('DATA_STALE'));
    await w.advance(20_000);
    const now = w.report().loops.health;
    assert.deepEqual([now.steps, now.throws], [steps + 20, throws]);
  });

  it('a tick loop that died, and a process that froze, keep entries off for as long as it lasts (P: the beats not wired)', async () => {
    const w = await started(CALM);
    assert.ok(!w.open().includes('DATA_STALE'));
    w.freeze(6_000);
    assert.ok(w.open().includes('DATA_STALE'), 'at the first call after it, before any loop ran');
    await w.advance(0);
    assert.ok(w.report().loops.tick.latestMs >= 5_750);

    const dead = await started(CALM);
    dead.knobs.timerFails = (ms) => ms === 250;
    await dead.advance(600_000);
    const at = dead.report().loops.tick;
    assert.deepEqual([at.throws, dead.alertsOf('health-loop-bug:tick').length], [1, 1]);
    assert.ok(dead.open().includes('DATA_STALE'), 'ten minutes after the throw');
  });
});

describe('the reads (s.21.6)', () => {
  it('the first minutes: the cluster first and alone, then clock, rent and pages, each at its spacing and priority', async () => {
    const w = await started(118_000);
    assert.equal(w.sent[0]?.method, 'getGenesisHash');
    assert.equal(w.sent[0].at, M0);
    assert.ok(w.sent.slice(1).every((s) => s.at > M0 + 40), 'nothing before its answer');
    const rents = w.asked(RENT);
    assert.deepEqual(rents.map((s) => Number(s.params[0])), [165, 170, 0]);
    const [first, second, third] = timesOf(rents);
    near(first, 200, 400, 'rent 165, a step after the clock');
    near((second ?? 0) - (first ?? 0), 15_000, 17_100, 'rent 170 after 165');
    near((third ?? 0) - (second ?? 0), 15_000, 17_100, 'rent 0 after 170');
    const pages = w.asked(SIGNATURES);
    assert.deepEqual(pages.map((s) => ({ ...pageAsked(s) })), [{ of: FOMO.marker, limit: 1_000 }, { of: FOMO.signer, limit: 100 }, { of: FOMO.feeAccount, limit: 100 }]);
    const at = timesOf(pages);
    near(at[0], 0, 2_100, 'the marker');
    near((at[1] ?? 0) - (at[0] ?? 0), 15_000, 16_100, 'the signer');
    near((at[2] ?? 0) - (at[1] ?? 0), 15_000, 16_100, 'the fee account');
    near(timesOf(w.sent.filter(isClock))[0], 15_000, 18_100, 'the clock (its first try finds no slot yet)');
    assert.equal(w.asked('getBlockTime').length, 1);
    const { chain } = w.report();
    const polls = timesOf(w.sent.filter(isPoll));
    near(polls.length, 60, 70, 'the polls');
    near(polls[0], 1_700, 2_000, 'the first one, after the clock\'s first try');
    assert.deepEqual([chain.read, chain.background.answered], [{ answered: 6 + polls.filter((x) => x <= 118_000 - 40).length, failed: 0 }, 3], 'P0 is one tally, P3 the other (C49)');
    assert.deepEqual([w.plane.rent.wsolHelperRent(), w.plane.rent.rentFor(165), w.plane.rent.rentFor(170), w.plane.rent.rentFor(0), w.plane.rent.rentFor(82)], [rentFormula(165), rentFormula(165), rentFormula(170), rentFormula(0), null]);
  });

  it('until the first good check only the cluster asks, every 15 s, and entries stay off by CLUSTER; a rent is null meanwhile', async () => {
    const w = planeWorld(planeFile, { answer: (s) => (s.method === 'getGenesisHash' ? TIMEOUT : undefined) });
    w.plane.start();
    await w.until(100_000);
    assert.deepEqual([...new Set(w.sent.map((s) => s.method))], ['getGenesisHash']);
    near(w.sent.length, 6, 7, 'tries');
    assert.ok(w.open().includes('CLUSTER'));
    assert.equal(w.plane.rent.wsolHelperRent(), null);
    w.knobs.answer = () => undefined;
    await w.advance(18_000);
    assert.ok(!w.open().includes('CLUSTER'));
    assert.ok(w.asked(SIGNATURES).length === 1 && w.asked(RENT).length >= 1);
  });

  it('the hourly cluster check gets no answer: entries stop by CLUSTER once it is 10 minutes overdue, not before (main session, planted bug p86)', async () => {
    const w = await started(3_500_000);
    assert.ok(!w.open().includes('CLUSTER'));
    w.knobs.answer = (s) => (s.method === 'getGenesisHash' ? TIMEOUT : undefined);
    await w.until(4_199_000);
    assert.ok(!w.open().includes('CLUSTER'), 'not yet 10 minutes');
    await w.until(4_203_000);
    assert.ok(w.open().includes('CLUSTER'));
  });

  it('a wrong cluster: nothing else is ever asked', async () => {
    const w = await started(200_000, { answer: (s) => (s.method === 'getGenesisHash' ? result(s, 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG') : undefined) });
    assert.deepEqual([...new Set(w.sent.map((s) => s.method))], ['getGenesisHash']);
    assert.ok(w.open().includes('CLUSTER'));
    assert.equal(w.report().health.events['chain-wrong-cluster'], 1);
  });

  const P0_READS: readonly (readonly [string, (s: Sent) => boolean, number, number])[] = [
    ['the cluster check', (s) => s.method === 'getGenesisHash', 15_000, 17_100],
    ['the clock', isClock, 15_000, 17_100],
    ['the first rent', (s) => s.method === RENT, 15_000, 17_100],
    ['a slot poll', isPoll, 1_700, 1_800],
  ];
  for (const [what, is, from, to] of P0_READS) {
    it(`a P0 read that throws is over for its plan too: ${what} comes again after ${String(from)} ms, not at once, and the loop goes on (R194, R271; P: done not called)`, async () => {
      let left = 1;
      const w = await started(60_000, {
        answer: (s) => {
          if (is(s) && left > 0) {
            left -= 1;
            throw new Error('the transport broke');
          }
          return undefined;
        },
      });
      const [first, second] = timesOf(w.sent.filter(is));
      near((second ?? 0) - (first ?? 0), from, to, 'the next try');
      if (what === 'the first rent') {
        assert.deepEqual(w.asked(RENT).slice(0, 2).map((s) => Number(s.params[0])), [165, 165]);
      }
      const r = w.report();
      assert.equal(r.chain.denied.P0, 0, 'no try too soon met the governor');
      assert.equal(r.loops.p0.throws, 1);
      assert.deepEqual(w.alertsOf('health-loop-bug:p0').map((a) => a.severity), ['bug']);
      assert.ok(w.open().includes('DATA_STALE'));
    });
  }

  it('a P3 read that throws is over for its plan too: the next page after 15 s, the next pools after 5 s (R194, R271; P: done not called)', async () => {
    const thrown = new Set<string>();
    const keyOf = (s: Sent): string => (s.method === SIGNATURES ? pageAsked(s).of : s.method);
    const w = planeWorld(planeFile, {
      answer: (s) => {
        if ((s.method === SIGNATURES || s.method === ACCOUNTS) && !thrown.has(keyOf(s))) {
          thrown.add(keyOf(s));
          throw new Error('the transport broke');
        }
        return undefined;
      },
    });
    w.chain.set(poolOf(1), acct(poolAnswer(1).owner as never, poolAnswer(1).data as Uint8Array));
    w.plane.start();
    await w.until(40_000);
    w.trade({ pool: 1 });
    await w.until(119_000);
    const pages = w.asked(SIGNATURES);
    assert.deepEqual(pages.map((s) => pageAsked(s).of), [FOMO.marker, FOMO.signer, FOMO.feeAccount]);
    const at = timesOf(pages);
    near((at[1] ?? 0) - (at[0] ?? 0), 15_000, 16_100, 'the signer');
    near((at[2] ?? 0) - (at[1] ?? 0), 15_000, 16_100, 'the fee account');
    const pools = timesOf(w.asked(ACCOUNTS));
    assert.equal(pools.length, 2);
    near((pools[1] ?? 0) - (pools[0] ?? 0), 5_000, 6_100, 'the pools');
    const r = w.report();
    assert.equal(r.loops.p3.throws, 4);
    assert.deepEqual(r.chain.background.denied, {}, 'no try too soon met the governor');
    assert.equal(r.loops.p0.throws, 0);
    assert.equal(r.ingest.legs.resolved, 1);
  });

  it('blocked: nothing is asked for 15 minutes; the probe that opens the provider again is no good check by itself, and no page goes before one (R273; P: the check before the block still counts)', async () => {
    const w = await started(100_000);
    w.knobs.answer = (s) => (isPage(s, FOMO.marker) ? status(403) : undefined);
    await w.until(130_000);
    const blockedAt = w.sent.at(-1)?.at ?? 0;
    assert.ok(isPage(w.sent.at(-1) as Sent, FOMO.marker), 'the page that was refused');
    assert.ok(w.open().includes('PROVIDER_BLOCKED'));
    w.trade({ pool: 1 });
    let probes = 0;
    w.knobs.answer = (s) => {
      probes += s.method === 'getGenesisHash' ? 1 : 0;
      return s.method === 'getGenesisHash' && probes === 1 ? nodeError(s, -32_005) : undefined;
    };
    const asked = w.sent.length;
    await w.until(blockedAt - M0 + 899_000);
    assert.equal(w.sent.length, asked, 'nothing on the wire');
    assert.ok(w.open().includes('PROVIDER_BLOCKED'));
    await w.advance(64_000);
    const since = w.sent.slice(asked);
    assert.equal(since[0]?.method, 'getGenesisHash');
    assert.equal(w.report().health.events['chain-unblocked'], 1);
    const good = since.findIndex((s, i) => i > 0 && s.method === 'getGenesisHash');
    if (good < 0) {
      assert.deepEqual(since.filter((s) => s.method === SIGNATURES || s.method === ACCOUNTS), []);
      assert.ok(w.open().includes('CLUSTER'));
    }
    await w.advance(20_000);
    const all = w.sent.slice(asked);
    const second = all.findIndex((s, i) => i > 0 && s.method === 'getGenesisHash');
    assert.ok(second > 0, 'asked once more');
    near((all[second]?.at ?? 0) - (all[0]?.at ?? 0), 15_000, 17_100, 'the next check');
    assert.deepEqual(all.slice(0, second).filter((s) => s.method === SIGNATURES || s.method === ACCOUNTS), [], 'no P3 job before it');
    assert.ok(all.slice(second).some((s) => isPage(s, FOMO.signer) || isPage(s, FOMO.marker)), 'then the pages go on');
    assert.ok(!w.open().includes('CLUSTER') && !w.open().includes('PROVIDER_BLOCKED'));
  });

  it('a finalized slot ahead of the feed: one quick try after 3 s, then as ever; counted, no block time asked', async () => {
    let wild = 2;
    let refused: unknown = null;
    const w = planeWorld(
      planeFile,
      {
        answer: (s) => {
          if (isClock(s) && wild > 0) {
            wild -= 1;
            refused = slotAt(s.at) + 60n;
            return result(s, refused as bigint);
          }
          return undefined;
        },
      },
      // a feed that does not take the two wild ones (P299: one it takes is a reading)
      (o) => ({ ...o, slotFeed: { ...o.slotFeed, report: (c, s) => (s === refused ? undefined : o.slotFeed.report(c, s)) } }),
    );
    w.plane.start();
    await w.until(60_000);
    const at = timesOf(w.sent.filter(isClock));
    assert.equal(at.length, 3);
    near((at[1] ?? 0) - (at[0] ?? 0), 3_000, 5_100, 'the quick one');
    near((at[2] ?? 0) - (at[1] ?? 0), 15_000, 17_100, 'the next');
    assert.equal(w.report().clockAheadOfFeed, 2);
    assert.equal(w.asked('getBlockTime').length, 1);
    assert.ok(!w.open().includes('CLOCK'), 'the reading reached the guard');
  });

  it('a pool the stream names is read at P3 and its leg finds its coin; a pool that is not there, or a failed read, leaves the leg without one', async () => {
    const w = await started(20_000);
    w.chain.set(poolOf(1), acct(poolAnswer(1).owner as never, poolAnswer(1).data as Uint8Array));
    w.knobs.answer = (s) => (s.method === ACCOUNTS ? TIMEOUT : undefined);
    w.trade({ pool: 1 });
    await w.advance(4_000);
    assert.deepEqual([w.asked(ACCOUNTS).length, w.report().ingest.legs.pending, w.report().ingest.legs.resolved], [1, 1, 0]);
    assert.deepEqual(w.plane.mints(), []);
    w.knobs.answer = () => undefined;
    w.trade({ pool: 2 });
    await w.advance(7_000);
    assert.deepEqual([...keysAsked(w.asked(ACCOUNTS)[1] as Sent)].sort(), [poolOf(1), poolOf(2)].sort());
    const r = w.report();
    assert.deepEqual([r.ingest.legs.resolved, r.ingest.legs.unresolved, r.gaps['pool-unresolved']], [1, 1, 1]);
    assert.deepEqual(w.plane.mints(), [mintAt(0)]);
    assert.deepEqual([r.chain.read.failed, r.chain.background.failed], [0, 1], 'a P3 read, whatever it says');
  });

  it("a marker page that is too large: the limit goes down a step a cycle, with one 'info' alert in ten minutes", async () => {
    const w = await started(590_000, { answer: (s) => (isPage(s, FOMO.marker) ? TOO_LARGE : undefined) });
    const limits = (): readonly number[] => w.sent.filter((s) => isPage(s, FOMO.marker)).map((s) => pageAsked(s).limit);
    assert.deepEqual(limits(), [1_000, 500, 250, 100, 100]);
    assert.deepEqual(w.alertsOf('audit-page-too-large').map((a) => a.severity), ['info']);
    const r = w.report();
    assert.deepEqual([r.audits.markerLimit, r.audits.done, r.audits.skipped.unread], [100, 0, 5]);
    assert.equal(r.alertsSuppressed, 4);
    await w.until(625_000);
    assert.equal(w.alertsOf('audit-page-too-large').length, 2);
  });
});

describe('the audit (s.20.9, s.21.6)', () => {
  it('the marker page is judged with the slot and the stream of its own end; one AuditResult a cycle, after the fee account, given to one signal step, whose answer health hears (P: the slot at the start of the read; given again every step; the answer dropped)', async () => {
    const audits: { readonly at: number; readonly i: AuditInput; readonly segment: AuditSegment | null }[] = [];
    const steps: { readonly at: number; readonly i: SignalInput }[] = [];
    const answers: unknown[] = [];
    const told: unknown[] = [];
    const ratios: number[] = [];
    let now = (): number => 0;
    const copy = await spiedPlane((maker, real, args) => {
      if (maker === 'auditOf') {
        const got = real(...args) as ReturnType<typeof auditOf>;
        audits.push({ at: now(), i: args[0] as AuditInput, segment: got.segment });
        return got;
      }
      const out = real(...args) as object;
      if (maker === 'createFomoSignal') {
        const { step } = out as { step(i: SignalInput): unknown };
        return Object.freeze({
          ...out,
          step: (i: SignalInput): unknown => {
            steps.push({ at: now(), i });
            const s = step(i);
            answers.push(s);
            return s;
          },
        });
      }
      if (maker === 'createHealth') {
        return heard(out as { signal(s: unknown): void }, { signal: (s) => void told.push(s) });
      }
      if (maker === 'createBaselines') {
        return heard(out as { audit(...a: unknown[]): unknown }, { audit: () => void ratios.push(now()) });
      }
      return out;
    });
    const w = planeWorld(copy, { latency: 3_000, tipLatency: 50 }); // the slot of every moment, from the second provider
    now = w.now;
    w.plane.start();
    traffic(w, { fromMs: 1_000, toMs: 400_000, everyMs: 1_500 });
    await w.until(400_000);

    const asked = w.sent.filter((s) => isPage(s, FOMO.marker));
    assert.equal(asked.length, 4);
    assert.equal(audits.length, 4);
    audits.forEach(({ at, i }, k) => {
      assert.equal(at, (asked[k]?.at ?? 0) - M0 + 3_000, 'at the end of the read');
      assert.equal(i.monoMs, M0 + at);
      assert.ok(i.feedSlot !== null || k === 0, 'the feed is known');
      if (i.feedSlot !== null) {
        assert.ok(i.feedSlot > slotAt(asked[k]?.at ?? 0), 'the slot of the end, not of the start');
        assert.ok(i.feedSlot <= slotAt(M0 + at));
      }
      assert.equal(i.streamLive, true);
    });
    let upper: unknown = null;
    for (const { i, segment } of audits) {
      assert.equal(i.previousUpper, upper, 'the end of the last segment');
      upper = segment?.upperSlot ?? upper;
    }
    assert.ok(upper !== null);

    near(steps.length, 39, 40, 'a step every 10 s (R270)');
    assert.equal(told.length, answers.length);
    assert.ok(told.every((s, i) => s === answers[i]), 'health hears the answer of each');
    steps.slice(1).forEach(({ at }, k) => {
      near(at - (steps[k]?.at ?? 0), 9_000, 11_000, 'between two steps');
    });
    const given = steps.filter((s) => s.i.audit !== null);
    assert.equal(given.length, 4 - (asked[3] !== undefined && asked[3].at - M0 > 360_000 - 34_000 ? 1 : 0), given.map((g) => g.at).join(', '));
    assert.equal(new Set(given.map((g) => g.i.audit)).size, given.length, 'each once');
    given.forEach((g, k) => {
      const fee = w.sent.filter((s) => isPage(s, FOMO.feeAccount))[k];
      near(g.at - ((fee?.at ?? 0) - M0 + 3_000), 0, 11_100, 'at the first step after the fee account');
      assert.equal(g.i.audit?.stream.monoMs, audits[k]?.i.monoMs);
    });
    for (const g of given.slice(1)) {
      near(g.i.audit?.signerRatioBps ?? undefined, 6_200, 7_200, 'the marker (one in 1.5 s) over the signer (one a second)');
      near(g.i.audit?.feeRatioBps ?? undefined, 13_900, 16_100, 'the fee account (one a second) over the marker');
    }
    assert.equal(ratios.length, given.length, 'the baselines hear of each cycle once');
    assert.equal(steps.reduce((n, s) => n + s.i.markerNotes, 0) + (w.report().ingest.markerNotes - steps.reduce((n, s) => n + s.i.markerNotes, 0)), w.report().ingest.markerNotes);
    const upTo = steps.at(-1)?.at ?? 0;
    near(w.report().ingest.markerNotes - steps.reduce((n, s) => n + s.i.markerNotes, 0), 0, Math.ceil((w.now() - upTo) / 1_500) + 1, 'the notes since the last step (each note in one step)');
    assert.ok(steps.every((s) => s.i.logsMissingSince === null));
  });

  it("logs that are missing while the stream is live reach the signal, with the moment they went; the owner hears of it after 30 s", async () => {
    const steps: SignalInput[] = [];
    const copy = await spiedPlane((maker, real, args) => {
      const out = real(...args) as object;
      return maker === 'createFomoSignal' ? heard(out as { step(i: SignalInput): unknown }, { step: (i) => void steps.push(i as SignalInput) }) : out;
    });
    const w = planeWorld(copy, { refuseLogs: true });
    w.plane.start();
    await w.until(41_000);
    const last = steps.at(-1);
    assert.ok(last !== undefined && last.logsMissingSince !== null);
    near(last.logsMissingSince - M0, 0, 1_300, 'since');
    assert.equal(last.streamLive, true);
    assert.equal(steps[1]?.logsMissingSince, last.logsMissingSince, 'the same moment at each step');
    assert.deepEqual(w.alertsOf('logs-missing').map((a) => a.severity), ['warn']);
    assert.equal(w.report().gaps['logs-missing'], 1);
  });
});

describe('a settings change (s.18.9, C91)', () => {
  it('empties the vet cache within 10 s, the way back too; a change that no look saw, and a look that saw none, leave it (P: never emptied; emptied at each look; compared with the first settings only)', async () => {
    const w = await started(25_000);
    const v = vetWorld({ index: 0 });
    serve(w, v);
    const first = await vet(w, v);
    await w.until(33_000);
    w.knobs.tunables = tunablesWith({ risk: { tokenAgeMs: 600_000 } });
    await w.until(38_000);
    w.knobs.tunables = DEFAULT_TUNABLES;
    assert.equal(await vet(w, v), first, 'no look between 31 and 40 s: still held');
    await w.until(52_000);
    assert.equal(await vet(w, v), first, 'two looks that saw no change');
    w.knobs.tunables = tunablesWith({ risk: { tokenAgeMs: 600_000 } });
    await w.until(64_000);
    w.knobs.tunables = DEFAULT_TUNABLES;
    const again = await vet(w, v);
    assert.notEqual(again, first, 'the version is the same, the cache was emptied');
    assert.equal(again.ruleVersion, first.ruleVersion);
    assert.equal(again.reason, first.reason);
    await w.until(72_000);
    assert.notEqual(await vet(w, v), again, 'the way back is a change too');
  });
});

describe("the plane's own alerts (s.21.7)", () => {
  for (const [loop, method, other] of [['p0', 'getSlot', 'p3'], ['p3', SIGNATURES, 'p0']] as const) {
    it(`loop-stuck:${loop} once a step has run for 60 s, 'warn', at most every 10 minutes; ${other} goes on, and the answer that comes at last sets it going`, async () => {
      const w = await started(40_000, { answer: (s) => (s.method === method ? 'hang' : undefined) });
      const since = (w.asked(method)[0]?.at ?? 0) - M0;
      await w.until(since + 59_900);
      assert.equal(w.alertsOf(`loop-stuck:${loop}`).length, 0);
      await w.until(since + 61_100);
      assert.deepEqual(w.alertsOf(`loop-stuck:${loop}`).map((a) => a.severity), ['warn']);
      const steps = w.report().loops;
      await w.advance(500_000);
      assert.equal(w.alertsOf(`loop-stuck:${loop}`).length, 1);
      assert.equal(w.report().loops[loop].steps, steps[loop].steps, 'it never overlaps itself');
      assert.ok(w.report().loops[other].steps >= steps[other].steps + 480);
      assert.equal(w.alertsOf(`loop-stuck:${other}`).length, 0);
      w.knobs.answer = () => undefined;
      w.release();
      await w.advance(20_000);
      assert.ok(w.report().loops[loop].steps >= steps[loop].steps + 18);
    });
  }

  it("vet-stuck once a vet has run for 60 s, 'warn'", async () => {
    const w = await started(20_000, { answer: (s) => (s.method === ACCOUNTS ? 'hang' : undefined) });
    const v = vetWorld({ index: 0 });
    serve(w, v);
    const p = w.plane.safety.vet(v.request);
    await w.advance(59_000);
    assert.equal(w.alertsOf('vet-stuck').length, 0);
    await w.advance(2_100);
    assert.deepEqual(w.alertsOf('vet-stuck').map((a) => a.severity), ['warn']);
    w.knobs.answer = () => undefined;
    w.release();
    await w.advance(2_000);
    assert.ok(typeof (await p) === 'object');
  });

  it("flow-shared-suspects when the minute's sample finds a user of 100 legs in 15 minutes, 'info'; 99 are none", async () => {
    const w = await started(20_000);
    const user = USERS[0] as Uint8Array;
    for (let i = 0; i < 99; i += 1) {
      w.trade({ user, mint: MINTS[i % 3] as Uint8Array });
      w.trade({ user: USERS[1 + (i % 9)] as Uint8Array });
    }
    await w.until(62_000);
    assert.deepEqual([w.alertsOf('flow-shared-suspects').length, w.report().sharedSuspectsHighest], [0, 0]);
    w.trade({ user });
    await w.until(122_000);
    assert.deepEqual(w.alertsOf('flow-shared-suspects').map((a) => a.severity), ['info']);
    assert.equal(w.report().sharedSuspectsHighest, 1);
    await w.until(1_100_000);
    assert.equal(w.report().sharedSuspectsHighest, 1, 'the highest, not the last');
  });
});

describe('what it hands out', () => {
  it("one book: a coin the stream showed passes 'age' after 3 minutes, a younger one and one never shown do not (C111; P: a book of its own for the vet)", async () => {
    const w = await started(10_000);
    const [old, young, unseen] = [vetWorld({ index: 0 }), vetWorld({ index: 1, venue: 'pumpswap' }), vetWorld({ index: 2 })];
    serve(w, old, young, unseen);
    w.trade({ mint: bytesOf(old.mint) });
    await w.until(100_000);
    w.trade({ mint: bytesOf(young.mint) });
    await w.until(192_000);
    const age = async (v: World) => {
      const got = await vet(w, v);
      return got.checks.find((c) => c.name === 'age');
    };
    const passed = await age(old);
    assert.equal(passed?.result, 'pass');
    assert.equal(passed.numbers['ageMs'], M0 + 192_000 + 80 - (w.plane.crowd(old.mint)?.firstSeenMono ?? 0));
    assert.deepEqual([(await age(young))?.numbers['why'], (await age(unseen))?.numbers['why']], ['young', 'unseen']);
    assert.equal(w.report().firstSeen, 2);
    const { vets } = w.report();
    assert.deepEqual([vets.vets, vets.passed], [3, 0]);
    assert.equal((await w.plane.safety.vet(old.request) as { readonly reason: string }).reason, 'cost-rule', 'and stops before the probe (C93, P74)');
    assert.deepEqual([...new Set(w.sent.map((s) => s.method))].filter((m) => m.startsWith('simulate') || m === 'getTransaction' || m === 'getBlockHeight'), []);
  });

  it("crowd(): null for a coin nobody traded in the last 15 minutes (and the 10 s that settle), and with a clock that cannot be read, never a throw; its evidence is the plane's (R274)", async () => {
    const w = await started(20_000);
    assert.equal(w.plane.crowd(mintAt(0)), null);
    w.trade({ mint: MINTS[0] as Uint8Array });
    await w.advance(1_000);
    const s = w.plane.crowd(mintAt(0));
    assert.ok(s !== null);
    const taken = (s.firstSeenMono ?? 0) - M0;
    near(taken, 20_000, 20_250, 'the drain that took it');
    assert.deepEqual({ ...s.evidence }, { fomoSignalOpen: true, baselineReady: false, auditAgeMs: null, auditCoverageBps: null });
    assert.deepEqual(s.windows.map((x) => [x.minutes, x.legs]), [[1, 0], [5, 0], [15, 0]]);
    await w.advance(10_000);
    assert.deepEqual(w.plane.crowd(mintAt(0))?.windows.map((x) => [x.minutes, x.legs]), [[1, 1], [5, 1], [15, 1]]);
    assert.deepEqual(w.plane.mints(), [mintAt(0)]);
    assert.equal(w.plane.crowd(mintAt(1)), null);
    w.knobs.monoFails = true;
    assert.equal(w.plane.crowd(mintAt(0)), null);
    w.knobs.monoFails = false;
    assert.ok(w.plane.crowd(mintAt(0)) !== null);
    await w.until(taken + 899_000);
    assert.equal(w.plane.crowd(mintAt(0))?.windows[2]?.legs, 1);
    await w.until(taken + 911_000);
    assert.equal(w.plane.crowd(mintAt(0)), null);
    assert.deepEqual(w.plane.mints(), []);
    assert.equal(w.report().firstSeen, 1, 'the first-seen book keeps it');
  });

  it('crowd() after an audit: its age from the end of the marker page, and the audited slots excuse a gap once they cover it (R275; P: no segment handed over)', async () => {
    const w = await started(1_000);
    traffic(w, { fromMs: 1_000, toMs: 420_000, everyMs: 1_000 });
    await w.until(200_000);
    w.drop();
    await w.until(261_000);
    const marker = w.sent.filter((s) => isPage(s, FOMO.marker)).at(-1) as Sent;
    assert.ok(w.report().audits.done >= 1);
    const s = w.plane.crowd(mintAt(0));
    assert.equal(s?.evidence.auditAgeMs, w.clock.mono - (marker.at + 40));
    // the drop's gap, from 15 s before it to the first note after it, is inside a later page
    await w.until(400_000);
    const five = w.plane.crowd(mintAt(0))?.windows[1];
    assert.deepEqual([five?.gapFree, five?.gaps.includes('new-generation')], [false, true]);
    assert.ok(five !== undefined && ['audited', 'coverage-low', 'too-few'].includes(five.why), `the audits were asked: ${String(five?.why)}`);
  });

  it("the pool reader's and the vet's findings reach health: a newer layout opens VENUE_CHANGED, empties that venue's verdicts, and no green self-test ends it (P: the notes or the self-test not wired)", async () => {
    const w = await started(20_000);
    const [held, newer, other] = [vetWorld({ index: 0 }), vetWorld({ index: 1, curveLen: 207 }), vetWorld({ index: 2, venue: 'pumpswap' })];
    serve(w, held, newer, other);
    const [first, swap] = [await vet(w, held), await vet(w, other)];
    const p = w.plane.pools.read({ venue: newer.venue, pool: newer.pool, mint: newer.mint }, slot(0n), 'P0');
    await w.advance(1_000);
    assert.equal(await p, null);
    assert.equal(w.report().pools.refused.newer, 1);
    assert.ok(w.open().includes('VENUE_CHANGED:pump-curve') && !w.open().includes('VENUE_CHANGED:pumpswap'));
    await w.advance(1_100);
    assert.notEqual(await vet(w, held), first);
    assert.equal(await vet(w, other), swap);
    await w.advance(1_900_000);
    assert.ok(w.open().includes('VENUE_CHANGED:pump-curve'), 'after its 30 minutes');
  });

  it('with a position open and one channel left, the owner hears of it; an entry refused for its token or its money check too (C52, C24; P: the reports not told to health)', async () => {
    const w = await started(45_000, { openPositions: 1, answer: (s) => (s.method === 'getSlot' ? TIMEOUT : undefined) }); // the stream alone: a clock try speaks for http too (P299)
    assert.deepEqual(w.alertsOf('slot-one-channel').map((a) => a.severity), ['warn']);
    w.plane.entryRefusal('token-expired');
    w.plane.entryRefusal('money-check-stale');
    await w.advance(1_100);
    assert.deepEqual(['entry-expired-slot-known', 'money-check-stale'].map((c) => w.alertsOf(c).map((a) => a.severity)), [['warn'], ['warn']]);
  });
});
