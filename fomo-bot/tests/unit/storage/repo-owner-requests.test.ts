// The owner's questions and their buttons, as the owner's handler writes them (storage/repo-owner-requests.ts;
// docs/PHASE3_DESIGN.md s.24.6 and s.24.19, step 3k-2): one open question per chat, each line of `useRequest` in its order,
// the owner row, the request and its effect in one transaction, and the two helpers for the limit of 3 changes. The rows of
// the world come by plain SQL (requests-world.ts), the taps from the real owner check. Written before
// src/storage/repo-owner-requests.ts. Readings:
// - R519: `confirmedUnpauses(r, since)` counts from `since` on, `since` included, like `confirmedSince`.
// - R520: the owner row of a panic and of a sell has the detail { request: id } too, as the one of a kill.
// - R521: a used, finished or unknown nonce writes nothing at all, whatever the button says (Confirm or Cancel).
// - R522: "every row compared, no early exit": every kept row's nonce is read, and the nonce of the tap goes into no SQL.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFlags, readHalts, setHalt, setKill } from '../../../src/storage/repo-flags.ts';
import { pause } from '../../../src/storage/repo-owner.ts';
import { confirmedUnpauses, openRequest, requestByNonce, supersedeUnpause, useRequest, type RequestKind, type RequestUse } from '../../../src/storage/repo-owner-requests.ts';
import { openConfirmation } from '../../../src/storage/repo-telegram.ts';
import { checkOwner, type OwnerUpdate } from '../../../src/telegram/auth.ts';
import type { Db, Reader, Row, Tx } from '../../../src/storage/sqlite.ts';
import { dump, migratedDb, storageError } from './helpers.ts';
import { FAULT_CODES, faulty } from '../app/faulty-db.ts';
import { KINDS, OTHER, OWNER, T, audit, move, nonceOf, one, overDb, pair, position, positionOf, rowOf, rows, sql, type SqlWorld, insert, question, update } from './requests-world.ts';

type Tap = Extract<OwnerUpdate, { kind: 'tap' }>;
const MIN = 60_000;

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

/** A press of the button, made by the real owner check. */
function tapOf(n: number, choice: 'confirm' | 'cancel' = 'confirm', owner = OWNER): Tap {
  const c = checkOwner({ kind: 'callback', updateId: 6, queryId: 'q-1', from: { id: owner, isBot: false }, chatId: owner, data: `${choice === 'confirm' ? 'c' : 'x'}:${nonceOf(n)}` }, owner);
  assert.ok(c.ok && c.update.kind === 'tap');
  return c.update;
}

const open = (w: SqlWorld, n: number, kind: RequestKind, at = T, positionId: string | null = kind === 'sell' ? positionOf(1) : null): void =>
  w.db.transaction((tx) => openRequest(tx, at, OWNER, nonceOf(n), { kind, positionId }));
const use = (w: SqlWorld, n: number, at = T + 1_000, choice: 'confirm' | 'cancel' = 'confirm', owner = OWNER): RequestUse => w.db.transaction((tx) => useRequest(tx, at, owner, tapOf(n, choice, owner)));
/** The audit rows after `after`, as `actor action detail`. */
const audits = (w: SqlWorld, after = 0n): string[] => w.db.all('SELECT actor, action, detail_json FROM audit_log WHERE id > ? ORDER BY id', after).map((r) => `${String(r['actor'])} ${String(r['action'])} ${String(r['detail_json'])}`);
const newest = (w: SqlWorld): bigint => one(w, 'SELECT coalesce(max(id), 0) AS id FROM audit_log')['id'] as bigint;

/** The call is refused before its first write, so nothing is there even when the caller catches it and commits. */
function refusedWhole(w: SqlWorld, fn: (tx: Tx) => unknown): void {
  const before = dump(w.db);
  w.db.transaction((tx) => {
    let writes = 0;
    const counted: Tx = { get: (s, ...p) => tx.get(s, ...p), all: (s, ...p) => tx.all(s, ...p), run: (s, ...p) => ((writes += 1), tx.run(s, ...p)), script: (s) => tx.script(s) };
    storageError(() => fn(counted), 'bad-param');
    assert.equal(writes, 0, 'refused before any write');
  });
  assert.equal(dump(w.db), before);
}
function unchanged(w: SqlWorld, what: string, fn: () => unknown): void {
  const before = dump(w.db);
  fn();
  assert.equal(dump(w.db), before, what);
}

describe('openRequest', () => {
  it('stores one open question with exactly these fields, for 60 seconds, and writes no audit row', () => {
    withWorld((w) => {
      position(w, 1);
      const last = newest(w);
      for (const [i, kind] of KINDS.entries()) {
        const n = i + 1;
        open(w, n, kind, T + n);
        assert.deepEqual(rowOf(w, n), {
          id: n, kind, position_id: kind === 'sell' ? positionOf(1) : null, nonce: nonceOf(n), chat_id: OWNER, created_at: T + n, expires_at: T + n + 60_000,
          confirmed_at: null, covers_to: null, audit_id: null, finished_at: null, outcome: null,
        });
      }
      assert.deepEqual(audits(w, last), []);
    });
  });

  it('closes the open question of this table as superseded, and nothing else: not a running order, not an open confirmation (P202)', () => {
    withWorld((w) => {
      position(w, 1);
      open(w, 1, 'panic');
      use(w, 1);
      w.db.transaction((tx) => openConfirmation(tx, T, OWNER, nonceOf(90), { kind: 'rollback' }));
      open(w, 2, 'kill', T + 2_000);
      const running = rowOf(w, 1);
      for (const [i, kind] of KINDS.entries()) {
        const n = i + 3;
        const at = T + 3_000 + n;
        open(w, n, kind, at);
        const was = rowOf(w, n - 1);
        assert.deepEqual([was.finished_at, was.outcome, was.confirmed_at], [at, 'superseded', null], `the question before ${kind}`);
      }
      assert.deepEqual(rowOf(w, 1), running, 'the running order is as it was');
      assert.equal(one(w, 'SELECT count(*) AS n FROM confirmations WHERE closed_at IS NULL')['n'], 1n, 'the open confirmation stays open');
      assert.equal(rows(w).filter((r) => r.confirmed_at === null && r.finished_at === null).length, 1, 'one question is open');
    });
  });

  it('bad-param before any write: a nonce that is no own one, an owner who is not the paired one, a position without a sell, a sell without one', () => {
    withWorld((w) => {
      position(w, 1);
      open(w, 1, 'kill');
      const bare = { kind: 'kill', positionId: null } as const;
      for (const nonce of ['', 'cf_1', positionOf(1), nonceOf(2).toUpperCase(), `${nonceOf(2)}0`, ` ${nonceOf(2)}`, null, undefined, 7]) {
        refusedWhole(w, (tx) => openRequest(tx, T, OWNER, nonce as string, bare));
      }
      for (const owner of [OTHER, 0n, -OWNER, Number(OWNER), String(OWNER), null, undefined]) {
        refusedWhole(w, (tx) => openRequest(tx, T, owner as bigint, nonceOf(2), bare));
      }
      for (const kind of ['kill', 'panic', 'unpause'] as const) {
        refusedWhole(w, (tx) => openRequest(tx, T, OWNER, nonceOf(2), { kind, positionId: positionOf(1) }));
      }
      refusedWhole(w, (tx) => openRequest(tx, T, OWNER, nonceOf(2), { kind: 'sell', positionId: null }));
      for (const kind of ['pause', 'KILL', 'golive', '', null, undefined]) {
        refusedWhole(w, (tx) => openRequest(tx, T, OWNER, nonceOf(2), { kind: kind as RequestKind, positionId: null }));
      }
      for (const at of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER]) {
        refusedWhole(w, (tx) => openRequest(tx, at, OWNER, nonceOf(2), bare));
      }
    });
  });

  it('before a pairing nobody opens one', () => {
    const db = migratedDb();
    try {
      refusedWhole(overDb(db), (tx) => openRequest(tx, T, OWNER, nonceOf(1), { kind: 'kill', positionId: null }));
    } finally {
      db.close();
    }
  });

  it('a sell of a position that is not there, or a nonce used before, throws and leaves everything as it was, the open question too', () => {
    withWorld((w) => {
      open(w, 1, 'kill');
      open(w, 2, 'kill');
      unchanged(w, 'an unknown position', () => assert.throws(() => open(w, 3, 'sell', T, positionOf(9))));
      unchanged(w, 'a used nonce', () => assert.throws(() => open(w, 1, 'panic')));
    });
  });
});

describe('requestByNonce and useRequest look at the newest 200 only (R6)', () => {
  it('the 200th newest is still found; the 201st names nothing, for the limit and for the button (P: every row read; the oldest 200)', () => {
    withWorld((w) => {
      for (let n = 1; n <= 201; n += 1) {
        insert(w, question(n, 'kill'));
        if (n < 201) {
          update(w, n, { finished_at: T + 1, outcome: 'superseded' });
        }
      }
      const by = (n: number): ReturnType<typeof requestByNonce> => w.db.transaction((tx) => requestByNonce(tx, nonceOf(n)));
      assert.deepEqual([by(1), by(2), by(201)], [null, { kind: 'kill', open: false }, { kind: 'kill', open: true }]);
    });
  });
});

describe('requestByNonce', () => {
  it('names the kind and whether it is still open, for every kept row in every life; null for any other nonce; writes nothing', () => {
    withWorld((w) => {
      position(w, 1);
      const by = (n: number): ReturnType<typeof requestByNonce> => w.db.transaction((tx) => requestByNonce(tx, nonceOf(n)));
      assert.equal(by(1), null, 'an empty table');
      open(w, 1, 'kill');
      assert.deepEqual(by(1), { kind: 'kill', open: true });
      open(w, 2, 'panic');
      assert.deepEqual([by(1), by(2)], [{ kind: 'kill', open: false }, { kind: 'panic', open: true }], 'superseded');
      use(w, 2);
      assert.deepEqual(by(2), { kind: 'panic', open: false }, 'a running order');
      open(w, 3, 'sell');
      use(w, 3, T + 1_000, 'cancel');
      assert.deepEqual(by(3), { kind: 'sell', open: false }, 'cancelled');
      open(w, 4, 'kill');
      use(w, 4);
      assert.deepEqual(by(4), { kind: 'kill', open: false }, 'done');
      open(w, 5, 'unpause');
      unchanged(w, 'a read', () => {
        assert.deepEqual(by(5), { kind: 'unpause', open: true });
        assert.equal(by(6), null);
      });
      // read past its 60 seconds a question is still open: only a write closes it
      assert.deepEqual(w.db.transaction((tx) => requestByNonce(tx, nonceOf(5))), { kind: 'unpause', open: true });
    });
  });

  it('reads the nonce of every kept row, the match first or last, and puts the asked nonce into no SQL (R522; the same for useRequest)', () => {
    withWorld((w) => {
      for (let n = 1; n <= 6; n += 1) {
        open(w, n, 'kill');
      }
      for (const n of [1, 3, 6, 9]) {
        const watch = (r: Reader, read: string[], params: unknown[]): Reader => {
          const seen = (row: Row): Row =>
            new Proxy(row, {
              get: (o, k) => {
                if (k === 'nonce') {
                  read.push(String(Reflect.get(o, k)));
                }
                return Reflect.get(o, k) as unknown;
              },
            });
          return {
            get: (s, ...p) => {
              params.push(...p);
              const row = r.get(s, ...p);
              return row === undefined ? row : seen(row);
            },
            all: (s, ...p) => {
              params.push(...p);
              return r.all(s, ...p).map(seen);
            },
          };
        };
        const everyRow = (what: string, read: readonly string[], params: readonly unknown[]): void => {
          assert.deepEqual([...new Set(read)].sort(), [1, 2, 3, 4, 5, 6].map(nonceOf), `${what} ${n}: every row's nonce is read`);
          assert.ok(!params.includes(nonceOf(n)), `${what} ${n}: the nonce is no SQL parameter`);
        };
        const [read, params]: [string[], unknown[]] = [[], []];
        w.db.transaction((tx) => requestByNonce(watch(tx, read, params), nonceOf(n)));
        everyRow('requestByNonce', read, params);
        const [read2, params2]: [string[], unknown[]] = [[], []];
        assert.throws(() =>
          w.db.transaction((tx) => {
            const r = watch(tx, read2, params2);
            useRequest({ get: r.get, all: r.all, run: (s, ...p) => (params2.push(...p), tx.run(s, ...p)), script: (s) => tx.script(s) }, T + 1, OWNER, tapOf(n, 'cancel'));
            throw new Error('given back');
          }),
        );
        everyRow('useRequest', read2, params2);
      }
    });
  });
});

describe('useRequest: what ends a press before it is a confirm, in this order', () => {
  it('no kept row with the nonce: unknown, nothing written', () => {
    withWorld((w) => {
      open(w, 1, 'kill');
      for (const choice of ['confirm', 'cancel'] as const) {
        unchanged(w, choice, () => assert.deepEqual(use(w, 7, T + 1_000, choice), { kind: 'unknown' }));
      }
    });
  });

  it('a confirmed row: already, for every kind, again and again, by either button, a year on, while it runs and when it is done; nothing written (P200, P)', () => {
    for (const kind of KINDS) {
      withWorld((w) => {
        position(w, 1);
        w.db.transaction((tx) => pause(tx, T, 'owner-telegram', 'pause'));
        open(w, 1, kind);
        assert.equal(use(w, 1).kind, 'confirmed');
        unchanged(w, kind, () => {
          for (const at of [T + 1_000, T + 1_001, T + 60_000, T + 366 * 86_400_000, T - 5_000]) {
            assert.deepEqual(use(w, 1, at), { kind: 'already', request: kind });
            assert.deepEqual(use(w, 1, at, 'cancel'), { kind: 'already', request: kind });
          }
        });
        if (kind === 'panic' || kind === 'sell') {
          sql(w, "UPDATE owner_requests SET finished_at = ?, outcome = 'gave-up' WHERE id = 1", T + 5_000);
          unchanged(w, `${kind}, ended`, () => assert.deepEqual(use(w, 1, T + 6_000), { kind: 'already', request: kind }));
        }
      });
    }
  });

  it('a question that was cancelled, superseded or expired: expired, by either button, in time or not; nothing written', () => {
    for (const kind of KINDS) {
      withWorld((w) => {
        position(w, 1);
        w.db.transaction((tx) => pause(tx, T, 'owner-telegram', 'pause'));
        open(w, 1, kind);
        open(w, 2, kind);
        use(w, 2, T + 500, 'cancel');
        open(w, 3, kind);
        use(w, 3, T + MIN);
        assert.deepEqual(rows(w).map((r) => r.outcome), ['superseded', 'cancelled', 'expired']);
        unchanged(w, kind, () => {
          for (const n of [1, 2, 3]) {
            assert.deepEqual([use(w, n), use(w, n, T + 1_000, 'cancel')], [{ kind: 'expired', request: kind }, { kind: 'expired', request: kind }]);
          }
        });
      });
    }
  });

  it('from its opening to 59,999 ms it is in time; at 60,000 ms, and before it opened, it is closed as expired, by Cancel too (P)', () => {
    for (const [after, choice, want] of [[0, 'confirm', 'confirmed'], [59_999, 'confirm', 'confirmed'], [60_000, 'confirm', 'expired'], [60_000, 'cancel', 'expired'], [59_999, 'cancel', 'cancelled'], [-1, 'confirm', 'expired'], [-1, 'cancel', 'expired']] as const) {
      withWorld((w) => {
        open(w, 1, 'kill');
        const last = newest(w);
        assert.equal(use(w, 1, T + after, choice).kind, want, `${after} ms, ${choice}`);
        const r = rowOf(w, 1);
        assert.deepEqual([r.finished_at, r.outcome], [T + after, want === 'confirmed' ? 'done' : want]);
        assert.equal(audits(w, last).length, want === 'confirmed' ? 2 : 0);
        assert.equal(readFlags(w.db).kill !== null, want === 'confirmed');
      });
    }
  });

  it('another chat, or a chat that is no longer the paired owner: closed as expired, whatever the button; no owner row, no KILL (P)', () => {
    for (const choice of ['confirm', 'cancel'] as const) {
      for (const [what, repaired, by] of [['another id in time', false, OTHER], ['the owner before, after a new pairing', true, OWNER], ['the new owner on the old question', true, OTHER]] as const) {
        withWorld((w) => {
          open(w, 1, 'kill');
          if (repaired) {
            pair(w, OTHER, T + 10);
          }
          const last = newest(w);
          assert.deepEqual(use(w, 1, T + 1_000, choice, by), { kind: 'expired', request: 'kill' }, what);
          assert.deepEqual([rowOf(w, 1).outcome, rowOf(w, 1).confirmed_at], ['expired', null], what);
          assert.deepEqual([audits(w, last), readFlags(w.db).kill], [[], null], what);
        });
      }
    }
  });

  it('Cancel: closed as cancelled; no owner row, no KILL, no order, and the pause stays', () => {
    for (const kind of KINDS) {
      withWorld((w) => {
        position(w, 1);
        w.db.transaction((tx) => pause(tx, T - 1, 'owner-telegram', 'kill'));
        const last = newest(w);
        open(w, 1, kind);
        const flags = readFlags(w.db);
        assert.deepEqual(use(w, 1, T + 1_000, 'cancel'), { kind: 'cancelled', request: kind });
        const r = rowOf(w, 1);
        assert.deepEqual([r.finished_at, r.outcome, r.confirmed_at, r.audit_id], [T + 1_000, 'cancelled', null, null]);
        assert.deepEqual(audits(w, last), []);
        assert.deepEqual(readFlags(w.db), flags);
      });
    }
  });
});

describe('useRequest: a confirm', () => {
  it('kill: the owner row, the request done in the same write, then KILL from telegram with its own row', () => {
    withWorld((w) => {
      open(w, 1, 'panic', T - 5);
      open(w, 2, 'kill');
      const last = newest(w);
      assert.deepEqual(use(w, 2), { kind: 'confirmed', request: 'kill', was: 'set' });
      assert.deepEqual(audits(w, last), ['owner-telegram owner:kill {"request":2}', 'engine engine:kill-set {"source":"telegram"}']);
      const r = rowOf(w, 2);
      assert.deepEqual([r.confirmed_at, r.audit_id, r.finished_at, r.outcome, r.covers_to], [T + 1_000, Number(last + 1n), T + 1_000, 'done', null]);
      assert.deepEqual(readFlags(w.db).kill, { at: T + 1_000, source: 'telegram', auditId: Number(last + 2n) });
      assert.equal(readFlags(w.db).pausedAt, null, 'the pause is the message\'s, not the button\'s');
    });
  });

  it('kill, with KILL set already: the owner row and the request, no second KILL, its first time and source kept', () => {
    for (const source of ['cli', 'sentinel', 'telegram'] as const) {
      withWorld((w) => {
        w.db.transaction((tx) => setKill(tx, T - 9_000, source));
        const was = readFlags(w.db);
        const last = newest(w);
        open(w, 1, 'kill');
        assert.deepEqual(use(w, 1), { kind: 'confirmed', request: 'kill', was: 'already-set' });
        assert.deepEqual(audits(w, last), ['owner-telegram owner:kill {"request":1}']);
        assert.deepEqual(readFlags(w.db), was);
        assert.equal(rowOf(w, 1).outcome, 'done');
      });
    }
  });

  it('panic: every active paper position is counted (opening, open and exiting), closed ones are not; the order runs, its cover is the button\'s time', () => {
    withWorld((w) => {
      position(w, 1, 'opening', T - 300);
      position(w, 2, 'open', T - 200);
      position(w, 3, 'exiting', T - 100);
      position(w, 4, 'closed', T - 50);
      open(w, 1, 'panic');
      const last = newest(w);
      assert.deepEqual(use(w, 1), { kind: 'confirmed', request: 'panic', positions: 3 });
      assert.deepEqual(audits(w, last), ['owner-telegram owner:panic {"request":1}']);
      const r = rowOf(w, 1);
      assert.deepEqual([r.confirmed_at, r.covers_to, r.audit_id, r.finished_at, r.outcome], [T + 1_000, T + 1_000, Number(last + 1n), null, null]);
    });
  });

  it('panic with nothing left to sell: done in the same write, 0 positions, a cover and an owner row all the same', () => {
    withWorld((w) => {
      position(w, 1, 'closed');
      open(w, 1, 'panic');
      const last = newest(w);
      assert.deepEqual(use(w, 1), { kind: 'confirmed', request: 'panic', positions: 0 });
      const r = rowOf(w, 1);
      assert.deepEqual([r.confirmed_at, r.covers_to, r.finished_at, r.outcome], [T + 1_000, T + 1_000, T + 1_000, 'done']);
      assert.equal(audits(w, last).length, 1);
    });
  });

  it('panic with the clock behind: the cover is the newest opening of an active position, whatever its status; a closed one does not count (P201, P)', () => {
    for (const status of ['opening', 'open', 'exiting'] as const) {
      withWorld((w) => {
        position(w, 1, 'open', T - 500);
        position(w, 2, status, T + 9_000);
        position(w, 3, 'closed', T + 30_000);
        open(w, 1, 'panic');
        assert.deepEqual(use(w, 1), { kind: 'confirmed', request: 'panic', positions: 2 });
        assert.deepEqual([rowOf(w, 1).confirmed_at, rowOf(w, 1).covers_to], [T + 1_000, T + 9_000], status);
      });
    }
  });

  it('panic over older orders: every running panic and sell is superseded, by this one; what ended before stays as it ended (P)', () => {
    withWorld((w) => {
      for (const n of [1, 2, 3]) {
        position(w, n);
      }
      open(w, 1, 'sell', T, positionOf(1));
      use(w, 1);
      open(w, 2, 'sell', T, positionOf(2));
      use(w, 2);
      sql(w, "UPDATE owner_requests SET finished_at = ?, outcome = 'gave-up' WHERE id = 2", T + 1_500);
      open(w, 3, 'panic', T + 2_000);
      use(w, 3, T + 2_500);
      assert.deepEqual([rowOf(w, 1).outcome, rowOf(w, 1).finished_at], ['superseded', T + 2_500]);
      open(w, 4, 'sell', T + 3_000, positionOf(3));
      use(w, 4, T + 3_500);
      const ended = rowOf(w, 2);
      open(w, 5, 'panic', T + 4_000);
      assert.deepEqual(use(w, 5, T + 4_500), { kind: 'confirmed', request: 'panic', positions: 3 });
      assert.deepEqual(rows(w).map((r) => [r.outcome, r.finished_at]), [['superseded', T + 2_500], ['gave-up', T + 1_500], ['superseded', T + 4_500], ['superseded', T + 4_500], [null, null]]);
      assert.deepEqual(rowOf(w, 2), ended);
    });
  });

  it('sell: the order runs; an older sell of the same position is superseded, a sell of another one and a running panic stay', () => {
    withWorld((w) => {
      position(w, 1);
      position(w, 2);
      open(w, 1, 'panic');
      use(w, 1);
      open(w, 2, 'sell', T, positionOf(1));
      use(w, 2);
      open(w, 3, 'sell', T, positionOf(2));
      use(w, 3);
      open(w, 4, 'sell', T + 2_000, positionOf(1));
      const last = newest(w);
      assert.deepEqual(use(w, 4, T + 2_500), { kind: 'confirmed', request: 'sell', positionId: positionOf(1), closed: false });
      assert.deepEqual(audits(w, last), ['owner-telegram owner:sell {"request":4}']);
      assert.deepEqual(rows(w).map((r) => r.outcome), [null, 'superseded', null, null]);
      const r = rowOf(w, 4);
      assert.deepEqual([r.confirmed_at, r.covers_to, r.audit_id, r.position_id], [T + 2_500, null, Number(last + 1n), positionOf(1)]);
    });
  });

  it('sell of a position that closed meanwhile: done in the same write, closed; its owner row is there, an older sell of it is superseded', () => {
    withWorld((w) => {
      position(w, 1);
      open(w, 1, 'sell');
      use(w, 1);
      open(w, 2, 'sell');
      move(w, 1, 'closed', T + 900);
      const last = newest(w);
      assert.deepEqual(use(w, 2), { kind: 'confirmed', request: 'sell', positionId: positionOf(1), closed: true });
      assert.deepEqual(rows(w).map((r) => [r.outcome, r.finished_at]), [['superseded', T + 1_000], ['done', T + 1_000]]);
      assert.equal(audits(w, last).length, 1);
    });
  });

  it('unpause: one owner row for the request and the flag; KILL, a halt and a running panic are as they were (P)', () => {
    withWorld((w) => {
      position(w, 1);
      w.db.transaction((tx) => pause(tx, T - 5_000, 'owner-telegram', 'panic'));
      w.db.transaction((tx) => setKill(tx, T - 4_000, 'cli'));
      w.db.transaction((tx) => setHalt(tx, 'disk-db', T - 3_000));
      open(w, 1, 'panic');
      use(w, 1);
      const [kill, halts, panic] = [readFlags(w.db).kill, readHalts(w.db), rowOf(w, 1)];
      open(w, 2, 'unpause');
      const last = newest(w);
      assert.deepEqual(use(w, 2), { kind: 'confirmed', request: 'unpause' });
      assert.deepEqual(audits(w, last).map((a) => a.split(' ').slice(0, 2).join(' ')), ['owner-telegram owner:unpause']);
      const r = rowOf(w, 2);
      assert.deepEqual([r.confirmed_at, r.audit_id, r.finished_at, r.outcome], [T + 1_000, Number(last + 1n), T + 1_000, 'done']);
      assert.equal(readFlags(w.db).pausedAt, null);
      assert.deepEqual([readFlags(w.db).kill, readHalts(w.db), rowOf(w, 1)], [kill, halts, panic]);
    });
  });

  it('unpause with no pause: closed as cancelled, not-paused, no owner row; it counts as no change', () => {
    withWorld((w) => {
      open(w, 1, 'unpause');
      const last = newest(w);
      const flags = readFlags(w.db);
      assert.deepEqual(use(w, 1), { kind: 'not-paused' });
      assert.deepEqual([rowOf(w, 1).outcome, rowOf(w, 1).confirmed_at], ['cancelled', null]);
      assert.deepEqual([audits(w, last), readFlags(w.db)], [[], flags]);
      assert.equal(confirmedUnpauses(w.db, 0), 0);
    });
  });
});

describe('useRequest is one transaction: a throw after each write leaves nothing (P)', () => {
  /** A world just before the press of question 9, the richest of its kind. */
  const before = (kind: RequestKind): Db => {
    const db = migratedDb();
    const w = overDb(db);
    pair(w);
    position(w, 1);
    position(w, 2);
    w.db.transaction((tx) => pause(tx, T - 5_000, 'owner-telegram', 'pause'));
    for (const [n, id] of [[1, positionOf(1)], [2, positionOf(2)]] as const) {
      open(w, n, 'sell', T, id);
      use(w, n, T + n);
    }
    audit(w, 'engine:halt-set');
    open(w, 9, kind, T + 10);
    return db;
  };

  for (const kind of KINDS) {
    it(`${kind}: at every statement and with every fault, and after the last one`, () => {
      const probe = before(kind);
      const counting = faulty(probe, 0, 'io');
      assert.equal(counting.db.transaction((tx) => useRequest(tx, T + 20, OWNER, tapOf(9))).kind, 'confirmed');
      const total = counting.statements();
      assert.ok(total >= 4, `${total} statements`);
      probe.close();
      const db = before(kind);
      const was = dump(db);
      for (let k = 1; k <= total; k += 1) {
        for (const code of FAULT_CODES) {
          storageError(() => faulty(db, k, code).db.transaction((tx) => useRequest(tx, T + 20, OWNER, tapOf(9))), code);
          assert.equal(dump(db), was, `statement ${k}, ${code}`);
        }
      }
      assert.throws(() =>
        db.transaction((tx) => {
          useRequest(tx, T + 20, OWNER, tapOf(9));
          throw new Error('after the last write');
        }),
      );
      assert.equal(dump(db), was, 'after the last write');
      assert.equal(db.transaction((tx) => useRequest(tx, T + 20, OWNER, tapOf(9))).kind, 'confirmed', 'and the press still works');
      db.close();
    });
  }
});

describe('the unpause and the limit of 3 changes', () => {
  it('supersedeUnpause closes an open unpause question and no other, and says how many', () => {
    withWorld((w) => {
      position(w, 1);
      const close = (at: number): number => w.db.transaction((tx) => supersedeUnpause(tx, at));
      assert.equal(close(T), 0, 'nothing there');
      for (const [i, kind] of (['kill', 'panic', 'sell'] as const).entries()) {
        open(w, i + 1, kind);
        unchanged(w, kind, () => assert.equal(close(T + 5), 0));
      }
      open(w, 4, 'unpause');
      assert.equal(close(T + 5), 1);
      assert.deepEqual([rowOf(w, 4).outcome, rowOf(w, 4).finished_at], ['superseded', T + 5]);
      unchanged(w, 'a second time', () => assert.equal(close(T + 6), 0));
    });
  });

  it('confirmedUnpauses counts the confirmed ones since a time, that time included (R519); no kill, no cancelled one, none that found no pause', () => {
    withWorld((w) => {
      position(w, 1);
      for (const n of [1, 2, 3]) {
        w.db.transaction((tx) => pause(tx, T + n * 1_000, 'owner-telegram', 'pause'));
        open(w, n, 'unpause', T + n * 1_000);
        use(w, n, T + n * 1_000 + 1);
      }
      w.db.transaction((tx) => pause(tx, T + 9_000, 'owner-telegram', 'pause'));
      open(w, 4, 'unpause', T + 9_000);
      use(w, 4, T + 9_001, 'cancel');
      open(w, 5, 'kill', T + 9_000);
      use(w, 5, T + 9_001);
      open(w, 6, 'unpause', T + 9_000);
      const since = (at: number): number => confirmedUnpauses(w.db, at);
      assert.deepEqual([since(0), since(T + 1_001), since(T + 1_002), since(T + 3_001), since(T + 3_002)], [3, 3, 2, 1, 0]);
    });
  });
});
