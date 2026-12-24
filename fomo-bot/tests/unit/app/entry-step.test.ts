// Step 8d, part 2 (docs/ENGINE_DESIGN.md s.3, the paper buy up to T1; s.10 row 8d): the entry step. It reads the
// pool itself (P1), makes the market facts from that read (the quote, the output, the rent from the cache), previews
// the size with T1's own blocks and sizing on a snapshot read in a transaction that writes nothing, plans, and hands
// the plan to T1, which decides on its own snapshot. Every intent reaches T1 once (a refused preview too, so the
// window is recorded and spent); a failed read, an unknown rent or a stale read runs nothing. Written before
// src/app/entry-step.ts, on the approval world of tx-world.ts. Every address below is fake.
// Step 3k-5a (PHASE3_DESIGN s.24.23, C159): a read is judged by the feed's slot after every wait of the step. Readings:
// - R594: the fee config's slot is judged by the same second slot, as in the exit step (R592).
// - R595: with the feed gone and a preview that fails, either code will do; not asked here. That the preview keeps the first
//   slot cannot be seen from outside (nothing it decides depends on it), so no test holds it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { entryIntentId, persistKillTx } from '../../../src/app/approve-tx.ts';
import * as stepFile from '../../../src/app/entry-step.ts';
import { entryStep, type EntrySignal, type EntryStepDeps, type SafetyVerdict } from '../../../src/app/entry-step.ts';
import { slot, type Slot } from '../../../src/core/solana.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits, type Lamports } from '../../../src/core/units.ts';
import type { PoolRead } from '../../../src/execution/paper-model.ts';
import { canonicalPlan } from '../../../src/risk/plan.ts';
import type { FeeParts } from '../../../src/venues/math.ts';
import { refCurveBuyExactQuoteIn, refSwapBuyExactQuoteIn } from '../../reference/venue-chain.ts';
import { WSOL } from '../risk/fixtures.ts';
import { SLOT, txWorld, WINDOW, type TxWorld } from './tx-world.ts';
import { T } from './world.ts';

const fp = (lp: number, protocol: number, creator: number): FeeParts => Object.freeze({ lpBps: bps(lp), protocolBps: bps(protocol), creatorBps: bps(creator) });
/** Two candidate sets (PHASE3_DESIGN s.16.1): 20/5/75 (100 bps) and 25/5/95 (125 bps), the higher one second. */
const LOW = fp(20, 5, 75);
const HIGH = fp(25, 5, 95);
const POOL = Object.freeze({ id: 'PoolA', venue: 'pumpswap' as const, quoteMint: WSOL });
const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: 'PoolA',
  mint: 'MintA',
  contextSlot: slot(1_000n),
  quoteReserve: lamports(20_000_000_000n),
  effectiveQuote: lamports(20_000_000_000n),
  tokenReserve: tokenUnits(10n ** 15n),
  fees: Object.freeze({ near: [LOW, HIGH], all: [LOW, HIGH] }), // quoted at the highest total, priced at the worst set
  feeConfigSlot: slot(995n),
  curve: null,
});
/** The chain's exact-in buy on (Q, base) at a set (the reference, not the code under test). */
const buyOut = (budget: bigint, q: bigint, base: bigint, f: FeeParts): bigint => refSwapBuyExactQuoteIn(q, base, budget, BigInt(f.lpBps), BigInt(f.protocolBps), BigInt(f.creatorBps)).out;

const SIGNAL: EntrySignal = Object.freeze({
  strategy: 'momentum',
  mint: 'MintA',
  creator: 'CreatorA',
  sizeHint: 'normal',
  windowStartMs: WINDOW,
  confidenceBps: 7_500,
  inputsAsOf: T - 1_000,
  reasons: Object.freeze(['flow-up']),
  inputs: Object.freeze({ netFlowLamports: 123_456n }),
});

const VERDICT: SafetyVerdict = Object.freeze({
  pool: POOL,
  poolMinTrade: lamports(20_000_000n),
  newPositionP95ExitCost: lamports(125_000n),
  wsolHelper: false,
  tokenAccountBytes: 165,
});

interface Probe {
  readonly reads: { venue: string; pool: string; mint: string; minSlot: Slot; priority: string }[];
  read: PoolRead | null | 'throw';
  /** Runs while the step waits for its read. */
  during: (() => void) | null;
  rent: Lamports | null;
  /** A number is malformed (the planner refuses it); 'throw' is a fee source that throws. */
  p75: bigint | null | number | 'throw';
  ids: 'ok' | 'throw-position' | 'throw-order';
  /** What the owner's flags are read with, right before T1 (step 3k-3); how often it was called. */
  observe: () => void;
  observed: number;
}

function stepWorld(w: TxWorld = txWorld()): { w: TxWorld; deps: EntryStepDeps; probe: Probe } {
  const probe: Probe = { reads: [], read: READ, during: null, rent: lamports(2_074_080n), p75: 100_000n, ids: 'ok', observe: () => undefined, observed: 0 }; // not the wSOL helper's 2,039,280
  let n = 0;
  const deps: EntryStepDeps = {
    engine: w.deps,
    pools: {
      read: (want, minSlot, priority) => {
        probe.reads.push({ venue: want.venue, pool: want.pool, mint: want.mint, minSlot, priority });
        if (probe.read === 'throw') {
          return Promise.reject(new Error('node down'));
        }
        const { read, during } = probe;
        return during === null ? Promise.resolve(read) : Promise.resolve().then(() => (during(), read));
      },
    },
    fees: {
      p75: () => {
        if (probe.p75 === 'throw') {
          throw new Error('fee cache broken');
        }
        return typeof probe.p75 === 'bigint' ? microLamportsPerCu(probe.p75) : (probe.p75 as null);
      },
    },
    accountRent: { rentFor: (bytes) => (bytes === 165 ? probe.rent : null) },
    cost: { costBpsAt: () => 450 },
    observe: () => {
      probe.observed += 1;
      probe.observe();
    },
    ids: {
      positionId: () => {
        if (probe.ids === 'throw-position') {
          throw new Error('rng broken');
        }
        return `ps_${(n += 1).toString(16).padStart(32, '0')}`;
      },
      orderId: () => {
        if (probe.ids === 'throw-order') {
          throw new Error('rng broken');
        }
        return `or_${(n += 1).toString(16).padStart(32, '0')}`;
      },
    },
  };
  return { w, deps, probe };
}

const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

const decisionOf = (w: TxWorld, intentId: string): Record<string, unknown> | undefined => w.db.get('SELECT approved, stage, reasons_json, size FROM risk_decisions WHERE intent_id = ?', intentId);

describe('the entry step file', () => {
  it('exports the entry step only', () => {
    assert.deepEqual(Object.keys(stepFile).sort(), ['entryStep']);
  });
});

describe('entryStep: the pool read, the market, the preview, the plan, T1', () => {
  it('an entry that passes: T1 approves the plan built from the engine\'s own read, sized as T1 sized it', async () => {
    const { w, deps, probe } = stepWorld();
    const out = await entryStep(deps, SIGNAL, VERDICT);
    assert.equal(out.kind, 'sent');
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out.kind === 'sent' ? out.outcome : out));
    const plan = out.outcome.plan;
    const intentId = entryIntentId('momentum', 'MintA', WINDOW);
    assert.equal(plan.intentId, intentId);
    // the market, worked out here apart from the planner: the read's slot and fee config, the highest total of its near
    // sets (125, not 100), the chain's exact-in rule at its worst set (25/5/95 gives fewer tokens than 20/5/75)
    assert.deepEqual([plan.quoteSlot, plan.feeBps, plan.feeConfigSlot, plan.venue, plan.pool], [1_000n, 125, 995n, 'pumpswap', 'PoolA']);
    assert.ok(buyOut(plan.inAmount, 20_000_000_000n, 10n ** 15n, HIGH) < buyOut(plan.inAmount, 20_000_000_000n, 10n ** 15n, LOW));
    assert.equal(plan.expectedOut, buyOut(plan.inAmount, 20_000_000_000n, 10n ** 15n, HIGH));
    assert.deepEqual(out.request.market.quote, { slot: 1_000n, feeBps: 125, feeConfigSlot: 995n });
    assert.equal(out.request.market.quotedOut, plan.expectedOut);
    assert.equal(out.request.market.poolRealSolReserve, 20_000_000_000n);
    assert.equal(out.request.market.rentRequired, 2_074_080n);
    assert.equal(out.request.market.simulatedCu, null);
    assert.equal(out.request.market.attemptsAllowed, 3);
    assert.equal(plan.rentLamports, 2_074_080n);
    assert.equal(plan.cuPrice, 100_000n);
    assert.equal(plan.tokenAccount, 'AtaOfMintA');
    assert.equal(plan.wallet, 'OurWallet');
    // T1 sized on its own snapshot: the preview's size is the same
    const d = decisionOf(w, intentId);
    assert.deepEqual([d?.['approved'], d?.['size']], [1n, plan.inAmount.toString()]);
    assert.equal(out.previewed, true);
    // the reader gets the verdict's venue, pool and mint (PHASE3_DESIGN s.16.1, "Every caller")
    assert.deepEqual(probe.reads, [{ venue: 'pumpswap', pool: 'PoolA', mint: 'MintA', minSlot: SLOT - 23n, priority: 'P1' }]);
    assert.ok(canonicalPlan(plan).length > 0);
  });

  it('a boosted pool: the price on its effective quote, the liquidity T1 measures on the SOL it can pay out (s.16.1; s.16.3)', async () => {
    const { deps, probe } = stepWorld();
    probe.read = { ...READ, effectiveQuote: lamports(25_000_000_000n) }; // Q 25 SOL; the vault less waiting fees 20 SOL
    const out = await entryStep(deps, SIGNAL, VERDICT);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    assert.equal(out.request.market.poolRealSolReserve, 20_000_000_000n);
    assert.equal(out.request.plan.expectedOut, buyOut(out.request.plan.inAmount, 25_000_000_000n, 10n ** 15n, HIGH));
  });

  it('the same window again: duplicate, decided before the pool is read', async () => {
    const { deps, probe } = stepWorld();
    await entryStep(deps, SIGNAL, VERDICT);
    probe.reads.length = 0;
    const again = await entryStep(deps, SIGNAL, VERDICT);
    assert.deepEqual(again, { kind: 'duplicate', intentId: entryIntentId('momentum', 'MintA', WINDOW) });
    assert.deepEqual(probe.reads, []);
  });

  it('a refused preview still goes to T1 once, at the pool minimum, so the refusal is recorded and the window spent', async () => {
    const { w, deps } = stepWorld();
    w.sentinel.on = true; // KILL: T1 stores it, and the preview sees the latch after
    w.latch.markKill();
    const out = await entryStep(deps, SIGNAL, VERDICT);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'refused');
    assert.equal(out.previewed, false);
    assert.equal(out.outcome.stage, 'blocked');
    assert.equal(out.request.plan.inAmount, 20_000_000n);
    const d = decisionOf(w, entryIntentId('momentum', 'MintA', WINDOW));
    assert.deepEqual([d?.['approved'], d?.['stage']], [0n, 'blocked']);
  });

  it('the world moved between the preview and T1: T1 refuses on its own snapshot (fail closed)', async () => {
    const { w, deps } = stepWorld();
    let calls = 0;
    const moving: EntryStepDeps = {
      ...deps,
      engine: { ...w.deps, breakers: { breakers: () => ((calls += 1) === 1 ? [] : [{ name: 'DATA_STALE', scope: { kind: 'all' }, until: null }]) } },
    };
    const out = await entryStep(moving, SIGNAL, VERDICT);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'refused', show(out));
    assert.equal(out.previewed, true);
    assert.equal(out.outcome.stage, 'blocked');
  });

  it('latched entries, an unknown slot, a bad signal: nothing read, nothing recorded', async () => {
    const latched = stepWorld();
    latched.w.latch.set('storage');
    assert.deepEqual(await entryStep(latched.deps, SIGNAL, VERDICT), { kind: 'not-run', code: 'latched' });
    assert.deepEqual(latched.probe.reads, []);
    const noSlot = stepWorld();
    noSlot.w.slot.value = null;
    assert.deepEqual(await entryStep(noSlot.deps, SIGNAL, VERDICT), { kind: 'not-run', code: 'slot-unknown' });
    const bad = stepWorld();
    for (const s of [{ ...SIGNAL, strategy: 'copy' }, { ...SIGNAL, mint: 'bad mint' }, { ...SIGNAL, windowStartMs: -1 }]) {
      assert.deepEqual(await entryStep(bad.deps, s as EntrySignal, VERDICT), { kind: 'not-run', code: 'bad-request' });
    }
    assert.deepEqual(bad.probe.reads, []);
    assert.equal(bad.w.db.get('SELECT COUNT(*) AS n FROM intents')?.['n'], 0n);
  });

  it('a failed, wrong or malformed read, an unknown rent, a stale read or fee config, no quote: not run, nothing recorded', async () => {
    const cases: readonly [string, (p: Probe, w: TxWorld) => void][] = [
      ['pool-read-failed', (p) => void (p.read = null)],
      ['pool-read-failed', (p) => void (p.read = 'throw')],
      ['wrong-read', (p) => void (p.read = { ...READ, pool: 'PoolB' })],
      ['wrong-read', (p) => void (p.read = { ...READ, mint: 'MintB' })],
      ['wrong-read', (p) => void (p.read = { ...READ, venue: 'raydium-cpmm' })],
      ['rent-unknown', (p) => void (p.rent = null)],
      ['rent-unknown', (_p, w) => void (w.rent.value = null)],
      ['stale-read', (p) => void (p.read = { ...READ, contextSlot: slot(SLOT - 24n) })],
      ['stale-read', (p) => void (p.read = { ...READ, contextSlot: slot(SLOT + 1n) })],
      ['stale-read', (p) => void (p.read = { ...READ, feeConfigSlot: slot(SLOT - 24n) })],
      ['no-quote', (p) => void (p.read = { ...READ, tokenReserve: tokenUnits(0n) })], // an empty pool prices nothing
      ['bad-read', (p) => void (p.read = { ...READ, curve: { virtualQuote: lamports(1n), virtualToken: tokenUnits(1n), realToken: tokenUnits(0n), complete: false } })],
    ];
    for (const [code, set] of cases) {
      const { w, deps, probe } = stepWorld();
      set(probe, w);
      assert.deepEqual(await entryStep(deps, SIGNAL, VERDICT), { kind: 'not-run', code }, code);
      assert.equal(w.db.get('SELECT COUNT(*) AS n FROM intents')?.['n'], 0n, code);
    }
  });

  it('a preview that fails (the money check is stale) runs nothing and reports the fault; a busy database too', async () => {
    const { w, deps } = stepWorld();
    w.clock.advance(31_000); // the money check is now older than 30 s: readBuySnapshot refuses
    assert.deepEqual(await entryStep(deps, SIGNAL, VERDICT), { kind: 'not-run', code: 'preview-error' });
    assert.equal(w.db.get('SELECT COUNT(*) AS n FROM intents')?.['n'], 0n);
  });

  it('the intents cannot be read (the database closed): not run, a t1-buy fault, nothing read (the re-check, risk)', async () => {
    const { w, deps, probe } = stepWorld();
    w.db.close();
    assert.deepEqual(await entryStep(deps, SIGNAL, VERDICT), { kind: 'not-run', code: 'preview-error' });
    assert.deepEqual(probe.reads, []);
    assert.ok(w.alerts.seen.some((a) => a.codes?.[0] === 't1-buy'), show(w.alerts.seen));
  });

  it('the plan\'s output is the quote of exactly its own size (a pool with no fee: no rounding hides an error)', async () => {
    const { deps, probe } = stepWorld();
    const zero = fp(0, 0, 0);
    probe.read = { ...READ, fees: { near: [zero], all: [zero] } };
    const out = await entryStep(deps, SIGNAL, VERDICT);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    assert.equal(out.request.plan.feeBps, 0);
    assert.equal(out.request.plan.expectedOut, buyOut(out.request.plan.inAmount, 20_000_000_000n, 10n ** 15n, zero));
    assert.notEqual(out.request.plan.expectedOut, buyOut(out.request.plan.inAmount + 1n, 20_000_000_000n, 10n ** 15n, zero));
  });

  it('the curve: the output from the curve\'s exact-in rule on the read, quoted at its highest set (the block 0 twin)', async () => {
    const { deps, probe } = stepWorld();
    const curve = { virtualQuote: lamports(30_000_000_000n), virtualToken: tokenUnits(1_073_000_000_000_000n), realToken: tokenUnits(793_100_000_000_000n), complete: false };
    const sets = [fp(0, 95, 30), fp(0, 195, 30)];
    probe.read = { ...READ, venue: 'pump-curve', effectiveQuote: null, fees: { near: sets, all: sets }, curve };
    const out = await entryStep(deps, SIGNAL, { ...VERDICT, pool: { ...POOL, venue: 'pump-curve' } });
    assert.ok(out.kind === 'sent');
    assert.equal(out.request.plan.venue, 'pump-curve');
    assert.equal(out.request.plan.feeBps, 225);
    const inAmount = out.request.plan.inAmount;
    assert.equal(out.request.market.quotedOut, refCurveBuyExactQuoteIn(30_000_000_000n, 1_073_000_000_000_000n, 793_100_000_000_000n, inAmount, 195n, 30n).out);
  });
});

describe('entryStep: a hostile read or a throwing part is a not-run, never a throw (review AH, security F1 and risk 3)', () => {
  it('a read of a malformed shape is bad-read: a set total of 5,000 or a part of -1, no sets, near not in all, no effective quote, a slot as a number; nothing recorded', async () => {
    const shapes: readonly unknown[] = [
      { ...READ, fees: { near: [{ ...HIGH, creatorBps: 4_970 }], all: [{ ...HIGH, creatorBps: 4_970 }] } },
      { ...READ, fees: { near: [{ ...HIGH, lpBps: -1 }], all: [{ ...HIGH, lpBps: -1 }] } },
      { ...READ, fees: { near: [], all: [HIGH] } },
      { ...READ, fees: { near: [HIGH], all: [LOW] } },
      { ...READ, fees: undefined },
      { ...READ, fees: undefined, feeBps: { buy: 125, sell: 100 } }, // the shape before PHASE3_DESIGN s.16.1
      { ...READ, effectiveQuote: undefined },
      { ...READ, effectiveQuote: lamports(19_999_999_999n) }, // below the SOL it can pay out
      { ...READ, contextSlot: 1_000 },
      { ...READ, feeConfigSlot: 995 },
      { ...READ, quoteReserve: -1n },
      { ...READ, curve: { virtualQuote: 1n, virtualToken: 1n, realToken: 0n, complete: false } }, // a curve on a pool
      7,
    ];
    for (const shape of shapes) {
      const { w, deps, probe } = stepWorld();
      probe.read = shape as PoolRead;
      assert.deepEqual(await entryStep(deps, SIGNAL, VERDICT), { kind: 'not-run', code: 'bad-read' }, show(shape));
      assert.equal(w.db.get('SELECT COUNT(*) AS n FROM intents')?.['n'], 0n);
    }
    // a curve read that carries an effective quote (a curve has none)
    const curve = { virtualQuote: lamports(30_000_000_000n), virtualToken: tokenUnits(1_073_000_000_000_000n), realToken: tokenUnits(793_100_000_000_000n), complete: false };
    const sets = [fp(0, 95, 30)];
    const { deps, probe } = stepWorld();
    probe.read = { ...READ, venue: 'pump-curve', fees: { near: sets, all: sets }, curve };
    assert.deepEqual(await entryStep(deps, SIGNAL, { ...VERDICT, pool: { ...POOL, venue: 'pump-curve' } }), { kind: 'not-run', code: 'bad-read' });
  });

  it('a planner that refuses its inputs, a fee source or an id source that throws: step-error, a bug fault at t1-buy, nothing recorded', async () => {
    const cases: readonly [string, (p: Probe) => void, string][] = [
      ['planner', (p) => void (p.p75 = 100_000), 'error:planner'], // a number, not a bigint: the planner refuses it
      ['fee source', (p) => void (p.p75 = 'throw'), 'error:unexpected'],
      ['position id', (p) => void (p.ids = 'throw-position'), 'error:unexpected'],
      ['order id', (p) => void (p.ids = 'throw-order'), 'error:unexpected'],
    ];
    for (const [name, set, code] of cases) {
      const { w, deps, probe } = stepWorld();
      set(probe);
      assert.deepEqual(await entryStep(deps, SIGNAL, VERDICT), { kind: 'not-run', code: 'step-error' }, name);
      assert.deepEqual(w.alerts.seen.map((a) => [a.code, a.severity, a.codes]), [[code, 'bug', ['t1-buy']]], name);
      assert.equal(w.db.get('SELECT COUNT(*) AS n FROM intents')?.['n'], 0n, name);
    }
  });

  it('a fault sink that throws against its contract still leaves the not-run', async () => {
    const { w, deps, probe } = stepWorld();
    probe.p75 = 'throw';
    const broken = { ...deps, engine: { ...w.deps, faults: { report: (): void => { throw new Error('sink down'); } } } };
    assert.deepEqual(await entryStep(broken, SIGNAL, VERDICT), { kind: 'not-run', code: 'step-error' });
  });

  it('a signal or verdict that is not an object, or throws when read: not-run, never a throw', async () => {
    const getter = Object.defineProperty({ ...SIGNAL }, 'mint', { get: () => { throw new Error('boom'); } });
    for (const [signal, verdict] of [[null, VERDICT], [SIGNAL, null], [getter, VERDICT]] as const) {
      const { deps } = stepWorld();
      const out = await entryStep(deps, signal as unknown as EntrySignal, verdict as unknown as SafetyVerdict);
      assert.equal(out.kind, 'not-run');
    }
  });
});

describe('entryStep: the last look before T1 (step 3k-3, PHASE3_DESIGN s.24.20)', () => {
  const intents = (w: TxWorld): unknown => w.db.get('SELECT COUNT(*) AS n FROM intents')?.['n'];

  it('observe is called once, after everything the step waits for and draws, before T1 writes; no promise job runs between the two (P: await between; P: observed first)', async () => {
    const { w, deps, probe } = stepWorld();
    const seen: unknown[] = [];
    probe.observe = () => {
      seen.push([probe.reads.length, intents(w), w.latch.blocked().length]);
      probe.p75 = 'throw'; // the plan is made already
      probe.ids = 'throw-order'; // and so are its ids
      queueMicrotask(() => {
        seen.push('job');
        w.latch.set('storage'); // had T1 waited for one promise job, it would refuse
      });
    };
    const out = await entryStep(deps, SIGNAL, VERDICT);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    assert.deepEqual([seen, probe.observed], [[[1, 0n, 0], 'job'], 1]);
  });

  it('a stop that observe finds refuses the buy: recorded by T1, no approval (P: T1 on what the preview saw)', async () => {
    const stops: readonly ((w: TxWorld) => void)[] = [(w) => w.latch.markKill(), (w) => w.latch.set('storage'), (w) => void (w.sentinel.on = true), (w) => void persistKillTx(w.store, 'cli')];
    for (const [i, stop] of stops.entries()) {
      const { w, deps, probe } = stepWorld();
      probe.observe = () => stop(w);
      const out = await entryStep(deps, SIGNAL, VERDICT);
      assert.ok(out.kind === 'sent' && out.outcome.kind !== 'approved', `${i}: ${show(out)}`);
      assert.equal(out.previewed, true, 'the preview saw no stop');
      assert.equal(w.db.get('SELECT COUNT(*) AS n FROM approvals')?.['n'], 0n);
    }
  });

  it('an observe that throws: step-error, a bug at t1-buy, no buy and nothing recorded (P: swallowed)', async () => {
    const { w, deps, probe } = stepWorld();
    probe.observe = () => {
      throw new Error('flags unreadable');
    };
    assert.deepEqual(await entryStep(deps, SIGNAL, VERDICT), { kind: 'not-run', code: 'step-error' });
    assert.deepEqual(w.alerts.seen.map((a) => [a.code, a.severity, a.codes]), [['error:unexpected', 'bug', ['t1-buy']]]);
    assert.equal(intents(w), 0n);
    // a step without one buys nothing either: the member is required
    const none = stepWorld();
    assert.equal((await entryStep({ ...none.deps, observe: undefined as unknown as () => void }, SIGNAL, VERDICT)).kind, 'not-run');
    assert.equal(intents(none.w), 0n);
  });

  it('it is not called on any earlier end; a refused preview still goes to T1, so it is', async () => {
    const ends: readonly (readonly [string, (p: Probe, w: TxWorld) => void, Partial<EntrySignal>?])[] = [
      ['latched', (_p, w) => w.latch.set('storage')],
      ['slot-unknown', (_p, w) => void (w.slot.value = null)],
      ['bad-request', () => undefined, { mint: 'bad mint' }],
      ['pool-read-failed', (p) => void (p.read = null)],
      ['wrong-read', (p) => void (p.read = { ...READ, pool: 'PoolB' })],
      ['bad-read', (p) => void (p.read = 7 as unknown as PoolRead)],
      ['rent-unknown', (p) => void (p.rent = null)],
      ['stale-read', (p) => void (p.read = { ...READ, contextSlot: slot(SLOT - 24n) })],
      ['no-quote', (p) => void (p.read = { ...READ, tokenReserve: tokenUnits(0n) })],
      ['preview-error', (_p, w) => w.clock.advance(31_000)],
      ['step-error', (p) => void (p.p75 = 'throw')],
      ['step-error', (p) => void (p.ids = 'throw-order')],
    ];
    for (const [code, set, signal = {}] of ends) {
      const { w, deps, probe } = stepWorld();
      set(probe, w);
      assert.deepEqual(await entryStep(deps, { ...SIGNAL, ...signal }, VERDICT), { kind: 'not-run', code });
      assert.equal(probe.observed, 0, code);
    }
    const { deps, probe } = stepWorld();
    await entryStep(deps, SIGNAL, VERDICT);
    assert.equal((await entryStep(deps, SIGNAL, VERDICT)).kind, 'duplicate');
    assert.equal(probe.observed, 1);
    const killed = stepWorld();
    killed.w.sentinel.on = true;
    killed.w.latch.markKill();
    const out = await entryStep(killed.deps, SIGNAL, VERDICT);
    assert.deepEqual([out.kind, killed.probe.observed], ['sent', 1]);
  });
});

describe('entryStep: a read is judged by the slot after it (C159, step 3k-5a, PHASE3_DESIGN s.24.23)', () => {
  const intents = (w: TxWorld): unknown => w.db.get('SELECT COUNT(*) AS n FROM intents')?.['n'];
  /** The feed says SLOT (1,005) when the step begins and `after` when its read is back. */
  const movedTo = (after: bigint | null, contextSlot: bigint, feeConfigSlot = contextSlot): ReturnType<typeof stepWorld> => {
    const s = stepWorld();
    s.probe.read = { ...READ, contextSlot: slot(contextSlot), feeConfigSlot: slot(feeConfigSlot) };
    s.probe.during = () => void (s.w.slot.value = after);
    return s;
  };
  const cases: readonly (readonly [string, bigint, bigint, bigint, boolean])[] = [
    // what, the second slot, the read's, its fee config's, sent
    ['5 above the first, at the second', 1_010n, 1_010n, 1_010n, true],
    ['5 above the first, below the second', 1_012n, 1_010n, 1_010n, true],
    ['one above the second', 1_010n, 1_011n, 1_010n, false],
    ['the fee config one above the second (R594)', 1_010n, 1_010n, 1_011n, false],
    ['23 below the second, 4 below the first', 1_024n, 1_001n, 1_001n, true],
    ['24 below the second, 5 below the first', 1_024n, 1_000n, 1_001n, false],
    ['the fee config 24 below the second (R594)', 1_024n, 1_001n, 1_000n, false],
    ['a slow read, the freshest there is: 72 above the first, 23 below the second', 1_100n, 1_077n, 1_077n, true],
    ['the feed stepped back: at the first, one above the second', 1_004n, 1_005n, 1_004n, false],
    ['the feed stood still: at both', 1_005n, 1_005n, 1_005n, true],
  ];
  for (const [what, after, at, fee, sent] of cases) {
    it(`${what}: ${sent ? 'bought on' : 'stale-read'} (P: judged by the first slot; P: an edge moved by one)`, async () => {
      const { w, deps, probe } = movedTo(after, at, fee);
      const out = await entryStep(deps, SIGNAL, VERDICT);
      if (sent) {
        assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
        assert.deepEqual([out.request.market.quote.slot, probe.observed], [at, 1]);
      } else {
        assert.deepEqual({ ...out }, { kind: 'not-run', code: 'stale-read' });
        assert.deepEqual([intents(w), probe.observed], [0n, 0]);
      }
    });
  }

  it('no slot after the read: slot-unknown, no last look, nothing recorded, no alert, the window not spent (P: judged by the first; P: left to T1)', async () => {
    const { w, deps, probe } = movedTo(null, 1_005n);
    assert.deepEqual({ ...(await entryStep(deps, SIGNAL, VERDICT)) }, { kind: 'not-run', code: 'slot-unknown' });
    assert.deepEqual([intents(w), probe.observed, probe.reads.length, w.alerts.seen], [0n, 0, 1, []]);
    probe.during = null;
    w.slot.value = SLOT;
    const again = await entryStep(deps, SIGNAL, VERDICT);
    assert.ok(again.kind === 'sent' && again.outcome.kind === 'approved', show(again));
  });

  it('the lowest slot asked for is 23 below the first reading, however far the feed goes on (P: from the second)', async () => {
    const { deps, probe } = movedTo(1_024n, 1_010n);
    await entryStep(deps, SIGNAL, VERDICT);
    assert.deepEqual(probe.reads.map((r) => r.minSlot), [SLOT - 23n]);
  });

  it('from the second slot to the last look before T1 no promise job runs (P: a wait after the read was judged)', async () => {
    const { w, deps, probe } = movedTo(1_010n, 1_010n);
    const seen: string[] = [];
    let asked = 0;
    const currentSlot = (): bigint | null => {
      if ((asked += 1) === 2) {
        queueMicrotask(() => void seen.push('job'));
      }
      return w.slot.value;
    };
    probe.observe = () => void seen.push('look');
    const out = await entryStep({ ...deps, engine: { ...deps.engine, slots: { currentSlot } } }, SIGNAL, VERDICT);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    await Promise.resolve();
    assert.deepEqual(seen, ['look', 'job']);
  });
});
