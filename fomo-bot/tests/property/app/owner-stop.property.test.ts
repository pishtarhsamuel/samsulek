// The stop commands over random runs (docs/PHASE3_DESIGN.md s.24.19, step 3k-2): commands, presses of any button ever sent,
// faults at any statement, the clock forward and back, and the engine's own calls (a buy, a fill, a sale, KILL, a pause, an
// ended order, the prune), beside a small model of what the owner asked for. After each step the database equals the model;
// a step hit by a fault may have stopped before the pause, after it, or have run whole, and nothing between. Always:
// - no KILL from Telegram, no order and no unpause without its owner row, which names no other request;
// - a pause ends only by a confirmed /resume pause, KILL never;
// - one question and one running panic at most, one running sell a position; at most 3 confirmed changes in 10 minutes.
// Written before src/app/owner-stop.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { readFlags, setKill, setPaused } from '../../../src/storage/repo-flags.ts';
import { activeOrders, finishRequest, pruneRequests } from '../../../src/storage/repo-requests.ts';
import { verifyAuditChain } from '../../../src/storage/repo-audit.ts';
import type { StorageErrorCode } from '../../../src/storage/sqlite.ts';
import { move, position, positionOf } from '../../unit/storage/requests-world.ts';
import { killed, paused, press, replies, requests, send, stopWorld, type StopWorld } from '../../unit/app/owner-stop-world.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const WINDOW = 10 * MIN;

type Step =
  | { readonly do: 'say'; readonly text: 'pause' | 'kill' | 'panic' | 'sell' | 'resume' | 'set'; readonly n: number }
  | { readonly do: 'press'; readonly back: number; readonly choice: 'c' | 'x' }
  | { readonly do: 'clock'; readonly ms: number }
  | { readonly do: 'fault'; readonly tx: number; readonly statement: number; readonly code: StorageErrorCode }
  | { readonly do: 'engine'; readonly what: 'buy' | 'fill' | 'exit' | 'sold' | 'kill' | 'pause' | 'finish' | 'prune'; readonly n: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 8, arbitrary: fc.record({ do: fc.constant('say' as const), text: fc.constantFrom('pause', 'kill', 'panic', 'panic', 'sell', 'sell', 'resume', 'resume', 'resume', 'set'), n: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 10, arbitrary: fc.record({ do: fc.constant('press' as const), back: fc.constantFrom(0, 0, 0, 0, 1, 2, 5), choice: fc.constantFrom('c', 'c', 'c', 'c', 'x') }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('clock' as const), ms: fc.constantFrom(1, 30_000, 59_999, MIN, 5 * MIN, WINDOW, 31 * DAY, -1, -30_000, -5 * MIN) }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('fault' as const), tx: fc.integer({ min: 1, max: 3 }), statement: fc.integer({ min: 1, max: 12 }), code: fc.constantFrom<StorageErrorCode>('full', 'busy', 'constraint') }) },
  { weight: 5, arbitrary: fc.record({ do: fc.constant('engine' as const), what: fc.constantFrom('buy', 'buy', 'fill', 'fill', 'exit', 'sold', 'kill', 'pause', 'finish', 'prune'), n: fc.integer({ min: 1, max: 3 }) }) },
);

// ---------------------------------------------------------------- the model

type Kind = 'kill' | 'panic' | 'sell' | 'unpause';
interface Asked {
  readonly kind: Kind | 'set';
  readonly n: number | null;
  readonly at: number;
  life: 'open' | 'running' | 'used' | 'closed';
}
interface Model {
  paused: boolean;
  kill: boolean;
  /** Every button sent and not pruned, by its nonce. */
  asked: Map<string, Asked>;
  /** When each change was confirmed. */
  changes: number[];
  positions: Map<number, { status: 'opening' | 'open' | 'exiting' | 'closed'; openedAt: number }>;
}
const copyOf = (m: Model): Model => ({ ...m, asked: new Map([...m.asked].map(([k, a]) => [k, { ...a }])), changes: [...m.changes], positions: new Map(m.positions) });
const active = (m: Model): number => [...m.positions.values()].filter((p) => p.status !== 'closed').length;
const close = (m: Model, which: (a: Asked) => boolean): void => {
  for (const a of m.asked.values()) {
    if ((a.life === 'open' || a.life === 'running') && which(a)) {
      a.life = 'closed';
    }
  }
};
/** An order that ran was confirmed: its button stays "used" when it ends. */
const end = (m: Model, which: (a: Asked) => boolean): void => {
  for (const a of m.asked.values()) {
    if (a.life === 'running' && which(a)) {
      a.life = 'used';
    }
  }
};
const REQUEST: readonly string[] = ['kill', 'panic', 'sell', 'unpause'];

/** What a command does to the model, in the design's order: the pause of a stop is one state of its own. */
function say(m: Model, text: string, n: number, now: number, nonce: string): { readonly states: Model[]; readonly code: string } {
  const states: Model[] = [];
  let next = copyOf(m);
  const step = (): void => {
    states.push(next);
    next = copyOf(next);
  };
  if (text === 'pause' || text === 'kill' || text === 'panic') {
    next.paused = true;
    close(next, (a) => a.kind === 'unpause' && a.life === 'open'); // the newest order wins (R6)
    if (text === 'pause') {
      step();
      return { states, code: m.paused ? 'already-paused' : 'paused' };
    }
    step();
  }
  const ask = (kind: Asked['kind'], position: number | null): string => {
    close(next, (a) => a.life === 'open' && (kind === 'set' ? a.kind === 'set' || a.kind === 'unpause' : REQUEST.includes(a.kind) || (kind === 'unpause' && a.kind === 'set')));
    next.asked.set(nonce, { kind, n: position, at: now, life: 'open' });
    step();
    return 'confirm-open';
  };
  const full = m.changes.filter((c) => c >= now - WINDOW).length >= 3;
  if (text === 'kill') {
    return { code: ask('kill', null), states };
  }
  if (text === 'panic') {
    return active(m) === 0 ? { states, code: 'nothing-to-sell' } : { code: ask('panic', null), states };
  }
  if (text === 'sell') {
    const status = m.positions.get(n)?.status ?? 'closed';
    return status === 'closed' ? { states, code: 'refused:no-position' } : status === 'opening' ? { states, code: 'refused:opening' } : { code: ask('sell', n), states };
  }
  if (text === 'resume' && !m.paused) {
    return { states, code: 'refused:not-paused' };
  }
  return full ? { states, code: 'slow-down' } : { code: ask(text === 'set' ? 'set' : 'unpause', null), states };
}

/** What a press does: one state, or none. A change's own outcome is another file's; only that it was used is held here. */
function tap(m: Model, nonce: string, choice: 'c' | 'x', now: number): { readonly states: Model[]; readonly code: string | null } {
  const next = copyOf(m);
  const a = next.asked.get(nonce);
  if (a === undefined) {
    return { states: [], code: 'tap:unknown' };
  }
  if (a.life !== 'open') {
    return { states: [], code: a.kind === 'set' ? 'tap:unknown' : a.life === 'closed' ? 'tap:expired' : 'tap:already' };
  }
  const states = [next];
  a.life = 'closed';
  if (now < a.at || now >= a.at + MIN) {
    return { states, code: 'tap:expired' };
  }
  if (choice === 'x') {
    return { states, code: 'tap:cancelled' };
  }
  switch (a.kind) {
    case 'set':
      next.changes.push(now);
      a.life = 'used';
      return { states, code: null };
    case 'kill':
      next.kill = true;
      a.life = 'used';
      return { states, code: m.kill ? 'kill-already-set' : 'kill-set' };
    case 'unpause':
      if (!m.paused) {
        return { states, code: 'refused:not-paused' };
      }
      next.paused = false;
      next.changes.push(now);
      a.life = 'used';
      return { states, code: 'unpaused' };
    case 'panic':
      end(next, () => true);
      a.life = active(m) === 0 ? 'used' : 'running';
      return { states, code: active(m) === 0 ? 'nothing-to-sell' : 'panic-on' };
    default:
      end(next, (b) => b.kind === 'sell' && b.n === a.n);
      a.life = m.positions.get(a.n ?? 0)?.status === 'closed' ? 'used' : 'running';
      return { states, code: a.life === 'used' ? 'already-closed' : 'sell-on' };
  }
}

// ---------------------------------------------------------------- the database in the model's words

function shapeOf(m: Model): string {
  const asked = [...m.asked].filter(([, a]) => a.kind !== 'set').map(([nonce, a]) => `${nonce} ${a.kind} ${a.n} ${a.life}`).sort();
  const sets = [...m.asked].filter(([, a]) => a.kind === 'set' && a.life === 'open').map(([nonce]) => nonce);
  return JSON.stringify([m.paused, m.kill, asked, sets]);
}
function shapeInDb(w: StopWorld): string {
  const asked = requests(w).map((r) => {
    const life = r.confirmed_at === null ? (r.finished_at === null ? 'open' : 'closed') : r.finished_at === null ? 'running' : 'used';
    return `${r.nonce} ${r.kind} ${r.position_id === null ? null : Number(`0x${r.position_id.slice(3)}`)} ${life}`;
  });
  const sets = w.db.all('SELECT nonce FROM confirmations WHERE closed_at IS NULL').map((r) => String(r['nonce']));
  return JSON.stringify([paused(w), killed(w), asked.sort(), sets]);
}

/** What holds after every step, whatever ran. */
function always(w: StopWorld): void {
  const all = requests(w);
  const open = all.filter((r) => r.confirmed_at === null && r.finished_at === null);
  const running = all.filter((r) => r.confirmed_at !== null && r.finished_at === null);
  assert.ok(open.length <= 1, 'one question');
  assert.ok(running.filter((r) => r.kind === 'panic').length <= 1, 'one running panic');
  assert.equal(new Set(running.map((r) => `${r.kind} ${r.position_id}`)).size, running.length, 'one running sell a position');
  for (const r of all.filter((x) => x.confirmed_at !== null)) {
    const row = w.db.get('SELECT actor, action, at FROM audit_log WHERE id = ?', BigInt(r.audit_id ?? 0));
    assert.deepEqual([row?.['actor'], row?.['action'], row?.['at']], ['owner-telegram', `owner:${r.kind}`, BigInt(r.confirmed_at ?? 0)]);
  }
  const { kill } = readFlags(w.db);
  if (kill?.source === 'telegram') {
    assert.equal(w.db.get('SELECT action FROM audit_log WHERE id = ?', BigInt(kill.auditId) - 1n)?.['action'], 'owner:kill', 'KILL from Telegram right after the owner\'s row');
  }
  assert.ok(!w.latch.killSeen() || kill !== null, 'KILL marked only when it is stored');
}

describe('the stop commands over random runs', () => {
  it('the database is what the model says after every step, with faults too, and the invariants hold (P)', () => {
    const reached = new Set<string>();
    fc.assert(
      fc.property(fc.boolean(), fc.array(step, { minLength: 8, maxLength: 28 }), (holding, steps) => {
        const w = stopWorld();
        let m: Model = { paused: false, kill: false, asked: new Map(), changes: [], positions: new Map() };
        for (const [n, status] of holding ? ([[1, 'open'], [2, 'opening']] as const) : []) {
          position(w.sql, n, status, w.clock.now());
          m.positions.set(n, { status, openedAt: w.clock.now() });
        }
        const nonces: string[] = [];
        let fault = false;
        let value = 5;
        for (const s of steps) {
          const now = w.clock.now();
          if (s.do === 'clock') {
            w.clock.set(Math.max(0, now + s.ms));
          } else if (s.do === 'fault') {
            w.gate.arm({ tx: s.tx, statement: s.statement, code: s.code });
            fault = true;
            continue;
          } else if (s.do === 'engine') {
            const p = m.positions.get(s.n);
            if (s.what === 'buy' && p === undefined) {
              position(w.sql, s.n, 'opening', now);
              m.positions.set(s.n, { status: 'opening', openedAt: now });
            } else if ((s.what === 'fill' && p?.status === 'opening') || (s.what === 'exit' && p?.status === 'open') || (s.what === 'sold' && p !== undefined && p.status !== 'closed')) {
              const to = s.what === 'fill' ? 'open' : s.what === 'exit' ? 'exiting' : 'closed';
              move(w.sql, s.n, to, now);
              m.positions.set(s.n, { ...p, status: to });
            } else if (s.what === 'kill') {
              w.db.transaction((tx) => setKill(tx, now, 'sentinel'));
              m.kill = true;
            } else if (s.what === 'pause') {
              w.db.transaction((tx) => setPaused(tx, now));
              m.paused = true;
            } else if (s.what === 'finish') {
              const first = w.db.transaction((tx) => activeOrders(tx))[0];
              if (first !== undefined) {
                const nonce = String(requests(w).find((r) => Number(r.id) === first.id)?.nonce);
                w.db.transaction((tx) => finishRequest(tx, now, first.id, 'done'));
                (m.asked.get(nonce) as Asked).life = 'used';
              }
            } else if (s.what === 'prune') {
              w.db.transaction((tx) => pruneRequests(tx, now));
              close(m, (a) => a.life === 'open' && a.kind !== 'set' && now >= a.at + MIN);
              for (const [nonce, a] of m.asked) {
                if (a.kind !== 'set' && a.life !== 'running' && a.life !== 'open' && a.at < now - 30 * DAY) {
                  m.asked.delete(nonce);
                }
              }
            }
          } else {
            if (!fault) {
              w.gate.arm(null);
            }
            const sent = replies(w.db).length;
            const changesBefore = m.changes.length;
            let want: ReturnType<typeof tap>;
            let code: string;
            if (s.do === 'say') {
              value = value === 5 ? 4 : 5;
              const text = { pause: '/pause', kill: '/kill', panic: '/panic', sell: `/sell ${positionOf(s.n)}`, resume: '/resume pause', set: `/set risk.entriesPerDay ${value}` }[s.text];
              code = send(w, text).code;
              const nonce = replies(w.db).slice(sent).map((r) => r.nonce).find((x) => x !== null) ?? 'none';
              if (nonce !== 'none') {
                nonces.push(nonce);
              }
              want = say(m, s.text, s.n, now, nonce);
            } else {
              const nonce = nonces.at(-1 - s.back);
              if (nonce === undefined) {
                continue;
              }
              const before = m;
              want = tap(m, nonce, s.choice, now);
              code = press(w, nonce, s.choice).code;
              const cover = requests(w).find((r) => r.nonce === nonce && r.kind === 'panic' && r.confirmed_at === now);
              if (cover !== undefined && code !== 'tap:already') {
                assert.equal(cover.covers_to, Math.max(now, ...[...before.positions.values()].filter((p) => p.status !== 'closed').map((p) => p.openedAt)), 'every position it counted is covered');
              }
            }
            if (fault) {
              const got = shapeInDb(w);
              const reachedState = [m, ...want.states].findLast((x) => shapeOf(x) === got);
              assert.ok(reachedState !== undefined, `after a fault: ${got}`);
              m = reachedState;
              w.gate.arm(null);
              fault = false;
            } else {
              if (want.code !== null) {
                assert.equal(code, want.code, JSON.stringify(s));
              } else {
                assert.ok(!code.startsWith('tap:'), code);
              }
              reached.add(code);
              m = want.states.at(-1) ?? m;
            }
            if (m.changes.length > changesBefore) {
              const sets = w.db.all("SELECT closed_at AS at FROM confirmations WHERE outcome = 'confirmed'").map((r) => Number(r['at']));
              const lifted = requests(w).filter((r) => r.kind === 'unpause' && r.confirmed_at !== null).map((r) => Number(r.confirmed_at));
              assert.ok([...sets, ...lifted].filter((at) => at >= now - WINDOW).length <= 3, 'at most 3 changes in 10 minutes, this one included');
            }
          }
          assert.equal(shapeInDb(w), shapeOf(m), JSON.stringify(s));
          always(w);
        }
        verifyAuditChain(w.db);
        w.db.close();
      }),
      { numRuns: 160 },
    );
    for (const code of ['kill-set', 'panic-on', 'sell-on', 'unpaused', 'tap:already', 'tap:expired', 'tap:cancelled', 'refused:not-paused', 'nothing-to-sell']) {
      assert.ok(reached.has(code), `the runs never reached ${code}`);
    }
  });
});
