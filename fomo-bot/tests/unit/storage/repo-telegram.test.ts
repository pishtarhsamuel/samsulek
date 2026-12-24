// Telegram's records as the bot reads and writes them (docs/ENGINE_DESIGN.md s.1.1, s.7, s.29, s.30; step 8g part 2):
// - storage/repo-pairing.ts (the server's terminal only): a new pairing code, stored as its sha256 after the server's
//   own `server:pair-code` row; a new code replaces a pending one; re-pairing leaves the owner until a claim;
// - storage/repo-telegram.ts (the Telegram loop and the owner's handler only): the claim, compared in constant time,
//   five wrong tries in total burn the code, ten minutes, the owner's `owner:pair` row only after a matching claim;
//   the update offset; the owner's confirmations (bound to the owner's chat and one action, single use, 60 s, the
//   nonce compared in constant time); the outbox (texts checked again, alerts coalesced, at most 500 queued, sent or
//   dropped once); the prune. Each refusal leaves nothing written. Written before both files.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkOwner, pairClaimOf, pairCodeFrom, pairCodeHash, type OwnerUpdate, type PairClaim } from '../../../src/telegram/auth.ts';
import type { DecodedUpdate } from '../../../src/telegram/updates.ts';
import { newPairingCode } from '../../../src/storage/repo-pairing.ts';
import {
  TELEGRAM_RULES,
  claimPairing,
  confirmedSince,
  markRejected,
  markSent,
  dropOldLife,
  nextToSend,
  openConfirmation,
  pruneTelegram,
  queueAlert,
  queueReply,
  readOffset,
  readOutboxCounts,
  readOwnerId,
  readPairing,
  storeOffset,
  supersedeConfirmations,
  useConfirmation,
  type ConfirmAction,
} from '../../../src/storage/repo-telegram.ts';
import { openRequest, useRequest } from '../../../src/storage/repo-owner-requests.ts';
import { overDb, position } from './requests-world.ts';
import { verifyAuditChain } from '../../../src/storage/repo-audit.ts';
import { SCHEMA_V3_COPIES } from '../../../src/storage/schema-v3.ts';
import type { Db } from '../../../src/storage/sqlite.ts';
import path from 'node:path';
import { TEST_NOW, count, dump, migratedDb, removeDir, storageError, tamper, tempDir } from './helpers.ts';

const T = TEST_NOW;
const OWNER = 4_242n;
const STRANGER = 777n;
const MIN = 60_000;
const DAY = 86_400_000;
const CODE = 'abcdefgh2345';
const OTHER_CODE = 'zyxwvuts7654';
const NONCE = (n: number): string => `cf_${n.toString(16).padStart(32, '0')}`;

function withDb(fn: (db: Db) => void): void {
  const db = migratedDb();
  try {
    fn(db);
  } finally {
    db.close();
  }
}

const audits = (db: Db): string[] =>
  db.all('SELECT actor, action, detail_json FROM audit_log ORDER BY id').map((r) => `${String(r['actor'])} ${String(r['action'])} ${String(r['detail_json'])}`);

/** `/pair CODE` from a person in their private chat, through the real decoder's shape and the real check. */
function claimOf(code: string, from = OWNER): PairClaim {
  const u: DecodedUpdate = Object.freeze({ kind: 'message', updateId: 1, chatId: from, privateChat: true, from: Object.freeze({ id: from, isBot: false }), text: `/pair ${code}`, foreign: false });
  const c = pairClaimOf(u);
  assert.ok(c.ok);
  return c.claim;
}

/** A press of the owner's button, through the real check. */
function tapOf(nonce: string, choice: 'c' | 'x' = 'c', owner = OWNER): Extract<OwnerUpdate, { kind: 'tap' }> {
  const u: DecodedUpdate = Object.freeze({ kind: 'callback', updateId: 2, queryId: 'q1', from: Object.freeze({ id: owner, isBot: false }), chatId: owner, data: `${choice}:${nonce}` });
  const c = checkOwner(u, owner);
  assert.ok(c.ok && c.update.kind === 'tap');
  return c.update;
}

const issue = (db: Db, code = CODE, at = T): ReturnType<typeof newPairingCode> => db.transaction((tx) => newPairingCode(tx, at, pairCodeHash(code)));
const claim = (db: Db, code = CODE, at = T + 1_000, from = OWNER): ReturnType<typeof claimPairing> => db.transaction((tx) => claimPairing(tx, at, claimOf(code, from)));

function paired(db: Db, owner = OWNER): void {
  issue(db);
  assert.equal(claim(db, CODE, T + 1_000, owner).kind, 'paired');
}

/** The call is refused with `code`, and the database is exactly as before. */
function refusedUnchanged(db: Db, code: 'bad-param' | 'row-count', fn: () => unknown): void {
  const before = dump(db);
  storageError(fn, code);
  assert.equal(dump(db), before);
}

// ---------------------------------------------------------------- the pairing code (repo-pairing.ts)

describe('a new pairing code (the server\'s terminal): its sha256 after the server\'s own row', () => {
  it('stores only the sha256, issued now, ten minutes, no tries, and writes server:pair-code first', () => {
    withDb((db) => {
      assert.deepEqual(issue(db), { repair: false, issuedAt: T, expiresAt: T + 10 * MIN });
      assert.deepEqual(readPairing(db), { ownerId: null, pairedAt: null, code: { issuedAt: T, expiresAt: T + 10 * MIN, wrongTries: 0 } });
      const stored = db.get('SELECT code_hash FROM telegram_auth')?.['code_hash'];
      assert.equal(stored, createHash('sha256').update(CODE).digest('hex'));
      assert.ok(!JSON.stringify(dump(db)).includes(CODE), 'the code itself is stored nowhere');
      assert.deepEqual(audits(db), ['owner-server server:pair-code {"repair":false}']);
      assert.equal(verifyAuditChain(db).rows, 1);
    });
  });

  it('a new code replaces a pending one: the old code no longer pairs, the tries start again', () => {
    withDb((db) => {
      issue(db);
      assert.equal(claim(db, OTHER_CODE).kind, 'wrong');
      issue(db, OTHER_CODE, T + 5_000);
      assert.deepEqual(readPairing(db).code, { issuedAt: T + 5_000, expiresAt: T + 5_000 + 10 * MIN, wrongTries: 0 });
      assert.equal(claim(db, CODE, T + 6_000).kind, 'wrong');
      assert.equal(claim(db, OTHER_CODE, T + 7_000).kind, 'paired');
    });
  });

  it('while an owner is paired it is a re-pairing: the owner stays until a claim matches', () => {
    withDb((db) => {
      paired(db);
      assert.deepEqual(issue(db, OTHER_CODE, T + 5_000), { repair: true, issuedAt: T + 5_000, expiresAt: T + 5_000 + 10 * MIN });
      assert.equal(readOwnerId(db), OWNER);
      assert.ok(audits(db).at(-1)?.endsWith('server:pair-code {"repair":true}'));
    });
  });

  it('refuses, with nothing written, anything but 32 bytes, the pending code again, or a bad time', () => {
    withDb((db) => {
      issue(db);
      for (const bad of [new Uint8Array(31), new Uint8Array(33), 'a'.repeat(64), [...new Uint8Array(32)], null]) {
        refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => newPairingCode(tx, T, bad as unknown as Uint8Array)));
      }
      refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => newPairingCode(tx, T + 1, pairCodeHash(CODE)))); // the same code again
      refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => newPairingCode(tx, -1, pairCodeHash(OTHER_CODE))));
      refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => newPairingCode(tx, 1.5, pairCodeHash(OTHER_CODE))));
    });
  });

  it('a code made the way the server makes it (8 random bytes) pairs', () => {
    withDb((db) => {
      const code = pairCodeFrom(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
      issue(db, code);
      assert.equal(claim(db, code.toUpperCase()).kind, 'paired'); // read in any case
    });
  });
});

// ---------------------------------------------------------------- the claim (repo-telegram.ts)

describe('the pairing claim: constant time, ten minutes, five wrong tries in total, owner:pair only after a match', () => {
  it('without a pending code nothing is written', () => {
    withDb((db) => {
      const before = dump(db);
      assert.deepEqual(claim(db), { kind: 'no-code' });
      assert.equal(dump(db), before);
    });
  });

  it('a matching claim stores the sender, burns the code and writes the owner\'s row from Telegram', () => {
    withDb((db) => {
      issue(db);
      assert.deepEqual(claim(db), { kind: 'paired', repair: false, previousOwner: null });
      assert.deepEqual(readPairing(db), { ownerId: OWNER, pairedAt: T + 1_000, code: null });
      assert.equal(readOwnerId(db), OWNER);
      assert.deepEqual(audits(db), ['owner-server server:pair-code {"repair":false}', 'owner-telegram owner:pair {"repair":false}']);
      assert.equal(verifyAuditChain(db).rows, 2);
      assert.deepEqual(claim(db, CODE, T + 2_000, STRANGER), { kind: 'no-code' }); // burned: never twice
      assert.equal(readOwnerId(db), OWNER);
    });
  });

  it('five wrong tries in total, from anyone, burn the code; the right code then pairs no one', () => {
    withDb((db) => {
      issue(db);
      const tries = [OWNER, STRANGER, 5n, 6n].map((from, i) => claim(db, OTHER_CODE, T + 1_000 + i, from));
      assert.deepEqual(tries, [4, 3, 2, 1].map((left) => ({ kind: 'wrong', triesLeft: left })));
      assert.equal(readPairing(db).code?.wrongTries, 4);
      assert.deepEqual(claim(db, OTHER_CODE, T + 2_000, STRANGER), { kind: 'burned' });
      assert.deepEqual(readPairing(db), { ownerId: null, pairedAt: null, code: null });
      assert.deepEqual(claim(db, CODE, T + 3_000), { kind: 'no-code' });
      assert.equal(readOwnerId(db), null);
      assert.ok(!audits(db).some((a) => a.includes('owner:pair')));
    });
  });

  it('a hash that differs in its first or its last byte is wrong (the whole hash is compared)', () => {
    withDb((db) => {
      issue(db);
      for (const at of [0, 31]) {
        const c = claimOf(CODE);
        const hash = Uint8Array.from(c.codeHash);
        hash[at] = (hash[at] ?? 0) ^ 1;
        const forged = Object.freeze({ ...c, codeHash: hash }) as PairClaim; // a test may forge the brand: the store must still compare
        assert.equal(db.transaction((tx) => claimPairing(tx, T + 1_000, forged)).kind, 'wrong');
      }
    });
  });

  it('only within its ten minutes: at the expiry, or before the issue (a clock behind), it is burned as expired', () => {
    withDb((db) => {
      issue(db);
      assert.deepEqual(claim(db, CODE, T + 10 * MIN), { kind: 'expired' });
      assert.equal(readPairing(db).code, null);
      issue(db, OTHER_CODE, T + 20 * MIN);
      assert.deepEqual(claim(db, OTHER_CODE, T + 20 * MIN - 1), { kind: 'expired' });
      issue(db, CODE, T + 40 * MIN);
      assert.equal(claim(db, CODE, T + 50 * MIN - 1).kind, 'paired'); // the last millisecond
      assert.ok(!audits(db).slice(0, -1).some((a) => a.includes('owner:pair')));
    });
  });

  it('re-pairing: a new code from the server, claimed from another account, replaces the owner and says who was before', () => {
    withDb((db) => {
      paired(db);
      assert.deepEqual(claim(db, CODE, T + 2_000, STRANGER), { kind: 'no-code' }); // no code: a stranger cannot take over
      issue(db, OTHER_CODE, T + 5_000);
      assert.deepEqual(claim(db, OTHER_CODE, T + 6_000, STRANGER), { kind: 'paired', repair: true, previousOwner: OWNER });
      assert.equal(readOwnerId(db), STRANGER);
      assert.ok(audits(db).at(-1)?.endsWith('owner-telegram owner:pair {"repair":true}'));
    });
  });

  it('refuses, with nothing written, a claim that is not one, an id out of range, a hash of another size, a bad time', () => {
    withDb((db) => {
      issue(db);
      const c = claimOf(CODE);
      const bad = [
        null,
        { ...c, kind: 'text' },
        { ...c, kind: 'tap' },
        { fromId: c.fromId, codeHash: c.codeHash },
        { ...c, fromId: 0n },
        { ...c, fromId: 2n ** 42n },
        { ...c, fromId: 42 },
        { ...c, codeHash: new Uint8Array(31) },
        { ...c, codeHash: 'x'.repeat(32) },
      ];
      for (const b of bad) {
        refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => claimPairing(tx, T + 1_000, b as unknown as PairClaim)));
      }
      refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => claimPairing(tx, -5, c)));
      // a getter on the claim runs once at most: what is checked is what is used
      let reads = 0;
      const sly = Object.freeze({
        kind: 'pair',
        get fromId(): bigint {
          reads += 1;
          return reads === 1 ? OWNER : STRANGER;
        },
        codeHash: c.codeHash,
      }) as unknown as PairClaim;
      db.transaction((tx) => claimPairing(tx, T + 1_000, sly));
      assert.equal(readOwnerId(db), OWNER);
      assert.equal(reads, 1);
    });
  });

  it('readPairing never hands out the code\'s hash', () => {
    withDb((db) => {
      issue(db);
      const view = readPairing(db);
      assert.ok(Object.isFrozen(view) && Object.isFrozen(view.code));
      assert.ok(!JSON.stringify(view, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)).includes(createHash('sha256').update(CODE).digest('hex')));
    });
  });
});

// ---------------------------------------------------------------- the offset

describe('the update offset: stored before a batch is handled, lower than before too', () => {
  it('is null until the first batch, then any offset from 0 to the largest update id + 1', () => {
    withDb((db) => {
      assert.equal(readOffset(db), null);
      for (const v of [500, SCHEMA_V3_COPIES.maxOffset, 0, 17]) {
        db.transaction((tx) => storeOffset(tx, T, v));
        assert.equal(readOffset(db), v);
      }
      for (const bad of [-1, SCHEMA_V3_COPIES.maxOffset + 1, 1.5, Number.NaN, '5', 5n]) {
        refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => storeOffset(tx, T, bad as unknown as number)));
      }
    });
  });
});

// ---------------------------------------------------------------- confirmations

const SET: ConfirmAction = Object.freeze({ kind: 'set', path: 'risk.perTradeBps', value: 150n });
const open = (db: Db, nonce: string, action: ConfirmAction = SET, at = T + 10_000, owner = OWNER): void =>
  db.transaction((tx) => openConfirmation(tx, at, owner, nonce, action));
const use = (db: Db, nonce: string, at: number, choice: 'c' | 'x' = 'c', owner = OWNER): ReturnType<typeof useConfirmation> =>
  db.transaction((tx) => useConfirmation(tx, at, owner, tapOf(nonce, choice, owner)));
const outcomes = (db: Db): string[] => db.all('SELECT outcome FROM confirmations ORDER BY created_at, nonce').map((r) => String(r['outcome']));

describe('confirmations: the paired owner\'s chat, one action, single use, 60 seconds', () => {
  it('a confirmed tap within 60 s hands back exactly the action it was opened for, once', () => {
    withDb((db) => {
      paired(db);
      open(db, NONCE(1));
      assert.deepEqual(use(db, NONCE(1), T + 10_000 + MIN - 1), { kind: 'confirmed', action: SET });
      assert.deepEqual(use(db, NONCE(1), T + 10_001), { kind: 'unknown' }); // single use
      assert.deepEqual(outcomes(db), ['confirmed']);
      for (const action of [{ kind: 'rollback' }, { kind: 'resume', which: 'peak' }, { kind: 'resume', which: 'streak' }, { kind: 'set', path: 'exits.trailBps', value: 0n }] as const) {
        open(db, NONCE(2), action, T + 20_000);
        const got = use(db, NONCE(2), T + 20_000);
        assert.deepEqual(got, { kind: 'confirmed', action });
        db.transaction((tx) => pruneTelegram(tx, T + 20_000 + DAY + 1)); // the nonce may come again only once its row is gone
      }
    });
  });

  it('a cancel closes it; a tap at 60 s, before it was opened, or after a re-pairing is expired; an unknown nonce changes nothing', () => {
    withDb((db) => {
      paired(db);
      open(db, NONCE(1));
      assert.deepEqual(use(db, NONCE(1), T + 10_000, 'x'), { kind: 'cancelled' });
      open(db, NONCE(2), SET, T + 20_000);
      assert.deepEqual(use(db, NONCE(2), T + 20_000 + MIN), { kind: 'expired' });
      open(db, NONCE(3), SET, T + 30_000);
      assert.deepEqual(use(db, NONCE(3), T + 29_999), { kind: 'expired' }); // a clock behind
      open(db, NONCE(4), SET, T + 40_000);
      const before = dump(db);
      assert.deepEqual(use(db, NONCE(5), T + 40_000), { kind: 'unknown' });
      assert.equal(dump(db), before);
      issue(db, OTHER_CODE, T + 41_000);
      assert.equal(claim(db, OTHER_CODE, T + 42_000, STRANGER).kind, 'paired');
      assert.deepEqual(use(db, NONCE(4), T + 43_000, 'c', STRANGER), { kind: 'expired' }); // bound to the old owner's chat
      assert.deepEqual(outcomes(db), ['cancelled', 'expired', 'expired', 'expired']);
    });
  });

  it('a tap checked against another id than the paired one is expired, never confirmed', () => {
    withDb((db) => {
      paired(db);
      open(db, NONCE(1));
      assert.deepEqual(use(db, NONCE(1), T + 10_000, 'c', STRANGER), { kind: 'expired' });
      // the loop still holding the old owner's id after a re-pairing: the row's chat and that id agree, the store does not
      open(db, NONCE(2), SET, T + 20_000);
      issue(db, OTHER_CODE, T + 21_000);
      assert.equal(claim(db, OTHER_CODE, T + 22_000, STRANGER).kind, 'paired');
      assert.deepEqual(use(db, NONCE(2), T + 23_000, 'c', OWNER), { kind: 'expired' });
    });
  });

  it('one open at a time: a new one supersedes the old, whose tap is then unknown', () => {
    withDb((db) => {
      paired(db);
      open(db, NONCE(1));
      open(db, NONCE(2), { kind: 'rollback' }, T + 11_000);
      assert.deepEqual(use(db, NONCE(1), T + 12_000), { kind: 'unknown' });
      assert.deepEqual(use(db, NONCE(2), T + 12_000), { kind: 'confirmed', action: { kind: 'rollback' } });
      assert.deepEqual(outcomes(db), ['superseded', 'confirmed']);
    });
  });

  it('counts the confirmed actions since a time (the 3 in 10 minutes rule)', () => {
    withDb((db) => {
      paired(db);
      for (let i = 1; i <= 4; i += 1) {
        open(db, NONCE(i), SET, T + i * MIN);
        use(db, NONCE(i), T + i * MIN + 1, i === 3 ? 'x' : 'c');
      }
      assert.equal(confirmedSince(db, T), 3);
      assert.equal(confirmedSince(db, T + 2 * MIN + 1), 2);
      assert.equal(confirmedSince(db, T + 5 * MIN), 0);
    });
  });

  it('supersedeConfirmations closes the open one as superseded, says how many, and leaves the closed ones and the owner\'s requests (step 3k-2, P202)', () => {
    withDb((db) => {
      paired(db);
      const supersede = (at: number): number => db.transaction((tx) => supersedeConfirmations(tx, at));
      assert.equal(supersede(T), 0);
      open(db, NONCE(1));
      use(db, NONCE(1), T + 10_001);
      open(db, NONCE(2), { kind: 'rollback' }, T + 20_000);
      db.transaction((tx) => openRequest(tx, T + 20_000, OWNER, NONCE(50), { kind: 'kill', positionId: null }));
      const request = db.all('SELECT * FROM owner_requests');
      const chain = count(db, 'audit_log');
      assert.equal(supersede(T + 20_005), 1);
      assert.deepEqual(outcomes(db), ['confirmed', 'superseded']);
      assert.equal(db.get('SELECT closed_at FROM confirmations WHERE nonce = ?', NONCE(2))?.['closed_at'], BigInt(T + 20_005));
      assert.deepEqual(db.all('SELECT * FROM owner_requests'), request);
      assert.equal(count(db, 'audit_log'), chain);
      const before = dump(db);
      assert.deepEqual(use(db, NONCE(2), T + 20_006), { kind: 'unknown' });
      assert.equal(supersede(T + 20_007), 0);
      assert.equal(dump(db), before);
      refusedUnchanged(db, 'bad-param', () => supersede(-1));
    });
  });

  it('refuses to open, with nothing written: nobody paired, another owner id, a bad nonce, a bad action', () => {
    withDb((db) => {
      refusedUnchanged(db, 'bad-param', () => open(db, NONCE(1))); // nobody is paired
      paired(db);
      refusedUnchanged(db, 'bad-param', () => open(db, NONCE(1), SET, T + 10_000, STRANGER));
      for (const bad of ['cf_' + '0'.repeat(31), NONCE(1).toUpperCase(), 'sd_' + '0'.repeat(32), 42]) {
        refusedUnchanged(db, 'bad-param', () => open(db, bad as string));
      }
      const actions: unknown[] = [
        null,
        { kind: 'kill' },
        { kind: 'set', path: 'risk', value: 1n },
        { kind: 'set', path: 'risk.perTradeBps', value: -1n },
        { kind: 'set', path: 'risk.perTradeBps', value: 2n ** 64n },
        { kind: 'set', path: 'risk.perTradeBps', value: 150 },
        { kind: 'resume', which: 'kill' },
        { kind: 'resume' },
      ];
      for (const a of actions) {
        refusedUnchanged(db, 'bad-param', () => open(db, NONCE(1), a as ConfirmAction));
      }
      open(db, NONCE(1));
      refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => useConfirmation(tx, T + 10_000, OWNER, { kind: 'text', text: 'x' } as unknown as Extract<OwnerUpdate, { kind: 'tap' }>)));
    });
  });
});

// ---------------------------------------------------------------- the outbox

const alert = (db: Db, code: string, at: number, severity: 'info' | 'warn' | 'bug' | 'fatal' = 'warn', text = `alert ${code}`): string =>
  db.transaction((tx) => queueAlert(tx, at, { code, severity, text }));
const reply = (db: Db, code: string, at: number, text = `reply ${code}`, confirmNonce: string | null = null): void =>
  db.transaction((tx) => queueReply(tx, at, { code, text, confirmNonce }));
const sendNext = (db: Db, at: number): string | null => {
  const row = nextToSend(db, at);
  if (row === null) {
    return null;
  }
  db.transaction((tx) => markSent(tx, at, row.id));
  return `${row.code}x${row.count}`;
};

describe('the outbox: texts checked again, alerts coalesced, at most 500 queued, sent or dropped once', () => {
  it('a reply and an alert are queued, handed out once, and marked sent', () => {
    withDb((db) => {
      paired(db);
      open(db, NONCE(1));
      reply(db, 'reply-set', T, 'Set risk.perTradeBps to 150?', NONCE(1));
      alert(db, 'exit-blocked', T);
      const first = nextToSend(db, T);
      assert.deepEqual({ ...first, id: 0 }, { id: 0, kind: 'reply', severity: null, code: 'reply-set', text: 'Set risk.perTradeBps to 150?', count: 1, confirmNonce: NONCE(1) });
      assert.ok(Object.isFrozen(first));
      db.transaction((tx) => markSent(tx, T, first?.id ?? 0));
      assert.equal(sendNext(db, T), 'exit-blockedx1');
      assert.equal(nextToSend(db, T), null);
      storageError(() => db.transaction((tx) => markSent(tx, T, first?.id ?? 0)), 'row-count'); // never twice
      assert.deepEqual(readOutboxCounts(db), { queued: 0, overflow: 0, rejected: 0 });
    });
  });

  it('the most urgent first: fatal, then replies, then bug, warn and info, each in order', () => {
    withDb((db) => {
      alert(db, 'i1', T, 'info');
      alert(db, 'w1', T, 'warn');
      reply(db, 'r1', T);
      alert(db, 'b1', T, 'bug');
      alert(db, 'f1', T, 'fatal');
      alert(db, 'w2', T, 'warn');
      reply(db, 'r2', T);
      const order: (string | null)[] = [];
      for (let i = 0; i < 8; i += 1) {
        order.push(sendNext(db, T));
      }
      assert.deepEqual(order, ['f1x1', 'r1x1', 'r2x1', 'b1x1', 'w1x1', 'w2x1', 'i1x1', null]);
    });
  });

  it('one code and severity: counted while it waits, and at most one message in 10 minutes after it was sent', () => {
    withDb((db) => {
      assert.equal(alert(db, 'exit-blocked', T), 'queued');
      assert.equal(alert(db, 'exit-blocked', T + 1_000), 'coalesced');
      assert.equal(alert(db, 'exit-blocked', T + 1_000, 'bug'), 'queued'); // another severity is another line
      assert.equal(sendNext(db, T + 2_000), 'exit-blockedx1'); // bug first
      assert.equal(sendNext(db, T + 2_000), 'exit-blockedx2');
      assert.equal(alert(db, 'exit-blocked', T + 3_000), 'queued'); // held: the last one went out at T + 2 s
      assert.equal(alert(db, 'exit-blocked', T + 4_000), 'coalesced');
      assert.equal(nextToSend(db, T + 2_000 + 10 * MIN - 1), null);
      assert.equal(sendNext(db, T + 2_000 + 10 * MIN), 'exit-blockedx2');
      assert.equal(alert(db, 'exit-blocked', T + 2_000 + 21 * MIN), 'queued'); // 10 minutes after the last send: due now
      assert.equal(sendNext(db, T + 2_000 + 21 * MIN), 'exit-blockedx1');
      // a reply is never coalesced
      reply(db, 'r1', T + 30 * MIN);
      reply(db, 'r1', T + 30 * MIN);
      assert.equal(readOutboxCounts(db).queued, 2);
    });
  });

  it('one code, severity and text: another text (another position) is another message, counted and held for itself (step 3k-2, P)', () => {
    withDb((db) => {
      const [a, b] = ['Exit blocked.\nPosition: one', 'Exit blocked.\nPosition: two'];
      const send = (at: number): string | null => {
        const row = nextToSend(db, at);
        if (row === null) {
          return null;
        }
        db.transaction((tx) => markSent(tx, at, row.id));
        return `${row.text.slice(-3)}x${row.count}`;
      };
      assert.equal(alert(db, 'exit-blocked', T, 'warn', a), 'queued');
      assert.equal(alert(db, 'exit-blocked', T + 1, 'warn', b), 'queued');
      assert.equal(alert(db, 'exit-blocked', T + 2, 'warn', b), 'coalesced');
      assert.equal(alert(db, 'exit-blocked', T + 3, 'warn', a), 'coalesced');
      assert.equal(alert(db, 'exit-blocked', T + 4, 'warn', b), 'coalesced');
      assert.deepEqual([send(T + 1_000), send(T + 1_000), send(T + 1_000)], ['onex2', 'twox3', null]);
      // the ten minutes after a send hold only the same text; a new one goes out at once
      assert.equal(alert(db, 'exit-blocked', T + 2_000, 'warn', a), 'queued');
      assert.equal(alert(db, 'exit-blocked', T + 2_000, 'warn', 'Exit blocked.\nPosition: new'), 'queued');
      assert.deepEqual([send(T + 2_000), send(T + 2_000)], ['newx1', null]);
      assert.equal(send(T + 1_000 + 10 * MIN - 1), null);
      assert.equal(send(T + 1_000 + 10 * MIN), 'onex1');
    });
  });

  it('a reply carries the nonce of an open question of either table, and of nothing else (step 3k-2)', () => {
    withDb((db) => {
      paired(db);
      db.transaction((tx) => openRequest(tx, T + 10_000, OWNER, NONCE(50), { kind: 'kill', positionId: null }));
      reply(db, 'kill', T + 10_000, 'Set KILL too?', NONCE(50));
      open(db, NONCE(1));
      reply(db, 'reply-set', T + 10_000, 'Set it?', NONCE(1));
      assert.deepEqual([nextToSend(db, T + 10_000)?.confirmNonce, count(db, 'outbox')], [NONCE(50), 2n]);
      refusedUnchanged(db, 'bad-param', () => reply(db, 'kill', T + 10_000, 'Set KILL too?', NONCE(51))); // in neither table
      const press = tapOf(NONCE(50));
      assert.equal(db.transaction((tx) => useRequest(tx, T + 10_001, OWNER, press)).kind, 'confirmed');
      refusedUnchanged(db, 'bad-param', () => reply(db, 'kill', T + 10_002, 'Set KILL too?', NONCE(50))); // used
      use(db, NONCE(1), T + 10_003);
      refusedUnchanged(db, 'bad-param', () => reply(db, 'reply-set', T + 10_004, 'Set it?', NONCE(1)));
      // an order that still runs is no open question either: no second pair of buttons for it
      position(overDb(db), 1);
      db.transaction((tx) => openRequest(tx, T + 20_000, OWNER, NONCE(52), { kind: 'panic', positionId: null }));
      const panic = tapOf(NONCE(52));
      assert.deepEqual(db.transaction((tx) => useRequest(tx, T + 20_001, OWNER, panic)), { kind: 'confirmed', request: 'panic', positions: 1 });
      refusedUnchanged(db, 'bad-param', () => reply(db, 'panic', T + 20_002, 'Sell all?', NONCE(52)));
    });
  });

  const STALE = [['bot-started', 'info'], ['bot-stopped', 'info'], ['bot-stopped-open', 'warn']] as const;
  const LIFE = [...STALE, ['run-lock-lost', 'fatal'], ['uncaught', 'fatal']] as const;

  it('a start and a stop are due at once, whenever the last one was sent; another alert waits its ten minutes (s.24.28, P289, P)', () => {
    withDb((db) => {
      assert.deepEqual([...TELEGRAM_RULES.lifeCodes].sort(), LIFE.map(([code]) => code).sort());
      assert.ok(Object.isFrozen(TELEGRAM_RULES.lifeCodes));
      for (const [code, severity] of [...LIFE, ['recover-failed', 'warn'] as const]) {
        assert.equal(alert(db, code, T, severity), 'queued');
        assert.equal(sendNext(db, T), `${code}x1`);
        assert.equal(alert(db, code, T + 1_000, severity), 'queued', code);
        assert.equal(alert(db, code, T + 1_000, severity), 'coalesced', `${code}: one that waits is counted up`);
        if (code === 'recover-failed') {
          assert.equal(nextToSend(db, T + 10 * MIN - 1), null);
          assert.equal(sendNext(db, T + 10 * MIN), `${code}x2`);
        } else {
          assert.equal(sendNext(db, T + 1_000), `${code}x2`, code);
        }
      }
    });
  });

  it('dropOldLife: every waiting `bot-started` and `bot-stopped...` alert, and nothing else: no reply, no sent one, not why a run died, no other code (s.24.28, P289, P)', () => {
    withDb((db) => {
      const rows = (): string[] => db.all('SELECT kind, code, sent_at, dropped_at, drop_reason FROM outbox ORDER BY id').map((r) => [r['kind'], r['code'], r['sent_at'], r['dropped_at'], r['drop_reason']].join(' '));
      const drop = (at: number): number => db.transaction((tx) => dropOldLife(tx, at));
      assert.equal(drop(T), 0, 'nothing waits');
      for (const [code, severity] of LIFE) {
        alert(db, code, T, severity);
        sendNext(db, T);
      }
      for (const [code, severity] of STALE) {
        alert(db, code, T + 1, severity);
      }
      // one that is held back for ten minutes, as it was before this rule
      const [t, later] = [BigInt(T + 1), BigInt(T + 10 * MIN)];
      db.transaction((tx) =>
        tx.run("INSERT INTO outbox (kind, severity, code, text, count, confirm_nonce, created_at, send_after, updated_at, sent_at, dropped_at, drop_reason) VALUES ('alert', 'info', 'bot-started', 'other words', 1, NULL, ?, ?, ?, NULL, NULL, NULL)", t, later, t),
      );
      alert(db, 'uncaught', T + 1, 'fatal');
      alert(db, 'run-lock-lost', T + 1, 'fatal');
      alert(db, 'recover-failed', T + 1);
      alert(db, 'bot-stopped-x', T + 1);
      reply(db, 'bot-stopped', T + 1);
      const before = rows();
      const at = T + 60_000;
      assert.equal(drop(at), 4);
      const dropped = [...STALE.map(([code]) => code), 'bot-started'].map((code) => `alert ${code}  ${String(at)} overflow`);
      assert.deepEqual(rows(), [...before.slice(0, 5), ...dropped, ...before.slice(9)]);
      assert.equal(drop(at + 1), 0, 'once');
      assert.deepEqual(readOutboxCounts(db), { queued: 5, overflow: 4, rejected: 0 });
      assert.equal(alert(db, 'bot-started', at + 1, 'info'), 'queued', 'a new one is not counted into a dropped one');
      refusedUnchanged(db, 'bad-param', () => drop(-1));
    });
  });

  it('a count stops at its maximum and stays there', () => {
    withDb((db) => {
      alert(db, 'x', T);
      db.transaction((tx) => tx.run("UPDATE outbox SET count = ? WHERE code = 'x'", BigInt(SCHEMA_V3_COPIES.maxCount))); // the test reaches the edge directly
      assert.equal(alert(db, 'x', T + 1), 'coalesced');
      assert.equal(nextToSend(db, T + 1)?.count, SCHEMA_V3_COPIES.maxCount);
    });
  });

  it('over 500 queued, the oldest of the least urgent is dropped as overflow and counted', () => {
    withDb((db) => {
      assert.equal(TELEGRAM_RULES.maxQueued, 500);
      alert(db, 'f0', T, 'fatal');
      reply(db, 'r0', T);
      alert(db, 'i0', T, 'info');
      for (let i = 1; i <= 497; i += 1) {
        alert(db, `w${i}`, T, 'warn');
      }
      assert.equal(readOutboxCounts(db).queued, 500);
      alert(db, 'w498', T, 'warn'); // the info goes first
      assert.deepEqual(db.all("SELECT code FROM outbox WHERE drop_reason = 'overflow'").map((r) => r['code']), ['i0']);
      reply(db, 'r1', T); // then the oldest reply: after a long wait a reply is stale, a warning is not
      assert.deepEqual(db.all("SELECT code FROM outbox WHERE drop_reason = 'overflow' ORDER BY id").map((r) => r['code']), ['r0', 'i0']);
      alert(db, 'w499', T, 'warn'); // then the newest reply too
      alert(db, 'b1', T, 'bug'); // then the oldest warning
      assert.deepEqual(readOutboxCounts(db), { queued: 500, overflow: 4, rejected: 0 });
      const dropped = db.all("SELECT code FROM outbox WHERE drop_reason = 'overflow' ORDER BY id").map((r) => r['code']);
      assert.deepEqual(dropped, ['r0', 'i0', 'w1', 'r1']);
      assert.equal(nextToSend(db, T)?.code, 'f0');
    });
  });

  it('a send the server refused (400) is dropped as rejected, once', () => {
    withDb((db) => {
      alert(db, 'x', T);
      const row = nextToSend(db, T);
      db.transaction((tx) => markRejected(tx, T, row?.id ?? 0));
      assert.equal(nextToSend(db, T), null);
      assert.deepEqual(readOutboxCounts(db), { queued: 0, overflow: 0, rejected: 1 });
      storageError(() => db.transaction((tx) => markRejected(tx, T, row?.id ?? 0)), 'row-count');
      storageError(() => db.transaction((tx) => markSent(tx, T, row?.id ?? 0)), 'row-count');
    });
  });

  it('every text is checked again: 1 to 1,000 printable ASCII and line feeds, no secret, no address, no 32-hex run', () => {
    withDb((db) => {
      const ok = `${'Sold 1 of 4. '.repeat(76)}0123 4567 89`; // 1,000 characters (32 base58 letters in a row read as an address, 'ab ab' as bytes, 'exit ok' as words of a seed phrase)
      assert.equal(ok.length, 1_000);
      alert(db, 'ok', T, 'warn', ok);
      alert(db, 'ok2', T, 'warn', 'two\nlines ~');
      // an order's or a position's whole id may stand in a text (/trades, /why), alone or among words
      reply(db, 'ids', T, `or_${'0123456789abcdef'.repeat(2)}`);
      reply(db, 'ids2', T, `Order or_${'0123456789abcdef'.repeat(2)} of ps_${'fedcba9876543210'.repeat(2)}: sold.`);
      const bad = [
        '',
        'Sold 1 of 4. '.repeat(77), // 1,001 clean characters
        'tab\there',
        'cr\r',
        'café',
        'pool JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG', // an address (on the fixture allowlist; no 32-hex run in it)
        `nonce body ${'0123456789abcdef'.repeat(2)}`, // a seed's or a nonce's body
        `seed sd_${'0123456789abcdef'.repeat(2)}`,
        `nonce ${NONCE(7)}`,
        `approval tk_${'0123456789abcdef'.repeat(2)}`,
        `order or_${'0123456789abcdef'.repeat(2)}0`, // 33 hex
        `order xor_${'0123456789abcdef'.repeat(2)}`, // inside a longer word
        `order or_${'0123456789abcdef'.repeat(2)}x`,
        `intent en_${'0123456789abcdef'.repeat(2)}01234567`,
        `${'1'.repeat(32)} units`, // digits are hex too
        'see https://api.telegram.org/bot123:abc',
        'abandon '.repeat(11) + 'about', // a seed phrase
      ];
      for (const text of bad) {
        refusedUnchanged(db, 'bad-param', () => alert(db, 'x', T, 'warn', text));
        refusedUnchanged(db, 'bad-param', () => reply(db, 'x', T, text));
      }
      refusedUnchanged(db, 'bad-param', () => alert(db, 'Not A Code', T));
      refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => queueAlert(tx, T, { code: 'x', severity: 'error' as 'warn', text: 'x' })));
      refusedUnchanged(db, 'bad-param', () => reply(db, 'x', T, 'x', 'cf_' + 'z'.repeat(32)));
      refusedUnchanged(db, 'bad-param', () => reply(db, 'x', T, 'x', NONCE(9))); // no open confirmation has it
    });
  });
});

// ---------------------------------------------------------------- the prune

describe('the prune: sent and dropped messages after 7 days, confirmations after a day; nothing queued', () => {
  it('deletes only what is old enough and finished', () => {
    withDb((db) => {
      paired(db);
      alert(db, 'sent', T);
      sendNext(db, T);
      alert(db, 'rejected', T);
      const rejected = nextToSend(db, T)?.id ?? 0;
      db.transaction((tx) => markRejected(tx, T, rejected));
      alert(db, 'queued', T);
      open(db, NONCE(1), SET, T);
      assert.deepEqual(
        db.transaction((tx) => pruneTelegram(tx, T + 7 * DAY)),
        { outbox: 0, confirmations: 1 },
      );
      assert.deepEqual(
        db.transaction((tx) => pruneTelegram(tx, T + 7 * DAY + 1)),
        { outbox: 2, confirmations: 0 },
      );
      assert.equal(count(db, 'outbox'), 1n); // the queued one stays
      assert.deepEqual(db.transaction((tx) => pruneTelegram(tx, 1_000)), { outbox: 0, confirmations: 0 }); // a clock near 1970
      assert.equal(TELEGRAM_RULES.keepFinishedMs, 7 * DAY);
      assert.equal(TELEGRAM_RULES.keepConfirmationsMs, DAY);
    });
  });
});

// ---------------------------------------------------------------- what the code sees only through a bug or a tampered file

describe('refusals of what a typed caller cannot pass, and of rows the schema would never hold', () => {
  it('a non-object alert, reply, action or tap, a bad nonce on a tap, a bad message id: bad-param, nothing written', () => {
    withDb((db) => {
      paired(db);
      open(db, NONCE(1));
      refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => queueAlert(tx, T, null as unknown as Parameters<typeof queueAlert>[2])));
      refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => queueReply(tx, T, 'x' as unknown as Parameters<typeof queueReply>[2])));
      refusedUnchanged(db, 'bad-param', () => open(db, NONCE(2), 'set' as unknown as ConfirmAction));
      const tap = tapOf(NONCE(1));
      for (const bad of [null, 'tap', { ...tap, nonce: 'cf_' + 'Z'.repeat(32) }, { ...tap, choice: 'maybe' }]) {
        refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => useConfirmation(tx, T + 10_000, OWNER, bad as typeof tap)));
      }
      refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => useConfirmation(tx, T + 10_000, 0n, tap)));
      alert(db, 'x', T);
      for (const id of [0, -1, 1.5, Number.NaN, '1']) {
        refusedUnchanged(db, 'bad-param', () => db.transaction((tx) => markSent(tx, T, id as number)));
      }
    });
  });

  it('a tampered row is a bad cell, never a guess: a text, a nonce, a tunable\'s name', () => {
    const dir = tempDir();
    const file = path.join(dir, 'bot.sqlite');
    try {
      const db = migratedDb(file);
      paired(db);
      open(db, NONCE(1));
      reply(db, 'r1', T, 'Confirm?', NONCE(1));
      db.close();
      // past the CHECKs and the triggers, as a hand edit could
      tamper(file, ['DROP TRIGGER outbox_final;', 'DROP TRIGGER confirmations_closed_once;'].join('\n'));
      tamper(file, ["PRAGMA ignore_check_constraints = ON;", "UPDATE outbox SET text = 'tab\there';"].join('\n'));
      const a = migratedDb(file);
      storageError(() => nextToSend(a, T), 'bad-cell');
      a.close();
      tamper(file, ["PRAGMA ignore_check_constraints = ON;", "UPDATE outbox SET text = 'ok', confirm_nonce = 'sd_' || substr(confirm_nonce, 4);"].join('\n'));
      const b = migratedDb(file);
      storageError(() => nextToSend(b, T), 'bad-cell');
      b.close();
      tamper(file, ["PRAGMA ignore_check_constraints = ON;", "UPDATE confirmations SET path = 'risk';"].join('\n'));
      const c = migratedDb(file);
      storageError(() => c.transaction((tx) => useConfirmation(tx, T + 10_000, OWNER, tapOf(NONCE(1)))), 'bad-cell');
      c.close();
    } finally {
      removeDir(dir);
    }
  });
});
