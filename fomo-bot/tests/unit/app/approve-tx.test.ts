// T1, the approval transactions (STORAGE_DESIGN.md s.16.5 and s.16.9; review T's conditions for 6d-2
// in s.16.14). A buy writes exactly its intent, its opening position, the day's count, its decision
// and its approval, in one transaction, and returns the token only after COMMIT; a refusal records
// its stage and reasons; a duplicate or a latched entry writes nothing. An exit reads no flag, re-reads
// every exit fact inside the transaction, and writes nothing before its position is read. Every throw
// is recorded as an error with `inputs: {}` and its code. Written before src/app/approve-tx.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXIT_SEQ_ALERT,
  abandonOpeningTx,
  approveBuyTx,
  approveExitTx,
  entryIntentId,
  exitIntentId,
  peekExitIntent,
  persistHaltTx,
  persistKillTx,
  recordRefusalTx,
  type EngineDeps,
  type EntryOutcome,
  type EntryRequest,
  type ExitOutcome,
  type ExitRequest,
} from '../../../src/app/approve-tx.ts';
import { classify } from '../../../src/app/faults.ts';
import { recoverAtBoot } from '../../../src/app/reconcile-tx.ts';
import { markSubmittedTx, settleTx } from '../../../src/app/settle-tx.ts';
import { readBuySnapshot } from '../../../src/app/snapshot.ts';
import { base58Of, hexOf } from '../../../src/core/encode.ts';
import { isOwnId } from '../../../src/core/ids.ts';
import { slot } from '../../../src/core/solana.ts';
import { lamports } from '../../../src/core/units.ts';
import { attemptFees, paperModel, type PaperAttempt, type PaperFill } from '../../../src/execution/paper-model.ts';
import { approveBuy, type ActivePosition } from '../../../src/risk/approve.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';
import { readFlags, readHalts, setHalt, setKill, setPaused } from '../../../src/storage/repo-flags.ts';
import { verifyAuditChain } from '../../../src/storage/repo-audit.ts';
import { insertOpening, readPosition } from '../../../src/storage/repo-book.ts';
import { ownerTriesOf } from '../../../src/storage/repo-orders.ts';
import { exitFillsOf } from '../../../src/storage/repo-reconcile.ts';
import { finishRequest } from '../../../src/storage/repo-requests.ts';
import { StorageError, type Db, type Tx } from '../../../src/storage/sqlite.ts';
import { count, dump } from '../storage/helpers.ts';
import { exitOrder, landBuy } from '../storage/landed-buy.ts';
import { CLOSE } from '../storage/money-fixtures.ts';
import { confirmed, insert, overDb, pair, positionOf, question, update, type SqlWorld } from '../storage/requests-world.ts';
import { PROGRAM } from '../venues/layouts.ts';
import { keyBytesOf, refFindPda, utf8 } from '../venues/pda-ref.ts';
import { T, testKeyBytes } from './world.ts';
import { EXIT_MARKET, MARKET, RENT, SLOT, WINDOW, boughtPosition, entryRequest, exitRequest, openPosition, txWorld, type TxWorld } from './tx-world.ts';

function withWorld(fn: (w: TxWorld) => void): void {
  const w = txWorld();
  try {
    fn(w);
  } finally {
    w.db.close();
  }
}

const one = (db: Db, sql: string, ...params: (string | bigint)[]) => db.get(sql, ...params);
const approved = (o: EntryOutcome) => {
  assert.equal(o.kind, 'approved', JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
  return o as Extract<EntryOutcome, { kind: 'approved' }>;
};
const exitApproved = (o: ExitOutcome) => {
  assert.equal(o.kind, 'approved', JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
  return o as Extract<ExitOutcome, { kind: 'approved' }>;
};
const decisionOf = (db: Db, intentId: string) => one(db, 'SELECT approved, stage, reasons_json, slot, config_version FROM risk_decisions WHERE intent_id = ?', intentId);

describe('the intent ids', () => {
  it("an entry is named by strategy, mint and window; an exit by position and number: 'en_' or 'ex_' and 40 hex", () => {
    const id = entryIntentId('momentum', 'MintA', WINDOW);
    assert.match(id, /^en_[0-9a-f]{40}$/);
    assert.equal(entryIntentId('momentum', 'MintA', WINDOW), id);
    assert.notEqual(entryIntentId('crowdflow', 'MintA', WINDOW), id);
    assert.notEqual(entryIntentId('momentum', 'MintB', WINDOW), id);
    assert.notEqual(entryIntentId('momentum', 'MintA', WINDOW + 1), id);
    const ex = exitIntentId('ps_1', 0);
    assert.match(ex, /^ex_[0-9a-f]{40}$/);
    assert.notEqual(exitIntentId('ps_1', 1), ex);
    assert.notEqual(exitIntentId('ps_2', 0), ex);
    assert.equal(exitIntentId('ps_1', 999_999).length, 43);
    assert.ok(isOwnId('intent', id) && isOwnId('intent', ex), 'the decision log takes them as refs (core/ids.ts)');
    for (const bad of [
      () => entryIntentId('copy' as 'momentum', 'MintA', WINDOW),
      () => entryIntentId('momentum', 'bad mint', WINDOW),
      () => entryIntentId('momentum', 'MintA', 1.5),
      () => exitIntentId('bad id', 0),
      () => exitIntentId('ps_1', -1),
      () => exitIntentId('ps_1', 1_000_000),
    ]) {
      assert.throws(bad, (e: unknown) => classify(e).code === 'error:bad-request');
    }
  });
});

describe('T1 buy: an approved entry', () => {
  it('writes exactly the intent, the opening position, the count, the decision and the approval; the token comes after COMMIT', () => {
    withWorld((w) => {
      const req = entryRequest();
      const o = approved(approveBuyTx(w.deps, req));
      assert.equal(o.intentId, req.plan.intentId);
      assert.equal(o.positionId, 'ps_new1');
      assert.equal(o.token.intentId, o.intentId);
      assert.equal(o.token.expiresAtSlot, 1_025n);
      assert.deepEqual(
        ['intents', 'positions', 'entry_counts', 'risk_decisions', 'approvals', 'orders'].map((t) => count(w.db, t)),
        [1n, 1n, 1n, 1n, 1n, 0n],
      );
      const p = readPosition(w.db, 'ps_new1');
      assert.equal(p.status, 'opening');
      assert.equal(p.p95ExitCost, 125_000n, "the stored p95 is the market's (C50)");
      assert.equal(p.mode, 'paper');
      const d = decisionOf(w.db, o.intentId);
      assert.deepEqual([d?.['approved'], d?.['stage'], d?.['slot'], d?.['config_version']], [1n, null, SLOT, 1n]);
      assert.equal(one(w.db, 'SELECT count FROM entry_counts')?.['count'], 1n);
      assert.ok(!dump(w.db).includes(o.token.mac), 'the MAC is in no cell');
      // T2 through the real redeemer: the order is written from the validated snapshot
      const r = w.authority.redeemer.redeem(o.token, o.plan);
      assert.equal(r.ok, true);
      assert.equal(count(w.db, 'orders'), 1n);
    });
  });

  it("the identity's wallet, token account and wSOL mint override the market's (s.16.1)", () => {
    withWorld((w) => {
      const sneaky = { ...MARKET, wallet: 'EvilWallet', ownTokenAccount: 'EvilAta', wsolMint: 'EvilMint' } as EntryRequest['market'];
      approved(approveBuyTx(w.deps, entryRequest({ market: sneaky })));
    });
    withWorld((w) => {
      const o = approveBuyTx(w.deps, entryRequest({}, { wallet: 'EvilWallet' }));
      assert.equal(o.kind, 'refused');
      assert.deepEqual(o.kind === 'refused' ? [o.stage, [...o.reasons]] : null, ['plan', ['plan:foreign-wallet']]);
    });
  });

  it('a repeat of the same entry is a duplicate: nothing written', () => {
    withWorld((w) => {
      approved(approveBuyTx(w.deps, entryRequest()));
      const before = dump(w.db);
      const again = approveBuyTx(w.deps, entryRequest({ positionId: 'ps_new2' }));
      assert.deepEqual({ ...again }, { kind: 'duplicate', intentId: entryIntentId('momentum', 'MintA', WINDOW) });
      assert.equal(dump(w.db), before);
    });
  });
});

describe('T1 buy: refusals and errors are recorded', () => {
  it('each refusal stage with its reasons, and nothing else', () => {
    withWorld((w) => {
      const blocked = approveBuyTx(w.deps, entryRequest({ strategy: 'launch' })); // launch is off
      assert.equal(blocked.kind, 'refused');
      const sizing = approveBuyTx(w.deps, entryRequest({ mint: 'MintB', market: { ...MARKET, poolMinTrade: lamports(60_000_001n) } }));
      const plan = approveBuyTx(w.deps, entryRequest({ mint: 'MintC' }, { slippageBps: 301 as never }));
      const got = [blocked, sizing, plan].map((o) => (o.kind === 'refused' ? [o.stage, o.reasons[0]] : o.kind));
      assert.deepEqual(got, [
        ['blocked', 'strategy-off'],
        ['sizing', 'sizing:below-minimum'],
        ['plan', 'plan:slippage-above-cap'],
      ]);
      assert.deepEqual(['intents', 'risk_decisions', 'positions', 'entry_counts', 'approvals'].map((t) => count(w.db, t)), [3n, 3n, 0n, 0n, 0n]);
      for (const o of [blocked, sizing, plan]) {
        const d = decisionOf(w.db, (o as { intentId: string }).intentId);
        assert.equal(d?.['approved'], 0n);
        assert.equal(d?.['slot'], SLOT);
      }
    });
  });

  it('an entry a breaker blocks is recorded as a refusal with its code, never an error (found by step 8d)', () => {
    withWorld((w) => {
      const deps = { ...w.deps, breakers: { breakers: () => [{ name: 'DATA_STALE' as const, scope: { kind: 'all' as const }, until: null }] } };
      const o = approveBuyTx(deps, entryRequest());
      assert.ok(o.kind === 'refused', JSON.stringify(o.kind));
      assert.deepEqual([o.stage, [...o.reasons]], ['blocked', ['breaker:data_stale']]);
      const d = decisionOf(w.db, o.intentId);
      assert.deepEqual([d?.['approved'], d?.['stage']], [0n, 'blocked']);
      assert.deepEqual(w.latch.blocked(), []);
    });
  });

  it('while entries are latched nothing is written and the database is not touched', () => {
    withWorld((w) => {
      w.latch.set('storage');
      const untouchable = new Proxy({}, { get: () => assert.fail('the database was touched') }) as unknown as Db;
      const o = approveBuyTx({ ...w.deps, db: untouchable }, entryRequest());
      assert.equal(o.kind, 'not-run');
      assert.deepEqual(o.kind === 'not-run' ? [...o.latched] : null, ['storage']);
    });
  });

  it('the KILL file: KILL stored (sentinel) and seen first, then this entry recorded as blocked: kill (C25)', () => {
    withWorld((w) => {
      w.sentinel.on = true;
      const o = approveBuyTx(w.deps, entryRequest());
      assert.equal(o.kind, 'refused');
      assert.ok(o.kind === 'refused' && o.reasons.includes('kill'));
      assert.equal(readFlags(w.db).kill?.source, 'sentinel');
      assert.equal(w.latch.killSeen(), true);
      assert.equal(count(w.db, 'positions'), 0n);
    });
  });

  it('a KILL another process stored refuses the entry, and the latch marks it after COMMIT', () => {
    withWorld((w) => {
      w.db.transaction((tx) => setKill(tx, T - 5, 'cli'));
      const o = approveBuyTx(w.deps, entryRequest());
      assert.ok(o.kind === 'refused' && o.reasons.includes('kill'));
      assert.equal(w.latch.killSeen(), true);
    });
  });

  it('a live request, an unknown rent and a p95 exit cost below the base fee are recorded errors (C46, C50)', () => {
    withWorld((w) => {
      const live = approveBuyTx(w.deps, entryRequest({ mode: 'live' as 'paper' }));
      assert.deepEqual({ ...live }, { kind: 'error', code: 'error:live-not-built', scope: 'intent', recorded: true });
      w.rent.value = null;
      const rent = approveBuyTx(w.deps, entryRequest({ mint: 'MintB' }));
      assert.deepEqual({ ...rent }, { kind: 'error', code: 'error:rent-unknown', scope: 'intent', recorded: true });
      w.rent.value = RENT;
      const p95 = approveBuyTx(w.deps, entryRequest({ mint: 'MintC', market: { ...MARKET, newPositionP95ExitCost: lamports(4_999n) } }));
      assert.deepEqual({ ...p95 }, { kind: 'error', code: 'error:p95-below-base-fee', scope: 'intent', recorded: true });
      approved(approveBuyTx(w.deps, entryRequest({ mint: 'MintD', market: { ...MARKET, newPositionP95ExitCost: lamports(5_000n) } })));
      const rows = w.db.all("SELECT i.mode, i.reasons_json, i.inputs_json, d.stage, d.reasons_json AS d_reasons, d.slot FROM intents AS i JOIN risk_decisions AS d ON d.intent_id = i.id WHERE d.stage = 'error' ORDER BY i.created_at, i.id");
      assert.deepEqual(
        rows.map((r) => [r['mode'], r['reasons_json'], r['inputs_json'], r['d_reasons'], r['slot']]).sort(),
        [
          ['live', '{"reasons":["error:live-not-built"]}', '{}', '{"reasons":["error:live-not-built"]}', 0n],
          ['paper', '{"reasons":["error:p95-below-base-fee"]}', '{}', '{"reasons":["error:p95-below-base-fee"]}', 0n],
          ['paper', '{"reasons":["error:rent-unknown"]}', '{}', '{"reasons":["error:rent-unknown"]}', 0n],
        ],
      );
    });
  });

  it('an unknown slot is recorded with slot 0; a slot that was read is recorded as read (C47)', () => {
    withWorld((w) => {
      w.slot.value = null;
      const o = approveBuyTx(w.deps, entryRequest());
      assert.deepEqual({ ...o }, { kind: 'error', code: 'error:slot-unknown', scope: 'intent', recorded: true });
      assert.equal(decisionOf(w.db, entryIntentId('momentum', 'MintA', WINDOW))?.['slot'], 0n);
      w.slot.value = SLOT;
      // an error after the slot was read keeps it: a plan that is not an object makes risk throw
      const bad = approveBuyTx(w.deps, entryRequest({ mint: 'MintB', plan: null as never }));
      assert.equal(bad.kind, 'error');
      assert.equal(decisionOf(w.db, entryIntentId('momentum', 'MintB', WINDOW))?.['slot'], SLOT);
    });
  });

  it('a malformed request is an error that cannot be recorded: nothing written', () => {
    withWorld((w) => {
      const before = dump(w.db);
      for (const req of [null, { ...entryRequest(), strategy: 'copy' }, { ...entryRequest(), mode: 'demo' }, { ...entryRequest(), market: null }]) {
        const o = approveBuyTx(w.deps, req as never);
        assert.deepEqual({ ...o }, { kind: 'error', code: 'error:bad-request', scope: 'intent', recorded: false });
      }
      assert.equal(dump(w.db), before);
    });
  });

  it('a secret-looking input is refused by the filter and the entry recorded without its inputs', () => {
    withWorld((w) => {
      const secret = hexOf(testKeyBytes(1)); // the approval key, registered as an own secret
      const o = approveBuyTx(w.deps, entryRequest({ inputs: { venue: secret } }));
      assert.deepEqual({ ...o }, { kind: 'error', code: 'error:storage-bad-param', scope: 'intent', recorded: true });
      assert.ok(!dump(w.db).includes(secret));
      assert.ok(w.alerts.seen.some((a) => a.code === 'error:storage-bad-param' && a.severity === 'warn'));
    });
  });

  it("the day's count that moved inside the transaction latches entries as a bug, and nothing of the entry stays", () => {
    withWorld((w) => {
      // a Tx that counts the day's entry twice: the count moved under the transaction's feet
      const doubled = {
        transaction: (fn: (tx: Tx) => unknown) =>
          w.db.transaction((tx) => {
            const twice: Tx = {
              get: (sql, ...p) => tx.get(sql, ...p),
              all: (sql, ...p) => tx.all(sql, ...p),
              run: (sql, ...p) => {
                const n = tx.run(sql, ...p);
                if (sql.startsWith('INSERT INTO entry_counts')) {
                  tx.run(sql, ...p);
                }
                return n;
              },
              script: (sql) => tx.script(sql),
            };
            return fn(twice) as never;
          }),
      } as unknown as Db;
      const o = approveBuyTx({ ...w.deps, db: doubled }, entryRequest());
      assert.deepEqual({ ...o }, { kind: 'error', code: 'error:entry-count-mismatch', scope: 'latch', recorded: true });
      assert.deepEqual(w.latch.blocked(), ['bug']);
      assert.deepEqual(['positions', 'entry_counts', 'approvals'].map((t) => count(w.db, t)), [0n, 0n, 0n]);
    });
  });

  it('a COMMIT whose outcome is unknown never returns a token: fatal, onFatal once (review T, security on s.16.5)', () => {
    withWorld((w) => {
      const unknownCommit = {
        transaction: (fn: (tx: Tx) => unknown) => {
          w.db.transaction((tx) => fn(tx) as never);
          throw new StorageError('poisoned', 'the COMMIT outcome is unknown');
        },
      } as unknown as Db;
      const deps: EngineDeps = { ...w.deps, db: unknownCommit };
      const o = approveBuyTx(deps, entryRequest());
      assert.deepEqual({ ...o }, { kind: 'error', code: 'error:storage-poisoned', scope: 'fatal', recorded: false });
      assert.ok(!('token' in o));
      assert.deepEqual(w.fatal, ['error:storage-poisoned']);
      assert.ok(w.latch.blocked().includes('storage'));
      assert.ok(w.latch.blocked().includes('refusal-write-failed'), 'the refusal could not be recorded either');
    });
  });

  it("risk's words for impossible position lists are bugs (review T, risk 4): pinned against risk's own throws", () => {
    withWorld((w) => {
      const req = entryRequest();
      const snap = w.db.transaction((tx) => readBuySnapshot(tx, { now: T, slot: SLOT, mode: 'paper', marks: new Map(), breakers: [], wsolHelperRent: RENT, killSeen: false }));
      const pos = (id: string, mint: string): ActivePosition => ({ id, mint, strategy: 'momentum', p95ExitCost: lamports(125_000n), status: 'open', value: lamports(1n) });
      const many = Array.from({ length: 1_001 }, (_v, i) => pos(`ps_${i}`, `Mint${i}`));
      const odd = (patch: Record<string, unknown>): ActivePosition => ({ ...pos('ps_a', 'MintX'), ...patch }) as unknown as ActivePosition;
      const lists: readonly (readonly ActivePosition[])[] = [
        many,
        [odd({ strategy: 'copy' })],
        [odd({ status: 'closed' })],
        [pos('ps_a', 'MintX'), pos('ps_a', 'MintY')],
        [pos('ps_a', 'MintX'), pos('ps_b', 'MintX')],
        [odd({ status: 'opening' })], // an opening position with a value instead of its maxSpend
      ];
      for (const positions of lists) {
        const input = { intent: { strategy: req.strategy, mode: 'paper' as const, mint: req.mint, creator: req.creator, sizeHint: req.sizeHint, positionId: req.positionId, intentId: req.plan.intentId }, plan: req.plan, world: { ...snap.world, positions }, market: { ...MARKET, wallet: 'OurWallet', ownTokenAccount: 'AtaOfMintA', wsolMint: 'So11111111111111111111111111111111111111112' }, caps: snap.caps };
        assert.throws(
          () => approveBuy(input, w.authority.issuer),
          (e: unknown) => classify(e).bug && classify(e).code === 'error:risk',
          `positions ${positions.length}`,
        );
      }
    });
  });
});

describe('T1 exit', () => {
  it('approved: the exit intent uses up the number, the decision and the token; mint and mode come from the position', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      const o = exitApproved(approveExitTx(w.deps, exitRequest(w.deps, 'ps_1')));
      assert.equal(o.exitSeq, 0);
      assert.equal(o.intentId, exitIntentId('ps_1', 0));
      assert.equal(o.token.kind, 'sell');
      assert.equal(readPosition(w.db, 'ps_1').exitSeq, 1);
      const i = one(w.db, 'SELECT kind, mode, mint, exit_seq FROM intents WHERE id = ?', o.intentId);
      assert.deepEqual([i?.['kind'], i?.['mode'], i?.['mint'], i?.['exit_seq']], ['exit', 'paper', 'MintA', 0n]);
      assert.equal(decisionOf(w.db, o.intentId)?.['approved'], 1n);
      assert.equal(w.authority.redeemer.redeem(o.token, o.plan).ok, true);
      assert.deepEqual(peekExitIntent(w.deps, 'ps_1'), { intentId: exitIntentId('ps_1', 1), exitSeq: 1 });
    });
  });

  it('refused: the number is used up too, and the owner is told (review T, risk 4)', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      const o = approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', {}, { slippageBps: 600 as never }));
      assert.deepEqual(o.kind === 'refused' ? [o.exitSeq, [...o.problems]] : o, [0, ['slippage-above-cap']]);
      assert.equal(readPosition(w.db, 'ps_1').exitSeq, 1);
      assert.equal(decisionOf(w.db, exitIntentId('ps_1', 0))?.['reasons_json'], '{"reasons":["plan:slippage-above-cap"]}');
      assert.deepEqual(w.alerts.seen.at(-1), { code: 'exit-refused', severity: 'warn', codes: ['ps_1', 'plan:slippage-above-cap'] });
    });
  });

  it("a plan built for a stale number is refused plan:wrong-intent and uses that number up", () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      const stale = exitRequest(w.deps, 'ps_1');
      approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', {}, { slippageBps: 600 as never })); // uses number 0
      const o = approveExitTx(w.deps, stale);
      assert.ok(o.kind === 'refused' && o.problems.includes('wrong-intent'));
      assert.equal(readPosition(w.db, 'ps_1').exitSeq, 2);
    });
  });

  it('an unused exit token that is still valid blocks a second exit; an expired one does not; a used one counts as its order (C51)', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      const first = exitApproved(approveExitTx(w.deps, exitRequest(w.deps, 'ps_1')));
      const second = approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', {}, { orderId: 'order-9' }));
      assert.ok(second.kind === 'refused' && second.problems.includes('exit-in-flight'));
      // the first token expires at 1,025: past it, a fresh quote passes
      w.slot.value = 1_026n;
      const market = { ...EXIT_MARKET, quote: { ...EXIT_MARKET.quote, slot: 1_026n, feeConfigSlot: 1_020n } };
      const third = exitApproved(approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', { market }, { orderId: 'order-10', quoteSlot: 1_026n, feeConfigSlot: 1_020n })));
      assert.equal(third.exitSeq, 2);
      assert.equal(w.authority.redeemer.redeem(third.token, third.plan).ok, true); // now an order in flight
      const fourth = approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', { market }, { orderId: 'order-11', quoteSlot: 1_026n, feeConfigSlot: 1_020n }));
      assert.ok(fourth.kind === 'refused' && fourth.problems.includes('exit-in-flight'));
      assert.equal(first.exitSeq, 0);
    });
  });

  it('no flag stops an exit: KILL, a halt, the pause, the latch and the KILL file (s.9)', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      w.db.transaction((tx) => {
        setKill(tx, T - 3, 'cli');
        setHalt(tx, 'disk-db', T - 2);
        setPaused(tx, T - 1);
      });
      w.latch.set('storage');
      w.latch.markKill();
      w.sentinel.on = true;
      exitApproved(approveExitTx(w.deps, exitRequest(w.deps, 'ps_1')));
    });
  });

  it("an owner's exit, and an unknown slot, run nothing: no exit number used, even after an hour of retries (review T, risk 5)", () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      const before = dump(w.db);
      const owner = approveExitTx(w.deps, { ...exitRequest(w.deps, 'ps_1'), origin: { kind: 'owner' } as never });
      assert.deepEqual({ ...owner }, { kind: 'not-run', code: 'error:bad-request' });
      w.slot.value = null;
      for (let s = 0; s < 3_600; s += 2) {
        const o = approveExitTx(w.deps, exitRequest(w.deps, 'ps_1'));
        assert.deepEqual({ ...o }, { kind: 'not-run', code: 'error:slot-unknown' });
        w.clock.advance(2_000);
      }
      assert.equal(dump(w.db), before);
      assert.equal(readPosition(w.db, 'ps_1').exitSeq, 0);
      const slotAlerts = w.alerts.seen.filter((a) => a.code === 'error:slot-unknown').length;
      assert.ok(slotAlerts >= 60 && slotAlerts <= 61, `once a minute: ${slotAlerts}`);
      const blocked = w.alerts.seen.filter((a) => a.code === 'exit-blocked').length;
      assert.ok(blocked >= 6 && blocked <= 7, `once in ten minutes: ${blocked}`);
    });
  });

  it('a secret-looking input of the exit planner alerts as a bug and the sale goes ahead without it (review T, security on D1; C31)', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      const secret = hexOf(testKeyBytes(1));
      const o = exitApproved(approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', { inputs: { why: secret } })));
      assert.equal(o.exitSeq, 0);
      assert.ok(w.alerts.seen.some((a) => a.code === 'exit-inputs-refused' && a.severity === 'bug'));
      const i = one(w.db, 'SELECT reasons_json, inputs_json FROM intents WHERE id = ?', o.intentId);
      assert.deepEqual([i?.['reasons_json'], i?.['inputs_json']], ['{"reasons":["inputs-refused"]}', '{}']);
      assert.ok(!dump(w.db).includes(secret));
    });
  });

  it('an error after the position was read is recorded and uses up the number; a missing position runs nothing', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      const o = approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', { plan: null as never }));
      assert.deepEqual({ ...o }, { kind: 'error', code: 'error:risk', scope: 'intent', recorded: true });
      assert.equal(readPosition(w.db, 'ps_1').exitSeq, 1);
      const r = one(w.db, 'SELECT reasons_json, inputs_json FROM intents WHERE id = ?', exitIntentId('ps_1', 0));
      assert.deepEqual([r?.['reasons_json'], r?.['inputs_json']], ['{"reasons":["error:risk"]}', '{}']);
      assert.equal(decisionOf(w.db, exitIntentId('ps_1', 0))?.['slot'], SLOT);
      const before = dump(w.db);
      const missing = approveExitTx(w.deps, { ...exitRequest(w.deps, 'ps_1'), positionId: 'ps_none' });
      assert.deepEqual({ ...missing }, { kind: 'not-run', code: 'error:storage-row-missing' });
      assert.equal(dump(w.db), before);
    });
  });

  it('a malformed exit request runs nothing; a live position is refused (paper only) and uses up its number', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      const good = exitRequest(w.deps, 'ps_1');
      for (const req of [null, { ...good, origin: null }, { ...good, market: null }]) {
        assert.deepEqual({ ...approveExitTx(w.deps, req as never) }, { kind: 'not-run', code: 'error:bad-request' });
      }
      assert.equal(readPosition(w.db, 'ps_1').exitSeq, 0);
      // a live position (a position never changes its mode, so it is opened live and settled by hand)
      w.db.transaction((tx) => insertOpening(tx, { id: 'ps_9', mint: 'MintL', strategy: 'momentum', mode: 'live', openedAt: T - 10_000, maxSpend: lamports(30_000_000n) }, lamports(125_000n)));
      w.db.transaction((tx) => tx.run("UPDATE positions SET status = 'open', max_spend = NULL, token_units = '400000', tokens_bought = '400000' WHERE id = 'ps_9'"));
      const live = approveExitTx(w.deps, exitRequest(w.deps, 'ps_9', {}, { mint: 'MintL', tokenAccount: 'AtaOfMintL', mode: 'live' }));
      assert.deepEqual({ ...live }, { kind: 'error', code: 'error:live-not-built', scope: 'intent', recorded: true });
      assert.equal(readPosition(w.db, 'ps_9').exitSeq, 1);
    });
  });

  it('an alert sink that throws latches entries as a bug and never stops the exit', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      w.db.transaction((tx) => tx.run("UPDATE positions SET exit_seq = 9999 WHERE id = 'ps_1'"));
      const loud: EngineDeps = {
        ...w.deps,
        alerts: {
          alert: () => {
            throw new Error('telegram down');
          },
        },
      };
      exitApproved(approveExitTx(loud, exitRequest(w.deps, 'ps_1')));
      assert.deepEqual(w.latch.blocked(), ['bug']);
    });
  });

  it('a sale whose sell simulation did not pass is refused (RISK_POLICY s.3a)', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      const o = approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', { origin: { kind: 'automatic', sellSimPassed: false } }));
      assert.ok(o.kind === 'refused' && o.problems.includes('sell-sim-not-passed'), JSON.stringify(o.kind));
    });
  });

  it('errors after the position was read count toward exit-blocked too (planted bug, run29)', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      for (let i = 0; i < 5; i += 1) {
        const o = approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', { plan: null as never }));
        assert.equal(o.kind, 'error');
      }
      assert.deepEqual(
        w.alerts.seen.filter((a) => a.code === 'exit-blocked').map((a) => a.codes),
        [['ps_1']],
      );
    });
  });

  it('an exiting position (every token sold) gets its account close approved (planted bug, run30)', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      // what T3 will do once the last token is sold, written by hand: the account close is what is left
      w.db.transaction((tx) => tx.run("UPDATE positions SET status = 'exiting', token_units = '0', tokens_sold = '400000' WHERE id = 'ps_1'"));
      const { intentId: _intent, positionId: _position, ...close } = CLOSE;
      const o = exitApproved(approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', { market: { ...EXIT_MARKET, quotedOut: 0n } }, close)));
      assert.equal(o.token.kind, 'close-account');
    });
  });

  it('an exit of a position that cannot be sold (opening or closed) runs nothing and latches nothing', () => {
    withWorld((w) => {
      assert.equal(approveBuyTx(w.deps, entryRequest()).kind, 'approved');
      const before = dump(w.db);
      const opening = approveExitTx(w.deps, exitRequest(w.deps, 'ps_new1'));
      assert.deepEqual({ ...opening }, { kind: 'not-run', code: 'error:position-not-sellable' });
      assert.equal(dump(w.db), before);
      w.slot.value = 1_026n;
      assert.equal(abandonOpeningTx(w.store, 'ps_new1').kind, 'abandoned');
      const closed = approveExitTx(w.deps, exitRequest(w.deps, 'ps_new1'));
      assert.deepEqual({ ...closed }, { kind: 'not-run', code: 'error:position-not-sellable' });
      assert.deepEqual(w.latch.blocked(), []);
      assert.ok(w.alerts.seen.some((a) => a.code === 'error:position-not-sellable' && a.severity === 'warn'), 'the exit path warns');
    });
  });

  it('an approved exit ends the run of refusals: no exit-blocked after it (review T, risk 4)', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      for (let i = 0; i < 4; i += 1) {
        approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', {}, { slippageBps: 600 as never }));
      }
      exitApproved(approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', {}, { orderId: 'order-7' })));
      w.slot.value = 1_026n; // the token expired unused: the next exit is no longer in flight
      const market = { ...EXIT_MARKET, quote: { ...EXIT_MARKET.quote, slot: 1_026n, feeConfigSlot: 1_020n } };
      const again = approveExitTx(w.deps, exitRequest(w.deps, 'ps_1', { market }, { slippageBps: 600 as never, quoteSlot: 1_026n, feeConfigSlot: 1_020n }));
      assert.equal(again.kind, 'refused');
      assert.equal(w.alerts.seen.filter((a) => a.code === 'exit-blocked').length, 0);
    });
  });

  it('exit number 10,000 warns (C53)', () => {
    withWorld((w) => {
      boughtPosition(w.db, 'ps_1');
      w.db.transaction((tx) => tx.run("UPDATE positions SET exit_seq = 9999 WHERE id = 'ps_1'"));
      exitApproved(approveExitTx(w.deps, exitRequest(w.deps, 'ps_1')));
      assert.equal(EXIT_SEQ_ALERT, 10_000);
      assert.deepEqual(w.alerts.seen.at(-1), { code: 'exit-seq-high', severity: 'warn', codes: ['ps_1'] });
    });
  });
});

// ---------------------------------------------------------------- the exit fee budget, on real fills (C55; step 8f)

const BUDGET_POOL = base58Of(new Uint8Array(32).fill(9));
const BUDGET_MARKET = Object.freeze({ ...EXIT_MARKET, pool: Object.freeze({ ...EXIT_MARKET.pool, id: BUDGET_POOL }) }) as ExitRequest['market'];
const MODEL = paperModel({ pFailBps: 2_000, extraLatencyMs: 2_000, competitionBpsPerLeg: 50 }, 1).model;
/** Athens is UTC+2 in November: T (12:00 UTC) is 14:00 on 2026-11-16 there, and that day ends at 22:00 UTC. */
const MIDNIGHT = Date.UTC(2026, 10, 16, 22);
const DAY = 86_400_000;
/** Exit plans without a tip: their worst fees are exactly what their failed attempts burn. */
const NO_TIP = Object.freeze({ tip: Object.freeze({ path: 'none', lamports: lamports(0n) }) }) as Partial<OrderPlan>;
const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

interface Held {
  readonly id: string;
  readonly mint: string;
}

/**
 * The real orders of one test, as the paper step runs them: own ids, T1, T2 (redeem), markSubmittedTx and T3, at the
 * clock's time. Each sent attempt is charged what the paper executor charges (paper-model attemptFees: 5,000 and
 * ceil(cuPrice x cuLimit / 10^6); the standard plan, 200,000 uL/CU x 300,000 CU, is 65,000 an attempt).
 */
function realOrders(w: TxWorld) {
  let n = 0;
  const next = (prefix: 'or' | 'sd'): string => `${prefix}_${(n += 1).toString(16).padStart(32, '0')}`;
  const redeemed = (out: EntryOutcome | ExitOutcome): OrderPlan => {
    assert.equal(out.kind, 'approved', show(out));
    if (out.kind !== 'approved') {
      throw new Error('unreachable');
    }
    const r = w.authority.redeemer.redeem(out.token, out.plan);
    assert.ok(r.ok, show(r));
    return r.plan;
  };
  const fillOf = (plan: OrderPlan, status: PaperFill['status'], sent: number, out = 0n): PaperFill => {
    const { base, priority } = attemptFees(plan, MODEL);
    const at = w.clock.now();
    const landed = status === 'landed';
    const attempts: PaperAttempt[] = Array.from({ length: sent }, (_, k) => {
      const lands = landed && k === sent - 1;
      return { n: k + 1, at, readSlot: slot(1_008n), outcome: lands ? 'landed' : 'rolled-fail', baseFee: base, priorityFee: priority, quotedOut: lands ? out : 0n, rollBps: lands ? 9_000 : 100, pFailBps: 2_000 };
    });
    return {
      orderId: plan.orderId,
      positionId: plan.positionId,
      kind: plan.kind as PaperFill['kind'],
      status,
      attempts,
      inAmount: landed ? plan.inAmount : 0n,
      outAmount: landed ? out : 0n,
      venueFee: lamports(landed ? 687_500n : 0n),
      networkFee: lamports(BigInt(sent) * (base + priority)),
      tip: lamports(0n),
      rentPaid: lamports(landed && plan.kind === 'buy' ? plan.rentLamports : 0n),
      rentRefunded: lamports(0n),
      fillSlot: landed ? slot(1_008n) : null,
      latencyMs: 3_000,
      seed: next('sd'),
      costMultiplier: 1,
      at,
    };
  };
  const settled = (plan: OrderPlan, fill: PaperFill): bigint => {
    assert.equal(markSubmittedTx(w.store, plan.orderId), 'ok');
    const out = settleTx(w.store, fill);
    assert.equal(out.kind, 'settled', show(out));
    return fill.networkFee;
  };
  const ask = (p: Held, plan: Partial<OrderPlan> = {}, market: ExitRequest['market'] = BUDGET_MARKET, over: Partial<ExitRequest> = {}): ExitOutcome =>
    approveExitTx(w.deps, exitRequest(w.deps, p.id, { market, ...over }, { orderId: next('or'), mint: p.mint, pool: BUDGET_POOL, tokenAccount: `AtaOf${p.mint}`, ...plan }));
  return {
    /** Positions 1 to n, bought for real (990,000,000 tokens each): every buy approved before any settles (no marks needed). */
    buy(count: number): readonly Held[] {
      const market = { ...MARKET, pool: { ...MARKET.pool, id: BUDGET_POOL } };
      const bought = Array.from({ length: count }, (_, k) => {
        const id = `ps_${(0xc1 + k).toString(16).padStart(32, '0')}`;
        const mint = base58Of(new Uint8Array(32).fill(41 + k));
        const plan = redeemed(approveBuyTx(w.deps, entryRequest({ positionId: id, mint, windowStartMs: WINDOW + k, market }, { orderId: next('or'), pool: BUDGET_POOL })));
        return { id, mint, plan };
      });
      for (const { plan } of bought) {
        settled(plan, fillOf(plan, 'landed', 1, 990_000_000n));
      }
      return bought.map(({ id, mint }) => Object.freeze({ id, mint }));
    },
    /** T1 for one sell of 400,000 tokens: automatic unless `over` names the owner's order. */
    ask,
    /** An exit approved and settled as not landed after `sent` attempts; returns the fees it burnt. */
    fail(p: Held, plan: Partial<OrderPlan> = {}, sent = 3, status: 'failed' | 'expired' = 'failed', market: ExitRequest['market'] = BUDGET_MARKET, over: Partial<ExitRequest> = {}): bigint {
      const approvedPlan = redeemed(ask(p, plan, market, over));
      return settled(approvedPlan, fillOf(approvedPlan, status, sent));
    },
    /** A sell that lands on its first attempt (400,000 tokens unless the plan says otherwise). */
    land(p: Held, plan: Partial<OrderPlan> = {}, over: Partial<ExitRequest> = {}): void {
      const approvedPlan = redeemed(ask(p, plan, BUDGET_MARKET, over));
      settled(approvedPlan, fillOf(approvedPlan, 'landed', 1, 1_000_000_000n));
    },
    /** The whole day's budget burnt by exits without a tip: 60,000 + 17 x 195,000 = 3,375,000. */
    spendAll(p: Held): void {
      assert.equal(this.fail(p, { ...NO_TIP, attempts: 1, cuLimit: 275_000 }, 1), 60_000n);
      for (let k = 0; k < 17; k += 1) {
        w.clock.advance(1_000);
        assert.equal(this.fail(p, NO_TIP), 195_000n);
      }
    },
  };
}

const feeBudgetAlerts = (w: TxWorld): readonly (readonly string[] | undefined)[] => w.alerts.seen.filter((a) => a.code === 'exit-fee-budget').map((a) => a.codes);

describe('T1 exit: the fee budget per Athens day and the 2-day stop, from the exit fills (C55, RISK_POLICY s.3a; step 8f)', () => {
  it("the fee budget of automatic exits: 3,375,000 lamports of the day's exits that did not land, never 3,380,000 (C55, review L)", () => {
    withWorld((w) => {
      const o = realOrders(w);
      const [a, b, c] = o.buy(3) as [Held, Held, Held];
      // a and b: 16 standard exits (3 x 65,000), then one of 1 attempt at 5,000 + ceil(200,000 x CU limit / 10^6)
      for (let k = 0; k < 16; k += 1) {
        w.clock.advance(1_000);
        assert.equal(o.fail(a), 195_000n);
        assert.equal(o.fail(b), 195_000n);
      }
      assert.equal(o.fail(a, { attempts: 1, cuLimit: 260_000 }, 1), 57_000n);
      assert.equal(o.fail(b, { attempts: 1, cuLimit: 260_005 }, 1), 57_001n);
      o.spendAll(c);
      assert.equal(readPosition(w.db, c.id).failedFees, 3_375_000n);
      // a: 3,375,000 - 3,177,000 leaves exactly the plan's worst fees, 3 x (65,000 + the 1,000 tip) = 198,000
      exitApproved(o.ask(a));
      const short = o.ask(b);
      assert.ok(short.kind === 'refused' && short.problems.includes('exit-fee-budget'), show(short));
      const before = dump(w.db);
      // review U, risk 1: a spent budget is known before any plan is checked: nothing written, no exit number used
      assert.deepEqual({ ...o.ask(c) }, { kind: 'not-run', code: 'auto-exits-stopped' });
      assert.equal(dump(w.db), before);
      assert.deepEqual(feeBudgetAlerts(w), [[b.id], [c.id]], 'risk 8: a refusal for the fee budget says so');
    });
  });

  it('a spent fee budget, asked again every 2 s for an hour: no exit number used, the fee-budget alert once a minute, exit-blocked once in ten minutes (review U, risk 1)', () => {
    withWorld((w) => {
      const o = realOrders(w);
      const [p] = o.buy(1) as [Held];
      o.spendAll(p);
      const before = dump(w.db);
      const seq = readPosition(w.db, p.id).exitSeq;
      for (let i = 0; i < 1_800; i += 1) {
        assert.deepEqual({ ...o.ask(p) }, { kind: 'not-run', code: 'auto-exits-stopped' });
        w.clock.advance(2_000);
      }
      assert.equal(dump(w.db), before);
      assert.equal(readPosition(w.db, p.id).exitSeq, seq);
      const budget = feeBudgetAlerts(w).length;
      assert.ok(budget >= 60 && budget <= 61, `once a minute: ${budget}`);
      const blocked = w.alerts.seen.filter((a) => a.code === 'exit-blocked').length;
      assert.ok(blocked >= 6 && blocked <= 7, `once in ten minutes: ${blocked}`);
    });
  });

  it("the budget is per Athens day: the day before's exits do not count, so it is whole again at 00:00 in Athens", () => {
    withWorld((w) => {
      const o = realOrders(w);
      const [p] = o.buy(1) as [Held];
      w.clock.set(MIDNIGHT - 3_600_000); // 23:00 in Athens
      o.spendAll(p);
      w.clock.set(MIDNIGHT - 1);
      assert.deepEqual({ ...o.ask(p) }, { kind: 'not-run', code: 'auto-exits-stopped' }, '23:59:59.999 in Athens: spent');
      w.clock.set(MIDNIGHT);
      exitApproved(o.ask(p)); // 00:00 in Athens: a new day, and the first exit that did not land was 1 day before
    });
  });

  it('expired exits count as failed ones; landed exits and the buy do not; other positions never', () => {
    withWorld((w) => {
      const o = realOrders(w);
      const [p, q] = o.buy(2) as [Held, Held];
      for (let k = 0; k < 16; k += 1) {
        w.clock.advance(1_000);
        o.fail(p, {}, 3, k % 2 === 0 ? 'failed' : 'expired');
        o.fail(q);
      }
      o.land(p);
      o.fail(q);
      // p: 3,120,000 of 3,375,000 spent, 255,000 left: a standard plan (198,000) passes; q: 3,315,000, 60,000 left
      exitApproved(o.ask(p));
      const short = o.ask(q);
      assert.ok(short.kind === 'refused' && short.problems.includes('exit-fee-budget'), show(short));
    });
  });

  it('the 2-day stop: when the first exit that did not land after the last landed one is 2 Athens days old, automatic exits stop and nothing is written; a landed exit starts the count again', () => {
    withWorld((w) => {
      const o = realOrders(w);
      const [a, b] = o.buy(2) as [Held, Held];
      w.clock.set(MIDNIGHT - 2_000); // 23:59:58 in Athens on day D
      o.fail(a);
      o.fail(b);
      w.clock.set(MIDNIGHT + DAY / 2); // noon on D+1
      o.land(b);
      o.fail(b); // b's count starts again on D+1
      w.clock.set(MIDNIGHT + DAY - 1); // 23:59:59.999 on D+1: a's first failure was 1 day before
      o.fail(a);
      w.clock.set(MIDNIGHT + DAY); // 00:00 on D+2
      const before = dump(w.db);
      const seq = readPosition(w.db, a.id).exitSeq;
      assert.deepEqual({ ...o.ask(a) }, { kind: 'not-run', code: 'auto-exits-stopped' });
      assert.equal(dump(w.db), before);
      assert.equal(readPosition(w.db, a.id).exitSeq, seq);
      assert.deepEqual(feeBudgetAlerts(w), [[a.id]]);
      exitApproved(o.ask(b));
    });
  });

  it("exitFillsOf: the position's own sell and close fills, oldest first; at the same millisecond a landed one first, so the one that did not land counts as later (fail closed)", () => {
    withWorld((w) => {
      const o = realOrders(w);
      const [p, q, r] = o.buy(3) as [Held, Held, Held];
      w.clock.advance(1_000);
      const t1 = w.clock.now();
      o.fail(p, {}, 2, 'expired');
      w.clock.advance(1_000);
      const t2 = w.clock.now();
      o.fail(q);
      o.fail(p); // settled before the landed one, in the same millisecond
      o.land(p);
      assert.deepEqual(
        exitFillsOf(w.db, p.id).map((f) => ({ ...f })),
        [
          { status: 'expired', networkFee: 130_000n, tip: 0n, at: t1 },
          { status: 'landed', networkFee: 65_000n, tip: 0n, at: t2 },
          { status: 'failed', networkFee: 195_000n, tip: 0n, at: t2 },
        ],
      );
      assert.ok(Object.isFrozen(exitFillsOf(w.db, p.id)) && exitFillsOf(w.db, p.id).every((f) => Object.isFrozen(f)));
      assert.deepEqual(exitFillsOf(w.db, 'ps_none'), []);
      // an account close that did not land is an exit too: r sells every token, then its close fails
      o.land(r, { inAmount: 990_000_000n });
      const { intentId: _i, positionId: _p, orderId: _o, mint: _m, pool: _pool, tokenAccount: _t, ...close } = CLOSE;
      assert.equal(o.fail(r, close, 1, 'failed', Object.freeze({ ...BUDGET_MARKET, quotedOut: 0n })), 5_000n);
      assert.deepEqual(
        exitFillsOf(w.db, r.id).map((f) => f.status),
        ['landed', 'failed'],
      );
    });
  });
});

describe('abandoning an opening position', () => {
  it('only once its buy token expired and only without a buy order, at max(now, opened_at) (C48; review T, security 3)', () => {
    withWorld((w) => {
      const o = approved(approveBuyTx(w.deps, entryRequest()));
      const valid = abandonOpeningTx(w.store, 'ps_new1');
      assert.deepEqual({ ...valid }, { kind: 'error', code: 'error:abandon-token-valid' });
      w.slot.value = 1_025n;
      assert.equal(abandonOpeningTx(w.store, 'ps_new1').kind, 'error', 'still valid at its expiry slot');
      w.slot.value = 1_026n;
      w.clock.set(T - 60_000); // a clock behind the opening: booked at opened_at
      const done = abandonOpeningTx(w.store, 'ps_new1');
      assert.deepEqual({ ...done }, { kind: 'abandoned', at: T });
      assert.equal(readPosition(w.db, 'ps_new1').status, 'closed');
      assert.equal(w.authority.redeemer.redeem(o.token, o.plan).ok, false, 'the token is past its expiry, and its position closed');
      w.slot.value = null;
      assert.deepEqual({ ...abandonOpeningTx(w.store, 'ps_new1') }, { kind: 'error', code: 'error:slot-unknown' });
    });
  });

  it('a position with a buy order, whatever its status, is never abandoned before T3', () => {
    for (const status of ['approved', 'submitted', 'landed', 'failed', 'expired']) {
      withWorld((w) => {
        const o = approved(approveBuyTx(w.deps, entryRequest()));
        assert.equal(w.authority.redeemer.redeem(o.token, o.plan).ok, true);
        // statuses only move forward: approved, then submitted, then landed, failed or expired
        for (const step of status === 'approved' ? [] : status === 'submitted' ? ['submitted'] : ['submitted', status]) {
          w.db.transaction((tx) => tx.run('UPDATE orders SET status = ? WHERE position_id = ?', step, 'ps_new1'));
        }
        w.slot.value = 2_000n;
        assert.deepEqual({ ...abandonOpeningTx(w.store, 'ps_new1') }, { kind: 'error', code: 'error:abandon-needs-settlement' }, status);
        assert.equal(readPosition(w.db, 'ps_new1').status, 'opening');
      });
    }
  });
});

describe('the small writes: the refusal record, KILL and halts', () => {
  it('recordRefusalTx: one code, no inputs, slot 0 only for an unknown slot; a duplicate; its own failure latches', () => {
    withWorld((w) => {
      const req = entryRequest();
      assert.equal(recordRefusalTx(w.deps, { kind: 'entry', req }, 'error:storage-busy', null), 'recorded');
      assert.equal(recordRefusalTx(w.deps, { kind: 'entry', req }, 'error:storage-busy', SLOT), 'duplicate');
      assert.equal(decisionOf(w.db, req.plan.intentId)?.['slot'], 0n);
      boughtPosition(w.db, 'ps_1');
      assert.equal(recordRefusalTx(w.deps, { kind: 'exit', req: exitRequest(w.deps, 'ps_1') }, 'error:risk', SLOT), 'recorded');
      assert.equal(decisionOf(w.db, exitIntentId('ps_1', 0))?.['slot'], SLOT);
      assert.equal(readPosition(w.db, 'ps_1').exitSeq, 1);
      assert.deepEqual(w.latch.blocked(), []);
      w.db.close();
      assert.equal(recordRefusalTx(w.deps, { kind: 'entry', req: entryRequest({ mint: 'MintB' }) }, 'error:risk', null), 'failed');
      assert.deepEqual(w.latch.blocked(), ['refusal-write-failed', 'storage']);
      assert.ok(w.alerts.seen.some((a) => a.code === 'refusal-write-failed'));
    });
  });

  it('persistKillTx: set, then already; KILL is seen either way; a failure latches and alerts', () => {
    withWorld((w) => {
      assert.equal(persistKillTx(w.store, 'sentinel'), 'set');
      assert.equal(persistKillTx(w.store, 'cli'), 'already');
      assert.equal(readFlags(w.db).kill?.source, 'sentinel');
      assert.equal(w.latch.killSeen(), true);
      w.db.close();
      const other = txWorld();
      other.db.close();
      assert.equal(persistKillTx(other.store, 'cli'), 'failed');
      assert.ok(other.latch.blocked().includes('kill-write-failed'));
      assert.equal(other.latch.killSeen(), true);
      assert.ok(other.alerts.seen.some((a) => a.code === 'kill-write-failed' && a.severity === 'fatal'));
    });
  });

  it('after a KILL or a halt the anchor moves to the newest audit row; already set writes nothing; a failed anchor only alerts (C36)', () => {
    withWorld((w) => {
      assert.equal(persistKillTx(w.store, 'sentinel'), 'set');
      const chain = verifyAuditChain(w.db);
      assert.deepEqual(w.anchors.written, [{ id: chain.newestId, hash: chain.newestHash, at: chain.newestAt }]);
      assert.equal(persistKillTx(w.store, 'sentinel'), 'already');
      assert.equal(w.anchors.written.length, 1);
      w.clock.advance(5);
      assert.equal(persistHaltTx(w.store, 'disk-db'), 'set');
      assert.equal(w.anchors.written.at(-1)?.id, verifyAuditChain(w.db).newestId);
      assert.equal(w.anchors.written.at(-1)?.at, T + 5);
      w.anchors.failing = true;
      assert.equal(persistHaltTx(w.store, 'peak-halt:paper'), 'set', 'the halt stands');
      assert.ok(w.alerts.seen.some((a) => a.code === 'anchor-write-failed' && a.severity === 'warn'));
      assert.deepEqual(w.latch.blocked(), [], 'a missed anchor latches nothing: an anchor behind still passes the boot');
    });
  });

  it('persistHaltTx: set, then already; a failure latches and alerts without asking for the halt again', () => {
    withWorld((w) => {
      assert.equal(persistHaltTx(w.store, 'disk-db'), 'set');
      assert.equal(persistHaltTx(w.store, 'disk-db'), 'already');
      assert.deepEqual(readHalts(w.db).map((h) => h.reason), ['disk-db']);
      w.db.close();
      assert.equal(persistHaltTx(w.store, 'disk-db'), 'failed');
      assert.ok(w.latch.blocked().includes('halt-write-failed'));
      assert.deepEqual(
        w.alerts.seen.filter((a) => a.code === 'halt-write-failed').map((a) => a.codes),
        [['error:storage-closed']],
      );
    });
  });

  it('a full disk while the disk-db halt is written asks for it once, never again and again', () => {
    withWorld((w) => {
      let attempts = 0;
      const full = {
        transaction: () => {
          attempts += 1;
          throw new StorageError('full', 'database or disk is full');
        },
      } as unknown as Db;
      const store = { ...w.store, db: full };
      // a sink wired as the engine wires it: a disk fault asks for the halt
      const deps = { ...store, faults: { report: (_site: string, f: { disk: boolean }) => (f.disk ? persistHaltTx(store, 'disk-db') : undefined) } } as unknown as typeof w.store;
      assert.equal(persistHaltTx(deps, 'disk-db'), 'failed');
      assert.equal(attempts, 1);
      assert.ok(w.latch.blocked().includes('halt-write-failed'));
    });
  });

  it('a full disk at T1 asks for the disk-db halt through the fault sink (C66)', () => {
    withWorld((w) => {
      const full = {
        transaction: (fn: (tx: Tx) => unknown) =>
          w.db.transaction((tx) => {
            fn(tx);
            throw new StorageError('full', 'database or disk is full');
          }),
      } as unknown as Db;
      const o = approveBuyTx({ ...w.deps, db: full }, entryRequest());
      assert.equal(o.kind, 'error');
      assert.deepEqual(readHalts(w.db).map((h) => h.reason), ['disk-db']);
      assert.ok(w.latch.blocked().includes('storage'));
    });
  });
});

// ---------------------------------------------------------------- the owner's orders and the pool (PHASE3_DESIGN s.24.20; step 3k-3)
// Written before the code. Readings:
// - R564: a request that was a kill or an unpause was never an order (P203), so an exit naming one is `owner-order-missing`.
// - R565: a live position stays "as today" (step 1 is "its status and mode"): live-not-built is recorded and uses the number,
//   before the order and the pool are asked.
// - R566: "quiet" is no alert at all for one owner-order-over, although every other quiet fault at t1-exit warns. What the exit
//   watch does with a row of them is not fixed here.
// - R567: a finished sell of ANOTHER position was never an order for this one: missing (requestOver asks for the position too).
// - R568: the pool's three fields are read once, before they are checked: risk gets what was checked.

const AUTOMATIC = Object.freeze({ kind: 'automatic' as const, sellSimPassed: true });
const ownerOrder = (requestId: number): ExitRequest['origin'] => ({ kind: 'owner', requestId });

/** A world with the paired owner; `rows` writes the owner's requests by plain SQL (requests-world.ts). */
function withOwner(fn: (w: TxWorld, rows: SqlWorld) => void): void {
  withWorld((w) => {
    const rows = overDb(w.db);
    pair(rows);
    fn(w, rows);
  });
}
/** Position n, bought 10 s before T unless told otherwise, in PoolA. */
function held(w: TxWorld, n: number, openedAt = T - 10_000): string {
  const id = positionOf(n);
  landBuy(w.db, { id, mint: `Mint${n}`, pool: 'PoolA', openedAt });
  return id;
}
const sellOf = (w: TxWorld, id: string, origin: ExitRequest['origin'], over: Partial<ExitRequest> = {}, plan: Partial<OrderPlan> = {}): ExitOutcome => {
  const { mint } = readPosition(w.db, id);
  return approveExitTx(w.deps, exitRequest(w.deps, id, { origin, ...over }, { mint, tokenAccount: `AtaOf${mint}`, ...plan }));
};
/** T1 answers this not-run, writes not one row and uses no exit number; the alerts it raised. */
function runsNothing(w: TxWorld, id: string, code: string | readonly string[], ask: () => ExitOutcome, why = ''): readonly (readonly [string, string, unknown])[] {
  const [before, seq, seen] = [dump(w.db), readPosition(w.db, id).exitSeq, w.alerts.seen.length];
  const o = ask();
  assert.equal(o.kind, 'not-run', `${why}: ${show(o)}`);
  const said = o.kind === 'not-run' ? o.code : '';
  assert.deepEqual({ ...o }, { kind: 'not-run', code: said }, why);
  assert.ok((typeof code === 'string' ? [code] : code).includes(said), `${why}: ${said}`);
  assert.equal(dump(w.db), before, `${why}: a row was written`);
  assert.equal(readPosition(w.db, id).exitSeq, seq, why);
  return w.alerts.seen.slice(seen).map((a) => [a.code, a.severity, a.codes] as const);
}
const bugAt = (code: string): unknown => [[code, 'bug', ['t1-exit']]];

describe("T1 exit: an owner's order (step 3k-3)", () => {
  it('approved for a confirmed, unfinished /sell of the position and for a /panic that covers it: one exit number, the token, no alert', () => {
    withOwner((w, rows) => {
      const [a, b] = [held(w, 1), held(w, 2)];
      confirmed(rows, 1, 'sell');
      confirmed(rows, 2, 'panic', { created_at: T - 9_000 });
      for (const [id, request] of [[a, 1], [b, 2]] as const) {
        const o = exitApproved(sellOf(w, id, ownerOrder(request)));
        assert.deepEqual([o.exitSeq, o.token.kind, o.plan.positionId, readPosition(w.db, id).exitSeq], [0, 'sell', id, 1]);
        assert.equal(decisionOf(w.db, o.intentId)?.['approved'], 1n);
      }
      assert.deepEqual([w.alerts.seen, w.latch.blocked()], [[], []]);
    });
  });

  const never: readonly (readonly [string, (rows: SqlWorld) => void])[] = [
    ['no such request', () => undefined],
    ['a question', (rows) => void insert(rows, question(1, 'sell'))],
    ['a question that ended unconfirmed', (rows) => void (insert(rows, question(1, 'sell')), update(rows, 1, { finished_at: T, outcome: 'expired' }))],
    ['a /sell confirmed for another position', (rows) => confirmed(rows, 1, 'sell', { position_id: positionOf(2) })],
    ["a kill's row (R564)", (rows) => confirmed(rows, 1, 'kill')],
    ["an unpause's row (R564)", (rows) => confirmed(rows, 1, 'unpause')],
  ];
  for (const [what, write] of never) {
    it(`${what}: owner-order-missing, a bug alert, no latch, nothing written (P: the proof not asked; the request found but not read)`, () => {
      withOwner((w, rows) => {
        const id = held(w, 1);
        held(w, 2);
        write(rows);
        assert.deepEqual(runsNothing(w, id, 'error:owner-order-missing', () => sellOf(w, id, ownerOrder(1))), bugAt('error:owner-order-missing'));
        assert.deepEqual(w.latch.blocked(), []);
        exitApproved(sellOf(w, id, AUTOMATIC)); // the position is still sold by the bot's own exits
      });
    });
  }

  it('a /panic covers the position opened in the very millisecond it was confirmed, not one opened a millisecond after (P: the time of the row not asked)', () => {
    withOwner((w, rows) => {
      confirmed(rows, 1, 'panic', { created_at: T - 20_000 }); // covers_to: T - 19,000
      const [inside, after] = [held(w, 1, T - 19_000), held(w, 2, T - 18_999)];
      exitApproved(sellOf(w, inside, ownerOrder(1)));
      assert.deepEqual(runsNothing(w, after, 'error:owner-order-missing', () => sellOf(w, after, ownerOrder(1))), bugAt('error:owner-order-missing'));
    });
  });

  it('an order finished as done, superseded or gave-up: owner-order-over, no alert, no latch, nothing written (P203, P: over told as a bug)', () => {
    for (const kind of ['sell', 'panic'] as const) {
      for (const end of ['done', 'superseded', 'gave-up'] as const) {
        withOwner((w, rows) => {
          const id = held(w, 1);
          confirmed(rows, 1, kind);
          w.db.transaction((tx) => finishRequest(tx, T + 2_000, 1, end));
          assert.deepEqual(runsNothing(w, id, 'error:owner-order-over', () => sellOf(w, id, ownerOrder(1)), `${kind} ${end}`), []);
          assert.deepEqual(w.latch.blocked(), []);
        });
      }
    }
  });

  it('an order that ended is no failed exit: however often it is asked for, no exit-blocked, no bug storm, no fault (P: told to the exit watch or the fault sink)', () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'panic');
      w.db.transaction((tx) => finishRequest(tx, T + 2_000, 1, 'superseded'));
      for (let n = 0; n < 12; n += 1) {
        assert.deepEqual({ ...sellOf(w, id, ownerOrder(1)) }, { kind: 'not-run', code: 'error:owner-order-over' });
      }
      assert.deepEqual([w.alerts.codes(), w.latch.blocked()], [[], []]);
      assert.equal(readPosition(w.db, id).exitSeq, 0);
    });
  });

  it('a finished /sell of another position was never an order for this one: missing, a bug (R567)', () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      held(w, 2);
      confirmed(rows, 1, 'sell', { position_id: positionOf(2) });
      w.db.transaction((tx) => finishRequest(tx, T + 2_000, 1, 'done'));
      runsNothing(w, id, 'error:owner-order-missing', () => sellOf(w, id, ownerOrder(1)));
    });
  });

  it('a request number that is no whole number from 1, and any other origin: bad-request, nothing written (P: the number passed on as it comes)', () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'sell');
      const wrong: readonly unknown[] = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '1', '', null, undefined, true, 1n, [1], {}].map((requestId) => ({ kind: 'owner', requestId }));
      for (const origin of [...wrong, { kind: 'owner' }, { requestId: 1 }, { kind: 'OWNER', requestId: 1 }, { kind: 'panic', requestId: 1 }, { kind: null }, 'owner', {}]) {
        assert.deepEqual(runsNothing(w, id, 'error:bad-request', () => sellOf(w, id, origin as ExitRequest['origin']), show(origin)), bugAt('error:bad-request'));
        w.clock.advance(601_000); // five of them in ten minutes latch entries (faults.test.ts)
      }
      w.slot.value = SLOT;
      exitApproved(sellOf(w, id, ownerOrder(1)));
    });
  });

  it('asked in this order: the position first, then the order, then the pool, then the budget', () => {
    withOwner((w, rows) => {
      const foreign = { market: { ...EXIT_MARKET, pool: { ...EXIT_MARKET.pool, id: 'PoolX' } } };
      // an opening position has no order and no landed buy: it is still "not sellable", which is no bug
      assert.equal(approveBuyTx(w.deps, entryRequest({ positionId: positionOf(3), mint: 'Mint3' })).kind, 'approved');
      const opening = runsNothing(w, positionOf(3), 'error:position-not-sellable', () => sellOf(w, positionOf(3), ownerOrder(9), foreign));
      assert.ok(opening.length > 0 && opening.every(([, severity]) => severity === 'warn'), show(opening));
      const id = held(w, 1);
      runsNothing(w, id, 'error:owner-order-missing', () => sellOf(w, id, ownerOrder(9), foreign, { pool: 'PoolX' }));
      confirmed(rows, 1, 'sell');
      runsNothing(w, id, 'error:wrong-pool', () => sellOf(w, id, ownerOrder(1), foreign, { pool: 'PoolX' }));
      w.slot.value = null;
      runsNothing(w, id, 'error:slot-unknown', () => sellOf(w, id, ownerOrder(9), foreign));
    });
  });

  it('a live position is refused as before the order and the pool are asked: recorded, its number used (R565)', () => {
    withOwner((w) => {
      const id = positionOf(4);
      w.db.transaction((tx) => insertOpening(tx, { id, mint: 'MintL', strategy: 'momentum', mode: 'live', openedAt: T - 10_000, maxSpend: lamports(30_000_000n) }, lamports(125_000n)));
      w.db.transaction((tx) => tx.run("UPDATE positions SET status = 'open', max_spend = NULL, token_units = '400000', tokens_bought = '400000' WHERE id = ?", id));
      assert.deepEqual({ ...sellOf(w, id, ownerOrder(9), {}, { mode: 'live' }) }, { kind: 'error', code: 'error:live-not-built', scope: 'intent', recorded: true });
      assert.equal(readPosition(w.db, id).exitSeq, 1);
    });
  });

  it("needs no sell simulation, where the bot's own sale does; the origin's fields of the other kind change nothing (P: the owner's order asked for one)", () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'sell');
      const o = sellOf(w, id, { kind: 'automatic', sellSimPassed: false, requestId: 1 } as unknown as ExitRequest['origin']);
      assert.ok(o.kind === 'refused' && o.problems.includes('sell-sim-not-passed'), show(o));
      exitApproved(sellOf(w, id, { kind: 'owner', requestId: 1, sellSimPassed: false } as unknown as ExitRequest['origin'], {}, { orderId: 'order-3' }));
    });
  });

  it('keeps to every other rule of an exit: too much slippage and a second sale while one is out are refused, and use the number (P: the owner waves risk through)', () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'sell');
      const wide = sellOf(w, id, ownerOrder(1), {}, { slippageBps: 600 as never });
      assert.equal(wide.kind, 'refused', show(wide));
      exitApproved(sellOf(w, id, ownerOrder(1), {}, { orderId: 'order-3' }));
      const second = sellOf(w, id, ownerOrder(1), {}, { orderId: 'order-4' });
      assert.ok(second.kind === 'refused' && second.problems.includes('exit-in-flight'), show(second));
      assert.equal(readPosition(w.db, id).exitSeq, 3);
    });
  });

  it('a sale retried without its inputs is still the owner\'s, asked again: approved with the budget spent; an order that ended in between is over (P: the retry automatic; the retry not asked)', () => {
    const secret = { reasons: ['take-profit'], inputs: { note: 'a'.repeat(64) } };
    withOwner((w, rows) => {
      const o = realOrders(w);
      const [p] = o.buy(1) as [Held];
      o.spendAll(p);
      confirmed(rows, 1, 'sell', { position_id: p.id });
      const good = exitApproved(o.ask(p, {}, BUDGET_MARKET, { ...secret, origin: ownerOrder(1) }));
      assert.equal(one(w.db, 'SELECT reasons_json FROM intents WHERE id = ?', good.intentId)?.['reasons_json'], '{"reasons":["inputs-refused"]}');
      assert.ok(w.alerts.seen.some((a) => a.code === 'exit-inputs-refused'));
    });
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'sell');
      const ending: EngineDeps = {
        ...w.deps,
        alerts: {
          alert: (a) => {
            if (a.code === 'exit-inputs-refused') {
              w.db.transaction((tx) => finishRequest(tx, T + 2_000, 1, 'superseded')); // between the two tries
            }
          },
        },
      };
      const o = approveExitTx(ending, exitRequest(w.deps, id, { ...secret, origin: ownerOrder(1) }, { mint: 'Mint1', tokenAccount: 'AtaOfMint1' }));
      assert.deepEqual({ ...o }, { kind: 'not-run', code: 'error:owner-order-over' });
      assert.deepEqual([readPosition(w.db, id).exitSeq, one(w.db, "SELECT count(*) AS n FROM intents WHERE kind = 'exit'")?.['n']], [0, 0n]);
    });
  });

  it("a fault after the checks is recorded for an owner's exit as for any other: the number used, the code its reason (P: its own copy of the request refused)", () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'sell');
      const o = sellOf(w, id, ownerOrder(1), { plan: null as never });
      assert.ok(o.kind === 'error' && o.recorded, show(o));
      assert.equal(readPosition(w.db, id).exitSeq, 1);
      assert.equal(one(w.db, 'SELECT reasons_json FROM intents WHERE id = ?', exitIntentId(id, 0))?.['reasons_json'], `{"reasons":["${o.code}"]}`);
    });
  });
});

describe("T1 exit: the owner's orders and the fee budget (step 3k-3)", () => {
  it("the day's budget spent, and the 2-day stop: the bot's own exits run nothing as before, the owner's /sell is approved (P: the early stop for both)", () => {
    withOwner((w, rows) => {
      const o = realOrders(w);
      const [p, q] = o.buy(2) as [Held, Held];
      confirmed(rows, 1, 'sell', { position_id: p.id });
      confirmed(rows, 2, 'sell', { position_id: q.id });
      o.spendAll(p);
      const auto = (h: Held, why: string): unknown => runsNothing(w, h.id, 'auto-exits-stopped', () => o.ask(h), why);
      auto(p, 'spent');
      const elsewhere = { ...BUDGET_MARKET, pool: { ...BUDGET_MARKET.pool, id: 'PoolX' } };
      runsNothing(w, p.id, 'error:wrong-pool', () => o.ask(p, { pool: 'PoolX' }, elsewhere), 'the pool is asked before the budget');
      exitApproved(o.ask(p, {}, BUDGET_MARKET, { origin: ownerOrder(1) }));
      w.clock.set(MIDNIGHT - 2_000); // 23:59:58 in Athens
      o.fail(q);
      w.clock.set(MIDNIGHT + DAY); // two Athens days later, the budget of that day whole
      auto(q, 'the 2-day stop');
      const sold = exitApproved(o.ask(q, {}, BUDGET_MARKET, { origin: ownerOrder(2) }));
      assert.equal(sold.token.kind, 'sell');
    });
  });

  it("what a failed owner's sale paid is missing from the budget of the next automatic one: 255,000 left would do, 60,000 do not; a landed one costs it nothing and ends the 2-day count (P: the owner's fees not counted)", () => {
    withOwner((w, rows) => {
      const o = realOrders(w);
      const [p, q] = o.buy(2) as [Held, Held];
      confirmed(rows, 1, 'sell', { position_id: p.id });
      confirmed(rows, 2, 'sell', { position_id: q.id });
      for (let k = 0; k < 16; k += 1) {
        w.clock.advance(1_000);
        o.fail(p);
        o.fail(q);
      }
      // 16 x 195,000 = 3,120,000 of 3,375,000 burnt: a standard plan's worst fees, 198,000, fit in what is left
      assert.equal(o.fail(p, {}, 3, 'failed', BUDGET_MARKET, { origin: ownerOrder(1) }), 195_000n);
      const short = o.ask(p);
      assert.ok(short.kind === 'refused' && short.problems.includes('exit-fee-budget'), show(short));
      o.land(q, {}, { origin: ownerOrder(2) });
      const fits = exitApproved(o.ask(q));
      assert.equal(fits.token.kind, 'sell');
    });
    withOwner((w, rows) => {
      const o = realOrders(w);
      const [p] = o.buy(1) as [Held];
      confirmed(rows, 1, 'sell', { position_id: p.id });
      o.fail(p);
      w.clock.set(MIDNIGHT + DAY);
      runsNothing(w, p.id, 'auto-exits-stopped', () => o.ask(p));
      o.land(p, {}, { origin: ownerOrder(1) });
      exitApproved(o.ask(p));
    });
  });
});

describe('T1 exit: only in the pool of the last landed order, or the canonical one after a curve (step 3k-3)', () => {
  const [COIN, OTHER_COIN, CURVE_POOL, POOL_1, POOL_2] = [7, 13, 9, 21, 22].map((n) => base58Of(new Uint8Array(32).fill(n))) as [string, string, string, string, string];
  /** The canonical PumpSwap pool of a mint, by the reference of the PDA tests. */
  const canonical = (mint: string): string => {
    const maker = refFindPda([utf8('pool-authority'), keyBytesOf(mint)], PROGRAM.pump).address;
    return refFindPda([utf8('pool'), Uint8Array.of(0, 0), keyBytesOf(maker), keyBytesOf(mint), keyBytesOf(EXIT_MARKET.pool.quoteMint)], PROGRAM.pumpswap).address;
  };
  const HOME = canonical(COIN);
  const ID = `ps_${'a1'.repeat(16)}`;
  type Pool = ExitRequest['market']['pool'];
  const pool = (id: string, venue: Pool['venue'] = 'pumpswap', quoteMint = EXIT_MARKET.pool.quoteMint): Pool => ({ id, venue, quoteMint });
  /** T1 asked for a sell in `p`; the plan names the same pool, so nothing but the record can refuse it. */
  const sellIn = (w: TxWorld, p: Pool, origin: ExitRequest['origin'] = AUTOMATIC, inAmount = 400_000n): ExitOutcome => sellOf(w, ID, origin, { market: { ...EXIT_MARKET, pool: p } }, { pool: p.id, venue: p.venue, orderId: `or_${'e1'.repeat(16)}`, inAmount });
  const bought = (w: TxWorld, p: Pool): void => landBuy(w.db, { id: ID, mint: COIN, pool: p.id, venue: p.venue, openedAt: T - 60_000 });
  const refused = (w: TxWorld, p: Pool, why: string, origin: ExitRequest['origin'] = AUTOMATIC): void => {
    const alerts = runsNothing(w, ID, 'error:wrong-pool', () => sellIn(w, p, origin), why);
    assert.deepEqual(alerts.filter(([code]) => code !== 'exit-blocked'), bugAt('error:wrong-pool'), why); // five in a row also block
    assert.deepEqual(w.latch.blocked(), [], why);
    w.clock.advance(601_000); // each alone: five in ten minutes latch entries
  };

  it('a PumpSwap position: its own pool; no other pool, venue or quote mint, and never a curve, for the owner neither (P: T1 takes the pool the caller names)', () => {
    withOwner((w, rows) => {
      bought(w, pool(POOL_1));
      confirmed(rows, 1, 'sell', { position_id: ID });
      for (const origin of [AUTOMATIC, ownerOrder(1)]) {
        refused(w, pool(POOL_2), 'another pool of the venue', origin);
        refused(w, pool(POOL_1, 'raydium-cpmm'), 'the right id, another venue', origin);
        refused(w, pool(POOL_1, 'pump-curve'), 'a curve', origin);
        refused(w, pool(POOL_1, 'pumpswap', OTHER_COIN), 'another quote mint', origin);
        refused(w, pool(HOME), 'the canonical pool of its mint: it was not bought there', origin);
      }
      exitApproved(sellIn(w, pool(POOL_1)));
    });
  });

  it('a curve position: its curve and, migrated, the canonical pool of its mint; no other PumpSwap pool, not another mint\'s (P: any PumpSwap pool after a curve)', () => {
    for (const own of [pool(CURVE_POOL, 'pump-curve'), pool(HOME)]) {
      withWorld((w) => {
        bought(w, pool(CURVE_POOL, 'pump-curve'));
        refused(w, pool(POOL_1), 'a pool that is not canonical');
        refused(w, pool(canonical(OTHER_COIN)), 'the canonical pool of another mint');
        refused(w, pool(CURVE_POOL), "the curve's id as a PumpSwap pool");
        refused(w, pool(HOME, 'pump-curve'), 'the canonical id as a curve');
        assert.equal(exitApproved(sellIn(w, own)).plan.pool, own.id);
      });
    }
  });

  it('a position without a landed order is not sold (P: no record, no question)', () => {
    withWorld((w) => {
      openPosition(w.db, ID, COIN);
      refused(w, pool(POOL_1), 'nothing landed');
      refused(w, pool(HOME), 'nothing landed, the canonical pool');
    });
  });

  it('after a sell that landed in the canonical pool only that pool is left, although every time of the sell is before the buy\'s (P205, P: the newest by time); one that failed there moves nothing (P: any order)', () => {
    withWorld((w) => {
      landBuy(w.db, { id: ID, mint: COIN, pool: CURVE_POOL, venue: 'pump-curve', openedAt: T - 60_000, landedAt: T - 50_000 });
      exitOrder(w.db, { positionId: ID, pool: HOME, venue: 'pumpswap', status: 'failed', at: T - 40_000 });
      const again = exitApproved(sellIn(w, pool(CURVE_POOL, 'pump-curve'))); // the curve is still its pool
      assert.equal(w.authority.redeemer.redeem(again.token, again.plan).ok, true);
    });
    withWorld((w) => {
      landBuy(w.db, { id: ID, mint: COIN, pool: CURVE_POOL, venue: 'pump-curve', openedAt: T - 60_000, landedAt: T - 50_000 });
      exitOrder(w.db, { positionId: ID, pool: HOME, venue: 'pumpswap', status: 'landed', at: T - 60_000 }); // the clock stepped back
      refused(w, pool(CURVE_POOL, 'pump-curve'), 'the curve it left');
      exitApproved(sellIn(w, pool(HOME), AUTOMATIC, 300_000n)); // 100,000 of 400,000 were sold there
    });
  });

  it('the pool is read once: one that names another pool the second time is never sold in (R568; P: the check on one read, risk on the next)', () => {
    for (const field of ['id', 'venue', 'quoteMint'] as const) {
      withWorld((w) => {
        bought(w, pool(POOL_1));
        const [first, then] = [pool(POOL_1), pool(POOL_2, 'raydium-cpmm', OTHER_COIN)];
        for (const good of [1, 2, 3, 4]) {
          let reads = 0;
          const shifty = { ...first } as Pool;
          Object.defineProperty(shifty, field, { enumerable: true, get: () => ((reads += 1) <= good ? first[field] : then[field]) });
          const o = sellOf(w, ID, AUTOMATIC, { market: { ...EXIT_MARKET, pool: shifty } }, { pool: field === 'id' ? then.id : first.id, venue: field === 'venue' ? then.venue : first.venue, orderId: `or_${String(good).repeat(32)}` });
          assert.notEqual(o.kind === 'approved' && field !== 'quoteMint', true, `${field} after ${good} reads: ${show(o)}`);
          w.clock.advance(601_000);
          w.slot.value = SLOT;
        }
      });
    }
  });
});

// ---------------------------------------------------------------- the owner's order after ten sales (PHASE3_DESIGN s.24.23; step 3k-5a)
// Written before the code. Readings:
// - R596: the count is asked after the proof and before the pool: a finished order that also had its ten is `over`, one that
//   covers nothing is `missing`, and a spent one that names a foreign pool is `spent`, not a bug.
// - R597: an automatic exit whose inputs have the name `ownerRequest` at all is refused, whatever stands under it (0, null, a
//   text): the name is T1's. Whether the exit watch hears of it is not fixed here.
// - R598: a refused exit of the owner's carries the stamp as well (it is one insert for both), and uses up none of the ten.
// - R599: an entry may use the name (T1 checks exits only); its order is a buy, so it is never counted.

describe("T1 exit: an order of the owner's stops for a position after ten settled orders (step 3k-5a, P208, P209, P222)", () => {
  const stamped = (request: number): Record<string, number> => ({ ownerRequest: request });
  /** `n` settled exit orders of the position that did not land, as T1 to T3 leave them. */
  const lost = (w: TxWorld, id: string, n: number, inputs: Record<string, number> = stamped(1), status: 'failed' | 'landed' = 'failed'): void => {
    for (let i = 0; i < n; i += 1) {
      exitOrder(w.db, { positionId: id, pool: 'PoolA', venue: 'pumpswap', status, units: 1_000n, at: T - 5_000, inputs });
    }
  };
  const inputsOf = (w: TxWorld, intentId: string): unknown => JSON.parse(String(one(w.db, 'SELECT inputs_json FROM intents WHERE id = ?', intentId)?.['inputs_json']));
  /** What the next process does first with the one order the last one left in flight. */
  const restart = (w: TxWorld): void => {
    const deps = { engine: w.store, decisions: { write: () => undefined }, ids: { seedId: () => `sd_${'f1'.repeat(16)}` }, running: new Set<string>() };
    assert.deepEqual(recoverAtBoot(deps), { kind: 'ok', restarted: 1 });
  };
  /** The same world, with what its exit watch hears written down. */
  const listening = (w: TxWorld): { readonly w: TxWorld; readonly heard: string[] } => {
    const heard: string[] = [];
    const watch = w.deps.exitWatch;
    const exitWatch: EngineDeps['exitWatch'] = {
      approved: (id) => void (heard.push('approved'), watch.approved(id)),
      refused: (id, problems) => void (heard.push('refused'), watch.refused(id, problems)),
      failed: (id) => void (heard.push('failed'), watch.failed(id)),
    };
    return { w: { ...w, deps: { ...w.deps, exitWatch } }, heard };
  };

  it('after nine it is approved, after ten owner-order-spent: no row, the same exit number, no alert, no latch, nothing to the exit watch, however often (P: at 11; P: recorded; P: a number used; P: a fault; P: a failed exit)', () => {
    for (const kind of ['sell', 'panic'] as const) {
      withOwner((world, rows) => {
        const { w, heard } = listening(world);
        const id = held(w, 1);
        confirmed(rows, 1, kind);
        lost(w, id, 9);
        assert.equal(exitApproved(sellOf(w, id, ownerOrder(1))).exitSeq, 9, kind);
      });
      withOwner((world, rows) => {
        const { w, heard } = listening(world);
        const id = held(w, 1);
        confirmed(rows, 1, kind);
        lost(w, id, 10);
        for (let n = 0; n < 12; n += 1) {
          assert.deepEqual(runsNothing(w, id, 'error:owner-order-spent', () => sellOf(w, id, ownerOrder(1)), `${kind} ${n}`), []);
        }
        assert.deepEqual([heard, w.latch.blocked(), readPosition(w.db, id).exitSeq], [[], [], 10]);
        lost(w, id, 1);
        runsNothing(w, id, 'error:owner-order-spent', () => sellOf(w, id, ownerOrder(1)), 'and after eleven (P: at ten alone)');
      });
    }
  });

  it("the other positions of the same /panic go on (P: the count of the request, not of the position)", () => {
    withOwner((w, rows) => {
      const [spent, other] = [held(w, 1), held(w, 2)];
      confirmed(rows, 1, 'panic');
      lost(w, spent, 10);
      lost(w, other, 9);
      runsNothing(w, spent, 'error:owner-order-spent', () => sellOf(w, spent, ownerOrder(1)));
      exitApproved(sellOf(w, other, ownerOrder(1)));
    });
  });

  it('a new order begins its own ten: a /sell while the /panic still stands, and a new /panic after its end (P: the count of the position)', () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'panic');
      lost(w, id, 10);
      runsNothing(w, id, 'error:owner-order-spent', () => sellOf(w, id, ownerOrder(1)));
      confirmed(rows, 2, 'sell');
      lost(w, id, 9, stamped(2));
      const o = exitApproved(sellOf(w, id, ownerOrder(2)));
      assert.deepEqual(inputsOf(w, o.intentId), stamped(2));
      runsNothing(w, id, 'error:owner-order-spent', () => sellOf(w, id, ownerOrder(1)), 'the old one stays spent');
    });
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'panic');
      lost(w, id, 10);
      w.db.transaction((tx) => finishRequest(tx, T + 2_000, 1, 'gave-up'));
      confirmed(rows, 2, 'panic', { created_at: T + 3_000 });
      exitApproved(sellOf(w, id, ownerOrder(2)));
    });
  });

  it("the bot's own exits are not bound by it, before and after, and use up none of the ten; a landing gives the order its ten again", () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'sell');
      lost(w, id, 5);
      lost(w, id, 12, {});
      lost(w, id, 4);
      assert.equal(ownerTriesOf(w.db, id, 1), 9);
      lost(w, id, 1);
      runsNothing(w, id, 'error:owner-order-spent', () => sellOf(w, id, ownerOrder(1)));
      exitApproved(sellOf(w, id, AUTOMATIC, {}, { inAmount: 400_000n }));
    });
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'sell');
      lost(w, id, 10);
      lost(w, id, 1, {}, 'landed');
      lost(w, id, 9);
      exitApproved(sellOf(w, id, ownerOrder(1), {}, { inAmount: 399_000n }));
    });
  });

  it('asked after the proof and before the pool: over, missing, then spent, then wrong-pool (R596; P: the pool first, which is a bug alert)', () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      const foreign = { market: { ...EXIT_MARKET, pool: { ...EXIT_MARKET.pool, id: 'PoolX' } } };
      const inForeign = (n: number) => (): ExitOutcome => sellOf(w, id, ownerOrder(n), foreign, { pool: 'PoolX' });
      confirmed(rows, 1, 'sell');
      confirmed(rows, 2, 'panic');
      lost(w, id, 10);
      lost(w, id, 10, stamped(3));
      assert.deepEqual(runsNothing(w, id, 'error:owner-order-spent', inForeign(1)), []);
      runsNothing(w, id, 'error:wrong-pool', inForeign(2));
      runsNothing(w, id, 'error:owner-order-missing', inForeign(3));
      w.db.transaction((tx) => finishRequest(tx, T + 2_000, 1, 'gave-up'));
      assert.deepEqual(runsNothing(w, id, 'error:owner-order-over', inForeign(1)), []);
    });
  });

  it("the stamp: T1 adds the request's number to the stored inputs, and the caller's own number does not win (P: not stored; P: the caller's kept)", () => {
    const mine = Object.freeze({ value: 5n, unmarkedMs: 10, markAt: null });
    for (const own of [{}, { ownerRequest: 99 }, { ownerRequest: '1' }, { ownerRequest: null }]) {
      withOwner((w, rows) => {
        const id = held(w, 1);
        confirmed(rows, 1, 'sell');
        confirmed(rows, 2, 'panic');
        const inputs = Object.freeze({ ...own, ...mine });
        const o = exitApproved(sellOf(w, id, ownerOrder(2), { inputs }));
        assert.deepEqual(inputsOf(w, o.intentId), { value: '5', unmarkedMs: 10, markAt: null, ownerRequest: 2 }, show(own));
        assert.deepEqual(inputs, { ...own, ...mine }, "the caller's record is left as it is");
      });
    }
  });

  it("the stamp makes no record of what is none: an owner's exit with null or a list as its inputs is refused as an automatic one is (P: null becomes a record)", () => {
    for (const inputs of [null, [1]] as unknown[]) {
      const said = (owner: boolean): unknown => {
        let answer: unknown;
        withOwner((w, rows) => {
          const id = held(w, 1);
          confirmed(rows, 1, 'panic');
          answer = { ...sellOf(w, id, owner ? ownerOrder(1) : AUTOMATIC, { inputs: inputs as ExitRequest['inputs'] }) };
        });
        return answer;
      };
      assert.equal((said(true) as ExitOutcome).kind, 'error', show(inputs));
      assert.deepEqual(said(true), said(false), show(inputs));
    }
  });

  it('the stamp stands in the retry without inputs too, and that order counts (P: the retry unstamped: it would sell for ever)', () => {
    withOwner((w, rows) => {
      const o = realOrders(w);
      const [p] = o.buy(1) as [Held];
      confirmed(rows, 1, 'sell', { position_id: p.id });
      const secret = { reasons: ['take-profit'], inputs: { note: 'a'.repeat(64), ownerRequest: 7 }, origin: ownerOrder(1) };
      const seq = readPosition(w.db, p.id).exitSeq;
      o.fail(p, {}, 3, 'failed', BUDGET_MARKET, secret);
      assert.deepEqual(inputsOf(w, exitIntentId(p.id, seq)), stamped(1));
      assert.deepEqual([ownerTriesOf(w.db, p.id, 1), ownerTriesOf(w.db, p.id, 7)], [1, 0]);
    });
  });

  it('refused by risk, approved and never used, or recorded after a throw: none is an order, none of the ten is used up (R598; P: the intents counted; P: the approvals counted)', () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'sell');
      for (let n = 0; n < 11; n += 1) {
        const wide = sellOf(w, id, ownerOrder(1), {}, { slippageBps: 600 as never });
        assert.ok(wide.kind === 'refused', show(wide));
        assert.deepEqual(inputsOf(w, wide.intentId), stamped(1));
      }
      for (let n = 0; n < 11; n += 1) {
        const at = SLOT + BigInt(30 * (n + 1)); // the token of the round before has run out
        w.slot.value = at;
        const quote = { ...EXIT_MARKET.quote, slot: at, feeConfigSlot: at } as typeof EXIT_MARKET.quote;
        exitApproved(sellOf(w, id, ownerOrder(1), { market: { ...EXIT_MARKET, quote } }, { quoteSlot: at, feeConfigSlot: at }));
      }
      const thrown = sellOf(w, id, ownerOrder(1), { plan: null as never, inputs: { value: 5n } });
      assert.ok(thrown.kind === 'error' && thrown.recorded, show(thrown));
      assert.deepEqual(inputsOf(w, exitIntentId(id, 22)), {});
      assert.deepEqual([readPosition(w.db, id).exitSeq, ownerTriesOf(w.db, id, 1)], [23, 0]);
    });
  });

  it("an automatic exit whose inputs name an order of the owner's is a bad request: a bug alert, nothing written, none of the ten used up (R597; P: stored as it comes)", () => {
    withOwner((w, rows) => {
      const id = held(w, 1);
      confirmed(rows, 1, 'sell');
      for (const value of [1, 0, 99, null, '1', true, 1n]) {
        const inputs = { value: 5n, ownerRequest: value } as ExitRequest['inputs'];
        assert.deepEqual(runsNothing(w, id, 'error:bad-request', () => sellOf(w, id, AUTOMATIC, { inputs }), show(value)), bugAt('error:bad-request'));
        w.clock.advance(601_000); // five of them in ten minutes latch entries
      }
      const o = exitApproved(sellOf(w, id, AUTOMATIC, { inputs: { value: 5n } }));
      assert.deepEqual([inputsOf(w, o.intentId), ownerTriesOf(w.db, id, 1)], [{ value: '5' }, 0], 'without the name: as it was asked');
    });
  });

  it('through T1, T2 and T3: ten real sales that fail, the eleventh spent, the budget not in the way, and the automatic one approved after it; a landing in the ninth place begins again', () => {
    withOwner((w, rows) => {
      const o = realOrders(w);
      const [p, q] = o.buy(2) as [Held, Held];
      confirmed(rows, 1, 'panic');
      const mine = { origin: ownerOrder(1), inputs: { value: 5n } };
      for (let n = 0; n < 10; n += 1) {
        o.fail(p, {}, 3, n % 2 === 0 ? 'failed' : 'expired', BUDGET_MARKET, mine);
      }
      runsNothing(w, p.id, 'error:owner-order-spent', () => o.ask(p, {}, BUDGET_MARKET, mine));
      exitApproved(o.ask(p));
      for (let n = 0; n < 8; n += 1) {
        o.fail(q, {}, 3, 'failed', BUDGET_MARKET, mine);
      }
      o.land(q, {}, mine);
      for (let n = 0; n < 10; n += 1) {
        o.fail(q, {}, 3, 'failed', BUDGET_MARKET, mine);
      }
      runsNothing(w, q.id, 'error:owner-order-spent', () => o.ask(q, {}, BUDGET_MARKET, mine));
    });
  });

  it("a restart does not begin the count again, and what it books for an order it cuts off is one of the ten (P: a restart's fill left out); a buy it cuts off is none (R599)", () => {
    for (const submitted of [false, true]) {
      withOwner((w, rows) => {
        const o = realOrders(w);
        const [p] = o.buy(1) as [Held];
        confirmed(rows, 1, 'sell', { position_id: p.id });
        for (let n = 0; n < 9; n += 1) {
          o.fail(p, {}, 3, 'failed', BUDGET_MARKET, { origin: ownerOrder(1) });
        }
        const cut = exitApproved(o.ask(p, {}, BUDGET_MARKET, { origin: ownerOrder(1) }));
        assert.ok(w.authority.redeemer.redeem(cut.token, cut.plan).ok);
        if (submitted) {
          assert.equal(markSubmittedTx(w.store, cut.plan.orderId), 'ok');
        }
        assert.equal(ownerTriesOf(w.db, p.id, 1), 9);
        restart(w);
        assert.equal(ownerTriesOf(w.db, p.id, 1), 10);
        const again = txWorld(w.db, { setUp: false }); // the next process, on the same database
        assert.deepEqual({ ...sellOf({ ...w, deps: again.deps }, p.id, ownerOrder(1), { market: BUDGET_MARKET }, { pool: BUDGET_POOL }) }, { kind: 'not-run', code: 'error:owner-order-spent' });
      });
    }
    withOwner((w) => {
      const buy = approved(approveBuyTx(w.deps, entryRequest({ positionId: positionOf(9), inputs: { ownerRequest: 1 } }, { orderId: `or_${'e9'.repeat(16)}` })));
      assert.ok(w.authority.redeemer.redeem(buy.token, buy.plan).ok);
      restart(w);
      assert.equal(one(w.db, "SELECT status FROM orders WHERE kind = 'buy'")?.['status'], 'failed');
      assert.equal(ownerTriesOf(w.db, positionOf(9), 1), 0);
    });
  });
});
