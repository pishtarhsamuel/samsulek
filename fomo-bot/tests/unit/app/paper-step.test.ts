// Step 8e, part 2b (docs/ENGINE_DESIGN.md s.3, s.17, s.22.2, s.22.4, s.24): the paper step. From T1's outcome to a
// booked trade: T1's lines first (a buy's before its redeem), the model, the seed, the overlay and the rent read
// before the token is used, then T2's redeem, the submitted mark, the executor (made per order, its buy gate on the
// engine's one latch, the KILL file, the stored flags, halts and day state, and the breakers in scope), T3 with its
// busy retries, the attempt, fill and settle lines, and the alerts; an exit that does not land is told to the exit
// watch. It never throws. End to end on the approval world of tx-world.ts with the real entry and exit steps, T1, T2
// and T3; every address below is fake.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { approveBuyTx, persistHaltTx } from '../../../src/app/approve-tx.ts';
import { createDecisionWriter } from '../../../src/app/decisions.ts';
import { entryStep, type EntrySignal, type EntryStepDeps, type SafetyVerdict } from '../../../src/app/entry-step.ts';
import { exitStep, type ExitSignal, type ExitStepDeps } from '../../../src/app/exit-step.ts';
import * as stepFile from '../../../src/app/paper-step.ts';
import { createOverlaySource, paperStep, type PaperOrder, type PaperStepDeps, type PaperStepOutcome } from '../../../src/app/paper-step.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { slot } from '../../../src/core/solana.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits } from '../../../src/core/units.ts';
import { NO_OVERLAY, fillQuote, paperModel, rollBps, type PoolRead, type ReadTarget } from '../../../src/execution/paper-model.ts';
import { createDecisionLog, type DecisionInput } from '../../../src/ops/decision-log.ts';
import type { BreakerState } from '../../../src/risk/blocks.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';
import { athensDay } from '../../../src/core/day.ts';
import { readBook, readPosition } from '../../../src/storage/repo-book.ts';
import { addBan, readHalts, setEntriesStopped, setKill, setPaused } from '../../../src/storage/repo-flags.ts';
import { setStrategyMode } from '../../../src/storage/repo-owner.ts';
import { settleTx } from '../../../src/app/settle-tx.ts';
import * as shadowFile from '../../../src/app/shadow-step.ts';
import { createShadowRunner, type ShadowRunner } from '../../../src/app/shadow-step.ts';
import { addShadowFill, readShadowFill } from '../../../src/storage/repo-shadow.ts';
import { attemptsOf, readFill } from '../../../src/storage/repo-settle.ts';
import { StorageError, type Db, type Tx } from '../../../src/storage/sqlite.ts';
import { WSOL } from '../risk/fixtures.ts';
import { count } from '../storage/helpers.ts';
import { exitOrder } from '../storage/landed-buy.ts';
import { WINDOW, boughtPosition, entryRequest, txWorld, MARKET, type TxWorld } from './tx-world.ts';
import { T } from './world.ts';

const MINT = base58Of(new Uint8Array(32).fill(7));
const POOL = base58Of(new Uint8Array(32).fill(9));
const OTHER_MINT = base58Of(new Uint8Array(32).fill(13));
const VERDICT: SafetyVerdict = Object.freeze({
  pool: Object.freeze({ id: POOL, venue: 'pumpswap' as const, quoteMint: WSOL }),
  poolMinTrade: lamports(20_000_000n),
  newPositionP95ExitCost: lamports(125_000n),
  wsolHelper: false,
  tokenAccountBytes: 165,
});
const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: POOL,
  mint: MINT,
  contextSlot: slot(1_000n),
  quoteReserve: lamports(20_000_000_000n),
  effectiveQuote: lamports(20_000_000_000n),
  tokenReserve: tokenUnits(10n ** 15n),
  // two candidate sets (PHASE3_DESIGN s.16.1): 20/5/75 and 25/5/95; plans are quoted at 125, priced at the worse
  fees: Object.freeze({
    near: [Object.freeze({ lpBps: bps(20), protocolBps: bps(5), creatorBps: bps(75) }), Object.freeze({ lpBps: bps(25), protocolBps: bps(5), creatorBps: bps(95) })],
    all: [Object.freeze({ lpBps: bps(20), protocolBps: bps(5), creatorBps: bps(75) }), Object.freeze({ lpBps: bps(25), protocolBps: bps(5), creatorBps: bps(95) })],
  }),
  feeConfigSlot: slot(995n),
  curve: null,
});
const SIGNAL: EntrySignal = Object.freeze({
  strategy: 'momentum',
  mint: MINT,
  creator: 'CreatorA',
  sizeHint: 'normal',
  windowStartMs: WINDOW,
  confidenceBps: 7_500,
  inputsAsOf: T - 1_000,
  reasons: Object.freeze(['flow-up']),
  inputs: Object.freeze({ netFlowLamports: 123_456n }),
});
const MODEL = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model; // the defaults: the floors

const seedOf = (i: number): string => `sd_${i.toString(16).padStart(32, '0')}`;
/** Seeds whose first roll lands whatever p is (p is at most 9,500), and one whose three rolls all fail at 2,000. */
function seedsWhere(n: number, ok: (s: string) => boolean): string[] {
  const out: string[] = [];
  for (let i = 1; out.length < n; i += 1) {
    if (ok(seedOf(i))) {
      out.push(seedOf(i));
    }
  }
  return out;
}
const LANDING = seedsWhere(4, (s) => rollBps(s, 1) >= 9_500);
const FAILING = seedsWhere(1, (s) => [1, 2, 3].every((n) => rollBps(s, n) < 2_000))[0] as string;

const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

interface Probe {
  /** Run in order, one at each wait the executor or the retry loop asks for. */
  readonly hooks: (() => void)[];
  readonly waits: number[];
  readonly seeds: string[];
  readonly breakers: BreakerState[];
  /** Transactions that answer busy at BEGIN, once armed by a hook. */
  busy: number;
  monoBroken: boolean;
  readonly redeemedAfter: number[];
  /** The step's running orders, and what they held at each wait. */
  readonly running: Set<string>;
  readonly heldAtWaits: string[][];
  /** The 2x shadow's own reads (their priority) and waits, and its switches (step 8i). */
  readonly shadowReads: string[];
  readonly shadowWaits: number[];
  shadowMode: 'ok' | 'shed' | 'hang';
  /** While set, the shadow's waits are held until released, so a test sees the trade booked first. */
  shadowHold: boolean;
  readonly shadowHeld: (() => void)[];
  /** The shadow's transactions that answer busy at BEGIN. */
  shadowBusy: number;
  /** Every fault the shadow runner reports, as `site:busy` or `site:code` (AK re-check, risk 1: a busy one reaches the sink). */
  readonly shadowFaults: string[];
}

interface PaperWorld {
  readonly w: TxWorld;
  readonly deps: PaperStepDeps;
  readonly entry: EntryStepDeps;
  readonly exit: ExitStepDeps;
  readonly lines: DecisionInput[];
  readonly probe: Probe;
}

/** The engine's database, answering busy at BEGIN while the probe says so (the plain reads pass). */
function busyDb(real: Db, probe: Probe): Db {
  return {
    file: real.file,
    readOnly: false,
    get: (s: string, ...p: never[]) => real.get(s, ...p),
    all: (s: string, ...p: never[]) => real.all(s, ...p),
    close: () => real.close(),
    transaction: (fn: (tx: Tx) => unknown) => {
      if (probe.busy > 0) {
        probe.busy -= 1;
        throw new StorageError('busy', 'injected by the test');
      }
      return real.transaction(fn as (tx: Tx) => never);
    },
  } as unknown as Db;
}

function paperWorld(seeds: readonly string[] = LANDING): PaperWorld {
  const w = txWorld();
  const probe: Probe = {
    hooks: [],
    waits: [],
    seeds: [...seeds],
    breakers: [],
    busy: 0,
    monoBroken: false,
    redeemedAfter: [],
    running: new Set(),
    heldAtWaits: [],
    shadowReads: [],
    shadowWaits: [],
    shadowMode: 'ok',
    shadowHold: false,
    shadowHeld: [],
    shadowBusy: 0,
    shadowFaults: [],
  };
  let t = 0;
  let n = 0;
  // P156 (PHASE3_DESIGN s.21.21): an order fills only when the feed brought a new slot in its settle, so the executor's feed goes on
  // with its hand clock, a slot every 214 ms (it stood still before); the steps before T1 see `w.slot` as it is
  const feedAt = (ms: number): bigint | null => (w.slot.value === null ? null : w.slot.value + BigInt(Math.floor(ms / 214)));
  const lines: DecisionInput[] = [];
  const pools = {
    read: (_want: ReadTarget, minSlot: bigint): Promise<PoolRead | null> => Promise.resolve({ ...READ, contextSlot: slot(minSlot > 1_000n ? minSlot : 1_000n) }),
  };
  const fees = { p75: () => microLamportsPerCu(100_000n) };
  const ids = {
    positionId: (): string => `ps_${(n += 1).toString(16).padStart(32, '0')}`,
    orderId: (): string => `or_${(n += 1).toString(16).padStart(32, '0')}`,
    seedId: (): string => probe.seeds.shift() ?? seedOf(999_999),
  };
  const engine = { ...w.deps, db: busyDb(w.db, probe), breakers: { breakers: () => [...probe.breakers] } };
  const decisions = { write: (ls: readonly DecisionInput[]): void => void lines.push(...ls) };
  const redeemer = {
    mode: w.authority.redeemer.mode,
    redeem: (...a: Parameters<typeof w.authority.redeemer.redeem>) => {
      probe.redeemedAfter.push(lines.length);
      return w.authority.redeemer.redeem(...a);
    },
  };
  // the 2x shadow on its own reader, timers and monotonic clock (so the real run's waits and hooks stay its own), and a
  // database answering busy as probe.shadowBusy says
  let st = 0;
  const shadowPools = {
    read: (want: ReadTarget, minSlot: bigint, priority: string): Promise<PoolRead | null> => {
      probe.shadowReads.push(priority);
      if (probe.shadowMode === 'shed') {
        return Promise.resolve(null);
      }
      if (probe.shadowMode === 'hang') {
        return new Promise<PoolRead | null>(() => undefined);
      }
      return pools.read(want, minSlot);
    },
  };
  const shadowProbe = { ...probe, get busy(): number {
    return probe.shadowBusy;
  }, set busy(v: number) {
    probe.shadowBusy = v;
  } };
  const shadow = createShadowRunner({
    engine: {
      db: busyDb(w.db, shadowProbe as Probe),
      clock: w.deps.clock,
      faults: {
        report: (site, f) => {
          probe.shadowFaults.push(`${site}:${f.busy ? 'busy' : f.code}`);
          w.deps.faults.report(site, f);
        },
      },
    },
    exec: {
      pools: shadowPools as unknown as PaperStepDeps['exec']['pools'],
      fees,
      timers: {
        after: (ms, fn) => {
          probe.shadowWaits.push(ms);
          st += ms;
          const go = (): void => queueMicrotask(fn);
          if (probe.shadowHold) {
            probe.shadowHeld.push(go);
          } else {
            go();
          }
          return () => undefined;
        },
        timeoutSignal: () => new AbortController().signal,
      },
      mono: { nowMs: () => st },
      slots: { currentSlot: () => feedAt(st) },
    },
  });
  const deps: PaperStepDeps = {
    shadow,
    engine,
    redeemer,
    exec: {
      pools,
      fees,
      timers: {
        after: (ms, fn) => {
          probe.waits.push(ms);
          probe.heldAtWaits.push([...probe.running]);
          t += ms;
          probe.hooks.shift()?.();
          queueMicrotask(fn);
          return () => undefined;
        },
        timeoutSignal: () => new AbortController().signal,
      },
      mono: { nowMs: () => (probe.monoBroken ? Number.NaN : t) },
      slots: { currentSlot: () => feedAt(t) },
    },
    decisions,
    ids,
    running: probe.running,
  };
  const entry: EntryStepDeps = { engine: w.deps, pools, fees, accountRent: { rentFor: (bytes) => (bytes === 165 ? lamports(2_039_280n) : null) }, cost: { costBpsAt: () => 450 }, observe: () => undefined, ids };
  const reasoned = {
    // the exit step asks for the reason of a read that gave none (PHASE3_DESIGN s.24.20)
    readWhy: async (want: ReadTarget, minSlot: bigint) => {
      const read = await pools.read(want, minSlot);
      return read === null ? { code: 'read-failed' as const } : { read, judged: true };
    },
  };
  const exit: ExitStepDeps = { engine: w.deps, pools: reasoned, fees, overlays: createOverlaySource(w.deps), ids };
  return { w, deps, entry, exit, lines, probe };
}

/** The entry step to T1 approved, as the loop will run it. */
async function approvedEntry(p: PaperWorld, signal: EntrySignal = SIGNAL): Promise<PaperOrder> {
  const out = await entryStep(p.entry, signal, VERDICT);
  assert.equal(out.kind, 'sent', show(out));
  if (out.kind !== 'sent') {
    throw new Error('unreachable');
  }
  assert.equal(out.outcome.kind, 'approved', show(out.outcome));
  return { kind: 'entry', request: out.request, outcome: out.outcome };
}

const EXIT: Omit<ExitSignal, 'positionId'> = Object.freeze({
  fractionBps: 10_000,
  urgency: 'normal',
  reasons: Object.freeze(['take-profit']),
  inputs: Object.freeze({}),
  inputsAsOf: null,
  origin: Object.freeze({ kind: 'automatic' as const, sellSimPassed: true }),
});

async function approvedExit(p: PaperWorld, positionId: string, inputsAsOf: number | null = null): Promise<PaperOrder> {
  const out = await exitStep(p.exit, { ...EXIT, positionId, inputsAsOf }, VERDICT.pool);
  assert.equal(out.kind, 'sent', show(out));
  if (out.kind !== 'sent') {
    throw new Error('unreachable');
  }
  assert.equal(out.outcome.kind, 'approved', show(out.outcome));
  return { kind: 'exit', request: out.request, outcome: out.outcome };
}

/** Lets the held shadow go on, and waits until every shadow is stored (or not). */
async function releaseShadow(p: PaperWorld): Promise<void> {
  p.probe.shadowHold = false;
  p.probe.shadowHeld.splice(0).forEach((go) => go());
  await p.deps.shadow.idle();
}

/** Everything the books hold, to show the shadow writes none of it. */
const booksOf = (db: Db): string =>
  JSON.stringify(
    ['positions', 'orders', 'fills', 'attempts', 'cost_lines', 'ledger_accounts', 'intents', 'risk_decisions', 'approvals'].map((t) => db.all(`SELECT * FROM ${t} ORDER BY 1`)),
    (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
  );

const planOf = (o: PaperOrder): OrderPlan => {
  assert.equal(o.outcome.kind, 'approved');
  return (o.outcome as { readonly plan: OrderPlan }).plan;
};
const orderStatus = (w: TxWorld, id: string): unknown => w.db.get('SELECT status FROM orders WHERE id = ?', id)?.['status'];
const kinds = (lines: readonly DecisionInput[]): string[] => lines.map((l) => l.kind);

describe('app/paper-step.ts: from T1 to a booked paper trade (step 8e)', () => {
  it('exports paperStep and createOverlaySource only', () => {
    assert.deepEqual(Object.keys(stepFile).sort(), ['createOverlaySource', 'paperStep']);
  });

  it('a buy end to end: T1 lines before the redeem, submitted, run, booked to the lamport, its lines and an alert', async () => {
    const p = paperWorld();
    const order = await approvedEntry(p);
    const plan = planOf(order);
    const out = await paperStep(p.deps, order);
    assert.deepEqual(out, { kind: 'settled', orderId: plan.orderId, fill: 'landed', status: 'open' });
    assert.equal(orderStatus(p.w, plan.orderId), 'landed');
    assert.deepEqual(p.probe.redeemedAfter, [3], "T1's intent, decision and order lines are written before the redeem");
    assert.deepEqual(kinds(p.lines), ['intent', 'decision', 'order', 'attempt', 'fill', 'settle']);
    const fill = readFill(p.w.db, plan.orderId);
    assert.ok(fill !== null);
    assert.equal(fill.seed, LANDING[0], 'the seed the engine drew for this order');
    const q = fillQuote(plan, { ...READ, contextSlot: slot(fill.fillSlot ?? 0n) }, NO_OVERLAY, MODEL);
    assert.ok(typeof q === 'object');
    assert.equal(fill.outAmount, q.out, 'the fill is the paper model on the read at the fill slot');
    const pos = readPosition(p.w.db, plan.positionId);
    assert.equal(pos.tokenUnits, q.out);
    assert.equal(readBook(p.w.db, 'paper').account.sol, 550_000_000n - plan.inAmount - fill.networkFee - plan.rentLamports);
    const settle = p.lines.at(-1);
    assert.deepEqual(settle?.codes, ['settle:settled', 'position:open']);
    assert.equal(settle?.mint, MINT);
    assert.equal(settle?.pool, POOL);
    assert.ok(p.lines.every((l) => !JSON.stringify(l.codes).includes('sd_')), 'no seed in any code');
    // step 3k-3 (PHASE3_DESIGN s.24.20): the position first, so the owner's message can name the coin
    assert.deepEqual(p.w.alerts.seen, [{ code: 'paper-buy', severity: 'info', codes: [plan.positionId, 'fill:landed', 'position:open'] }]);
    assert.deepEqual(p.w.latch.blocked(), []);
    assert.ok(p.probe.heldAtWaits.length > 0 && p.probe.heldAtWaits.every((held) => held.length === 1 && held[0] === plan.orderId), 'the order is held while it runs');
    assert.deepEqual([...p.probe.running], [], 'and released after its settlement');
  });

  it('an exit end to end: its quote and its fill include the buy\'s own overlay; the round trip loses its costs', async () => {
    const p = paperWorld();
    const buy = await approvedEntry(p);
    assert.equal((await paperStep(p.deps, buy)).kind, 'settled');
    const positionId = planOf(buy).positionId;
    const overlay = createOverlaySource(p.w.deps).overlayOf(positionId, POOL);
    assert.notDeepEqual(overlay, NO_OVERLAY, "the buy's own trade is in the pool's overlay");
    const exit = await approvedExit(p, positionId);
    const sell = planOf(exit);
    const out = await paperStep(p.deps, exit);
    assert.deepEqual(out, { kind: 'settled', orderId: sell.orderId, fill: 'landed', status: 'closed' }, show(out));
    const fill = readFill(p.w.db, sell.orderId);
    assert.ok(fill !== null);
    const at = { ...READ, contextSlot: slot(fill.fillSlot ?? 0n) };
    const withOwn = fillQuote(sell, at, overlay, MODEL);
    const without = fillQuote(sell, at, NO_OVERLAY, MODEL);
    assert.ok(typeof withOwn === 'object' && typeof without === 'object');
    assert.equal(fill.outAmount, withOwn.out, "the sell is priced with the buy's overlay");
    assert.notEqual(withOwn.out, without.out);
    assert.equal(fill.rentRefunded, planOf(buy).rentLamports, 'the closing sell refunds the rent locked');
    const book = readBook(p.w.db, 'paper');
    assert.ok(book.account.sol < 550_000_000n, 'a round trip loses at least its fees');
    assert.equal(readPosition(p.w.db, positionId).realized, book.account.sol - 550_000_000n);
    assert.deepEqual(p.w.alerts.seen.at(-1), { code: 'paper-sell', severity: 'info', codes: [positionId, 'fill:landed', 'position:closed'] });
  });

  it("each trade's alert names its position first: a sell that does not land, a part sold, a close (step 3k-3; P: only the buy's; the position after the fill)", async () => {
    const id = `ps_${'c7'.repeat(16)}`;
    const tradeAlerts = (p: PaperWorld): unknown[] => p.w.alerts.seen.filter((a) => a.code.startsWith('paper-')).map((a) => [a.code, a.severity, a.codes]);
    const failing = paperWorld([FAILING]);
    boughtPosition(failing.w.db, id, MINT, 400_000n, POOL);
    assert.equal((await paperStep(failing.deps, await approvedExit(failing, id))).kind, 'settled');
    assert.deepEqual(tradeAlerts(failing), [['paper-sell', 'info', [id, 'fill:failed', 'position:open']]]);
    // every token sold, the account still open: the next exit closes it
    const closing = paperWorld();
    boughtPosition(closing.w.db, id, MINT, 400_000n, POOL);
    exitOrder(closing.w.db, { positionId: id, pool: POOL, venue: 'pumpswap', status: 'landed', units: 400_000n, at: T - 5_000 });
    const close = await approvedExit(closing, id);
    assert.equal(planOf(close).kind, 'close-account');
    assert.equal((await paperStep(closing.deps, close)).kind, 'settled');
    assert.deepEqual(tradeAlerts(closing), [['paper-close', 'info', [id, 'fill:landed', 'position:closed']]]);
  });

  it('a refused T1 outcome writes its lines and runs nothing', async () => {
    const p = paperWorld();
    const req = entryRequest({ positionId: `ps_${'a1'.repeat(16)}`, mint: MINT, market: { ...MARKET, pool: { ...MARKET.pool, id: POOL } } }, { orderId: `or_${'11'.repeat(16)}`, pool: POOL, inAmount: 1n });
    const outcome = approveBuyTx(p.w.deps, req);
    assert.equal(outcome.kind, 'refused');
    assert.deepEqual(await paperStep(p.deps, { kind: 'entry', request: req, outcome }), { kind: 'not-approved' });
    assert.deepEqual(kinds(p.lines), ['intent', 'decision']);
    assert.deepEqual(p.probe.redeemedAfter, []);
    assert.equal(count(p.w.db, 'orders'), 0n);
  });

  it('a token used already: the redeem refuses, nothing runs, an alert', async () => {
    const p = paperWorld();
    const order = await approvedEntry(p);
    assert.equal((await paperStep(p.deps, order)).kind, 'settled');
    p.lines.length = 0;
    const again = await paperStep(p.deps, order);
    assert.equal(again.kind, 'redeem-refused', show(again));
    assert.ok(p.w.alerts.seen.some((a) => a.code === 'paper-redeem-refused'));
    assert.equal(count(p.w.db, 'fills'), 1n);
    assert.ok(p.lines.some((l) => l.kind === 'refusal' && l.codes.includes('redeem:refused')));
  });

  it('the buy gate before attempt 1 reads the KILL file: gate-closed, no fees, the position closed at no cost', async () => {
    const p = paperWorld();
    const order = await approvedEntry(p);
    p.probe.hooks.push(() => p.w.sentinel.on = true);
    const out = await paperStep(p.deps, order);
    assert.deepEqual(out, { kind: 'settled', orderId: planOf(order).orderId, fill: 'failed', status: 'closed' });
    assert.deepEqual(attemptsOf(p.w.db, planOf(order).orderId).map((a) => [a.outcome, a.baseFee]), [['gate-closed', 0n]]);
    assert.equal(readBook(p.w.db, 'paper').account.sol, 550_000_000n);
    assert.ok(p.w.latch.killSeen(), 'the KILL file seen by the gate marks KILL seen');
  });

  it("the gate closes for a stored halt, the latch, a pause-like day stop, a breaker in scope, the strategy not in paper and a ban of the token; not for one out of scope", async () => {
    const closes: readonly [string, (p: PaperWorld) => void, boolean][] = [
      ['a halt', (p) => void persistHaltTx(p.w.store, 'disk-db'), true],
      ['the latch', (p) => p.w.latch.set('bug'), true],
      ['KILL seen elsewhere', (p) => p.w.latch.markKill(), true],
      ['KILL stored by another process', (p) => void p.w.db.transaction((tx) => setKill(tx, T, 'cli')), true],
      ['the pause', (p) => void p.w.db.transaction((tx) => setPaused(tx, T)), true],
      ['the low-equity entry stop', (p) => void p.w.db.transaction((tx) => setEntriesStopped(tx, true, T)), true],
      ['the daily stop', (p) => void p.w.db.transaction((tx) => tx.run("UPDATE day_state SET daily_stop_day = ? WHERE mode = 'paper'", athensDay(T))), true],
      ['the streak halt', (p) => void p.w.db.transaction((tx) => tx.run("UPDATE day_state SET daily_stop_streak = 2, streak_halt = 1 WHERE mode = 'paper'")), true],
      ['a breaker on another venue', (p) => void p.probe.breakers.push({ name: 'VENUE_CHANGED', scope: { kind: 'venue', venue: 'raydium-cpmm' }, until: null }), false],
      ['a breaker on all', (p) => void p.probe.breakers.push({ name: 'DATA_STALE', scope: { kind: 'all' }, until: null }), true],
      ['a breaker on this mint', (p) => void p.probe.breakers.push({ name: 'DECODE', scope: { kind: 'mint', mint: MINT }, until: null }), true],
      ['a breaker on this strategy', (p) => void p.probe.breakers.push({ name: 'FOMO_SIGNAL', scope: { kind: 'strategy', strategy: 'momentum' }, until: null }), true],
      ['a breaker on this venue', (p) => void p.probe.breakers.push({ name: 'VENUE_CHANGED', scope: { kind: 'venue', venue: 'pumpswap' }, until: null }), true],
      ['a breaker in its quiet time', (p) => void p.probe.breakers.push({ name: 'RPC_ERRORS', scope: { kind: 'all' }, until: T + 60_000 }), true],
      ['a breaker on another mint', (p) => void p.probe.breakers.push({ name: 'DECODE', scope: { kind: 'mint', mint: OTHER_MINT }, until: null }), false],
      ['a breaker on another strategy', (p) => void p.probe.breakers.push({ name: 'FOMO_SIGNAL', scope: { kind: 'strategy', strategy: 'crowdflow' }, until: null }), false],
      ['a breaker on live only', (p) => void p.probe.breakers.push({ name: 'SEND_FAILURES', scope: { kind: 'live' }, until: null }), false],
      ['a breaker whose quiet time ended', (p) => void p.probe.breakers.push({ name: 'RPC_ERRORS', scope: { kind: 'all' }, until: T }), false],
      // review AI, risk 4 (RISK_POLICY s.6 and s.8): the strategy's own mode, its pause or off, and a ban of the token
      ['the strategy switched off', (p) => void p.w.db.transaction((tx) => setStrategyMode(tx, T, 'owner-telegram', 'momentum', 'off')), true],
      ['another strategy put in paper', (p) => void p.w.db.transaction((tx) => setStrategyMode(tx, T, 'owner-telegram', 'crowdflow', 'paper')), false],
      ['a pause of the strategy', (p) => void p.w.db.transaction((tx) => addBan(tx, { kind: 'strategy-pause', key: 'momentum', until: T + 3_600_000, reason: 'owner', at: T })), true],
      ['an off of the strategy', (p) => void p.w.db.transaction((tx) => addBan(tx, { kind: 'strategy-off', key: 'momentum', until: T + 3_600_000, reason: 'owner', at: T })), true],
      ['a pause of another strategy', (p) => void p.w.db.transaction((tx) => addBan(tx, { kind: 'strategy-pause', key: 'crowdflow', until: T + 3_600_000, reason: 'owner', at: T })), false],
      ['a pause that ended', (p) => void p.w.db.transaction((tx) => addBan(tx, { kind: 'strategy-pause', key: 'momentum', until: T, reason: 'owner', at: T - 1 })), false],
      ['a ban of the token', (p) => void p.w.db.transaction((tx) => addBan(tx, { kind: 'mint-ban', key: MINT, until: null, reason: 'owner', at: T })), true],
      ['a ban of another token', (p) => void p.w.db.transaction((tx) => addBan(tx, { kind: 'mint-ban', key: OTHER_MINT, until: null, reason: 'owner', at: T })), false],
    ];
    for (const [what, close, closed] of closes) {
      const p = paperWorld();
      const order = await approvedEntry(p);
      p.probe.hooks.push(() => close(p));
      const out = await paperStep(p.deps, order);
      assert.equal(out.kind === 'settled' ? out.fill : out.kind, closed ? 'failed' : 'landed', `${what}: ${show(out)}`);
      if (closed) {
        assert.equal(attemptsOf(p.w.db, planOf(order).orderId)[0]?.outcome, 'gate-closed', what);
      }
    }
  });

  it('the gate closes during the 1,000 ms before the read (P156 item 4): gate-closed at no cost, for the KILL file, a halt, the latch and a breaker (P: the gate asked before the settle)', async () => {
    const closes: readonly (readonly [string, (p: PaperWorld) => void])[] = [
      ['the KILL file', (p) => void (p.w.sentinel.on = true)],
      ['a halt', (p) => void persistHaltTx(p.w.store, 'disk-db')],
      ['the latch', (p) => p.w.latch.set('bug')],
      ['a breaker on all', (p) => void p.probe.breakers.push({ name: 'CLOCK', scope: { kind: 'all' }, until: null })],
    ];
    for (const [what, close] of closes) {
      const p = paperWorld();
      const order = await approvedEntry(p);
      p.probe.hooks.push(() => undefined, () => close(p)); // the second wait is the settle
      const out = await paperStep(p.deps, order);
      assert.deepEqual(out, { kind: 'settled', orderId: planOf(order).orderId, fill: 'failed', status: 'closed' }, what);
      assert.deepEqual(p.probe.waits, [2_000, 1_000], what);
      assert.deepEqual(attemptsOf(p.w.db, planOf(order).orderId).map((a) => [a.outcome, a.baseFee, a.priorityFee]), [['gate-closed', 0n, 0n]], what);
      assert.equal(readBook(p.w.db, 'paper').account.sol, 550_000_000n, what);
    }
  });

  it('the slot unknown while an exit waits (P156 item 5): attempt 1 pays its fees and reads nothing, attempt 2 is window-passed; booked so, the position kept, the exit watch told (P: a fill at the quote\'s own floor)', async () => {
    const p = paperWorld();
    const buy = await approvedEntry(p);
    await paperStep(p.deps, buy);
    const exit = await approvedExit(p, planOf(buy).positionId);
    const held = readPosition(p.w.db, planOf(buy).positionId).tokenUnits;
    const sol = readBook(p.w.db, 'paper').account.sol;
    p.probe.hooks.push(() => {
      p.w.slot.value = null;
    });
    const told: string[] = [];
    const out = await paperStep({ ...p.deps, engine: { ...p.deps.engine, exitWatch: { approved: () => undefined, refused: () => undefined, failed: (id) => void told.push(id) } } }, exit);
    assert.deepEqual(out.kind === 'settled' ? [out.fill, out.status] : out.kind, ['expired', 'open'], show(out));
    const attempts = attemptsOf(p.w.db, planOf(exit).orderId);
    assert.deepEqual(attempts.map((a) => [a.outcome, a.readSlot]), [['read-failed', null], ['window-passed', null]]);
    const fee = (attempts[0]?.baseFee ?? 0n) + (attempts[0]?.priorityFee ?? 0n);
    assert.ok(fee > 0n && attempts[1]?.baseFee === 0n);
    assert.equal(readBook(p.w.db, 'paper').account.sol, sol - fee, 'only the first attempt was paid');
    assert.equal(readPosition(p.w.db, planOf(buy).positionId).tokenUnits, held);
    assert.deepEqual(told, [planOf(buy).positionId]);
  });

  it('a malformed order never makes the step reject: a null request, getters that throw (review AI, security 1)', async () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const orders: readonly unknown[] = [
      { kind: 'exit', request: null, outcome: { kind: 'refused' } },
      { kind: 'exit', request: undefined, outcome: { kind: 'refused' } },
      Object.defineProperty({ kind: 'exit', outcome: { kind: 'refused' } }, 'request', { get: boom }),
      { kind: 'exit', request: Object.defineProperty({}, 'positionId', { get: boom }), outcome: { kind: 'refused' } },
      Object.defineProperty({ request: null, outcome: { kind: 'refused' } }, 'kind', { get: boom }),
    ];
    for (const [i, order] of orders.entries()) {
      const p = paperWorld();
      const out = await paperStep(p.deps, order as PaperOrder);
      assert.equal(out.kind, 'not-run', `order ${i}: ${show(out)}`);
      // an order that said it is an exit stays one when a later read throws: the paper-exit site, which always
      // alerts (review AI re-check, security N1); the kind that throws is no exit
      const exitAlert = p.w.alerts.seen.some((a) => a.codes?.includes('paper-exit'));
      assert.equal(exitAlert, i < 4, `order ${i}: ${show(p.w.alerts.seen)}`);
    }
  });

  it('an exit never asks the gate: it lands under a halt, the latch and KILL', async () => {
    const p = paperWorld();
    const buy = await approvedEntry(p);
    await paperStep(p.deps, buy);
    const exit = await approvedExit(p, planOf(buy).positionId);
    p.probe.hooks.push(() => {
      void persistHaltTx(p.w.store, 'disk-db');
      p.w.latch.set('bug');
      p.w.sentinel.on = true;
    });
    const out = await paperStep(p.deps, exit);
    assert.equal(out.kind === 'settled' ? out.fill : out.kind, 'landed', show(out));
  });

  it('an exit that does not land is told to the exit watch', async () => {
    const p = paperWorld([LANDING[0] as string, FAILING]);
    const buy = await approvedEntry(p);
    await paperStep(p.deps, buy);
    const exit = await approvedExit(p, planOf(buy).positionId);
    const told: string[] = [];
    const out = await paperStep({ ...p.deps, engine: { ...p.deps.engine, exitWatch: { approved: () => undefined, refused: () => undefined, failed: (id) => void told.push(id) } } }, exit);
    assert.equal(out.kind === 'settled' ? out.fill : out.kind, 'failed', show(out));
    assert.deepEqual(told, [planOf(buy).positionId]);
  });

  it('look-ahead (inputs stamped after the decision) is found before the redeem: nothing used, entries latched', async () => {
    const p = paperWorld();
    const req = entryRequest(
      { positionId: `ps_${'a1'.repeat(16)}`, mint: MINT, inputsAsOf: T + 5_000, market: { ...MARKET, pool: { ...MARKET.pool, id: POOL } } },
      { orderId: `or_${'11'.repeat(16)}`, pool: POOL },
    );
    const outcome = approveBuyTx(p.w.deps, req);
    assert.equal(outcome.kind, 'approved', show(outcome));
    const out = await paperStep(p.deps, { kind: 'entry', request: req, outcome });
    assert.deepEqual(out, { kind: 'not-run', code: 'error:paper-look-ahead' });
    assert.deepEqual(p.probe.redeemedAfter, []);
    assert.equal(count(p.w.db, 'orders'), 0n);
    assert.ok(p.w.latch.blocked().includes('bug'));
  });

  it('a seed that is not a paper seed runs nothing; the token stays unused', async () => {
    const p = paperWorld([`cf_${'0'.repeat(32)}`]);
    const order = await approvedEntry(p);
    const out = await paperStep(p.deps, order);
    assert.equal(out.kind, 'not-run', show(out));
    assert.deepEqual(p.probe.redeemedAfter, []);
  });

  it('a bug in the run gives no fill: the order stays submitted for the reconciler, a bug alert, a line', async () => {
    const p = paperWorld([FAILING]); // attempt 1 fails, so the broken clock is read before attempt 2
    const order = await approvedEntry(p);
    p.probe.hooks.push(() => {
      p.probe.monoBroken = true;
    });
    const out = await paperStep(p.deps, order);
    // P156: the readings' moments are checked (`bad-time`) where before only the time left for a read was ('unexpected'); which of the
    // two finds the broken clock first is the builder's (R401 in paper-exec.test.ts), so either code will do
    const code = out.kind === 'no-fill' ? out.code : 'none';
    assert.ok(code === 'error:unexpected' || code === 'error:paper-bad-time', show(out));
    assert.deepEqual(out, { kind: 'no-fill', orderId: planOf(order).orderId, code });
    assert.equal(orderStatus(p.w, planOf(order).orderId), 'submitted');
    assert.ok(p.w.alerts.seen.some((a) => a.code === code && a.severity === 'bug'));
    assert.ok(p.lines.some((l) => l.kind === 'refusal' && l.codes.includes('run:no-fill')));
  });

  it("an order settled by someone else meanwhile (the reconciler's 120-second rule) halts, never silence", async () => {
    const p = paperWorld();
    const order = await approvedEntry(p);
    const plan = planOf(order);
    p.probe.hooks.push(() => {
      const gateClosed = { n: 1, at: T, readSlot: null, outcome: 'gate-closed' as const, baseFee: lamports(0n), priorityFee: lamports(0n), quotedOut: 0n, rollBps: null, pFailBps: 0 };
      const other = settleTx(p.w.store, {
        orderId: plan.orderId,
        positionId: plan.positionId,
        kind: 'buy',
        status: 'failed',
        attempts: [gateClosed],
        inAmount: 0n,
        outAmount: 0n,
        venueFee: lamports(0n),
        networkFee: lamports(0n),
        tip: lamports(0n),
        rentPaid: lamports(0n),
        rentRefunded: lamports(0n),
        fillSlot: null,
        latencyMs: 0,
        seed: seedOf(424_242),
        costMultiplier: 1,
        at: T,
      });
      assert.equal(other.kind, 'settled');
    });
    const out = await paperStep(p.deps, order);
    assert.deepEqual(out, { kind: 'halted', orderId: plan.orderId, code: 'duplicate' });
    assert.deepEqual(readHalts(p.w.db).map((h) => h.reason), ['paper-ledger:paper']);
    assert.ok(p.w.alerts.seen.some((a) => a.code === 'settle-duplicate' && a.severity === 'bug'));
    assert.ok(p.w.latch.blocked().includes('bug'));
  });

  it('T3 busy: retried every 2 s, at most 5 times; then the order stays submitted, entries latch, an alert', async () => {
    const ok = paperWorld();
    const order = await approvedEntry(ok);
    ok.probe.hooks.push(() => {
      ok.probe.busy = 2;
    });
    const out = await paperStep(ok.deps, order);
    assert.equal(out.kind, 'settled', show(out));
    assert.deepEqual(ok.probe.waits.slice(-2), [2_000, 2_000]);
    const bad = paperWorld();
    const order2 = await approvedEntry(bad);
    bad.probe.hooks.push(() => {
      bad.probe.busy = 6;
    });
    const out2 = await paperStep(bad.deps, order2);
    assert.deepEqual(out2, { kind: 'unsettled', orderId: planOf(order2).orderId, code: 'error:storage-busy' });
    assert.equal(orderStatus(bad.w, planOf(order2).orderId), 'submitted');
    assert.ok(bad.w.latch.blocked().includes('storage-busy'));
    assert.ok(bad.w.alerts.seen.some((a) => a.code === 'settle-busy'));
  });

  it('a decision writer that throws stops nothing but entries: the latch, then T2 refuses the buy token', async () => {
    const p = paperWorld();
    const order = await approvedEntry(p);
    const out = await paperStep({ ...p.deps, decisions: { write: () => { throw new Error('broken writer'); } } }, order);
    assert.equal(out.kind, 'redeem-refused', show(out));
    assert.ok(p.w.latch.blocked().includes('decision-log'));
  });

  it('never throws: a redeemer or an id source that throws is a not-run with a fault', async () => {
    const p = paperWorld();
    const order = await approvedEntry(p);
    const broken = [
      { ...p.deps, ids: { seedId: () => { throw new Error('rng broken'); } } },
      { ...p.deps, redeemer: { mode: 'paper' as const, redeem: () => { throw new Error('broken redeemer'); } } },
    ];
    for (const deps of broken) {
      const out = await paperStep(deps, order);
      assert.equal(out.kind, 'not-run', show(out));
    }
    assert.equal((await paperStep(p.deps, null as unknown as PaperOrder)).kind, 'not-run');
  });

  it('an exit that throws is a not-run, a paper-exit fault that alerts, and a run toward exit-blocked', async () => {
    const p = paperWorld();
    const buy = await approvedEntry(p);
    await paperStep(p.deps, buy);
    const exit = await approvedExit(p, planOf(buy).positionId);
    const told: string[] = [];
    const engine = { ...p.deps.engine, exitWatch: { approved: () => undefined, refused: () => undefined, failed: (id: string) => void told.push(id) } };
    const out = await paperStep({ ...p.deps, engine, ids: { seedId: () => { throw new Error('rng broken'); } } }, exit);
    assert.deepEqual(out, { kind: 'not-run', code: 'error:unexpected' });
    assert.deepEqual(told, [planOf(buy).positionId]);
    assert.ok(p.w.alerts.seen.some((a) => a.codes?.includes('paper-exit')), show(p.w.alerts.seen));
  });

  it("an exit's lines never stop it: with a writer that throws, the sell still lands and is booked", async () => {
    const p = paperWorld();
    const buy = await approvedEntry(p);
    await paperStep(p.deps, buy);
    const exit = await approvedExit(p, planOf(buy).positionId);
    const out = await paperStep({ ...p.deps, decisions: { write: () => { throw new Error('broken writer'); } } }, exit);
    assert.equal(out.kind === 'settled' ? out.fill : out.kind, 'landed', show(out));
    assert.ok(p.w.latch.blocked().includes('decision-log'), 'entries latch, as for a failed write');
  });

  it('every line it builds is written through the real decision log: none is a stub', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'paper-step-log-'));
    try {
      const p = paperWorld();
      const log = createDecisionLog({ dir });
      const outcomes: string[] = [];
      const recording = {
        write: (l: DecisionInput) => {
          const o = log.write(l);
          outcomes.push(o);
          return o;
        },
        close: () => log.close(),
      };
      const writer = createDecisionWriter({ log: recording, latch: p.w.latch, alerts: p.w.alerts });
      const deps = { ...p.deps, decisions: writer };
      const buy = await approvedEntry(p);
      const b: PaperStepOutcome = await paperStep(deps, buy);
      assert.equal(b.kind, 'settled');
      const exit = await approvedExit(p, planOf(buy).positionId);
      assert.equal((await paperStep(deps, exit)).kind, 'settled');
      assert.ok(outcomes.length >= 10);
      assert.deepEqual([...new Set(outcomes)], ['ok'], show(outcomes));
      const text = readdirSync(dir).map((f) => readFileSync(path.join(dir, f), 'utf8')).join('');
      assert.ok(!text.includes('sd_') && !text.includes('CreatorA'), 'no seed and no creator in the log');
      log.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the 2x shadow of every paper order (step 8i; ENGINE_DESIGN s.4, s.22.2, s.36)', () => {
  it('app/shadow-step.ts exports createShadowRunner only', () => {
    assert.deepEqual(Object.keys(shadowFile).sort(), ['createShadowRunner']);
  });

  it('a buy: the same plan and seed at P3 and twice the costs, one clamped row after T3, the books untouched; the trade never waits for it', async () => {
    const p = paperWorld();
    p.probe.shadowHold = true;
    const order = await approvedEntry(p);
    const plan = planOf(order);
    const out = await paperStep(p.deps, order);
    assert.deepEqual(out, { kind: 'settled', orderId: plan.orderId, fill: 'landed', status: 'open' });
    assert.equal(p.deps.shadow.pending(), 1, 'the shadow still waits: the trade was booked without it');
    assert.equal(readShadowFill(p.w.db, plan.orderId), null);
    const before = booksOf(p.w.db);
    await releaseShadow(p);
    assert.equal(p.deps.shadow.pending(), 0);
    const real = readFill(p.w.db, plan.orderId);
    const sh = readShadowFill(p.w.db, plan.orderId);
    assert.ok(real !== null && sh !== null);
    assert.equal(sh.costMultiplier, 2);
    assert.equal(sh.seed, real.seed, 'the same seed');
    assert.equal(sh.status, 'landed');
    assert.equal(sh.inAmount, real.inAmount, 'the same plan');
    assert.ok(sh.outAmount < real.outAmount, `halved reserves, a doubled fee and competition: ${sh.outAmount} < ${real.outAmount}`);
    assert.ok(sh.venueFee > real.venueFee, 'the venue fee rate doubled');
    assert.equal(sh.networkFee, 2n * real.networkFee, 'both landed at the first attempt: every fee twice');
    assert.equal(sh.latencyMs, 2 * real.latencyMs, 'twice the latency');
    assert.equal(sh.rentPaid, real.rentPaid);
    // P156 (PHASE3_DESIGN s.21.21): the inputs are 1,000 ms old, so the shadow waits 1,000 + 2 x 2,000 (it was twice the real
    // wait, 4,000: its extra 1,000 was counted and never waited); each then settles 1,000 ms
    assert.deepEqual([p.probe.waits, p.probe.shadowWaits], [[2_000, 1_000], [5_000, 1_000]], 'it waits longer before its first attempt');
    assert.ok(p.probe.shadowReads.length > 0 && p.probe.shadowReads.every((r) => r === 'P3'), show(p.probe.shadowReads));
    assert.equal(booksOf(p.w.db), before, 'no position, order, fill, cost line, intent, decision, approval or SOL moved');
    assert.equal(count(p.w.db, 'shadow_fills'), 1n);
    assert.deepEqual(p.w.latch.blocked(), []);
  });

  it('shed reads fail the shadow only: the trade lands, its shadow is stored as not landed, at no lower fee', async () => {
    const p = paperWorld();
    p.probe.shadowMode = 'shed';
    const order = await approvedEntry(p);
    const plan = planOf(order);
    assert.equal((await paperStep(p.deps, order)).kind, 'settled');
    await p.deps.shadow.idle();
    const real = readFill(p.w.db, plan.orderId);
    const sh = readShadowFill(p.w.db, plan.orderId);
    assert.ok(real !== null && sh !== null);
    assert.equal(real.status, 'landed');
    assert.notEqual(sh.status, 'landed');
    assert.equal(sh.outAmount, 0n);
    assert.ok(sh.networkFee >= real.networkFee);
    assert.ok(p.probe.shadowReads.length >= 1 && p.probe.shadowReads.every((r) => r === 'P3'));
  });

  it("the shadow asks the order's own buy gate: KILL set while it waits stops it at its first attempt; stored not landed, its fee lifted to the real one", async () => {
    const p = paperWorld();
    p.probe.shadowHold = true;
    const order = await approvedEntry(p);
    const plan = planOf(order);
    assert.equal((await paperStep(p.deps, order)).kind, 'settled');
    p.w.db.transaction((tx) => setKill(tx, T, 'cli'));
    await releaseShadow(p);
    const real = readFill(p.w.db, plan.orderId);
    const sh = readShadowFill(p.w.db, plan.orderId);
    assert.ok(real !== null && sh !== null);
    assert.equal(sh.status, 'failed');
    assert.equal(sh.networkFee, real.networkFee, 'gate-closed sends nothing; the clamp lifts it to the real fee');
    assert.deepEqual(p.probe.shadowReads, [], 'it never read the pool');
  });

  it('an exit: its shadow too, at P3; a shadow that never answers, a runner that throws or a job that throws never stop or delay the sell', async () => {
    const p = paperWorld();
    const buy = await approvedEntry(p);
    assert.equal((await paperStep(p.deps, buy)).kind, 'settled');
    await p.deps.shadow.idle();
    const positionId = planOf(buy).positionId;
    p.probe.shadowMode = 'hang';
    const exit = await approvedExit(p, positionId);
    const out = await paperStep(p.deps, exit);
    assert.deepEqual(out, { kind: 'settled', orderId: planOf(exit).orderId, fill: 'landed', status: 'closed' });
    assert.equal(p.deps.shadow.pending(), 1, 'its shadow still waits on a read that never answers');
    assert.equal(p.probe.shadowReads.at(-1), 'P3');
    for (const shadow of [
      {
        start: (): never => {
          throw new Error('a broken runner');
        },
        pending: () => 0,
        idle: async () => undefined,
      },
      {
        start: () => ({
          done: (): never => {
            throw new Error('a broken job');
          },
        }),
        pending: () => 0,
        idle: async () => undefined,
      },
    ] as ShadowRunner[]) {
      const q = paperWorld();
      const b = await approvedEntry(q);
      assert.equal((await paperStep({ ...q.deps, shadow }, b)).kind, 'settled', 'the buy is booked');
      const x = await approvedExit(q, planOf(b).positionId);
      assert.deepEqual(await paperStep({ ...q.deps, shadow }, x), { kind: 'settled', orderId: planOf(x).orderId, fill: 'landed', status: 'closed' }, 'and the sell');
      assert.deepEqual(q.w.latch.blocked(), []);
    }
  });

  it('a sale on inputs 10 minutes old: it waits its own 2,000 ms, lands and is booked; its shadow sets no timer and reads nothing, and is stored as expired, at twice the fee (P156 item 8; P: a shadow that sleeps for 10 minutes)', async () => {
    const p = paperWorld();
    const buy = await approvedEntry(p);
    assert.equal((await paperStep(p.deps, buy)).kind, 'settled');
    await p.deps.shadow.idle();
    const [waits, shadowWaits, shadowReads] = [p.probe.waits.length, p.probe.shadowWaits.length, p.probe.shadowReads.length];
    const exit = await approvedExit(p, planOf(buy).positionId, T - 600_000);
    const { orderId } = planOf(exit);
    assert.deepEqual(await paperStep(p.deps, exit), { kind: 'settled', orderId, fill: 'landed', status: 'closed' });
    await p.deps.shadow.idle();
    assert.deepEqual(p.probe.waits.slice(waits), [2_000, 1_000], 'the sale: 1x waits no age');
    assert.deepEqual([p.probe.shadowWaits.slice(shadowWaits), p.probe.shadowReads.slice(shadowReads)], [[], []], 'the shadow: w(1) = 604,000 ms, 1,510 slots of 400, where the window has 150');
    const [real, sh] = [readFill(p.w.db, orderId), readShadowFill(p.w.db, orderId)];
    assert.ok(real !== null && sh !== null);
    assert.deepEqual([sh.status, sh.fillSlot, sh.outAmount, sh.rentRefunded, sh.networkFee, sh.latencyMs], ['expired', null, 0n, 0n, 2n * real.networkFee, 1_204_000]);
    assert.deepEqual(p.w.latch.blocked(), []);
  });

  it('no shadow row when T3 did not book the real fill (a run that gave no fill, T3 busy every time)', async () => {
    const p = paperWorld();
    const order = await approvedEntry(p);
    p.probe.monoBroken = true;
    assert.equal((await paperStep(p.deps, order)).kind, 'no-fill');
    const q = paperWorld();
    const order2 = await approvedEntry(q);
    q.probe.hooks.push(() => {
      q.probe.busy = 6;
    });
    assert.equal((await paperStep(q.deps, order2)).kind, 'unsettled');
    await p.deps.shadow.idle();
    await q.deps.shadow.idle();
    assert.equal(count(p.w.db, 'shadow_fills'), 0n);
    assert.equal(count(q.w.db, 'shadow_fills'), 0n);
    for (const x of [p, q]) {
      assert.ok(!x.w.alerts.seen.some((a) => a.codes?.[0] === 'shadow'), `not booked is no fault of the shadow: ${show(x.w.alerts.seen)}`);
    }
  });

  it('a busy database: one try only, never again (each try can block the event loop the exits share: review AK, risk 1); the row is missing and the busy reported once at the shadow site; never thrown', async () => {
    const bad = paperWorld();
    const order2 = await approvedEntry(bad);
    bad.probe.shadowHold = true;
    assert.equal((await paperStep(bad.deps, order2)).kind, 'settled');
    const busyWaitsBefore = bad.probe.shadowWaits.length;
    bad.probe.shadowBusy = 6;
    await releaseShadow(bad);
    assert.equal(bad.probe.shadowBusy, 5, 'one transaction tried');
    // the busy one reaches the fault sink, once (AK re-check, risk 1): it counts toward the shared busy window
    assert.deepEqual(bad.probe.shadowFaults, ['shadow:busy']);
    assert.ok(!bad.probe.shadowWaits.slice(busyWaitsBefore).includes(2_000), show(bad.probe.shadowWaits.slice(busyWaitsBefore)));
    assert.equal(count(bad.w.db, 'shadow_fills'), 0n, 'missing: the 2x ledger counts it at twice the real fees');
    assert.ok(!bad.w.alerts.seen.some((a) => a.code === 'storage-busy-storm'), 'one busy report is no storm');
    assert.deepEqual(bad.w.latch.blocked(), []);
    // a refusal that is not busy is never tried again: a shadow already stored for the order (row-count), once, no waits
    const dup = paperWorld();
    const order3 = await approvedEntry(dup);
    const plan3 = planOf(order3);
    dup.probe.shadowHold = true;
    assert.equal((await paperStep(dup.deps, order3)).kind, 'settled');
    const real = readFill(dup.w.db, plan3.orderId);
    assert.ok(real !== null);
    dup.w.db.transaction((tx) =>
      addShadowFill(tx, { orderId: plan3.orderId, kind: 'buy', status: 'failed', inAmount: 0n, outAmount: 0n, venueFee: lamports(0n), networkFee: real.networkFee, tip: lamports(0n), rentPaid: lamports(0n), rentRefunded: lamports(0n), fillSlot: null, latencyMs: real.latencyMs, seed: real.seed, at: T }),
    );
    const waitsBefore = dup.probe.shadowWaits.length;
    await releaseShadow(dup);
    assert.ok(!dup.probe.shadowWaits.slice(waitsBefore).includes(2_000), show(dup.probe.shadowWaits.slice(waitsBefore)));
    assert.equal(readShadowFill(dup.w.db, plan3.orderId)?.status, 'failed', 'the first one stays');
    assert.equal(dup.w.alerts.seen.filter((a) => a.codes?.[0] === 'shadow').length, 1, show(dup.w.alerts.seen));
  });

  it('a shadow that cannot run or cannot be clamped is a bug reported at the shadow site, never at an exit site, never thrown', async () => {
    const p = paperWorld();
    const broken = createShadowRunner({ engine: { db: p.w.db, clock: p.w.deps.clock, faults: p.w.deps.faults }, exec: {} as PaperStepDeps['exec'] });
    const buy = await approvedEntry(p);
    assert.equal((await paperStep({ ...p.deps, shadow: broken }, buy)).kind, 'settled');
    await broken.idle();
    assert.ok(p.w.alerts.seen.some((a) => a.code === 'error:unexpected' && a.codes?.[0] === 'shadow'), show(p.w.alerts.seen));
    assert.equal(count(p.w.db, 'shadow_fills'), 0n);
    // a real fill of another kind than the shadow ran: the clamp refuses it, reported by its code
    const q = paperWorld();
    const order = await approvedEntry(q);
    const plan = planOf(order);
    const job = q.deps.shadow.start({ plan, seed: LANDING[3] as string, decidedAt: T, inputsAsOf: null, overlay: NO_OVERLAY, rentLocked: lamports(0n), model: MODEL, gate: { open: () => true } });
    const real = readFill(q.w.db, plan.orderId);
    assert.equal(real, null);
    job.done({ orderId: plan.orderId, positionId: plan.positionId, kind: 'sell', status: 'failed', attempts: [], inAmount: 0n, outAmount: 0n, venueFee: lamports(0n), networkFee: lamports(5_000n), tip: lamports(0n), rentPaid: lamports(0n), rentRefunded: lamports(0n), fillSlot: null, latencyMs: 0, seed: LANDING[3] as string, costMultiplier: 1, at: T });
    job.done(null); // the first call counts
    await q.deps.shadow.idle();
    assert.ok(q.w.alerts.seen.some((a) => a.code === 'error:shadow-mismatch' && a.codes?.[0] === 'shadow'), show(q.w.alerts.seen));
    assert.equal(count(q.w.db, 'shadow_fills'), 0n);
    // a shadow run that gives no fill (a seed of another kind): reported by its code once the real fill is in
    const v = paperWorld();
    const order3 = await approvedEntry(v);
    const plan3 = planOf(order3);
    const job3 = v.deps.shadow.start({ plan: plan3, seed: `cf_${'1'.repeat(32)}`, decidedAt: T, inputsAsOf: null, overlay: NO_OVERLAY, rentLocked: lamports(0n), model: MODEL, gate: { open: () => true } });
    await new Promise((r) => setImmediate(r));
    assert.ok(!v.w.alerts.seen.some((a) => a.codes?.[0] === 'shadow'), 'nothing is reported before the real fill is in');
    job3.done({ orderId: plan3.orderId, positionId: plan3.positionId, kind: 'buy', status: 'failed', attempts: [], inAmount: 0n, outAmount: 0n, venueFee: lamports(0n), networkFee: lamports(5_000n), tip: lamports(0n), rentPaid: lamports(0n), rentRefunded: lamports(0n), fillSlot: null, latencyMs: 0, seed: LANDING[3] as string, costMultiplier: 1, at: T });
    await v.deps.shadow.idle();
    assert.ok(v.w.alerts.seen.some((a) => a.code === 'error:paper-bad-seed' && a.codes?.[0] === 'shadow'), show(v.w.alerts.seen));
    assert.equal(count(v.w.db, 'shadow_fills'), 0n);
  });
});
