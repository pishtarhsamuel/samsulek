// Step 8d, part 2 (docs/ENGINE_DESIGN.md s.3, a paper sell up to T1; s.10 row 8d): the exit step. It reads the
// position, its sells in flight and the exit caps in a transaction that writes nothing, reads the pool itself
// (P0, exits first), quotes the sell with our own overlay on the math the fill uses, plans floor(sellable x
// fraction / 10,000) (C8), and hands the plan to T1, which re-reads everything and approves reduce-only exits
// under any flag. Written before src/app/exit-step.ts, on the approval world of tx-world.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { exitIntentId, persistKillTx } from '../../../src/app/approve-tx.ts';
import * as stepFile from '../../../src/app/exit-step.ts';
import { exitStep, type ExitSignal, type ExitStepDeps } from '../../../src/app/exit-step.ts';
import { slot } from '../../../src/core/solana.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits } from '../../../src/core/units.ts';
import { NO_OVERLAY, type Overlay, type PoolRead } from '../../../src/execution/paper-model.ts';
import { insertOpening } from '../../../src/storage/repo-book.ts';
import type { FeeParts } from '../../../src/venues/math.ts';
import { refSwapSell } from '../../reference/venue-chain.ts';
import { WSOL } from '../risk/fixtures.ts';
import { SLOT, openPosition, txWorld, type TxWorld } from './tx-world.ts';
import { T } from './world.ts';

const fp = (lp: number, protocol: number, creator: number): FeeParts => Object.freeze({ lpBps: bps(lp), protocolBps: bps(protocol), creatorBps: bps(creator) });
/** Two candidate sets (PHASE3_DESIGN s.16.1): 20/5/75 (100 bps) and 25/5/95 (125 bps). */
const LOW = fp(20, 5, 75);
const HIGH = fp(25, 5, 95);
const POOL = Object.freeze({ id: 'PoolA', venue: 'pumpswap' as const, quoteMint: WSOL });
// 20 SOL and 10^10 tokens: the position's 400,000 tokens sell for a gross of 799,968 lamports, where the two sets'
// fees differ (8,000 and 10,000): the quote is at the worse
const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: 'PoolA',
  mint: 'MintA',
  contextSlot: slot(1_000n),
  quoteReserve: lamports(20_000_000_000n),
  effectiveQuote: lamports(20_000_000_000n),
  tokenReserve: tokenUnits(10n ** 10n),
  fees: Object.freeze({ near: [LOW, HIGH], all: [LOW, HIGH] }),
  feeConfigSlot: slot(995n),
  curve: null,
});
/** The chain's sell on (Q, base) at a set (the reference, not the code under test). */
const sellOf = (tokens: bigint, q: bigint, base: bigint, f: FeeParts): ReturnType<typeof refSwapSell> => refSwapSell(q, base, tokens, BigInt(f.lpBps), BigInt(f.protocolBps), BigInt(f.creatorBps));
// real-shaped ids, as core/rng.ts makes them (review AH, security F4)
const OPEN = `ps_${'a1'.repeat(16)}`;
const SMALL = `ps_${'b2'.repeat(16)}`;
const OPENING = `ps_${'c3'.repeat(16)}`;
const NOBODY = `ps_${'d4'.repeat(16)}`;

const SIGNAL: ExitSignal = Object.freeze({
  positionId: OPEN,
  fractionBps: 10_000,
  urgency: 'normal',
  reasons: Object.freeze(['take-profit']),
  inputs: Object.freeze({}),
  inputsAsOf: null,
  origin: Object.freeze({ kind: 'automatic' as const, sellSimPassed: true }),
});

interface Probe {
  readonly reads: { venue: string; pool: string; mint: string; priority: string }[];
  read: PoolRead | null | 'throw';
  overlay: Overlay | 'throw';
  readonly overlayAsks: [string, string][];
  /** A number is malformed (the planner refuses it); 'throw' is a fee source that throws. */
  p75: bigint | number | 'throw';
  ids: 'ok' | 'throw';
  /** What the exit watch heard, in order. */
  readonly watch: string[];
}

function stepWorld(): { w: TxWorld; deps: ExitStepDeps; probe: Probe } {
  const w = txWorld();
  openPosition(w.db, OPEN);
  const probe: Probe = { reads: [], read: READ, overlay: NO_OVERLAY, overlayAsks: [], p75: 150_000n, ids: 'ok', watch: [] };
  let n = 0;
  const watch = w.deps.exitWatch;
  const deps: ExitStepDeps = {
    engine: {
      ...w.deps,
      exitWatch: {
        approved: (id) => void (probe.watch.push(`approved:${id}`), watch.approved(id)),
        refused: (id, problems) => void (probe.watch.push(`refused:${id}`), watch.refused(id, problems)),
        failed: (id) => void (probe.watch.push(`failed:${id}`), watch.failed(id)),
      },
    },
    pools: {
      read: (want, _minSlot, priority) => {
        probe.reads.push({ venue: want.venue, pool: want.pool, mint: want.mint, priority });
        return probe.read === 'throw' ? Promise.reject(new Error('node down')) : Promise.resolve(probe.read);
      },
    },
    fees: {
      p75: () => {
        if (probe.p75 === 'throw') {
          throw new Error('fee cache broken');
        }
        return typeof probe.p75 === 'bigint' ? microLamportsPerCu(probe.p75) : (probe.p75 as unknown as ReturnType<typeof microLamportsPerCu>);
      },
    },
    overlays: {
      overlayOf: (positionId, pool) => {
        probe.overlayAsks.push([positionId, pool]);
        if (probe.overlay === 'throw') {
          throw new Error('fills unreadable');
        }
        return probe.overlay;
      },
    },
    ids: {
      orderId: () => {
        if (probe.ids === 'throw') {
          throw new Error('rng broken');
        }
        return `or_${(n += 1).toString(16).padStart(32, '0')}`;
      },
    },
  };
  return { w, deps, probe };
}

const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

describe('the exit step file', () => {
  it('exports the exit step only', () => {
    assert.deepEqual(Object.keys(stepFile).sort(), ['exitStep']);
  });
});

describe('exitStep: the position, the pool read, the quote with our overlay, the plan, T1', () => {
  it('a full exit of an open position: T1 approves the sell of every token, closing the account after it', async () => {
    const { deps, probe } = stepWorld();
    const out = await exitStep(deps, SIGNAL, POOL);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    const plan = out.outcome.plan;
    assert.deepEqual([plan.kind, plan.inAmount, plan.closeAccountAfter, plan.intentId], ['sell', 400_000n, true, exitIntentId(OPEN, 0)]);
    // the overlay is asked for this position in the pool read, and only there (review AH, risk 1)
    assert.deepEqual(probe.overlayAsks, [[OPEN, 'PoolA']]);
    assert.deepEqual(probe.watch, [`approved:${OPEN}`]);
    // the quote, worked out here: the highest total of the read's near sets (125, not 100), the chain's sell rule at
    // the worst set (no own trades yet). By hand: gross floor(20 SOL x 400,000 / (10^10 + 400,000)) = 799,968; at
    // 25/5/95 the parts 2,000 + 400 + 7,600 leave 789,968; at 20/5/75, 1,600 + 400 + 6,000 leave 791,968
    assert.deepEqual({ ...sellOf(400_000n, 20_000_000_000n, 10n ** 10n, HIGH) }, { gross: 799_968n, fee: 10_000n, net: 789_968n });
    assert.equal(sellOf(400_000n, 20_000_000_000n, 10n ** 10n, LOW).net, 791_968n);
    assert.equal(plan.expectedOut, 789_968n);
    assert.deepEqual(out.request.market.quote, { slot: 1_000n, feeBps: 125, feeConfigSlot: 995n });
    assert.equal(out.request.market.quotedOut, plan.expectedOut);
    // the reader gets the approved pool's venue and the position's mint (PHASE3_DESIGN s.16.1, "Every caller")
    assert.deepEqual(probe.reads, [{ venue: 'pumpswap', pool: 'PoolA', mint: 'MintA', priority: 'P0' }]);
  });

  it('our own trades move the quote: the overlay is applied before the venue math', async () => {
    const { deps, probe } = stepWorld();
    probe.overlay = { quoteAdded: 49_000_000n, quoteRemoved: 0n, tokensRemoved: 400_000n, tokensAdded: 0n };
    const out = await exitStep(deps, SIGNAL, POOL);
    assert.ok(out.kind === 'sent');
    assert.equal(out.request.market.quotedOut, sellOf(400_000n, 20_049_000_000n, 10n ** 10n - 400_000n, HIGH).net);
  });

  it('a sell whose gross passes what the pool can pay out (its quote reserve after our overlay) has no quote; at the cap it is sent', async () => {
    const short = stepWorld();
    short.probe.read = { ...READ, quoteReserve: lamports(799_967n) };
    assert.deepEqual(await exitStep(short.deps, SIGNAL, POOL), { kind: 'not-run', code: 'no-quote' });
    assert.deepEqual(short.probe.watch, [`failed:${OPEN}`]);
    const moved = stepWorld();
    moved.probe.read = { ...READ, quoteReserve: lamports(799_968n) };
    moved.probe.overlay = { ...NO_OVERLAY, quoteRemoved: 1n }; // our own sell took a lamport out: 799,967 left to pay
    assert.deepEqual(await exitStep(moved.deps, SIGNAL, POOL), { kind: 'not-run', code: 'no-quote' });
    const at = stepWorld();
    at.probe.read = { ...READ, quoteReserve: lamports(799_968n) };
    const out = await exitStep(at.deps, SIGNAL, POOL);
    assert.ok(out.kind === 'sent', show(out));
    assert.equal(out.request.market.quotedOut, 789_968n);
  });

  it('a sell in flight is not sold twice: the next plan sells only the rest, and T1 refuses it while the first is out', async () => {
    const { w, deps } = stepWorld();
    const first = await exitStep(deps, { ...SIGNAL, fractionBps: 2_500 }, POOL);
    assert.ok(first.kind === 'sent' && first.outcome.kind === 'approved', show(first));
    assert.equal(w.authority.redeemer.redeem(first.outcome.token, first.outcome.plan).ok, true); // T2: an order of 100,000 in flight
    const second = await exitStep(deps, SIGNAL, POOL);
    assert.ok(second.kind === 'sent' && second.outcome.kind === 'refused', show(second));
    assert.deepEqual([second.request.plan.inAmount, second.request.plan.closeAccountAfter], [300_000n, false]);
    assert.ok(second.outcome.problems.includes('exit-in-flight'));
  });

  it('a fraction sells floor(sellable x fraction / 10,000) and keeps the account', async () => {
    const { deps } = stepWorld();
    const out = await exitStep(deps, { ...SIGNAL, fractionBps: 3_333 }, POOL);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    assert.deepEqual([out.outcome.plan.inAmount, out.outcome.plan.closeAccountAfter], [133_320n, false]);
  });

  it('nothing to sell, a position that is not open or exiting, a bad signal: not run, no exit number used', async () => {
    const tiny = stepWorld();
    openPosition(tiny.w.db, SMALL, 'MintB', 9_999n);
    tiny.probe.read = { ...READ, mint: 'MintB' };
    // 9,999 x 1 / 10,000 = 0: nothing to sell
    assert.deepEqual(await exitStep(tiny.deps, { ...SIGNAL, positionId: SMALL, fractionBps: 1 }, POOL), { kind: 'not-run', code: 'nothing-to-sell' });
    const opening = stepWorld();
    opening.w.db.transaction((tx) => insertOpening(tx, { id: OPENING, mint: 'MintB', strategy: 'momentum', mode: 'paper', openedAt: T - 5_000, maxSpend: lamports(30_000_000n) }, lamports(125_000n)));
    assert.deepEqual(await exitStep(opening.deps, { ...SIGNAL, positionId: OPENING }, POOL), { kind: 'not-run', code: 'position-not-sellable' });
    const missing = stepWorld();
    assert.deepEqual(await exitStep(missing.deps, { ...SIGNAL, positionId: NOBODY }, POOL), { kind: 'not-run', code: 'read-error' });
    const bad = stepWorld();
    const notOwn = ['ps 1', 'ps_open1', `ps_${'A1'.repeat(16)}`, `or_${'a1'.repeat(16)}`, `ps${'a1'.repeat(16)}`, 7]; // only an own position id
    for (const s of [...notOwn.map((positionId) => ({ ...SIGNAL, positionId })), { ...SIGNAL, fractionBps: 0 }, { ...SIGNAL, fractionBps: 10_001 }]) {
      assert.deepEqual(await exitStep(bad.deps, s as ExitSignal, POOL), { kind: 'not-run', code: 'bad-request' });
    }
    for (const w of [tiny.w, opening.w, missing.w, bad.w]) {
      assert.equal(w.db.get("SELECT COUNT(*) AS n FROM intents WHERE kind = 'exit'")?.['n'], 0n);
    }
    // none of these is a blocked exit: the exit watch hears nothing
    for (const probe of [tiny.probe, opening.probe, missing.probe, bad.probe]) {
      assert.deepEqual(probe.watch, []);
    }
  });

  it('a failed, wrong or stale read, an unreadable overlay, no quote, an unknown slot: not run, nothing written', async () => {
    const cases: readonly [string, (p: Probe, w: TxWorld) => void][] = [
      ['pool-read-failed', (p) => void (p.read = null)],
      ['pool-read-failed', (p) => void (p.read = 'throw')],
      ['wrong-read', (p) => void (p.read = { ...READ, mint: 'MintB' })],
      ['wrong-read', (p) => void (p.read = { ...READ, pool: 'PoolB' })],
      ['bad-read', (p) => void (p.read = { ...READ, fees: { near: [LOW], all: [LOW, { ...HIGH, creatorBps: bps(4_970) }] } })], // a total of 5,000
      ['stale-read', (p) => void (p.read = { ...READ, contextSlot: slot(SLOT - 24n) })],
      ['overlay-error', (p) => void (p.overlay = 'throw')],
      ['overlay-error', (p) => void (p.overlay = { ...NO_OVERLAY, tokensAdded: -1n })],
      ['no-quote', (p) => void (p.overlay = { ...NO_OVERLAY, quoteRemoved: 20_000_000_000n })],
      ['slot-unknown', (_p, w) => void (w.slot.value = null)],
    ];
    for (const [code, set] of cases) {
      const { w, deps, probe } = stepWorld();
      set(probe, w);
      assert.deepEqual(await exitStep(deps, SIGNAL, POOL), { kind: 'not-run', code }, code);
      assert.equal(w.db.get("SELECT COUNT(*) AS n FROM intents WHERE kind = 'exit'")?.['n'], 0n, code);
      // every not-run after the position read counts toward exit-blocked (review AH, risk 2); an unknown slot does not
      assert.deepEqual(probe.watch, code === 'slot-unknown' ? [] : [`failed:${OPEN}`], code);
    }
  });

  it('exits are approved under KILL, a halt and latched entries: no flag stops a reduce-only exit', async () => {
    const { w, deps } = stepWorld();
    assert.equal(persistKillTx(w.store, 'cli'), 'set');
    w.latch.set('storage');
    w.latch.markKill();
    const out = await exitStep(deps, SIGNAL, POOL);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
  });

  it('an exiting position (every token sold) gets the account close', async () => {
    const { w, deps } = stepWorld();
    w.db.transaction((tx) => tx.run("UPDATE positions SET status = 'exiting', token_units = '0', tokens_sold = tokens_bought WHERE id = ?", OPEN));
    const out = await exitStep(deps, SIGNAL, POOL);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    assert.deepEqual([out.outcome.plan.kind, out.outcome.plan.inAmount, out.outcome.plan.expectedOut], ['close-account', 0n, 0n]);
  });
});

describe('exitStep: a blocked exit is always heard, and the step never throws (review AH, risk 2 and 3, security F1)', () => {
  it('five not-runs in a row after the position read raise exit-blocked; an unreadable overlay is also a fault at t1-exit', async () => {
    const { w, deps, probe } = stepWorld();
    probe.overlay = 'throw';
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(await exitStep(deps, SIGNAL, POOL), { kind: 'not-run', code: 'overlay-error' });
    }
    assert.deepEqual(probe.watch, Array.from({ length: 5 }, () => `failed:${OPEN}`));
    assert.ok(w.alerts.seen.some((a) => a.code === 'exit-blocked' && a.codes?.[0] === OPEN), show(w.alerts.seen));
    // a thrown Error is unexpected: a bug alert at t1-exit (the fault sink's own rules)
    assert.ok(w.alerts.seen.some((a) => a.code === 'error:unexpected' && a.severity === 'bug' && a.codes?.[0] === 't1-exit'), show(w.alerts.seen));
    // a malformed overlay is the paper model's refusal, named by its code
    const named = stepWorld();
    named.probe.overlay = { ...NO_OVERLAY, tokensAdded: -1n };
    await exitStep(named.deps, SIGNAL, POOL);
    assert.deepEqual(named.w.alerts.seen.map((a) => [a.code, a.severity, a.codes]), [['error:paper-bad-overlay', 'bug', ['t1-exit']]]);
  });

  it('a planner that refuses its inputs, a fee source or an id source that throws: step-error, a fault at t1-exit, the exit watch told', async () => {
    const cases: readonly [string, (p: Probe) => void, string][] = [
      ['planner', (p) => void (p.p75 = 150_000), 'error:planner'],
      ['fee source', (p) => void (p.p75 = 'throw'), 'error:unexpected'],
      ['order id', (p) => void (p.ids = 'throw'), 'error:unexpected'],
    ];
    for (const [name, set, code] of cases) {
      const { w, deps, probe } = stepWorld();
      set(probe);
      assert.deepEqual(await exitStep(deps, SIGNAL, POOL), { kind: 'not-run', code: 'step-error' }, name);
      assert.deepEqual(w.alerts.seen.map((a) => [a.code, a.severity, a.codes]), [[code, 'bug', ['t1-exit']]], name);
      assert.deepEqual(probe.watch, [`failed:${OPEN}`], name);
      assert.equal(w.db.get("SELECT COUNT(*) AS n FROM intents WHERE kind = 'exit'")?.['n'], 0n, name);
    }
  });

  it('a hostile read: a fee part of -1, no sets, near not in all, no effective quote, a slot as a number, a curve on a pool: bad-read, the exit watch told', async () => {
    const shapes: readonly unknown[] = [
      { ...READ, fees: { near: [{ ...LOW, creatorBps: -1 }], all: [{ ...LOW, creatorBps: -1 }] } },
      { ...READ, fees: { near: [LOW], all: [] } },
      { ...READ, fees: { near: [LOW, HIGH], all: [HIGH] } },
      { ...READ, fees: undefined, feeBps: { buy: 125, sell: 100 } }, // the shape before PHASE3_DESIGN s.16.1
      { ...READ, effectiveQuote: lamports(0n) },
      { ...READ, effectiveQuote: null },
      { ...READ, contextSlot: 1_000 },
      { ...READ, curve: { virtualQuote: 1n, virtualToken: 1n, realToken: 0n, complete: false } },
      'read',
    ];
    for (const shape of shapes) {
      const { deps, probe } = stepWorld();
      probe.read = shape as PoolRead;
      assert.deepEqual(await exitStep(deps, SIGNAL, POOL), { kind: 'not-run', code: 'bad-read' }, show(shape));
      assert.deepEqual(probe.watch, [`failed:${OPEN}`]);
    }
  });

  it('a fault sink and an exit watch that throw against their contracts still leave the not-run', async () => {
    const { w, deps, probe } = stepWorld();
    probe.p75 = 'throw';
    const raise = (): void => {
      throw new Error('down');
    };
    const broken = { ...deps, engine: { ...w.deps, faults: { report: raise }, exitWatch: { approved: raise, refused: raise, failed: raise } } };
    assert.deepEqual(await exitStep(broken, SIGNAL, POOL), { kind: 'not-run', code: 'step-error' });
  });

  it('a signal or pool that is not an object, or throws when read: not-run, never a throw', async () => {
    const getter = Object.defineProperty({ ...SIGNAL }, 'urgency', { get: () => { throw new Error('boom'); } });
    for (const [signal, pool] of [[null, POOL], [SIGNAL, null], [getter, POOL]] as const) {
      const { deps } = stepWorld();
      const out = await exitStep(deps, signal as unknown as ExitSignal, pool as unknown as typeof POOL);
      assert.equal(out.kind, 'not-run');
    }
  });
});
