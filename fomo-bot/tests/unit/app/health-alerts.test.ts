// The table of the chain events' messages and the one limiter (PHASE3_DESIGN s.21.2, s.21.7, s.21.12's 3h-3 list): what
// each of the 28 codes is, one message of a key in 600,000 ms, and what an alert sink that throws does. What health
// sends is in health-messages.test.ts. A hand clock, no real time, no network, no key. Written before
// src/app/health-alerts.ts (D14).
//
// Planted bugs and the tests that catch them:
// - a code with another class, or none: 'every code of chain/events.ts ...';
// - `>` for `>=`, a held message that moves the window: 'one message of a key in 600,000 ms ...';
// - limited by the code when a key is given (P): 'the key, not the code ...';
// - a sink that throws, untold or thrown on: 'an alert sink that throws ...';
// - NaN or Infinity taken as a time: 'a clock no one can read ...'.
//
// Readings (the design is silent; each tells the owner sooner or keeps entries off longer):
// - R230: a message held back because no clock could be read is held back like any other: `false`, and counted.
// - R231: a latch that throws while the alert sink does too is asked again at the next send(), whatever its key: the bug
//   is not forgotten (health does the same at its next look).
// - R232: suppressed() counts what the limit held back; a message the sink threw at is not one of them.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Alert } from '../../../src/app/faults.ts';
import { ALERT_RULES, CHAIN_ALERTS, LIMITER_RULES, createAlertLimiter, type AlertKey, type AlertLimiter } from '../../../src/app/health-alerts.ts';
import type { ChainEventCode } from '../../../src/chain/events.ts';
import { EVENT_CODES, M0 } from './health-fixtures.ts';

const EVERY = 600_000;

describe('the tables', () => {
  it('every code of chain/events.ts has the class of s.21.7, and no other code is there', () => {
    const classes: Readonly<Record<string, readonly ChainEventCode[]>> = {
      fatal: ['chain-p0-blind', 'chain-wrong-cluster'],
      bug: ['chain-our-bug', 'chain-ticket-bug'],
      warn: [
        'chain-blocked', 'chain-p0-denied', 'chain-limit-learned', 'chain-budget-80', 'chain-shape', 'chain-rent-formula', 'chain-ws-flapping', 'chain-ws-sub-refused',
        'chain-ws-share-recycle',
      ],
      info: [
        'chain-429', 'chain-unblocked', 'chain-api-version', 'chain-stale', 'chain-ws-stall', 'chain-ws-oversize', 'chain-ws-unknown-sub', 'chain-ws-recycle',
        'chain-ws-logs-shed',
      ],
      count: ['chain-ws-up', 'chain-ws-down', 'chain-shed-up', 'chain-shed-down', 'chain-ws-logs-back', 'chain-time-none'],
    };
    const expected = Object.fromEntries(Object.entries(classes).flatMap(([severity, codes]) => codes.map((c) => [c, severity])));
    assert.deepEqual({ ...CHAIN_ALERTS }, expected);
    assert.deepEqual(Object.keys(CHAIN_ALERTS).sort(), [...EVENT_CODES].sort());
    assert.equal(Object.keys(CHAIN_ALERTS).length, 28);
    assert.ok(Object.isFrozen(CHAIN_ALERTS));
  });

  it('the rules, as written, frozen', () => {
    assert.deepEqual({ ...LIMITER_RULES }, { everyMs: 600_000 });
    assert.deepEqual({ ...ALERT_RULES }, {
      startOpenMs: 900_000,
      logsMissingMs: 30_000,
      logsRecycleMs: 60_000,
      recycleEveryMs: 300_000,
      shareRecycles: 2,
      shareWindowMs: 900_000,
      slotMs: 30_000,
      newerEvents: 5, // P143: VENUE_CHANGED opens at one, this message stays at five
    });
    assert.ok(Object.isFrozen(LIMITER_RULES) && Object.isFrozen(ALERT_RULES));
  });
});

type Mine = Alert & { readonly code: AlertKey };
const LOGS: Mine = Object.freeze({ code: 'logs-missing', severity: 'warn' });
const SELL: Mine = Object.freeze({ code: 'sell-disabled', severity: 'warn', codes: Object.freeze(['pumpswap']) });
const blind = (method: string): Mine => ({ code: 'chain-p0-blind', severity: 'fatal', codes: [method] });

interface Bench {
  readonly l: AlertLimiter;
  /** What the clock gives; `clockFails`: it throws. */
  readonly t: { mono: unknown; clockFails: boolean; sinkFails: boolean; latchFails: boolean };
  /** What the sink was handed, and the latch asked, each try. */
  readonly got: Alert[];
  readonly latched: string[];
}

function bench(): Bench {
  const t = { mono: M0 as unknown, clockFails: false, sinkFails: false, latchFails: false };
  const got: Alert[] = [];
  const latched: string[] = [];
  const may = (fails: boolean): void => {
    if (fails) {
      throw new Error('it failed');
    }
  };
  const l = createAlertLimiter({
    mono: {
      nowMs: () => {
        may(t.clockFails);
        return t.mono as number;
      },
    },
    alerts: {
      alert: (a) => {
        got.push(a);
        may(t.sinkFails);
      },
    },
    latch: {
      set: (r) => {
        latched.push(r);
        may(t.latchFails);
      },
    },
  });
  return { l, t, got, latched };
}

describe('createAlertLimiter', () => {
  it('a TypeError for each missing part and for a part without its member; the limiter is frozen; nothing is said at the start', () => {
    const good = { mono: { nowMs: () => M0 }, alerts: { alert: () => undefined }, latch: { set: () => undefined } };
    assert.doesNotThrow(() => createAlertLimiter(good));
    for (const part of ['mono', 'alerts', 'latch'] as const) {
      assert.throws(() => createAlertLimiter({ ...good, [part]: undefined } as unknown as typeof good), TypeError, `without ${part}`);
      assert.throws(() => createAlertLimiter({ ...good, [part]: null } as unknown as typeof good), TypeError, `${part} null`);
      assert.throws(() => createAlertLimiter({ ...good, [part]: {} } as unknown as typeof good), TypeError, `${part} without its member`);
    }
    const { l, got, latched } = bench();
    assert.ok(Object.isFrozen(l));
    assert.equal(l.suppressed(), 0);
    assert.deepEqual([got, latched], [[], []]);
  });

  it('one message of a key in 600,000 ms: held at 599,999, sent at 600,000; a held one is counted and does not move the time (P: >)', () => {
    const { l, t, got } = bench();
    const at = (ms: number): boolean => {
      t.mono = M0 + ms;
      return l.send(LOGS);
    };
    assert.equal(at(0), true);
    assert.equal(at(0), false);
    assert.equal(at(300_000), false);
    assert.equal(at(EVERY - 1), false);
    assert.equal(l.suppressed(), 3);
    assert.equal(at(EVERY), true, 'from the one that went, not from the last held');
    assert.equal(at(2 * EVERY - 1), false);
    assert.equal(at(2 * EVERY), true);
    assert.equal(at(100 * EVERY + 7), true);
    assert.equal(at(101 * EVERY + 6), false);
    assert.equal(got.length, 4);
    assert.equal(l.suppressed(), 5);
  });

  it('the sink gets the alert as it was given: its code, severity and codes, and no key', () => {
    const { l, got } = bench();
    l.send(LOGS);
    l.send(SELL);
    l.send(blind('getSlot'), 'chain-p0-blind:getSlot');
    assert.deepEqual(got, [LOGS, SELL, { code: 'chain-p0-blind', severity: 'fatal', codes: ['getSlot'] }]);
  });

  it("the key, not the code, is what is limited: two methods' chain-p0-blind both go at once (P), each once in its time", () => {
    const { l, t, got } = bench();
    assert.equal(l.send(blind('getSlot'), 'chain-p0-blind:getSlot'), true);
    assert.equal(l.send(blind('getMultipleAccounts'), 'chain-p0-blind:getMultipleAccounts'), true);
    assert.equal(l.send(blind('getSlot'), 'chain-p0-blind:getSlot'), false);
    assert.equal(l.send({ code: 'chain-p0-blind', severity: 'fatal' }), true, 'one that names no method: its code is its key');
    assert.equal(l.send({ code: 'chain-p0-blind', severity: 'fatal' }, 'chain-p0-blind'), false, 'the same key, given');
    t.mono = M0 + 1;
    assert.equal(l.send(LOGS), true);
    t.mono = M0 + EVERY;
    assert.equal(l.send(blind('getSlot'), 'chain-p0-blind:getSlot'), true);
    assert.equal(l.send(LOGS), false, 'each key its own time');
    assert.equal(got.length, 5);
    assert.equal(l.suppressed(), 3);
  });

  it('every key of the list goes once, whatever went before it', () => {
    const { l } = bench();
    const keys: readonly AlertKey[] = [
      ...EVENT_CODES, 'chain-event-unknown', 'chain-p0-blind:getSlot', 'chain-p0-blind:getGenesisHash', 'health-bug', 'health-loop-bug:tick', 'health-loop-bug:health', 'health-loop-bug:p0',
      'health-loop-bug:p3', 'loop-stuck:p0', 'loop-stuck:p3', 'logs-missing', 'stream-share-recycles', 'token-refusals:simulateTransaction', 'token-refusals:getProgramAccounts',
      'venue-events-newer:pump-curve', 'venue-events-newer:pumpswap', 'vet-stuck', 'sell-disabled', 'flow-shared-suspects', 'audit-page-too-large', 'slot-unknown-positions', 'slot-one-channel',
      'entry-expired-slot-known', 'money-check-stale', 'notes-over-limit',
    ];
    for (const code of keys) {
      assert.equal(l.send({ code, severity: 'info' }), true, code);
    }
    for (const code of keys) {
      assert.equal(l.send({ code, severity: 'info' }), false, code);
    }
    assert.equal(l.suppressed(), keys.length);
  });

  it("an alert sink that throws: false, the latch 'bug', no throw; the message counts as sent, so its key waits (P: the latch left alone)", () => {
    const { l, t, got, latched } = bench();
    t.sinkFails = true;
    assert.equal(l.send(LOGS), false);
    assert.deepEqual(latched, ['bug']);
    assert.equal(l.suppressed(), 0, 'not held back by the limit (R232)');
    t.sinkFails = false;
    t.mono = M0 + EVERY - 1;
    assert.equal(l.send(LOGS), false);
    assert.equal(l.suppressed(), 1);
    assert.equal(l.send(SELL), true, 'another key goes on');
    t.mono = M0 + EVERY;
    assert.equal(l.send(LOGS), true);
    assert.equal(got.length, 3);
    assert.deepEqual(latched, ['bug'], 'nothing else sets it');
  });

  it('the latch throwing too: still no throw; it is asked again at the next send, held back or not, until it is set (R231)', () => {
    const { l, t, latched } = bench();
    t.sinkFails = true;
    t.latchFails = true;
    assert.equal(l.send(LOGS), false);
    t.sinkFails = false;
    assert.doesNotThrow(() => l.send(LOGS));
    assert.ok(latched.length >= 2 && latched.every((r) => r === 'bug'));
    t.latchFails = false;
    latched.length = 0;
    l.send(LOGS); // held back: the latch is asked all the same
    assert.deepEqual(latched, ['bug']);
    l.send(SELL);
    assert.deepEqual(latched, ['bug'], 'set once');
  });

  it('a clock no one can read: the first message of a key goes; the next wait until a readable clock has counted 600,000 ms', () => {
    for (const [what, break_] of [
      ['a throw', (t: Bench['t']) => { t.clockFails = true; }],
      ['NaN', (t: Bench['t']) => { t.mono = Number.NaN; }],
      ['Infinity', (t: Bench['t']) => { t.mono = Number.POSITIVE_INFINITY; }],
      ['-Infinity', (t: Bench['t']) => { t.mono = Number.NEGATIVE_INFINITY; }],
      ['nothing', (t: Bench['t']) => { t.mono = undefined; }],
    ] as const) {
      // first sent while unreadable
      const a = bench();
      break_(a.t);
      assert.equal(a.l.send(LOGS), true, `${what}: the first goes`);
      assert.equal(a.l.send(LOGS), false, `${what}: not a second`);
      assert.equal(a.l.send(SELL), true, `${what}: another key's first goes`);
      assert.equal(a.l.suppressed(), 1, `${what} (R230)`);
      a.t.clockFails = false;
      a.t.mono = M0 + 50_000;
      assert.equal(a.l.send(LOGS), false, `${what}: the count begins here`);
      a.t.mono = M0 + 50_000 + EVERY - 1;
      assert.equal(a.l.send(LOGS), false, what);
      a.t.mono = M0 + 50_000 + EVERY;
      assert.equal(a.l.send(LOGS), true, what);
      // sent at a readable time, then unreadable
      const b = bench();
      assert.equal(b.l.send(LOGS), true);
      break_(b.t);
      assert.equal(b.l.send(LOGS), false, `${what}: later`);
      b.t.clockFails = false;
      b.t.mono = M0 + EVERY - 1;
      assert.equal(b.l.send(LOGS), false, what);
      b.t.mono = M0 + EVERY;
      assert.equal(b.l.send(LOGS), true, what);
      assert.deepEqual([a.latched, b.latched], [[], []], 'an unreadable clock is no bug of ours');
    }
  });

  it('a clock that goes back lets no second message through', () => {
    const { l, t } = bench();
    assert.equal(l.send(LOGS), true);
    for (const back of [1, EVERY, 5 * EVERY]) {
      t.mono = M0 - back;
      assert.equal(l.send(LOGS), false, `${back} ms back`);
    }
  });
});
