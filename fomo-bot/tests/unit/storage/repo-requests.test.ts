// What the engine may do with the owner's requests (storage/repo-requests.ts; docs/PHASE3_DESIGN.md s.24.6 and s.24.19,
// step 3k-2): read the running orders, ask whether one covers a position, end one, and prune. The questions and orders come
// from the owner's side (repo-owner-requests.ts) or by plain SQL (requests-world.ts). Written before
// src/storage/repo-requests.ts. Readings:
// - R523: pruneRequests returns how many rows it deleted; questions it closed are not in that number.
// - R524: "created over 30 days ago": 30 days to the millisecond stay, one more goes. created_at decides, finished_at does not.
// - R525: a question is past its 60 seconds from expires_at on, as for the button; that very run of the prune may delete it.
// - R526: a request id, a position id, a time or an outcome that is no such thing is bad-param (0 and less name no row); a request that is not a
//   running order throws, whatever the error is called, and writes nothing.
// - R563 (step 3k-3, s.24.20): requestOver is about orders, so a used kill or unpause, confirmed and finished at once, is not
//   "over": it was never an order (P203), and T1 must call an exit that names one a bug.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { readFlags, setKill } from '../../../src/storage/repo-flags.ts';
import { activeOrders, finishRequest, pruneRequests, requestCovers, requestOver } from '../../../src/storage/repo-requests.ts';
import { useRequest } from '../../../src/storage/repo-owner-requests.ts';
import { checkOwner } from '../../../src/telegram/auth.ts';
import { dump, migratedDb, storageError } from './helpers.ts';
import { FAULT_CODES, faulty } from '../app/faulty-db.ts';
import { KINDS, OWNER, T, confirmSets, confirmed, audit, insert, move, nonceOf, overDb, pair, position, positionOf, question, rowOf, rows, sql, update, type SqlWorld } from './requests-world.ts';

const DAY = 86_400_000;

function withWorld(fn: (w: SqlWorld) => void): void {
  const db = migratedDb();
  try {
    const w = overDb(db);
    pair(w);
    fn(w);
  } finally {
    db.close();
  }
}
const covers = (w: SqlWorld, request: number, n: number): boolean => w.db.transaction((tx) => requestCovers(tx, request, positionOf(n)));
const over = (w: SqlWorld, request: number, n = 1): boolean => w.db.transaction((tx) => requestOver(tx, request, positionOf(n)));
const finish = (w: SqlWorld, request: number, outcome: 'done' | 'superseded' | 'gave-up' = 'done', at = T + 9_000): void => w.db.transaction((tx) => finishRequest(tx, at, request, outcome));
const prune = (w: SqlWorld, at: number): number => w.db.transaction((tx) => pruneRequests(tx, at));
const ids = (w: SqlWorld): number[] => rows(w).map((r) => Number(r.id));
function unchanged(w: SqlWorld, what: string, fn: () => unknown): void {
  const before = dump(w.db);
  fn();
  assert.equal(dump(w.db), before, what);
}

/** Every life a row can have, one each: 1 to 4 are open questions of the past (closed by hand), then orders and ended rows. */
function everyLife(w: SqlWorld): { readonly running: readonly number[]; readonly rest: readonly number[] } {
  position(w, 1);
  position(w, 2);
  for (const [i, kind] of KINDS.entries()) {
    insert(w, question(i + 1, kind));
    update(w, i + 1, { finished_at: T + 1, outcome: (['expired', 'cancelled', 'superseded', 'cancelled'] as const)[i] ?? 'expired' });
  }
  confirmed(w, 5, 'kill');
  confirmed(w, 6, 'unpause');
  confirmed(w, 7, 'panic');
  finish(w, 7, 'gave-up');
  confirmed(w, 8, 'sell');
  finish(w, 8);
  confirmed(w, 9, 'sell', { position_id: positionOf(2) });
  confirmed(w, 10, 'panic');
  confirmed(w, 11, 'sell');
  insert(w, question(12, 'panic'));
  return { running: [9, 10, 11], rest: [1, 2, 3, 4, 5, 6, 7, 8, 12] };
}

describe('requestOver (step 3k-3): an order that ended', () => {
  it('a panic that ended was an order for the positions it covered, not for one opened after it (P: any position)', () => {
    withWorld((w) => {
      position(w, 1);
      position(w, 2);
      confirmed(w, 1, 'panic');
      finish(w, 1);
      const covered = [over(w, 1, 1), over(w, 1, 2)];
      assert.deepEqual(covered, [true, true]);
      position(w, 3, 'open', T + 3_600_000);
      assert.equal(over(w, 1, 3), false);
    });
  });

  it('true for a confirmed panic or sell however it ended; not for a running one, a question, a question that ended, a used kill or unpause, an unknown id (P: finished alone; confirmed alone)', () => {
    withWorld((w) => {
      assert.equal(over(w, 1), false, 'no row at all');
      const { running } = everyLife(w); // 7 a panic that gave up, 8 a sell that is done
      assert.deepEqual(ids(w).filter((n) => over(w, n)), [7, 8]);
      for (const n of running) {
        finish(w, n, 'superseded');
        assert.equal(over(w, n, n === 9 ? 2 : 1), true, String(n));
      }
      assert.equal(over(w, 99), false);
      assert.deepEqual([over(w, 9, 1), over(w, 8, 2)], [false, false], "another position's sell was never an order for this one");
      assert.equal(over(w, 7, 3), false, 'nor for a position that is not there');
      storageError(() => w.db.transaction((tx) => requestOver(tx, 7, 'CANARY')), 'bad-param');
    });
  });

  it('an order is never covering and over at once; it writes nothing; an id that is none is bad-param, or false', () => {
    withWorld((w) => {
      position(w, 1);
      confirmed(w, 1, 'sell');
      assert.deepEqual([covers(w, 1, 1), over(w, 1)], [true, false]);
      finish(w, 1);
      assert.deepEqual([covers(w, 1, 1), over(w, 1)], [false, true]);
      unchanged(w, 'a read', () => over(w, 1));
      for (const id of [0, -1, 1.5, Number.NaN, '1', null]) {
        storageError(() => over(w, id as number), 'bad-param');
      }
    });
  });
});

describe('activeOrders', () => {
  it('gives the confirmed, unfinished panics and sells, by id, frozen, with exactly their four fields; nothing else', () => {
    withWorld((w) => {
      assert.deepEqual(w.db.transaction((tx) => activeOrders(tx)), []);
      everyLife(w);
      const orders = w.db.transaction((tx) => activeOrders(tx));
      assert.deepEqual(orders, [
        { id: 9, kind: 'sell', positionId: positionOf(2), confirmedAt: T + 1_000 },
        { id: 10, kind: 'panic', positionId: null, confirmedAt: T + 1_000 },
        { id: 11, kind: 'sell', positionId: positionOf(1), confirmedAt: T + 1_000 },
      ]);
      assert.ok(Object.isFrozen(orders) && orders.every((o) => Object.isFrozen(o)));
      finish(w, 10);
      assert.deepEqual(w.db.transaction((tx) => activeOrders(tx)).map((o) => o.id), [9, 11]);
    });
  });
});

describe('requestCovers', () => {
  it('a sell covers exactly its position; a question, an ended row, a kill or an unpause covers nothing', () => {
    withWorld((w) => {
      const { rest } = everyLife(w);
      assert.deepEqual([covers(w, 9, 1), covers(w, 9, 2), covers(w, 11, 1), covers(w, 11, 2)], [false, true, true, false]);
      for (const n of [...rest, 99]) {
        assert.deepEqual([covers(w, n, 1), covers(w, n, 2)], [false, false], `row ${n}`);
      }
      finish(w, 9);
      assert.equal(covers(w, 9, 2), false, 'ended');
    });
  });

  it('an open sell question covers not even its own position: only its button makes it an order', () => {
    withWorld((w) => {
      position(w, 1);
      insert(w, question(1, 'sell'));
      assert.equal(covers(w, 1, 1), false);
      assert.deepEqual(w.db.transaction((tx) => activeOrders(tx)), []);
    });
  });

  it('a panic covers what was opened up to covers_to, that millisecond included, and nothing opened after it (P201, P)', () => {
    withWorld((w) => {
      confirmed(w, 1, 'panic', {}, { covers_to: T + 5_000 });
      // at most 4 are active at once, so two of them are asked about in a second round
      for (const [n, at] of [[1, T - 9_000], [2, T + 4_999], [3, T + 5_000], [4, T + 5_001]] as const) {
        position(w, n, 'open', at);
      }
      assert.deepEqual([1, 2, 3, 4].map((n) => covers(w, 1, n)), [true, true, true, false]);
      move(w, 1, 'closed');
      position(w, 5, 'open', T + 90_000);
      assert.equal(covers(w, 1, 5), false);
      finish(w, 1);
      assert.deepEqual([2, 3].map((n) => covers(w, 1, n)), [false, false]);
    });
  });

  it('a panic pressed while the clock was behind covers every position it counted, and not the one bought after the button (P)', () => {
    withWorld((w) => {
      position(w, 1, 'open', T + 9_000);
      position(w, 2, 'opening', T + 8_000);
      insert(w, question(1, 'panic'));
      const tap = checkOwner({ kind: 'callback', updateId: 6, queryId: 'q-1', from: { id: OWNER, isBot: false }, chatId: OWNER, data: `c:${nonceOf(1)}` }, OWNER);
      assert.ok(tap.ok && tap.update.kind === 'tap');
      const press = tap.update;
      assert.deepEqual(w.db.transaction((tx) => useRequest(tx, T + 1_000, OWNER, press)), { kind: 'confirmed', request: 'panic', positions: 2 });
      position(w, 3, 'open', T + 9_001);
      assert.deepEqual([1, 2, 3].map((n) => covers(w, 1, n)), [true, true, false]);
    });
  });

  it('a position that is not there: false, for a panic too; a word that is no position id, or no request id, is bad-param (R526)', () => {
    withWorld((w) => {
      everyLife(w);
      for (const n of [9, 10, 11]) {
        assert.equal(covers(w, n, 77), false);
      }
      for (const id of [1.5, Number.NaN, '9', null]) {
        storageError(() => w.db.transaction((tx) => requestCovers(tx, id as number, positionOf(1))), 'bad-param');
      }
      for (const id of ['', null, undefined, 7]) {
        storageError(() => w.db.transaction((tx) => requestCovers(tx, 10, id as string)), 'bad-param');
      }
    });
  });
});

describe('finishRequest', () => {
  it('ends a running panic or sell in each of the three ways, that row only, and writes no audit row', () => {
    for (const outcome of ['done', 'superseded', 'gave-up'] as const) {
      withWorld((w) => {
        everyLife(w);
        const chain = w.db.get('SELECT count(*) AS n FROM audit_log');
        for (const n of [10, 9]) {
          const before = rows(w);
          finish(w, n, outcome, T + 7_000 + n);
          assert.deepEqual(rows(w), before.map((r) => (Number(r.id) === n ? { ...r, finished_at: T + 7_000 + n, outcome } : r)));
        }
        assert.deepEqual(w.db.get('SELECT count(*) AS n FROM audit_log'), chain);
      });
    }
  });

  it('anything else throws and writes nothing: a question, an ended row, a kill, an unpause, no row at all, an outcome of no list (P)', () => {
    withWorld((w) => {
      const { rest } = everyLife(w);
      for (const n of [...rest, 99, 0, -1]) {
        for (const outcome of ['done', 'superseded', 'gave-up'] as const) {
          unchanged(w, `row ${n}`, () => assert.throws(() => finish(w, n, outcome)));
        }
      }
      for (const outcome of ['expired', 'cancelled', 'DONE', '', null]) {
        unchanged(w, String(outcome), () => storageError(() => finish(w, 10, outcome as 'done'), 'bad-param'));
      }
      for (const [at, id] of [[-1, 10], [1.5, 10], [Number.NaN, 10], [T, 1.5]] as const) {
        unchanged(w, `${at} ${id}`, () => storageError(() => finish(w, id, 'done', at), 'bad-param'));
      }
    });
  });
});

describe('pruneRequests', () => {
  it('closes every question past its 60 seconds as expired, one that is still in time stays open (R525)', () => {
    withWorld((w) => {
      insert(w, question(1, 'kill'));
      unchanged(w, 'at 59,999 ms', () => assert.equal(prune(w, T + 59_999), 0));
      assert.equal(prune(w, T + 60_000), 0, 'closing is not deleting (R523)');
      assert.deepEqual([rowOf(w, 1).finished_at, rowOf(w, 1).outcome, rowOf(w, 1).confirmed_at], [T + 60_000, 'expired', null]);
      unchanged(w, 'again', () => assert.equal(prune(w, T + 60_001), 0));
    });
  });

  it('deletes finished rows: never confirmed ones created over a day ago (R6), confirmed ones over 30 days; not at that moment, but one millisecond later, whenever they ended (P)', () => {
    withWorld((w) => {
      const { running } = everyLife(w);
      sql(w, "UPDATE owner_requests SET finished_at = ?, outcome = 'expired' WHERE id = 12", T + 1);
      insert(w, question(13, 'kill', { created_at: T + 1 }));
      update(w, 13, { finished_at: T + 2, outcome: 'cancelled' });
      finish(w, 9, 'done', T + 30 * DAY);
      unchanged(w, 'at a day', () => assert.equal(prune(w, T + DAY), 0));
      assert.equal(prune(w, T + DAY + 1), 5);
      assert.deepEqual(ids(w), [5, 6, 7, 8, ...running, 13]);
      assert.equal(prune(w, T + DAY + 2), 1);
      unchanged(w, 'at 30 days', () => assert.equal(prune(w, T + 30 * DAY), 0));
      assert.equal(prune(w, T + 30 * DAY + 1), 5);
      assert.deepEqual(ids(w), running.filter((n) => n !== 9));
    });
  });

  it('never deletes nor ends a running order, a year old or older; a question forgotten for a year is closed, and goes (P)', () => {
    withWorld((w) => {
      position(w, 1);
      confirmed(w, 1, 'panic');
      confirmed(w, 2, 'sell');
      insert(w, question(3, 'unpause'));
      const running = [rowOf(w, 1), rowOf(w, 2)];
      for (const days of [31, 366, 4_000]) {
        prune(w, T + days * DAY);
        assert.deepEqual(rows(w), running, `${days} days`);
      }
    });
  });

  it('touches nothing else, needs no owner, and a clock before 1970 plus 30 days is no reason to throw', () => {
    withWorld((w) => {
      position(w, 1);
      confirmed(w, 1, 'kill');
      w.db.transaction((tx) => setKill(tx, T, 'cli'));
      const rest = (): string => JSON.stringify((JSON.parse(dump(w.db)) as { rows: [string, unknown][] }).rows.filter(([name]) => name !== 'owner_requests'));
      const [flags, other] = [readFlags(w.db), rest()];
      unchanged(w, 'an early clock', () => assert.equal(prune(w, 5), 0));
      assert.equal(prune(w, T + 31 * DAY), 1);
      assert.deepEqual([readFlags(w.db), rest()], [flags, other]);
      for (const at of [-1, 1.5, Number.NaN]) {
        storageError(() => prune(w, at), 'bad-param');
      }
    });
  });

  it('is one transaction: a fault at either write leaves both undone', () => {
    withWorld((w) => {
      insert(w, question(1, 'kill'));
      update(w, 1, { finished_at: T, outcome: 'cancelled' });
      insert(w, question(2, 'kill'));
      const at = T + 31 * DAY;
      for (const k of [1, 2]) {
        for (const code of FAULT_CODES) {
          unchanged(w, `statement ${k}, ${code}`, () => storageError(() => faulty(w.db, k, code).db.transaction((tx) => pruneRequests(tx, at)), code));
        }
      }
      prune(w, at);
      assert.deepEqual(ids(w), []);
    });
  });

  it('property: over rows of any age and life, exactly the finished ones created over 30 days ago, or a day when nobody confirmed them, go, and no question past its time stays open', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ age: fc.oneof(fc.integer({ min: 0, max: 60 * DAY }), fc.integer({ min: 30 * DAY - 2, max: 30 * DAY + 2 }), fc.integer({ min: DAY - 2, max: DAY + 2 }), fc.integer({ min: 59_998, max: 60_002 })), life: fc.constantFrom('cancelled', 'done', 'running', 'open') }), { maxLength: 6 }),
        (made) => {
          withWorld((w) => {
            const now = T + 100 * DAY;
            const want: number[] = [];
            let open = false;
            let running = false;
            for (const [i, { age, life }] of made.entries()) {
              const n = i + 1;
              const created_at = now - age;
              if (life === 'open' && open) {
                continue;
              }
              if (life === 'done' || (life === 'running' && running)) {
                insert(w, question(n, 'kill', { created_at, chat_id: OWNER }));
              } else {
                insert(w, question(n, life === 'running' ? 'panic' : 'unpause', { created_at }));
              }
              if (life === 'cancelled') {
                update(w, n, { finished_at: created_at + 5, outcome: 'cancelled' });
              } else if (life === 'done' || (life === 'running' && running)) {
                update(w, n, confirmSets('kill', audit(w, 'owner:kill'), created_at + 5));
              } else if (life === 'running') {
                update(w, n, confirmSets('panic', audit(w, 'owner:panic'), created_at + 5));
                running = true;
                want.push(n);
                continue;
              } else {
                // the one open question must be the last row: an older open one would stop the next
                open = true;
                prune(w, Math.max(created_at, 0));
              }
              if (life === 'open') {
                if (age <= DAY) {
                  want.push(n);
                }
                sql(w, "UPDATE owner_requests SET finished_at = ?, outcome = 'superseded' WHERE id = ? AND finished_at IS NULL AND confirmed_at IS NULL AND ? < ?", created_at, n, i, made.length - 1);
                continue;
              }
              if (age <= (life === 'cancelled' ? DAY : 30 * DAY)) {
                want.push(n);
              }
            }
            const total = ids(w).length;
            assert.equal(prune(w, now), total - want.length);
            assert.deepEqual(ids(w), want);
            for (const r of rows(w)) {
              assert.ok(r.confirmed_at !== null || r.finished_at !== null || now < r.expires_at, 'a question past its time is closed');
            }
          });
        },
      ),
      { numRuns: 60 },
    );
  });
});
