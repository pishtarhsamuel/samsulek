// The paper engine's start (STORAGE_DESIGN.md s.16.6; conditions C1, C7, C13, C21, C64, C65 and review
// T's conditions for 6d-3): the inputs are checked before the boot touches anything; the boot runs
// first and its refusal comes through with nothing built; then the fault sink on the boot's latch (a
// disk fault or a busy storm stores the disk-db halt; the first fatal fault calls the caller's
// onFatal once), the one slot feed, exactly one paper authority bound to both, the deps the app/
// transactions need, and the redeemer for the executor. Any throw after the boot closes the database.
// The K gate is closed against this redeemer. Written before src/app/engine.ts.
//
// Step 3h-6 (PHASE3_DESIGN s.21.2, s.21.5): the engine makes the data plane too, and hands its rent and its breakers to
// the deps. So no buy passes before that plane is healthy (ten minutes, s.21.5), and the tests that need an approved buy,
// or a buy refused by one thing alone, run on a healthy engine (`healthy`, engine-world.ts) at the fake chain's own slots;
// what each one proves is as it was. The wiring itself, C13, the exits and the joined breakers are in engine-data.test.ts,
// the read-only shadow in shadow.test.ts. Written before the code. Planted bugs in mind here: the caller's own breakers
// still in the deps; the plane not on the engine; the KILL tests green only because of the start's breakers (so each asks
// for the reason).
// Readings (they go on in engine-data.test.ts and shadow.test.ts):
// - R310 `healthy` means: every breaker of the start has left the list but FOMO_SIGNAL (crowd flow only), no 'bug' or
//   'fatal' alert, no latch. The ledger's money check (30 s) is then written by hand: the loop that takes it comes later.
// - R311 A token's expiry is tested on the fake chain: 25 slots after the approval's (its expiry is 20 after), reported by
//   hand on both channels with no time passing, as the test did before at slot 1,030.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { approveBuyTx, type EntryOutcome } from '../../../src/app/approve-tx.ts';
import { assertPaperAuthority, startPaperEngine, type PaperEngine, type PaperEngineOptions } from '../../../src/app/engine.ts';
import { classify } from '../../../src/app/faults.ts';
import { ANCHOR_FILE, KILL_FILE } from '../../../src/app/run-files.ts';
import { SLOT_FEED_DEFAULTS } from '../../../src/app/slots.ts';
import { BootError } from '../../../src/app/storage-boot.ts';
import { slot } from '../../../src/core/solana.ts';
import type { RedeemResult } from '../../../src/risk/approval.ts';
import { verifyAuditChain } from '../../../src/storage/repo-audit.ts';
import { readHalts, setKill } from '../../../src/storage/repo-flags.ts';
import { buyOrderOf } from '../../../src/storage/repo-orders.ts';
import { StorageError } from '../../../src/storage/sqlite.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';
import { WSOL, checked } from '../risk/fixtures.ts';
import { removeDir } from '../storage/helpers.ts';
import { BUY } from '../storage/money-fixtures.ts';
import { POSIX, atSlot, buyNow, closed, engineWorld, healthy, withEngine, type EngineWorld } from './engine-world.ts';
import { SLOT } from './tx-world.ts';
import { T, testRng } from './world.ts';

/** Starts the engine, runs fn, closes it. */
async function started(w: EngineWorld, fn: (e: PaperEngine) => void | Promise<void>, over: Partial<PaperEngineOptions> = {}): Promise<void> {
  const e = startPaperEngine({ ...w.options, ...over });
  try {
    await fn(e);
  } finally {
    e.close();
  }
}

const approved = (o: EntryOutcome) => {
  assert.equal(o.kind, 'approved', JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
  return o as Extract<EntryOutcome, { kind: 'approved' }>;
};
/** Refused by KILL and nothing else: the breakers of the start are gone by now. */
const killed = (o: EntryOutcome): void => {
  assert.deepEqual([o.kind, o.kind === 'refused' ? o.stage : null, o.kind === 'refused' ? o.reasons : null], ['refused', 'blocked', ['kill']]);
};

const anchorFile = (w: EngineWorld): { readonly id: number; readonly hash: string } => JSON.parse(readFileSync(path.join(w.dir, 'run', ANCHOR_FILE), 'utf8')) as { id: number; hash: string };

describe('the paper engine: a start', { skip: !POSIX }, () => {
  it('boots, then builds one paper authority and the deps the transactions need; frozen; the key drawn once and wiped', async () => {
    await withEngine(engineWorld(), async (w) => {
      await started(w, (e) => {
        assert.deepEqual(Object.keys(e).sort(), ['close', 'data', 'deps', 'ids', 'openPositions', 'records', 'redeemer', 'report', 'slotFeed', 'slotLead', 'time']);
        assert.ok(Object.isFrozen(e) && Object.isFrozen(e.data) && Object.isFrozen(e.deps) && Object.isFrozen(e.ids));
        assert.deepEqual(Object.keys(e.deps).sort(), ['alerts', 'anchors', 'breakers', 'clock', 'db', 'exitWatch', 'faults', 'identity', 'issuer', 'latch', 'marks', 'mode', 'rent', 'sentinel', 'slots']);
        assert.equal(e.deps.mode, 'paper');
        assert.equal(e.redeemer.mode, 'paper');
        assert.ok(!('verifier' in e) && !('issuer' in e) && !('verify' in e.redeemer), 'the executor gets the redeemer only (C65)');
        assert.equal(e.deps.slots, e.slotFeed, 'one feed for the deps and the authority');
        assert.notEqual(e.deps.clock, w.options.wall, 'the guarded clock, made by the engine (7g)');
        assert.equal(e.deps.clock.now(), w.clock.now(), 'reading the raw clock');
        w.clock.advance(1_234);
        assert.equal(e.deps.clock.now(), T + 1_234);
        assert.ok(Object.isFrozen(e.time));
        assert.deepEqual(Object.keys(e.time).sort(), ['guard', 'note']);
        // the one guard watches the clock the deps read: no reading yet, then two readings 61 s off the
        // chain, a minute apart (D18: the first turns entries off, the second is the halt)
        assert.equal(e.time.guard.verdict(e.deps.clock.now()), 'no-reading');
        const now = e.deps.clock.now();
        e.time.note({ kind: 'time', slot: slot(SLOT), blockTimeMs: now - 61_000, wallAtMs: now, monoAtMs: w.options.mono.nowMs() });
        assert.equal(e.time.guard.verdict(e.deps.clock.now()), 'chain-suspect');
        w.clock.advance(60_000);
        const later = e.deps.clock.now();
        e.time.note({ kind: 'time', slot: slot(SLOT + 150n), blockTimeMs: later - 61_000, wallAtMs: later, monoAtMs: w.options.mono.nowMs() });
        assert.equal(e.time.guard.verdict(e.deps.clock.now()), 'chain-skew');
        assert.equal(e.deps.alerts, w.alerts);
        assert.equal(e.deps.marks, w.options.marks);
        assert.equal(e.deps.rent, e.data.rent, "the data plane's rent (3h-6)");
        assert.notEqual(e.deps.breakers, w.options.breakers, "the caller's breakers are joined to the data plane's, never in their place (3h-6)");
        assert.equal(e.deps.identity, w.options.identity);
        assert.equal(w.rng.keys.length, 1, 'exactly one authority (C64)');
        assert.ok(w.rng.keys[0]?.every((b) => b === 0), 'the array the Rng gave is wiped');
        assert.deepEqual([...e.report.warnings], ['no-audit-anchor']);
        assert.equal(anchorFile(w).id, e.report.auditNewestId, 'the anchor file in the run folder names the newest row');
        assert.equal(statSync(path.join(w.dir, 'run', ANCHOR_FILE)).mode & 0o777, 0o600);
        assert.equal(e.ids.positionId(), `ps_${'1'.padStart(32, '0')}`, 'ids from the Rng');
        assert.equal(e.ids.orderId(), `or_${'2'.padStart(32, '0')}`);
        assert.equal(e.ids.seedId(), `sd_${'3'.padStart(32, '0')}`, 'one paper seed per order, from the Rng');
        assert.equal(e.slotFeed.currentSlot(), null, 'no slot until a channel reports one');
      });
      closed(w);
    });
  });

  it('the whole chain is wired: a buy approved through the deps, redeemed through the redeemer at the feed slot, one order', async () => {
    await withEngine(engineWorld(), async (w) => {
      await started(w, async (e) => {
        await healthy(w, e);
        const o = approved(approveBuyTx(e.deps, buyNow(e)));
        assert.equal(e.redeemer.redeem(o.token, o.plan).ok, true);
        assert.equal(buyOrderOf(e.deps.db, 'ps_new1')?.status, 'approved');
        assert.deepEqual(e.redeemer.redeem(o.token, o.plan), { ok: false, problems: ['already-consumed'] });
      });
    });
  });

  it('the boot latch is the engine latch: KILL stored before the start is seen, and buys are refused', async () => {
    const w = engineWorld((db) => {
      db.transaction((tx) => setKill(tx, T - 1, 'cli'));
    });
    await withEngine(w, async () => {
      await started(w, async (e) => {
        assert.equal(e.report.killOn, true);
        assert.equal(e.deps.latch.killSeen(), true);
        await healthy(w, e);
        killed(approveBuyTx(e.deps, buyNow(e)));
      });
    });
  });

  it("the KILL file in the engine's own run folder stops buys once it appears", async () => {
    await withEngine(engineWorld(), async (w) => {
      await started(w, async (e) => {
        await healthy(w, e);
        writeFileSync(path.join(w.dir, 'run', KILL_FILE), '');
        killed(approveBuyTx(e.deps, buyNow(e)));
        assert.equal(e.deps.latch.killSeen(), true);
      });
    });
  });

  it('close() closes the database; a second close is harmless', async () => {
    await withEngine(engineWorld(), (w) => {
      const e = startPaperEngine(w.options);
      e.close();
      closed(w);
      e.close();
    });
  });
});

describe('the paper engine: its fault sink (review T conditions for 6d-3)', { skip: !POSIX }, () => {
  it('a busy storm stores the disk-db halt, with its audit row, and moves the anchor file to it', async () => {
    await withEngine(engineWorld(), async (w) => {
      await started(w, (e) => {
        const busy = classify(new StorageError('busy', 'database is locked'));
        for (let i = 0; i < 3; i += 1) {
          e.deps.faults.report('t1-buy', busy);
        }
        assert.deepEqual(
          readHalts(e.deps.db).map((h) => h.reason),
          ['disk-db'],
        );
        assert.ok(e.deps.latch.blocked().includes('storage-busy'));
        assert.equal(anchorFile(w).id, verifyAuditChain(e.deps.db).newestId);
      });
    });
  });

  it('one disk-full fault stores the disk-db halt too', async () => {
    await withEngine(engineWorld(), async (w) => {
      await started(w, (e) => {
        e.deps.faults.report('t1-buy', classify(new StorageError('full', 'database or disk is full')));
        assert.deepEqual(
          readHalts(e.deps.db).map((h) => h.reason),
          ['disk-db'],
        );
      });
    });
  });

  it("the first fatal fault calls the caller's onFatal, once", async () => {
    await withEngine(engineWorld(), async (w) => {
      await started(w, (e) => {
        const poisoned = classify(new StorageError('poisoned', 'the outcome of ROLLBACK is unknown'));
        e.deps.faults.report('t2', poisoned);
        e.deps.faults.report('t2', poisoned);
        assert.deepEqual(w.fatal, ['error:storage-poisoned']);
      });
    });
  });
});

describe('the paper engine: the K gate against its redeemer (C1)', { skip: !POSIX }, () => {
  it('extra arguments change nothing; an expired token stays expired whatever slot the executor names', async () => {
    await withEngine(engineWorld(), async (w) => {
      await started(w, async (e) => {
        await healthy(w, e);
        const at = e.slotFeed.currentSlot();
        assert.ok(at !== null);
        const o = approved(approveBuyTx(e.deps, buyNow(e)));
        atSlot(e, at + 25n); // past the token's expiry slot, 20 after the approval's
        const redeem = e.redeemer.redeem as (...args: unknown[]) => RedeemResult;
        const r = redeem(o.token, o.plan, { consume: () => true }, at - 5n);
        assert.equal(r.ok, false);
        assert.ok(!r.ok && r.problems.includes('expired'), JSON.stringify(r));
        assert.equal(buyOrderOf(e.deps.db, 'ps_new1'), null);
      });
    });
  });

  it('a feed that lied during one approval and is honest again: slotLead gives the distance, and until a restart nothing is approved (P281)', async () => {
    await withEngine(engineWorld(), async (w) => {
      await started(w, (e) => {
        const at = (quoteSlot: bigint, n: number): OrderPlan => ({ ...BUY, orderId: `or_lead${n}`, intentId: `in_lead${n}`, quoteSlot, feeConfigSlot: quoteSlot - 5n });
        assert.equal(e.slotLead(), null);
        atSlot(e, SLOT + 1_000_000n);
        assert.equal(e.slotLead(), null, 'no approval yet');
        e.deps.issuer.issue(checked(at(SLOT + 999_995n, 1)));
        assert.equal(e.slotLead(), 0n);
        w.clock.advance(20_000); // over 15 s without a slot: the feed begins again
        assert.equal(e.slotLead(), null, 'the feed knows no slot');
        atSlot(e, SLOT);
        assert.equal(e.slotFeed.currentSlot(), SLOT);
        assert.equal(e.slotLead(), 1_000_000n);
        assert.throws(() => e.deps.issuer.issue(checked(at(SLOT - 5n, 2))), /expired/);
        assert.equal(e.slotLead(), 1_000_000n);
      });
      closed(w);
    });
  });

  it("a token of another engine fails its MAC: it never reaches this engine's store", async () => {
    const one = engineWorld(() => undefined, 1);
    const two = engineWorld(() => undefined, 2);
    try {
      await started(one, async (a) => {
        await started(two, async (b) => {
          await healthy(one, a);
          await healthy(two, b);
          const o = approved(approveBuyTx(a.deps, buyNow(a)));
          approved(approveBuyTx(b.deps, buyNow(b))); // the same rows in b's database, b's own token
          const r = b.redeemer.redeem(o.token, o.plan);
          assert.ok(!r.ok && r.problems.includes('bad-mac'), JSON.stringify(r));
          assert.equal(buyOrderOf(b.deps.db, 'ps_new1'), null);
        });
      });
    } finally {
      removeDir(one.dir);
      removeDir(two.dir);
    }
  });
});

describe('the paper engine: refusals', { skip: !POSIX }, () => {
  it('a refused boot comes through as its BootError: no key drawn, the database closed', async () => {
    await withEngine(engineWorld(), (w) => {
      assert.throws(
        () => startPaperEngine({ ...w.options, boot: { ...w.options.boot, runLock: { held: false } as unknown as PaperEngineOptions['boot']['runLock'] } }),
        (e: unknown) => e instanceof BootError && e.refusal === 'run-lock',
      );
      assert.equal(w.rng.keys.length, 0);
      closed(w);
    });
  });

  it('bad inputs are refused before the boot touches anything: a TypeError, no key, no alert, no anchor', async () => {
    const fn = (): void => undefined;
    const cases: readonly (readonly [string, Partial<PaperEngineOptions>])[] = [
      ['onFatal', { onFatal: 'exit' as unknown as PaperEngineOptions['onFatal'] }],
      ['rng ids', { rng: { approvalKey: () => new Uint8Array(32).fill(1), tokenId: () => 'tk_1', positionId: () => 'ps_1' } as unknown as PaperEngineOptions['rng'] }],
      ['rng', { rng: null as unknown as PaperEngineOptions['rng'] }],
      // step 8e: one paper seed per order from the engine's Rng (ENGINE_DESIGN s.17)
      ['rng seeds', { rng: { ...testRng(), seedId: undefined } as unknown as PaperEngineOptions['rng'] }],
      ['wall', { wall: { now: 1 } as unknown as PaperEngineOptions['wall'] }],
      ['mono', { mono: {} as unknown as PaperEngineOptions['mono'] }],
      ['a wall clock with no number', { wall: { now: () => Number.NaN } }],
      ['a monotonic clock with no number', { mono: { nowMs: () => Number.NaN } }],
      ['alerts', { alerts: {} as unknown as PaperEngineOptions['alerts'] }],
      ['marks', { marks: {} as unknown as PaperEngineOptions['marks'] }],
      // step 3h-6: `rent` left (the data plane's); `data` and `log` came. Each wrong part of theirs: engine-data.test.ts
      ['data', { data: undefined as unknown as PaperEngineOptions['data'] }],
      ['log', { log: {} as unknown as PaperEngineOptions['log'] }],
      ['breakers', { breakers: { breakers: [] } as unknown as PaperEngineOptions['breakers'] }],
      ['identity', { identity: { wallet: 'OurWallet', wsolMint: WSOL } as unknown as PaperEngineOptions['identity'] }],
      ['wallet', { identity: { wallet: '', wsolMint: WSOL, tokenAccountOf: fn } as unknown as PaperEngineOptions['identity'] }],
      ['wsol', { identity: { wallet: 'OurWallet', wsolMint: 7, tokenAccountOf: fn } as unknown as PaperEngineOptions['identity'] }],
      ['boot', { boot: null as unknown as PaperEngineOptions['boot'] }],
      ['data folder', { boot: { dataDir: 7, runDir: 'run' } as unknown as PaperEngineOptions['boot'] }],
      ['slot options', { slotOptions: { ...SLOT_FEED_DEFAULTS, maxAgeMs: 0 } }],
    ];
    for (const [name, over] of cases) {
      await withEngine(engineWorld(), (w) => {
        assert.throws(() => startPaperEngine({ ...w.options, ...over }), TypeError, name);
        assert.equal(w.rng.keys.length, 0, name);
        assert.deepEqual(w.alerts.seen, [], `${name}: the boot never ran`);
        assert.equal(existsSync(path.join(w.dir, 'run', ANCHOR_FILE)), false, name);
      });
    }
  });

  it('a throw after the boot closes the database and alerts: an Rng whose key is all zero (the authority refuses it)', async () => {
    await withEngine(engineWorld(), (w) => {
      const zero = { ...w.rng, approvalKey: () => new Uint8Array(32) };
      assert.throws(() => startPaperEngine({ ...w.options, rng: zero }), TypeError);
      closed(w);
      assert.deepEqual(w.alerts.seen.at(-1), { code: 'engine-start-failed', severity: 'fatal' });
    });
  });

  it('an alert sink that throws then does not hide the error', async () => {
    await withEngine(engineWorld(), (w) => {
      const zero = { ...w.rng, approvalKey: () => new Uint8Array(32) };
      const alerts = { alert: (): never => assert.fail('the sink is down') };
      assert.throws(
        () => startPaperEngine({ ...w.options, rng: zero, alerts }),
        (e: unknown) => e instanceof TypeError && /approval key/.test(e.message),
      );
      closed(w);
    });
  });
});

describe('assertPaperAuthority (C64): the one start-up check of the wiring', () => {
  const issuer = { issue: () => undefined };
  it('passes a paper redeemer with an issuer', () => {
    assertPaperAuthority({ issuer, redeemer: { mode: 'paper', redeem: () => undefined } });
  });
  it('refuses a live redeemer, a missing issuer, and an issuer without issue', () => {
    for (const a of [
      { issuer, redeemer: { mode: 'live', redeem: () => undefined } },
      { issuer: null, redeemer: { mode: 'paper', redeem: () => undefined } },
      { issuer: {}, redeemer: { mode: 'paper', redeem: () => undefined } },
      { issuer, redeemer: { mode: 'paper' } },
    ]) {
      assert.throws(() => assertPaperAuthority(a as never), TypeError, JSON.stringify(a));
    }
  });
});
