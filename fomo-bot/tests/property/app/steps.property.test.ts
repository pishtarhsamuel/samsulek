// Review AH (security F1, risk 3): neither the entry step nor the exit step ever throws, whatever the pool read,
// the fee source, the rent cache, the id draws, the overlay source, the signal or the pool hand it: anything
// malformed is a not-run (bad-read, wrong-read, bad-request, step-error and the rest), never an exception that
// would escape into the loop. Each run starts from a fresh approval world (tx-world.ts) with the real T1, so a
// latch one hostile run sets never hides the next. Every address below is fake.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { entryStep, type EntrySignal, type SafetyVerdict } from '../../../src/app/entry-step.ts';
import { exitStep, type ExitSignal } from '../../../src/app/exit-step.ts';
import { slot } from '../../../src/core/solana.ts';
import { bps, lamports, microLamportsPerCu, tokenUnits, type Lamports } from '../../../src/core/units.ts';
import { NO_OVERLAY, type Overlay, type PoolRead } from '../../../src/execution/paper-model.ts';
import { WSOL } from '../../unit/risk/fixtures.ts';
import { WINDOW, boughtPosition, txWorld } from '../../unit/app/tx-world.ts';
import { T } from '../../unit/app/world.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4 (this file's process only)

const POOL = Object.freeze({ id: 'PoolA', venue: 'pumpswap' as const, quoteMint: WSOL });
const POSITION = `ps_${'a1'.repeat(16)}`;
/** A candidate fee set (PHASE3_DESIGN s.16.1): PumpSwap's 25/5/95 and 20/5/75; the curve's 0/95/30 and its block 0 twin. */
const SET = Object.freeze({ lpBps: bps(25), protocolBps: bps(5), creatorBps: bps(95) });
const LOW_SET = Object.freeze({ lpBps: bps(20), protocolBps: bps(5), creatorBps: bps(75) });
const CURVE_SETS = Object.freeze([Object.freeze({ lpBps: bps(0), protocolBps: bps(95), creatorBps: bps(30) }), Object.freeze({ lpBps: bps(0), protocolBps: bps(195), creatorBps: bps(30) })]);
const FEES = Object.freeze({ near: Object.freeze([LOW_SET, SET]), all: Object.freeze([LOW_SET, SET]) });
const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: 'PoolA',
  mint: 'MintA',
  contextSlot: slot(1_000n),
  quoteReserve: lamports(20_000_000_000n),
  effectiveQuote: lamports(20_000_000_000n),
  tokenReserve: tokenUnits(10n ** 15n),
  fees: FEES,
  feeConfigSlot: slot(995n),
  curve: null,
});
const CURVE = Object.freeze({ virtualQuote: lamports(30_000_000_000n), virtualToken: tokenUnits(1_073_000_000_000_000n), realToken: tokenUnits(793_100_000_000_000n), complete: false });
const CURVE_POOL = Object.freeze({ ...POOL, venue: 'pump-curve' as const });
const CURVE_READ: PoolRead = Object.freeze({ ...READ, venue: 'pump-curve', effectiveQuote: null, fees: Object.freeze({ near: CURVE_SETS, all: CURVE_SETS }), curve: CURVE });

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
const EXIT: ExitSignal = Object.freeze({
  positionId: POSITION,
  fractionBps: 10_000,
  urgency: 'normal',
  reasons: Object.freeze(['take-profit']),
  inputs: Object.freeze({}),
  inputsAsOf: null,
  origin: Object.freeze({ kind: 'automatic' as const, sellSimPassed: true }),
});

/** What a part does: its good answer, a throw, or anything at all. */
type Act = { readonly k: 'good' } | { readonly k: 'throw' } | { readonly k: 'value'; readonly v: unknown };
const act: fc.Arbitrary<Act> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ k: 'good' } as const) },
  { weight: 1, arbitrary: fc.constant({ k: 'throw' } as const) },
  { weight: 1, arbitrary: fc.anything().map((v) => ({ k: 'value', v }) as const) },
);
const answer = <T>(a: Act, good: T): T => {
  if (a.k === 'throw') {
    throw new Error('hostile part');
  }
  return (a.k === 'good' ? good : a.v) as T;
};

/** The object itself, one field replaced by anything, or anything in its place. */
function bent<T extends object>(good: T): fc.Arbitrary<unknown> {
  const keys = Object.keys(good);
  return fc.oneof(
    { weight: 3, arbitrary: fc.constant(good) },
    { weight: 3, arbitrary: fc.record({ key: fc.constantFrom(...keys), value: fc.anything() }).map(({ key, value }) => ({ ...good, [key]: value })) },
    { weight: 1, arbitrary: fc.anything() },
  );
}

// pump-curve reads with a bent curve too (the re-check, security N1); the fee candidates bent as lists, as sets and
// as parts (PHASE3_DESIGN s.16.1 step 9)
const readArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 3, arbitrary: bent(READ) },
  { weight: 2, arbitrary: bent(CURVE_READ) },
  { weight: 2, arbitrary: bent(CURVE).map((curve) => ({ ...CURVE_READ, curve })) },
  { weight: 1, arbitrary: bent(FEES).map((fees) => ({ ...READ, fees })) },
  { weight: 1, arbitrary: fc.tuple(bent(SET), fc.boolean()).map(([s, inNear]) => ({ ...READ, fees: { near: inNear ? [LOW_SET, s] : [LOW_SET], all: [LOW_SET, s] } })) },
  { weight: 1, arbitrary: fc.array(fc.anything(), { maxLength: 3 }).map((all) => ({ ...READ, fees: { near: [SET], all } })) },
  { weight: 1, arbitrary: fc.constantFrom(null, 'reject') },
);
const pool = (r: unknown): Promise<PoolRead | null> => (r === 'reject' ? Promise.reject(new Error('node down')) : Promise.resolve(r as PoolRead | null));

const KINDS = new Set(['not-run', 'duplicate', 'sent']);

describe('the entry and exit steps never throw (review AH, security F1 and risk 3)', () => {
  it('entryStep: any read, fee source, rent cache, id source, signal or verdict ends in an outcome', async () => {
    await fc.assert(
      fc.asyncProperty(readArb, act, act, act, act, bent(SIGNAL), fc.oneof(bent(VERDICT), bent({ ...VERDICT, pool: CURVE_POOL })), async (read, p75, rent, posId, orderId, signal, verdict) => {
        const w = txWorld();
        let n = 0;
        const out = await entryStep(
          {
            engine: w.deps,
            pools: { read: () => pool(read) },
            fees: { p75: () => answer(p75, microLamportsPerCu(100_000n)) },
            accountRent: { rentFor: () => answer<Lamports | null>(rent, lamports(2_074_080n)) },
            cost: { costBpsAt: () => 450 },
            observe: () => undefined,
            ids: {
              positionId: () => answer(posId, `ps_${(n += 1).toString(16).padStart(32, '0')}`),
              orderId: () => answer(orderId, `or_${(n += 1).toString(16).padStart(32, '0')}`),
            },
          },
          signal as EntrySignal,
          verdict as SafetyVerdict,
        );
        assert.ok(typeof out === 'object' && out !== null && KINDS.has(out.kind));
      }),
    );
  });

  it('exitStep: any read, fee source, overlay source, id source, signal or pool ends in an outcome; a not-run after the position read is told to the exit watch', async () => {
    await fc.assert(
      // the pool the position was bought in is the one offered, before it is bent: a position of a curve is sold on the curve
      fc.asyncProperty(readArb, act, act, act, bent(EXIT), fc.constantFrom(POOL, CURVE_POOL).chain((own) => fc.tuple(fc.constant(own.venue), bent(own))), async (read, p75, overlay, orderId, signal, [venue, approved]) => {
        const w = txWorld();
        boughtPosition(w.db, POSITION, 'MintA', 400_000n, 'PoolA', venue);
        const failed: string[] = [];
        let n = 0;
        const out = await exitStep(
          {
            engine: { ...w.deps, exitWatch: { approved: () => undefined, refused: () => undefined, failed: (id) => void failed.push(id) } },
            pools: { readWhy: () => pool(read).then((r) => (r === null ? { code: 'read-failed' as const } : { read: r, judged: true })) },
            fees: { p75: () => answer(p75, microLamportsPerCu(150_000n)) },
            overlays: { overlayOf: () => answer<Overlay>(overlay, NO_OVERLAY) },
            ids: { orderId: () => answer(orderId, `or_${(n += 1).toString(16).padStart(32, '0')}`) },
          },
          signal as ExitSignal,
          approved as typeof POOL,
        );
        assert.ok(typeof out === 'object' && out !== null && KINDS.has(out.kind));
        if (out.kind === 'not-run' && ['wrong-pool', 'bad-read', 'wrong-read', 'pool-read-failed', 'stale-read', 'overlay-error', 'no-quote'].includes(out.code)) {
          assert.deepEqual(failed, [POSITION]);
        }
      }),
    );
  });
});
