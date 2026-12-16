// Step 3e-3 (PHASE3_DESIGN s.18.8; C72, C99): a verdict from safety/cache.ts's service through entryVerdictOf into the
// real entry step (app/entry-step.ts) and T1. The service is built here with a stub pass probe and a fixed first-seen
// (never wired in production: data-plane.test.ts pins NOT_BUILT and NEVER_SEEN), the kept-rent seam at 0 (R1) and the
// real pricer. A pump create_v2 coin (Token-2022, `18:64 19:n`) on its canonical PumpSwap pool passes the vet, gives a
// SafetyVerdict and reaches T1 with a plan; the same coin with a TransferFeeConfig (type 1, 0 bps, no authorities)
// rejects at 'extensions', gives no SafetyVerdict and no plan. creatorKey goes in as the signal's creator: with the
// tag among T1's blocked creators the entry is refused 'creator-blocked'; without it, sent, and no stored row holds the
// tag afterwards. Written before src/safety/cache.ts, vet.ts and app/data-plane.ts exist (D14). Every key is synthetic.
// 3f repeats the first case with the real probe (C95).
//
// Readings (vet-reads.test.ts's R1 to R9 apply); this file adds:
// - R25 the service's wall clock is the entry step's clock (T), so entryVerdictOf's "now" is the verdict's checkedAt.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buyCapsOf } from '../../../src/app/caps.ts';
import { entryVerdictOf } from '../../../src/app/data-plane.ts';
import { entryStep, type EntrySignal, type EntryStepDeps } from '../../../src/app/entry-step.ts';
import { DEFAULT_TUNABLES } from '../../../src/config/tunables.ts';
import { microLamportsPerCu } from '../../../src/core/units.ts';
import { createSafetyService, createVerdictCache } from '../../../src/safety/cache.ts';
import type { VetDeps, VetVerdict } from '../../../src/safety/vet.ts';
import { addBan } from '../../../src/storage/repo-flags.ts';
import { dump } from '../storage/helpers.ts';
import { concat, createV2Tlv, tlvEntry, transferFeeConfig } from '../safety/mint-fixtures.ts';
import { MONO_NOW, RENT_165, RENT_170, VERSION, readOf, rules, show, vetDeps, world, type World } from '../safety/vet-fixtures.ts';
import { KEPT_RENT_ZERO_COST } from './entry-cost-fixtures.ts';
import { RENT, WINDOW, txWorld, type TxWorld } from './tx-world.ts';
import { T } from './world.ts';

/** The service over one world, its clock the entry step's (R25). */
async function vetOf(w: World): Promise<VetVerdict> {
  const d = vetDeps(w, { clocks: { mono: MONO_NOW, wall: T } });
  const { voidVenues: _v, ...rest } = d.deps;
  void _v;
  const service = createSafetyService(rest as Omit<VetDeps, 'voidVenues'>, { snapshot: () => rules() }, createVerdictCache());
  const v = await service.vet(w.request);
  assert.ok(typeof v === 'object', 'not a bad request');
  return v;
}

function stepDeps(tw: TxWorld, w: World): EntryStepDeps {
  let n = 0;
  return {
    engine: tw.deps,
    pools: { read: () => Promise.resolve(readOf(w)) },
    fees: { p75: () => microLamportsPerCu(100_000n) },
    accountRent: { rentFor: (bytes) => (bytes === 165 ? RENT_165 : bytes === 170 ? RENT_170 : null) },
    cost: KEPT_RENT_ZERO_COST, // 3e-4: the cost rule at the plan's size on this read, with the kept-rent seam at 0 as the vet's (R1)
    ids: {
      positionId: () => `ps_${(n += 1).toString(16).padStart(32, '0')}`,
      orderId: () => `or_${(n += 1).toString(16).padStart(32, '0')}`,
    },
  };
}

const signalOf = (w: World, creator: string | null): EntrySignal =>
  Object.freeze({
    strategy: 'momentum',
    mint: w.mint,
    creator,
    sizeHint: 'normal',
    windowStartMs: WINDOW,
    confidenceBps: 7_500,
    inputsAsOf: T - 1_000,
    reasons: Object.freeze(['flow-up']),
    inputs: Object.freeze({ netFlowLamports: 123_456n }),
  });

const RESERVE = buyCapsOf(DEFAULT_TUNABLES, RENT).reserve;

describe('C72: a vet\'s pass through entryVerdictOf, the entry step and T1 (s.18.8)', () => {
  it('a pump create_v2 coin on its PumpSwap pool passes the vet, gives a SafetyVerdict, and the entry step reaches T1 with a plan', async () => {
    const w = world({ venue: 'pumpswap', program: 'token-2022' });
    const v = await vetOf(w);
    assert.equal(v.verdict, 'pass', show(v.checks));
    const sv = entryVerdictOf(v, T, VERSION, RESERVE);
    assert.ok(sv !== null);
    assert.deepEqual([sv.pool.id, sv.pool.venue, sv.tokenAccountBytes, sv.wsolHelper], [w.pool, 'pumpswap', 170, true]);
    const tw = txWorld();
    const out = await entryStep(stepDeps(tw, w), signalOf(w, v.creatorKey), sv);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    const plan = out.outcome.plan;
    assert.deepEqual([plan.mint, plan.pool, plan.venue], [w.mint, w.pool, 'pumpswap']);
    assert.ok(plan.inAmount >= sv.poolMinTrade, 'at least the vet\'s minimum trade');
    assert.equal(out.request.market.rentRequired, RENT_170, 'the rent of the Token-2022 account size (C39)');
    // C99: the tag reached T1's blocks and nothing stored it
    assert.ok(v.creatorKey !== null);
    assert.ok(!dump(tw.db).includes(v.creatorKey), 'no stored row holds the creator tag');
  });

  it('the same coin with a TransferFeeConfig (type 1, 0 bps, no authorities): rejected at extensions, no SafetyVerdict, no plan (P: type 1 allowed)', async () => {
    const w0 = world({ venue: 'pumpswap', program: 'token-2022' });
    const tlv = concat(tlvEntry(1, transferFeeConfig({ bps: 0, configAuthority: null, withdrawAuthority: null })), createV2Tlv({ pointer: { address: w0.mint }, metadata: { mint: w0.mint } }));
    const w = world({ venue: 'pumpswap', program: 'token-2022', mint: { tlv } });
    const v = await vetOf(w);
    assert.equal(v.verdict, 'reject');
    assert.deepEqual(
      [v.checks.find((c) => c.name === 'extensions')?.code, v.reason],
      ['extension-rejected', 'extension-rejected'],
    );
    assert.equal(entryVerdictOf(v, T, VERSION, RESERVE), null);
    // and no caller can make an entry from it: there is no SafetyVerdict to hand the entry step (C99)
  });

  it('creatorKey as the signal\'s creator: a tag among T1\'s blocked creators is refused creator-blocked (C99; P: the tag stored, the creator text compared)', async () => {
    const w = world({ venue: 'pumpswap', program: 'token-2022', index: 1 });
    const v = await vetOf(w);
    const sv = entryVerdictOf(v, T, VERSION, RESERVE);
    assert.ok(sv !== null && v.creatorKey !== null);
    const tw = txWorld();
    tw.db.transaction((tx) => addBan(tx, { kind: 'creator-ban', key: v.creatorKey as string, until: null, reason: 'safety:creator', at: T - 1 }));
    const out = await entryStep(stepDeps(tw, w), signalOf(w, v.creatorKey), sv);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'refused', show(out));
    assert.equal(out.outcome.stage, 'blocked');
    assert.ok(out.outcome.reasons.includes('creator-blocked'), show(out.outcome.reasons));
    // another coin's tag in the list does not block this one
    const other = world({ venue: 'pumpswap', program: 'token-2022', index: 2 });
    const ov = await vetOf(other);
    const osv = entryVerdictOf(ov, T, VERSION, RESERVE);
    assert.ok(osv !== null && ov.creatorKey !== v.creatorKey);
    const sent = await entryStep(stepDeps(tw, other), signalOf(other, ov.creatorKey), osv);
    assert.ok(sent.kind === 'sent' && sent.outcome.kind === 'approved', show(sent));
  });
});
