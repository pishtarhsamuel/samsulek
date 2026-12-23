// Migration 5, the owner's stop requests (docs/PHASE3_DESIGN.md s.24.6 and s.24.19; step 3k-2): one table, two unique
// indexes and four triggers, each tested alone and by plain SQL. A question opens only for the paired owner; it is confirmed
// once, within its 60 seconds, while that chat is still the paired owner, right after its own kind's owner row; an order is
// finished once; nothing else ever changes; an open row is never deleted. So the engine cannot confirm a request for itself.
// "Alone": a refusal names what refused it (SQLite's own code), and the same write passes once that one trigger or index is
// dropped, so no other rule hides a missing one. Written before src/storage/schema-v5.ts. Readings:
// - R515: which rule refuses is part of the test (trigger, CHECK, unique index), its words are not.
// - R516: SCHEMA_V5_COPIES holds exactly kinds, outcomes, confirmMs and idMax; the order inside its two lists is free.
// - R517: "becomes set" is from null to a value. A write that changes nothing at all is refused too.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MIGRATIONS } from '../../../src/storage/migrations.ts';
import { SCHEMA_V3_COPIES } from '../../../src/storage/schema-v3.ts';
import { SCHEMA_V5, SCHEMA_V5_COPIES } from '../../../src/storage/schema-v5.ts';
import { ID_BOUND } from '../../../src/telegram/updates.ts';
import {
  BY,
  COLUMNS,
  KINDS,
  OTHER,
  OWNER,
  T,
  audit,
  confirmSets,
  confirmed,
  insert,
  nonceOf,
  one,
  pair,
  position,
  positionOf,
  question,
  refusalOf,
  rowOf,
  rows,
  sql,
  undone,
  update,
  withRaw,
  type Kind,
  type RawWorld,
  type RequestRow,
  type Sets,
} from './requests-world.ts';

const TRIGGERS = ['owner_requests_confirmed', 'owner_requests_fixed', 'owner_requests_kept', 'owner_requests_open'] as const;
const INDEXES = ['owner_requests_one_order', 'owner_requests_one_question'] as const;

const withPaired = (fn: (w: RawWorld) => void): void =>
  withRaw((w) => {
    pair(w);
    position(w, 1);
    position(w, 2);
    fn(w);
  });

/** Refused by exactly this trigger or index: with it, by that kind of rule; without it, the very same write passes. */
function refusedAlone(w: RawWorld, what: string, rule: (typeof TRIGGERS)[number] | (typeof INDEXES)[number], write: () => unknown): void {
  const index = (INDEXES as readonly string[]).includes(rule);
  const met = undone(w, () => refusalOf(write));
  assert.equal(met?.by, index ? BY.unique : BY.trigger, `${what}: ${met === null ? 'it passed' : met.message}`);
  undone(w, () => {
    w.raw.exec(`DROP ${index ? 'INDEX' : 'TRIGGER'} ${rule}`);
    assert.equal(refusalOf(write), null, `${what}: only ${rule} is against it`);
  });
}
const refusedBy = (w: RawWorld, what: string, by: number, write: () => unknown): void => {
  const met = undone(w, () => refusalOf(write));
  assert.equal(met?.by, by, `${what}: ${met === null ? 'it passed' : met.message}`);
};
const passes = (w: RawWorld, what: string, write: () => unknown): void => assert.equal(undone(w, () => refusalOf(write)), null, what);

// ---------------------------------------------------------------- the text

describe('migration 5: what it creates', () => {
  it('follows migration 4 as the last one and is recorded with the sha256 of its text; one table, two indexes, four triggers, no row', () => {
    assert.deepEqual([SCHEMA_V5.version, SCHEMA_V5.name], [5, 'schema-v5']);
    assert.equal(MIGRATIONS.length, 5);
    assert.equal(MIGRATIONS[4], SCHEMA_V5);
    withRaw((w) => {
      const row = one(w, 'SELECT version, name, sha256 FROM schema_migrations ORDER BY version DESC LIMIT 1');
      assert.deepEqual(row, { version: 5n, name: 'schema-v5', sha256: createHash('sha256').update(SCHEMA_V5.sql, 'utf8').digest('hex') });
      const added = w.raw.prepare("SELECT type, name FROM sqlite_schema WHERE tbl_name = 'owner_requests' AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
      assert.deepEqual(
        added.map((r) => `${String(r['type'])} ${String(r['name'])}`),
        [...INDEXES.map((n) => `index ${n}`), 'table owner_requests', ...TRIGGERS.map((n) => `trigger ${n}`)],
      );
      // no other object of the database names the table: what an older table does never depends on it
      const naming = w.raw.prepare("SELECT name FROM sqlite_schema WHERE tbl_name <> 'owner_requests' AND lower(coalesce(sql, '')) LIKE '%owner_requests%'").all();
      assert.deepEqual(naming, []);
      assert.equal(one(w, "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'")['n'], 29n);
      assert.equal(one(w, 'SELECT count(*) AS n FROM owner_requests')['n'], 0n);
    });
  });

  it('never changes once released: its SQL is pinned by sha256', () => {
    assert.equal(createHash('sha256').update(SCHEMA_V5.sql, 'utf8').digest('hex'), PINNED_V5);
  });

  it('the text: CREATE TABLE, CREATE UNIQUE INDEX and CREATE TRIGGER only, never an ALTER or a row, no comment; the schema and its copies are frozen', () => {
    const statements = SCHEMA_V5.sql.split(/(?<=;)\n(?=\S)/).map((s) => s.trim().split(/\s+/).slice(0, 2).join(' '));
    assert.deepEqual([...statements].sort(), ['CREATE TABLE', 'CREATE TRIGGER', 'CREATE TRIGGER', 'CREATE TRIGGER', 'CREATE TRIGGER', 'CREATE UNIQUE', 'CREATE UNIQUE']);
    const words = SCHEMA_V5.sql.replace(/'[^']*'/g, ' ').match(/\w+/g)?.map((x) => x.toUpperCase()) ?? [];
    for (const banned of ['ALTER', 'DROP', 'PRAGMA', 'VACUUM', 'ATTACH', 'REPLACE', 'DEFAULT', 'IGNORE', 'CASCADE', 'INTO', 'VALUES']) {
      assert.ok(!words.includes(banned), banned);
    }
    assert.ok(!SCHEMA_V5.sql.includes('--') && !SCHEMA_V5.sql.includes('/*'));
    const raises = SCHEMA_V5.sql.match(/\bRAISE\s*\(\s*ABORT\s*,\s*'[^']*'\s*\)/g) ?? [];
    assert.equal(raises.length, words.filter((x) => x === 'RAISE').length, 'every RAISE aborts, with one quoted message');
    assert.ok(raises.length >= 4);
    assert.ok(Object.isFrozen(SCHEMA_V5) && Object.isFrozen(SCHEMA_V5_COPIES) && Object.isFrozen(SCHEMA_V5_COPIES.kinds) && Object.isFrozen(SCHEMA_V5_COPIES.outcomes));
  });

  it('what it copies equals its sources (R516), and the columns are exactly the design\'s, STRICT', () => {
    assert.deepEqual(Object.keys(SCHEMA_V5_COPIES).sort(), ['confirmMs', 'idMax', 'kinds', 'outcomes']);
    assert.deepEqual([...SCHEMA_V5_COPIES.kinds].sort(), ['kill', 'panic', 'sell', 'unpause']);
    assert.deepEqual([...SCHEMA_V5_COPIES.outcomes].sort(), ['cancelled', 'done', 'expired', 'gave-up', 'superseded']);
    assert.deepEqual([SCHEMA_V5_COPIES.confirmMs, SCHEMA_V3_COPIES.confirmMs], [60_000, 60_000]);
    assert.deepEqual([SCHEMA_V5_COPIES.idMax, SCHEMA_V3_COPIES.idMax], [ID_BOUND - 1n, ID_BOUND - 1n]);
    withRaw((w) => {
      const columns = w.raw.prepare("SELECT name, type, pk FROM pragma_table_info('owner_requests')").all();
      assert.deepEqual(columns.map((c) => String(c['name'])), [...COLUMNS]);
      assert.deepEqual(columns.map((c) => String(c['type'])), COLUMNS.map((c) => (['kind', 'position_id', 'nonce', 'outcome'].includes(c) ? 'TEXT' : 'INTEGER')));
      assert.deepEqual(columns.filter((c) => c['pk'] !== 0n).map((c) => c['name']), ['id']);
      assert.equal(w.raw.prepare("SELECT strict FROM pragma_table_list('owner_requests')").get()?.['strict'], 1n);
      const keys = w.raw.prepare('SELECT "table" AS t, "from" AS f, "to" AS k FROM pragma_foreign_key_list(\'owner_requests\')').all().map((r) => `${String(r['f'])} -> ${String(r['t'])}.${String(r['k'])}`);
      assert.ok(keys.includes('position_id -> positions.id'), keys.join());
    });
  });
});

// ---------------------------------------------------------------- the CHECKs, with every trigger and index out of the way

describe('the CHECKs alone (every trigger dropped)', () => {
  const bare = (fn: (w: RawWorld) => void): void =>
    withPaired((w) => {
      for (const t of TRIGGERS) {
        w.raw.exec(`DROP TRIGGER ${t}`);
      }
      fn(w);
    });

  it('of every combination of kind, position, confirmation, cover, audit row, end and outcome, exactly the lives of s.24.19 can be stored', () => {
    const lives = (r: RequestRow): boolean => {
      const confirmedRow = r.confirmed_at !== null;
      const done = r.finished_at !== null;
      if ((r.kind === 'sell') !== (r.position_id !== null) || confirmedRow !== (r.audit_id !== null) || done !== (r.outcome !== null)) {
        return false;
      }
      if (r.kind === 'panic' && confirmedRow ? r.covers_to === null || r.covers_to < (r.confirmed_at ?? 0) : r.covers_to !== null) {
        return false;
      }
      switch (r.outcome) {
        case null:
          return !confirmedRow || r.kind === 'panic' || r.kind === 'sell';
        case 'expired':
        case 'cancelled':
          return !confirmedRow;
        case 'superseded':
          return !confirmedRow || r.kind === 'panic' || r.kind === 'sell';
        case 'gave-up':
          return confirmedRow && (r.kind === 'panic' || r.kind === 'sell');
        default:
          return confirmedRow; // done
      }
    };
    bare((w) => {
      const at = T + 1_000;
      const auditId = audit(w, 'engine:halt-set');
      let stored = 0;
      let all = 0;
      for (const kind of KINDS) {
        for (const position_id of [null, positionOf(1)]) {
          for (const confirmed_at of [null, at]) {
            for (const covers_to of [null, at - 1, at, at + 5]) {
              for (const audit_id of [null, auditId]) {
                for (const finished_at of [null, at + 7]) {
                  for (const outcome of [null, 'expired', 'cancelled', 'superseded', 'done', 'gave-up']) {
                    const r = question(1, kind, { position_id, confirmed_at, covers_to, audit_id, finished_at, outcome });
                    const met = undone(w, () => refusalOf(() => insert(w, r)));
                    const want = lives(r);
                    assert.equal(met === null, want, JSON.stringify({ ...r, chat_id: 0, audit_id: String(audit_id), met }));
                    assert.ok(met === null || met.by === BY.check, met?.message ?? 'it passed');
                    all += 1;
                    stored += want ? 1 : 0;
                  }
                }
              }
            }
          }
        }
      }
      // a question open or closed in 3 ways, each kind; a done kill and unpause; a panic in 4 lives with 2 covers, a sell in 4
      assert.deepEqual([all, stored], [1_536, 4 * 4 + 2 + 4 * 2 + 4]);
    });
  });

  it('each column alone: its id, kind, nonce, chat, times and audit link take only what they should', () => {
    bare((w) => {
      passes(w, 'the row itself', () => insert(w, question(1)));
      const big = Number.MAX_SAFE_INTEGER;
      const bad: readonly (readonly [string, Partial<RequestRow>])[] = [
        ['id 0', { id: 0 }],
        ['id -1', { id: -1 }],
        ['another kind', { kind: 'golive' }],
        ['a kind in capitals', { kind: 'KILL' }],
        ['chat 0', { chat_id: 0 }],
        ['a group chat', { chat_id: -100 }],
        ['a chat past the largest id', { chat_id: ID_BOUND }],
        ['61 seconds', { expires_at: T + 60_001 }],
        ['59.999 seconds', { expires_at: T + 59_999 }],
        ['a time before 1970', { created_at: -1, expires_at: 59_999 }],
        ['a time past the last one', { created_at: big, expires_at: big + 60_000 }],
        ['an outcome of no list', { finished_at: T, outcome: 'finished' }],
        ['a nonce of another kind', { nonce: positionOf(1) }],
        ['a nonce without its prefix', { nonce: '0'.repeat(35) }],
        ['a nonce in capitals', { nonce: `cf_${'A'.repeat(32)}` }],
        ['a short nonce', { nonce: nonceOf(1).slice(0, -1) }],
        ['a long nonce', { nonce: `${nonceOf(1)}0` }],
        ['a nonce with a NUL behind', { nonce: `${nonceOf(1)}\u0000` }],
        ['an empty nonce', { nonce: '' }],
      ];
      for (const [what, more] of bad) {
        refusedBy(w, what, BY.check, () => insert(w, question(1, 'kill', more)));
      }
      passes(w, 'the largest id of a person', () => insert(w, question(1, 'kill', { chat_id: ID_BOUND - 1n })));
      refusedBy(w, 'audit row 0', BY.check, () => insert(w, question(1, 'kill', { confirmed_at: T, audit_id: 0, finished_at: T, outcome: 'done' })));
      for (const c of ['kind', 'nonce', 'chat_id', 'created_at', 'expires_at'] as const) {
        const met = undone(w, () => refusalOf(() => insert(w, question(1, 'kill', { [c]: null }))));
        assert.ok(met !== null, `${c} is never null`);
      }
    });
  });

  it('a sell names a position there is (the foreign key); a nonce and an audit row are used once each, finished rows included', () => {
    bare((w) => {
      refusedBy(w, 'a sell of an unknown position', BY.foreign, () => insert(w, question(1, 'sell', { position_id: positionOf(9) })));
      const a = audit(w, 'owner:kill');
      const done = { confirmed_at: T, audit_id: a, finished_at: T, outcome: 'done' };
      insert(w, question(1, 'kill', done));
      refusedBy(w, 'the same nonce again', BY.unique, () => insert(w, question(2, 'kill', { nonce: nonceOf(1) })));
      refusedBy(w, 'the same audit row for two confirms (P)', BY.unique, () => insert(w, question(2, 'kill', done)));
      passes(w, 'the control: its own', () => insert(w, question(2, 'kill', { ...done, audit_id: a + 1n })));
    });
  });
});

// ---------------------------------------------------------------- the indexes

describe('the two indexes alone', () => {
  it('one open question per chat, whatever its kinds; a finished one or a running order takes no place', () => {
    withPaired((w) => {
      insert(w, question(1, 'kill'));
      for (const kind of KINDS) {
        refusedAlone(w, `a ${kind} question beside an open one`, 'owner_requests_one_question', () => insert(w, question(2, kind)));
      }
      update(w, 1, { finished_at: T + 1, outcome: 'superseded' });
      passes(w, 'after the first is closed', () => insert(w, question(2, 'panic')));
      confirmed(w, 3, 'panic');
      passes(w, 'beside a running order', () => insert(w, question(4, 'sell')));
    });
  });

  it('one running panic, and one running sell a position; a panic and sells of other positions run beside each other (P)', () => {
    withPaired((w) => {
      confirmed(w, 1, 'panic');
      confirmed(w, 2, 'sell');
      confirmed(w, 3, 'sell', { position_id: positionOf(2) });
      const second = (kind: Kind, position_id: string | null): (() => void) => () => {
        insert(w, question(9, kind, { position_id }));
        update(w, 9, confirmSets(kind, audit(w, `owner:${kind}`)));
      };
      refusedAlone(w, 'a second panic', 'owner_requests_one_order', second('panic', null));
      refusedAlone(w, 'a second sell of position 1', 'owner_requests_one_order', second('sell', positionOf(1)));
      refusedAlone(w, 'a second sell of position 2', 'owner_requests_one_order', second('sell', positionOf(2)));
      update(w, 1, { finished_at: T + 2_000, outcome: 'done' });
      update(w, 2, { finished_at: T + 2_000, outcome: 'gave-up' });
      passes(w, 'a panic after the first has ended', second('panic', null));
      passes(w, 'a sell after the first has ended', second('sell', positionOf(1)));
      // done at once, they never run: any number of them
      for (const n of [4, 5]) {
        confirmed(w, n, 'kill');
        confirmed(w, n + 10, 'unpause');
      }
    });
  });
});

// ---------------------------------------------------------------- the triggers

describe('owner_requests_open alone: a row is born as a question, for the paired owner', () => {
  it('a row that is confirmed or finished at once is refused, even right after a real owner row and with every other rule kept (P)', () => {
    withPaired((w) => {
      for (const kind of KINDS) {
        const a = audit(w, `owner:${kind}`);
        refusedAlone(w, `a ${kind} confirmed at once`, 'owner_requests_open', () => insert(w, question(1, kind, confirmSets(kind, a) as Partial<RequestRow>)));
      }
      for (const outcome of ['expired', 'cancelled', 'superseded']) {
        refusedAlone(w, `a question ${outcome} at once`, 'owner_requests_open', () => insert(w, question(1, 'kill', { finished_at: T, outcome })));
      }
    });
  });

  it('each of the five fields alone is refused by the trigger, before any CHECK is asked', () => {
    withPaired((w) => {
      const a = audit(w, 'owner:panic');
      const alone: readonly Partial<RequestRow>[] = [{ confirmed_at: T }, { covers_to: T }, { audit_id: a }, { finished_at: T }, { outcome: 'superseded' }];
      for (const more of alone) {
        refusedBy(w, Object.keys(more).join(), BY.trigger, () => insert(w, question(1, 'panic', more)));
      }
    });
  });

  it('another chat, and any chat before an owner is paired, is refused; the owner of a new pairing is the one', () => {
    withRaw((w) => {
      refusedAlone(w, 'before a pairing', 'owner_requests_open', () => insert(w, question(1)));
      pair(w);
      passes(w, 'the paired owner', () => insert(w, question(1)));
      refusedAlone(w, 'another person', 'owner_requests_open', () => insert(w, question(1, 'kill', { chat_id: OTHER })));
      pair(w, OTHER);
      refusedAlone(w, 'the owner before', 'owner_requests_open', () => insert(w, question(1)));
      passes(w, 'the new owner', () => insert(w, question(1, 'kill', { chat_id: OTHER })));
    });
  });
});

describe('owner_requests_confirmed alone: right after its own owner row, in time, by the paired owner', () => {
  const withQuestion = (kind: Kind, fn: (w: RawWorld) => void): void =>
    withPaired((w) => {
      insert(w, question(1, kind));
      fn(w);
    });
  const confirm = (w: RawWorld, kind: Kind, auditId: bigint, at = T + 1_000): (() => number) => () => update(w, 1, confirmSets(kind, auditId, at));

  for (const kind of KINDS) {
    it(`${kind}: only the newest audit row, only owner:${kind}, only by owner-telegram, only named by its id (P)`, () => {
      withQuestion(kind, (w) => {
        const refused = (what: string, action: string, actor: string, named: (id: bigint) => bigint = (id) => id): void =>
          undone(w, () => {
            const id = audit(w, action, actor);
            refusedAlone(w, what, 'owner_requests_confirmed', confirm(w, kind, named(id)));
          });
        const newest = one(w, 'SELECT max(id) AS id FROM audit_log')['id'] as bigint;
        refusedAlone(w, 'with no owner row of its own (the pairing row is the newest)', 'owner_requests_confirmed', confirm(w, kind, newest));
        for (const action of ['engine:kill-set', 'engine:pause-set', 'engine:halt-set']) {
          refused(`right after the engine's ${action}`, action, 'engine');
        }
        refused('its own owner row, but written at the server', `owner:${kind}`, 'owner-server');
        for (const other of [...KINDS.filter((k) => k !== kind), 'pause', 'set', 'resume-peak', 'pair']) {
          refused(`right after another command's row, owner:${other}`, `owner:${other}`, 'owner-telegram');
        }
        refused('naming the row before', `owner:${kind}`, 'owner-telegram', (id) => id - 1n);
        refused('naming a row that is not there yet', `owner:${kind}`, 'owner-telegram', (id) => id + 1n);
        const own = audit(w, `owner:${kind}`);
        passes(w, 'the control: right after its own row', confirm(w, kind, own));
        audit(w, 'engine:halt-set');
        refusedAlone(w, 'its own row, but an engine row came after it', 'owner_requests_confirmed', confirm(w, kind, own));
      });
    });

    it(`${kind}: from the moment it opened to 59,999 ms, never at 60,000 ms and never before it opened (P)`, () => {
      withQuestion(kind, (w) => {
        const own = audit(w, `owner:${kind}`);
        for (const [after, ok] of [[0, true], [1, true], [59_999, true], [60_000, false], [60_001, false], [86_400_000, false], [-1, false], [-60_000, false]] as const) {
          if (ok) {
            passes(w, `${after} ms`, confirm(w, kind, own, T + after));
          } else {
            refusedAlone(w, `${after} ms`, 'owner_requests_confirmed', confirm(w, kind, own, T + after));
          }
        }
      });
    });
  }

  it('after a new pairing the old chat confirms nothing, though its question is still open and in time (P)', () => {
    withQuestion('panic', (w) => {
      pair(w, OTHER);
      const own = audit(w, 'owner:panic');
      refusedAlone(w, 'the chat of the owner before', 'owner_requests_confirmed', confirm(w, 'panic', own));
      pair(w, OWNER);
      passes(w, 'the control: paired again', () => update(w, 1, confirmSets('panic', audit(w, 'owner:panic'))));
    });
  });

  it('it asks only at the confirm: closing a question unconfirmed, and ending an order, need no owner row and no time', () => {
    withPaired((w) => {
      insert(w, question(1, 'panic'));
      passes(w, 'expired long after', () => update(w, 1, { finished_at: T + 9_000_000, outcome: 'expired' }));
      update(w, 1, confirmSets('panic', audit(w, 'owner:panic')));
      audit(w, 'engine:halt-set');
      pair(w, OTHER);
      passes(w, 'an order ended by the engine, a day on, after a new pairing', () => update(w, 1, { finished_at: T + 86_400_000, outcome: 'done' }));
    });
  });
});

describe('owner_requests_fixed alone: confirmed once, finished once, otherwise never changed', () => {
  /** What each identity column would be changed to; created_at and expires_at only together keep their CHECK. */
  const changes: readonly (readonly [string, Sets])[] = [
    ['its id', { id: 77 }],
    ['its nonce', { nonce: nonceOf(77) }],
    ['its chat', { chat_id: OTHER }],
    ['its times', { created_at: T + 5, expires_at: T + 60_005 }],
  ];

  it('closing a question changes nothing but its end: with any other field beside it, refused (P)', () => {
    withPaired((w) => {
      insert(w, question(1, 'sell'));
      const end: Sets = { finished_at: T + 2, outcome: 'superseded' };
      passes(w, 'the control', () => update(w, 1, end));
      for (const [what, sets] of [...changes, ['its position', { position_id: positionOf(2) }] as const, ['its kind and position', { kind: 'kill', position_id: null }] as const]) {
        refusedAlone(w, what, 'owner_requests_fixed', () => update(w, 1, { ...end, ...sets }));
      }
      for (const sets of [{ created_at: T + 5 }, { expires_at: T + 60_005 }, { kind: 'kill' }, { position_id: null }] as const) {
        refusedBy(w, `${Object.keys(sets).join()} alone: by the trigger, before the CHECK`, BY.trigger, () => update(w, 1, { ...end, ...sets }));
      }
    });
  });

  it('confirming changes nothing but the confirmation: with an identity field beside it, refused (P)', () => {
    withPaired((w) => {
      insert(w, question(1, 'panic'));
      const own = audit(w, 'owner:panic');
      const confirm = confirmSets('panic', own);
      passes(w, 'the control', () => update(w, 1, confirm));
      for (const [what, sets] of changes) {
        refusedAlone(w, what, 'owner_requests_fixed', () => update(w, 1, { ...confirm, ...sets }));
      }
    });
  });

  it('a confirmed order keeps its confirmation, its cover and its audit row, while it runs and when it ends (P)', () => {
    withPaired((w) => {
      confirmed(w, 1, 'panic');
      const was = rowOf(w, 1);
      const other = audit(w, 'owner:panic');
      const end: Sets = { finished_at: T + 9_000, outcome: 'done' };
      passes(w, 'the control', () => update(w, 1, end));
      const at = was.confirmed_at as number;
      for (const [what, sets] of [
        ['confirmed later', { confirmed_at: at + 1, covers_to: at + 1 }],
        ['confirmed earlier', { confirmed_at: at - 1 }],
        ['covering more', { covers_to: at + 60_000 }],
        ['another audit row', { audit_id: other }],
      ] as const) {
        refusedAlone(w, `${what}, at its end`, 'owner_requests_fixed', () => update(w, 1, { ...end, ...sets }));
        refusedAlone(w, `${what}, while it runs`, 'owner_requests_fixed', () => update(w, 1, sets));
      }
      refusedAlone(w, 'confirmed a second time', 'owner_requests_fixed', () => update(w, 1, confirmSets('panic', other, at + 1)));
      refusedAlone(w, 'back to a question', 'owner_requests_fixed', () => update(w, 1, { confirmed_at: null, covers_to: null, audit_id: null }));
      refusedAlone(w, 'back to a question, closed as cancelled', 'owner_requests_fixed', () => update(w, 1, { confirmed_at: null, covers_to: null, audit_id: null, finished_at: T, outcome: 'cancelled' }));
      assert.deepEqual(rowOf(w, 1), was);
    });
  });

  it('a finished row is final: not reopened, not ended another way, not dated again, not confirmed after all (P)', () => {
    withPaired((w) => {
      insert(w, question(1, 'panic'));
      update(w, 1, { finished_at: T + 2, outcome: 'cancelled' });
      confirmed(w, 2, 'sell');
      update(w, 2, { finished_at: T + 3_000, outcome: 'gave-up' });
      const before = rows(w);
      const own = audit(w, 'owner:panic');
      refusedAlone(w, 'a cancelled question opened again', 'owner_requests_fixed', () => update(w, 1, { finished_at: null, outcome: null }));
      refusedAlone(w, 'a cancelled question confirmed after all', 'owner_requests_fixed', () => update(w, 1, { ...confirmSets('panic', own), finished_at: null, outcome: null }));
      refusedAlone(w, 'an ended order run again', 'owner_requests_fixed', () => update(w, 2, { finished_at: null, outcome: null }));
      refusedAlone(w, 'an ended order ended another way', 'owner_requests_fixed', () => update(w, 2, { outcome: 'done' }));
      refusedAlone(w, 'an ended order dated again', 'owner_requests_fixed', () => update(w, 2, { finished_at: T + 4_000 }));
      refusedAlone(w, 'nothing changed at all', 'owner_requests_fixed', () => update(w, 2, { outcome: 'gave-up' }));
      assert.deepEqual(rows(w), before);
    });
  });

  it('a write that neither confirms nor finishes is refused, one that changes nothing included (R517)', () => {
    withPaired((w) => {
      insert(w, question(1, 'panic'));
      refusedAlone(w, 'an open question, written as it is', 'owner_requests_fixed', () => update(w, 1, { kind: 'panic' }));
      update(w, 1, confirmSets('panic', audit(w, 'owner:panic')));
      refusedAlone(w, 'a running order, written as it is', 'owner_requests_fixed', () => update(w, 1, { kind: 'panic' }));
    });
  });
});

describe('owner_requests_kept alone: an open row is never deleted', () => {
  it('a question and a running order stay, however old; each finished row can go (P)', () => {
    withPaired((w) => {
      const year = 366 * 86_400_000;
      confirmed(w, 1, 'panic', { created_at: T - year });
      confirmed(w, 2, 'sell', { created_at: T - year });
      insert(w, question(3, 'kill', { created_at: T - year }));
      for (const n of [1, 2, 3]) {
        refusedAlone(w, `row ${n}`, 'owner_requests_kept', () => sql(w, 'DELETE FROM owner_requests WHERE id = ?', n));
      }
      refusedAlone(w, 'all at once', 'owner_requests_kept', () => sql(w, 'DELETE FROM owner_requests'));
      update(w, 1, { finished_at: T, outcome: 'done' });
      update(w, 2, { finished_at: T, outcome: 'superseded' });
      update(w, 3, { finished_at: T, outcome: 'expired' });
      assert.equal(sql(w, 'DELETE FROM owner_requests'), 3);
    });
  });
});

/** The sha256 of migration 5's SQL as released (a change needs migration 6). */
const PINNED_V5 = '287b0f9740adef76d4b480eb830714cda41ad7646220df54244ecccf67bc79c8';
