// Step 8d, part 2 (docs/ENGINE_DESIGN.md s.3, a paper sell up to T1; s.10 row 8d): the exit step. It reads the
// position, its sells in flight and the exit caps in a transaction that writes nothing, reads the pool itself
// (P0, exits first), quotes the sell with our own overlay on the math the fill uses, plans floor(sellable x
// fraction / 10,000) (C8), and hands the plan to T1, which re-reads everything and approves reduce-only exits
// under any flag. Written before src/app/exit-step.ts, on the approval world of tx-world.ts.
// Step 3k-3 (PHASE3_DESIGN s.24.20) adds the pool check before any read, the reason of a failed read, the owner's orders and
// three codes the exit watch hears. Readings:
// - R569: `why` is 'error' for a reader that throws, rejects, or answers neither a read nor one of the 17 codes (a name every
//   object has, such as toString, is not one); an answer whose `read` is something else than a read stays bad-read.
// - R570: a position that is not open or exiting is position-not-sellable before its pool is asked: an opening one has no
//   landed order, and that is no bug.
// Step 3k-5a (PHASE3_DESIGN s.24.23, C159): a read is judged by the feed's slot after it. Readings:
// - R592: the fee config's slot is judged by the same second slot as the read's own, both edges.
// - R593: a feed that is gone after a read that FAILED: `pool-read-failed` or `slot-unknown`, the plan does not say which;
//   asked here is only that nothing is sent. The same for a read that is wrong or malformed.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { exitIntentId, persistKillTx } from '../../../src/app/approve-tx.ts';
import { POOL_READ_CODES, type PoolReadWhy } from '../../../src/app/pool-reader.ts';
import * as stepFile from '../../../src/app/exit-step.ts';
import { exitStep, type ExitSignal, type ExitStepDeps } from '../../../src/app/exit-step.ts';
import { slot, type Slot } from '../../../src/core/solana.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits } from '../../../src/core/units.ts';
import { NO_OVERLAY, type Overlay, type PoolRead } from '../../../src/execution/paper-model.ts';
import { insertOpening, readPosition } from '../../../src/storage/repo-book.ts';
import { finishRequest } from '../../../src/storage/repo-requests.ts';
import type { FeeParts } from '../../../src/venues/math.ts';
import { refSwapSell } from '../../reference/venue-chain.ts';
import { WSOL } from '../risk/fixtures.ts';
import { dump } from '../storage/helpers.ts';
import { exitOrder, landBuy } from '../storage/landed-buy.ts';
import { confirmed, overDb, pair } from '../storage/requests-world.ts';
import { PROGRAM } from '../venues/layouts.ts';
import { keyBytesOf, refFindPda, utf8 } from '../venues/pda-ref.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { SLOT, boughtPosition, txWorld, type TxWorld } from './tx-world.ts';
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
  /** The lowest slot each read asked for. */
  readonly minSlots: Slot[];
  read: PoolRead | null | 'throw';
  /** The reader's whole answer, when set: what `read` would say is not asked. */
  answer: (() => Promise<PoolReadWhy>) | null;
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
  boughtPosition(w.db, OPEN);
  const probe: Probe = { reads: [], minSlots: [], read: READ, answer: null, overlay: NO_OVERLAY, overlayAsks: [], p75: 150_000n, ids: 'ok', watch: [] };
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
      readWhy: (want, minSlot, priority) => {
        probe.minSlots.push(minSlot);
        probe.reads.push({ venue: want.venue, pool: want.pool, mint: want.mint, priority });
        if (probe.answer !== null) {
          return probe.answer();
        }
        if (probe.read === 'throw') {
          return Promise.reject(new Error('node down'));
        }
        return Promise.resolve(probe.read === null ? { code: 'read-failed' as const } : { read: probe.read, judged: true });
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
    boughtPosition(tiny.w.db, SMALL, 'MintB', 9_999n);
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
    // none of these is a blocked exit: the exit watch hears nothing. A position that cannot be read is one (step 3k-3)
    for (const probe of [tiny.probe, opening.probe, bad.probe]) {
      assert.deepEqual(probe.watch, []);
    }
    assert.deepEqual(missing.probe.watch, [`failed:${NOBODY}`]);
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
      const why = probe.read === null ? { why: 'read-failed' } : probe.read === 'throw' ? { why: 'error' } : {}; // that code alone says why
      assert.deepEqual({ ...(await exitStep(deps, SIGNAL, POOL)) }, { kind: 'not-run', code, ...why }, code);
      assert.equal(w.db.get("SELECT COUNT(*) AS n FROM intents WHERE kind = 'exit'")?.['n'], 0n, code);
      // each leaves a sellable position unsold and counts toward exit-blocked (review AH, risk 2; an unknown slot since 3k-3)
      assert.deepEqual(probe.watch, [`failed:${OPEN}`], code);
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

describe('exitStep: the pool is checked before anything is read (step 3k-3, PHASE3_DESIGN s.24.20)', () => {
  const [COIN, CURVE_POOL] = [7, 9].map((n) => base58Of(new Uint8Array(32).fill(n))) as [string, string];
  const maker = refFindPda([utf8('pool-authority'), keyBytesOf(COIN)], PROGRAM.pump).address;
  /** The canonical PumpSwap pool of COIN, by the reference of the PDA tests. */
  const HOME: string = refFindPda([utf8('pool'), Uint8Array.of(0, 0), keyBytesOf(maker), keyBytesOf(COIN), keyBytesOf(WSOL)], PROGRAM.pumpswap).address;

  it('another pool, venue or quote mint than the position was bought in: wrong-pool, a bug at t1-exit, the watch told, no read, nothing written (P: left to T1, after the read)', async () => {
    for (const other of [{ id: 'PoolB' }, { venue: 'pump-curve' as const }, { venue: 'raydium-cpmm' as const }, { quoteMint: 'MintB' }]) {
      const { w, deps, probe } = stepWorld();
      const before = dump(w.db);
      assert.deepEqual(await exitStep(deps, SIGNAL, { ...POOL, ...other }), { kind: 'not-run', code: 'wrong-pool' }, show(other));
      assert.deepEqual([probe.reads, probe.overlayAsks, probe.watch], [[], [], [`failed:${OPEN}`]], show(other));
      assert.deepEqual(w.alerts.seen, [{ code: 'error:wrong-pool', severity: 'bug', codes: ['t1-exit'] }]);
      assert.equal(dump(w.db), before);
    }
  });

  it('a position bought on a curve is sold there, or in the canonical pool of its mint, not in another PumpSwap pool; one without a landed order nowhere', async () => {
    const coin = `ps_${'e5'.repeat(16)}`;
    const cases = [
      [{ id: HOME, venue: 'pumpswap' }, true],
      [{ id: CURVE_POOL, venue: 'pump-curve' }, true],
      [{ id: 'PoolA', venue: 'pumpswap' }, false],
    ] as const;
    for (const [where, sold] of cases) {
      const { w, deps, probe } = stepWorld();
      landBuy(w.db, { id: coin, mint: COIN, pool: CURVE_POOL, venue: 'pump-curve', openedAt: T - 9_000 });
      const sets = [fp(0, 95, 30)]; // a curve has no lp part
      const curve = { virtualQuote: lamports(30_000_000_000n), virtualToken: tokenUnits(1_073_000_000_000_000n), realToken: tokenUnits(793_100_000_000_000n), complete: false };
      probe.read = { ...READ, venue: where.venue, pool: where.id, mint: COIN, ...(where.venue === 'pump-curve' ? { curve, effectiveQuote: null, fees: { near: sets, all: sets } } : {}) };
      const out = await exitStep(deps, { ...SIGNAL, positionId: coin }, { ...POOL, ...where });
      assert.equal(out.kind === 'sent' ? out.outcome.kind : out.code, sold ? 'approved' : 'wrong-pool', show(out));
      assert.deepEqual(probe.reads, sold ? [{ venue: where.venue, pool: where.id, mint: COIN, priority: 'P0' }] : []);
    }
    const { w, deps, probe } = stepWorld();
    w.db.transaction((tx) => insertOpening(tx, { id: coin, mint: COIN, strategy: 'momentum', mode: 'paper', openedAt: T - 9_000, maxSpend: lamports(30_000_000n) }, lamports(125_000n)));
    assert.deepEqual(await exitStep(deps, { ...SIGNAL, positionId: coin }, POOL), { kind: 'not-run', code: 'position-not-sellable' }, 'opening: R570');
    assert.deepEqual([w.alerts.seen, probe.watch], [[], []]);
    w.db.transaction((tx) => tx.run("UPDATE positions SET status = 'open', max_spend = NULL, token_units = '400000', tokens_bought = '400000' WHERE id = ?", coin));
    assert.deepEqual(await exitStep(deps, { ...SIGNAL, positionId: coin }, POOL), { kind: 'not-run', code: 'wrong-pool' });
    assert.deepEqual(probe.reads, []);
  });

  it('a pool the caller changes while the step waits for its read is not the pool it sells in (P: the caller\'s object read again)', async () => {
    const { deps, probe } = stepWorld();
    const mine = { ...POOL } as { id: string; venue: 'pumpswap'; quoteMint: string };
    probe.answer = async () => {
      mine.id = 'PoolB';
      return { read: READ, judged: true };
    };
    const out = await exitStep(deps, SIGNAL, mine);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    assert.deepEqual([out.outcome.plan.pool, out.request.market.pool.id], ['PoolA', 'PoolA']);
  });
});

describe('exitStep: why a pool read failed (step 3k-3)', () => {
  it('each of the 17 codes of the reader comes out as `why`, frozen, and the watch is told', async () => {
    assert.equal(new Set(POOL_READ_CODES).size, 17);
    for (const code of POOL_READ_CODES) {
      const { deps, probe } = stepWorld();
      probe.answer = () => Promise.resolve({ code });
      const out = await exitStep(deps, SIGNAL, POOL);
      assert.deepEqual({ ...out }, { kind: 'not-run', code: 'pool-read-failed', why: code });
      assert.ok(Object.isFrozen(out));
      assert.deepEqual(probe.watch, [`failed:${OPEN}`]);
    }
  });

  it('a reader that answers neither a read nor a code it knows, or throws: `error`, never a throw nor its text (R569; P: the code passed on as it comes)', async () => {
    const boom = (): never => {
      throw new Error('node down');
    };
    const answers: readonly (() => unknown)[] = [
      boom,
      () => Promise.reject(new Error('node down')),
      ...[undefined, null, 7, '', 'timeout', [], {}, { code: 'nope' }, { code: '' }, { code: 'toString' }, { code: '__proto__' }, { code: 'constructor' }, { code: 7 }, { code: ['timeout'] }, { code: null }, { read: null }, { read: undefined, judged: true }].map((v) => () => Promise.resolve(v)),
      () => Promise.resolve(Object.defineProperty({}, 'code', { get: boom })),
      () => Promise.resolve(Object.defineProperty({}, 'read', { get: boom })),
    ];
    for (const [i, answer] of answers.entries()) {
      const { w, deps, probe } = stepWorld();
      probe.answer = answer as () => Promise<PoolReadWhy>;
      const out = await exitStep(deps, SIGNAL, POOL);
      assert.deepEqual({ ...out }, { kind: 'not-run', code: 'pool-read-failed', why: 'error' }, `answer ${i}`);
      assert.deepEqual(probe.watch, [`failed:${OPEN}`], `answer ${i}`);
      assert.equal(readPosition(w.db, OPEN).exitSeq, 0);
    }
  });

  it('a read whose slot could not be judged is sold on all the same (P206, P: an unjudged read refused)', async () => {
    const { deps, probe } = stepWorld();
    probe.answer = () => Promise.resolve({ read: READ, judged: false });
    const out = await exitStep(deps, SIGNAL, POOL);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
  });
});

describe('exitStep: what the exit watch hears (step 3k-3)', () => {
  it('five unknown slots in a row raise exit-blocked, and so do five positions that cannot be read (P: the two codes silent)', async () => {
    for (const code of ['slot-unknown', 'read-error'] as const) {
      const { w, deps, probe } = stepWorld();
      const positionId = code === 'slot-unknown' ? OPEN : NOBODY;
      if (code === 'slot-unknown') {
        w.slot.value = null;
      }
      const blocked = (): number => w.alerts.seen.filter((a) => a.code === 'exit-blocked' && a.codes?.[0] === positionId).length;
      for (let i = 1; i <= 5; i += 1) {
        assert.deepEqual(await exitStep(deps, { ...SIGNAL, positionId }, POOL), { kind: 'not-run', code });
        assert.equal(blocked(), i < 5 ? 0 : 1, `${code} ${i}`);
      }
      assert.deepEqual([probe.watch, probe.reads], [Array.from({ length: 5 }, () => `failed:${positionId}`), []]);
    }
  });

  it('an unknown slot with a text that is no position id of the engine\'s: nothing is told to the watch (P: any text in the alert)', async () => {
    for (const positionId of ['ps 1', 'ps_open1', `ps_${'A1'.repeat(16)}`, `or_${'a1'.repeat(16)}`, '', 7, null, undefined, [OPEN]]) {
      const { w, deps, probe } = stepWorld();
      w.slot.value = null;
      assert.deepEqual(await exitStep(deps, { ...SIGNAL, positionId } as unknown as ExitSignal, POOL), { kind: 'not-run', code: 'slot-unknown' }, String(positionId));
      assert.deepEqual([probe.watch, w.alerts.seen], [[], []], String(positionId));
    }
  });
});

describe("exitStep: an owner's order (step 3k-3)", () => {
  const owner = { ...SIGNAL, origin: { kind: 'owner' as const, requestId: 1 }, reasons: ['panic'] };
  const ownerWorld = (): ReturnType<typeof stepWorld> => {
    const s = stepWorld();
    const rows = overDb(s.w.db);
    pair(rows);
    confirmed(rows, 1, 'panic');
    return s;
  };

  it('reaches T1 as the owner\'s, and is approved without a sell simulation (P: the origin made automatic on the way)', async () => {
    const { w, deps } = ownerWorld();
    const out = await exitStep(deps, owner, POOL);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    assert.deepEqual({ ...out.request.origin }, { kind: 'owner', requestId: 1 });
    assert.deepEqual(w.alerts.seen, []);
  });

  it('that has had its ten orders: T1 answers owner-order-spent, and the exit watch hears nothing, however often (step 3k-5a; P: a failed exit)', async () => {
    const { w, deps, probe } = ownerWorld();
    for (let i = 0; i < 10; i += 1) {
      exitOrder(w.db, { positionId: OPEN, pool: 'PoolA', venue: 'pumpswap', status: 'failed', at: T - 5_000, inputs: { ownerRequest: 1 } });
    }
    const before = dump(w.db);
    for (let i = 0; i < 6; i += 1) {
      const out = await exitStep(deps, owner, POOL);
      assert.ok(out.kind === 'sent', show(out));
      assert.deepEqual({ ...out.outcome }, { kind: 'not-run', code: 'error:owner-order-spent' });
    }
    assert.deepEqual([probe.watch, w.alerts.seen, readPosition(w.db, OPEN).exitSeq, dump(w.db) === before], [[], [], 10, true]);
  });

  it('that was superseded while the step waited for its pool read: T1 answers owner-order-over, no alert, no exit number, nothing written (P: the order asked before the wait only)', async () => {
    const { w, deps, probe } = ownerWorld();
    let after = '';
    probe.answer = async () => {
      await Promise.resolve();
      w.db.transaction((tx) => finishRequest(tx, T + 5_000, 1, 'superseded'));
      after = dump(w.db);
      return { read: READ, judged: true };
    };
    const out = await exitStep(deps, owner, POOL);
    assert.ok(out.kind === 'sent', show(out));
    assert.deepEqual({ ...out.outcome }, { kind: 'not-run', code: 'error:owner-order-over' });
    assert.deepEqual([w.alerts.seen, readPosition(w.db, OPEN).exitSeq, dump(w.db) === after], [[], 0, true]);
  });
});

describe('exitStep: a read is judged by the slot after it (C159, step 3k-5a, PHASE3_DESIGN s.24.23)', () => {
  /** The feed says SLOT (1,005) when the step begins and `after` when its read is back. */
  const movedTo = (after: bigint | null, contextSlot: bigint, feeConfigSlot = contextSlot): ReturnType<typeof stepWorld> => {
    const s = stepWorld();
    s.probe.answer = async () => {
      await Promise.resolve();
      s.w.slot.value = after;
      return { read: { ...READ, contextSlot: slot(contextSlot), feeConfigSlot: slot(feeConfigSlot) }, judged: true };
    };
    return s;
  };
  const cases: readonly (readonly [string, bigint, bigint, bigint, boolean])[] = [
    // what, the second slot, the read's, its fee config's, sent
    ['5 above the first, at the second', 1_010n, 1_010n, 1_010n, true],
    ['5 above the first, below the second', 1_012n, 1_010n, 1_010n, true],
    ['one above the second', 1_010n, 1_011n, 1_010n, false],
    ['the fee config one above the second (R592)', 1_010n, 1_010n, 1_011n, false],
    ['23 below the second, 4 below the first', 1_024n, 1_001n, 1_001n, true],
    ['24 below the second, 5 below the first', 1_024n, 1_000n, 1_001n, false],
    ['the fee config 24 below the second (R592)', 1_024n, 1_001n, 1_000n, false],
    ['a slow read, the freshest there is: 72 above the first, 23 below the second', 1_100n, 1_077n, 1_077n, true],
    ['the feed stepped back: at the first, one above the second', 1_004n, 1_005n, 1_004n, false],
    ['the feed stood still: at both', 1_005n, 1_005n, 1_005n, true],
  ];
  for (const [what, after, at, fee, sent] of cases) {
    it(`${what}: ${sent ? 'sold on' : 'stale-read'} (P: judged by the first slot; P: an edge moved by one)`, async () => {
      const { w, deps, probe } = movedTo(after, at, fee);
      const out = await exitStep(deps, SIGNAL, POOL);
      if (sent) {
        assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
        assert.deepEqual([out.request.market.quote.slot, probe.watch], [at, [`approved:${OPEN}`]]);
      } else {
        assert.deepEqual({ ...out }, { kind: 'not-run', code: 'stale-read' });
        assert.deepEqual([probe.watch, readPosition(w.db, OPEN).exitSeq], [[`failed:${OPEN}`], 0]);
      }
    });
  }

  it('no slot after the read: slot-unknown, told to the watch each time, nothing written; five in a row raise exit-blocked (P: judged by the first; P: left to T1)', async () => {
    const { w, deps, probe } = movedTo(null, 1_005n);
    const before = dump(w.db);
    for (let i = 1; i <= 5; i += 1) {
      w.slot.value = SLOT;
      assert.deepEqual({ ...(await exitStep(deps, SIGNAL, POOL)) }, { kind: 'not-run', code: 'slot-unknown' });
    }
    assert.deepEqual([probe.reads.length, probe.watch], [5, Array.from({ length: 5 }, () => `failed:${OPEN}`)]);
    assert.deepEqual([w.alerts.seen.map((a) => a.code), dump(w.db) === before], [['exit-blocked'], true]);
  });

  it('no slot after a read that failed, is of another pool, or is no read: nothing is sent, the watch is told (R593)', async () => {
    for (const answer of [{ code: 'timeout' }, { read: { ...READ, pool: 'PoolB' }, judged: true }, { read: 'read', judged: true }] as unknown as PoolReadWhy[]) {
      const { w, deps, probe } = stepWorld();
      probe.answer = async () => {
        await Promise.resolve();
        w.slot.value = null;
        return answer;
      };
      const out = await exitStep(deps, SIGNAL, POOL);
      assert.equal(out.kind, 'not-run', show(out));
      assert.deepEqual(probe.watch, [`failed:${OPEN}`]);
    }
  });

  it('the lowest slot asked for is 23 below the first reading, however far the feed goes on (P: from the second)', async () => {
    const { w, deps, probe } = movedTo(1_024n, 1_010n);
    await exitStep(deps, SIGNAL, POOL);
    assert.deepEqual(probe.minSlots, [SLOT - 23n]);
    w.slot.value = 2_000n;
    await exitStep(deps, SIGNAL, POOL);
    assert.deepEqual(probe.minSlots, [SLOT - 23n, 1_977n]);
  });

  it('no slot before the read: slot-unknown without a read, as before, although the feed is back at once', async () => {
    const { w, deps, probe } = movedTo(SLOT, 1_005n);
    w.slot.value = null;
    assert.deepEqual({ ...(await exitStep(deps, SIGNAL, POOL)) }, { kind: 'not-run', code: 'slot-unknown' });
    assert.deepEqual([probe.reads, probe.watch], [[], [`failed:${OPEN}`]]);
  });

  it('from the second slot to the answer of T1 no promise job runs: the slot that judged the read is the one T1 sees (P: a wait in between)', async () => {
    const { w, deps } = movedTo(1_010n, 1_010n);
    const seen: string[] = [];
    let asked = 0;
    const engine = {
      ...deps.engine,
      slots: {
        currentSlot: (): bigint | null => {
          if ((asked += 1) === 2) {
            queueMicrotask(() => void seen.push('job'));
          }
          return w.slot.value;
        },
      },
      exitWatch: { ...deps.engine.exitWatch, approved: () => void seen.push('T1') },
    };
    const out = await exitStep({ ...deps, engine }, SIGNAL, POOL);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    await Promise.resolve();
    assert.deepEqual(seen, ['T1', 'job']);
  });
});
