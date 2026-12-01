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
import { cpAmountOut } from '../../../src/venues/math.ts';
import { WSOL } from '../risk/fixtures.ts';
import { SLOT, openPosition, txWorld, type TxWorld } from './tx-world.ts';
import { T } from './world.ts';

const POOL = Object.freeze({ id: 'PoolA', venue: 'pumpswap' as const, quoteMint: WSOL });
const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: 'PoolA',
  mint: 'MintA',
  contextSlot: slot(1_000n),
  quoteReserve: lamports(20_000_000_000n),
  tokenReserve: tokenUnits(10n ** 15n),
  feeBps: Object.freeze({ buy: bps(125), sell: bps(100) }),
  feeConfigSlot: slot(995n),
  curve: null,
});
const SIGNAL: ExitSignal = Object.freeze({
  positionId: 'ps_open1',
  fractionBps: 10_000,
  urgency: 'normal',
  reasons: Object.freeze(['take-profit']),
  inputs: Object.freeze({}),
  inputsAsOf: null,
  origin: Object.freeze({ kind: 'automatic' as const, sellSimPassed: true }),
});

interface Probe {
  readonly reads: { pool: string; priority: string }[];
  read: PoolRead | null | 'throw';
  overlay: Overlay | 'throw';
}

function stepWorld(): { w: TxWorld; deps: ExitStepDeps; probe: Probe } {
  const w = txWorld();
  openPosition(w.db, 'ps_open1');
  const probe: Probe = { reads: [], read: READ, overlay: NO_OVERLAY };
  let n = 0;
  const deps: ExitStepDeps = {
    engine: w.deps,
    pools: {
      read: (pool, _venue, _minSlot, priority) => {
        probe.reads.push({ pool, priority });
        return probe.read === 'throw' ? Promise.reject(new Error('node down')) : Promise.resolve(probe.read);
      },
    },
    fees: { p75: () => microLamportsPerCu(150_000n) },
    overlays: {
      overlayOf: () => {
        if (probe.overlay === 'throw') {
          throw new Error('fills unreadable');
        }
        return probe.overlay;
      },
    },
    ids: { orderId: () => `or_${(n += 1).toString(16).padStart(32, '0')}` },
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
    assert.deepEqual([plan.kind, plan.inAmount, plan.closeAccountAfter, plan.intentId], ['sell', 400_000n, true, exitIntentId('ps_open1', 0)]);
    // the quote, worked out here: the sell fee of the read, the venue math on the read (no own trades yet)
    assert.equal(plan.expectedOut, cpAmountOut(400_000n, 10n ** 15n, 20_000_000_000n, bps(100)));
    assert.deepEqual(out.request.market.quote, { slot: 1_000n, feeBps: 100, feeConfigSlot: 995n });
    assert.equal(out.request.market.quotedOut, plan.expectedOut);
    assert.deepEqual(probe.reads, [{ pool: 'PoolA', priority: 'P0' }]);
  });

  it('our own trades move the quote: the overlay is applied before the venue math', async () => {
    const { deps, probe } = stepWorld();
    probe.overlay = { quoteAdded: 49_000_000n, quoteRemoved: 0n, tokensRemoved: 400_000n, tokensAdded: 0n };
    const out = await exitStep(deps, SIGNAL, POOL);
    assert.ok(out.kind === 'sent');
    assert.equal(out.request.market.quotedOut, cpAmountOut(400_000n, 10n ** 15n - 400_000n, 20_049_000_000n, bps(100)));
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
    openPosition(tiny.w.db, 'ps_small', 'MintB', 9_999n);
    tiny.probe.read = { ...READ, mint: 'MintB' };
    // 9,999 x 1 / 10,000 = 0: nothing to sell
    assert.deepEqual(await exitStep(tiny.deps, { ...SIGNAL, positionId: 'ps_small', fractionBps: 1 }, POOL), { kind: 'not-run', code: 'nothing-to-sell' });
    const opening = stepWorld();
    opening.w.db.transaction((tx) => insertOpening(tx, { id: 'ps_opening', mint: 'MintB', strategy: 'momentum', mode: 'paper', openedAt: T - 5_000, maxSpend: lamports(30_000_000n) }, lamports(125_000n)));
    assert.deepEqual(await exitStep(opening.deps, { ...SIGNAL, positionId: 'ps_opening' }, POOL), { kind: 'not-run', code: 'position-not-sellable' });
    const missing = stepWorld();
    assert.deepEqual(await exitStep(missing.deps, { ...SIGNAL, positionId: 'ps_nobody' }, POOL), { kind: 'not-run', code: 'read-error' });
    const bad = stepWorld();
    for (const s of [{ ...SIGNAL, positionId: 'ps 1' }, { ...SIGNAL, fractionBps: 0 }, { ...SIGNAL, fractionBps: 10_001 }]) {
      assert.deepEqual(await exitStep(bad.deps, s as ExitSignal, POOL), { kind: 'not-run', code: 'bad-request' });
    }
    for (const w of [tiny.w, opening.w, missing.w, bad.w]) {
      assert.equal(w.db.get("SELECT COUNT(*) AS n FROM intents WHERE kind = 'exit'")?.['n'], 0n);
    }
  });

  it('a failed, wrong or stale read, an unreadable overlay, no quote, an unknown slot: not run, nothing written', async () => {
    const cases: readonly [string, (p: Probe, w: TxWorld) => void][] = [
      ['pool-read-failed', (p) => void (p.read = null)],
      ['pool-read-failed', (p) => void (p.read = 'throw')],
      ['wrong-read', (p) => void (p.read = { ...READ, mint: 'MintB' })],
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
    w.db.transaction((tx) => tx.run("UPDATE positions SET status = 'exiting', token_units = '0', tokens_sold = tokens_bought WHERE id = 'ps_open1'"));
    const out = await exitStep(deps, SIGNAL, POOL);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    assert.deepEqual([out.outcome.plan.kind, out.outcome.plan.inAmount, out.outcome.plan.expectedOut], ['close-account', 0n, 0n]);
  });
});
