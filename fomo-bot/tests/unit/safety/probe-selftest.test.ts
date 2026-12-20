// Step 3f-3, tests first (D14): safety/probe.ts's builder self-test (PHASE3_DESIGN s.19.11, s.5.4 VENUE_CHANGED (d)):
// per venue, the monotonic times of results marked "self-test: yes" (s.19.4, s.19.6, s.19.7; a builder refusal, P77),
// a builderSuspect note at the fifth in 30 minutes with no pass since, a pass clearing the list and the noted flag,
// `selfTest(venue)` green only while a pass is under 30 minutes old on a finite clock at or after it; C57: a hook
// failure never counts. Written from the design text before the module exists, over probe-fixtures.ts's fakes.
//
// Readings (numbered after probe-sim.test.ts's R14 to R22):
// R23 The counting window: a result 1,799,999 ms old is kept, one 1,800,001 ms old is dropped; exactly 30 minutes is not
//     pinned.
// R24 selfTest is green at the pass and up to pass + 1,799,999 ms, not green at pass + 1,800,000 ms ("under 30 minutes").
// R25 A throwing builderSuspect counts as made: no second note before a pass.
// R26 A clock that throws or reads NaN at the bookkeeping: pinned only that run never throws, its check is unchanged and
//     selfTest is not green. A pass recorded at a NaN reading never makes selfTest green.
// R27 Counted (pinned): venue-read, config, recipients, a builder refusal other than mayhem, probe-wrong, event, quote,
//     above-quote. Not counted (pinned): every other result of s.19.4 to s.19.9, the F5 hook first (C57).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { acct, synthKey } from '../ingest/pool-fixtures.ts';
import { CURVE_OFF, buildPumpGlobal, withByte, withBytes } from '../venues/layouts.ts';
import {
  BP,
  PROCEEDS,
  PSALT,
  QUOTE,
  defaultSellQuote,
  expectCheck,
  failWith,
  failure,
  harness,
  okAccounts,
  passWith,
  pworld,
  show,
  suspectNotes,
  walletAccount,
  type CtxOver,
  type Harness,
  type Outcome,
  type PWorldSpec,
  type SentTx,
} from './probe-fixtures.ts';
import { synthBytes } from '../ingest/pool-fixtures.ts';

const CURVE: PWorldSpec = { venue: 'pump-curve', program: 'token-2022', candidates: 1 };
const SWAP: PWorldSpec = { venue: 'pumpswap', program: 'token-2022', candidates: 1 };
const T0 = 100_000_000;
const MIN = 60_000;
const WINDOW = 1_800_000;

type Mode = 'wrong' | 'pass' | 'hook';
/** A one-candidate probe whose simulation is a probe-wrong code, a pass or a hook failure, as `mode` says. */
function switchable(spec: PWorldSpec): { h: Harness; set: (m: Mode) => void; at: (ms: unknown) => Promise<Outcome> } {
  const h = harness(pworld(spec));
  let mode: Mode = 'wrong';
  const wrong = failWith(h, spec.venue === 'pumpswap' ? 'pumpswap' : 'pump', spec.venue === 'pumpswap' ? 6061 : 6094);
  const hook = failWith(h, 'other', 1, { hook: true });
  const pass = passWith(h);
  h.script.simulate = (tx: SentTx) => (mode === 'wrong' ? wrong(tx) : mode === 'hook' ? hook(tx) : pass(tx));
  return {
    h,
    set: (m) => {
      mode = m;
    },
    at: async (ms) => {
      h.now = ms;
      return h.run();
    },
  };
}

describe('builderSuspect: the fifth counted result in 30 minutes notes once (s.19.11)', () => {
  it('four results make no note, the fifth one note naming the venue only, a sixth no more', async () => {
    for (const spec of [CURVE, SWAP]) {
      const p = switchable(spec);
      for (let i = 0; i < 4; i += 1) {
        expectCheck(await p.at(T0 + i * MIN), 'reject', 'probe-inconclusive', { why: 'probe-wrong' });
      }
      assert.equal(suspectNotes(p.h), 0);
      await p.at(T0 + 4 * MIN);
      assert.equal(suspectNotes(p.h), 1);
      assert.deepEqual(p.h.notes.find((n) => n.name === 'builderSuspect')?.args, [spec.venue]);
      await p.at(T0 + 5 * MIN);
      assert.equal(suspectNotes(p.h), 1, 'no note again before a pass');
    }
  });
  it('a pass clears the list and the noted flag (P: a pass not clearing)', async () => {
    const p = switchable(CURVE);
    for (let i = 0; i < 4; i += 1) {
      await p.at(T0 + i * MIN);
    }
    p.set('pass');
    expectCheck(await p.at(T0 + 4 * MIN), 'pass', null);
    p.set('wrong');
    for (let i = 5; i < 9; i += 1) {
      await p.at(T0 + i * MIN);
    }
    assert.equal(suspectNotes(p.h), 0, 'the four before the pass are dropped');
    await p.at(T0 + 9 * MIN);
    assert.equal(suspectNotes(p.h), 1);
    p.set('pass');
    await p.at(T0 + 10 * MIN);
    p.set('wrong');
    for (let i = 11; i < 16; i += 1) {
      await p.at(T0 + i * MIN);
    }
    assert.equal(suspectNotes(p.h), 2, 'after a pass the flag is clear: a second note');
  });
  it('the window: 1,799,999 ms kept, 1,800,001 ms dropped (R23; P: no window)', async () => {
    const kept = switchable(CURVE);
    await kept.at(T0);
    for (let i = 0; i < 4; i += 1) {
      await kept.at(T0 + WINDOW - 1);
    }
    assert.equal(suspectNotes(kept.h), 1);
    const dropped = switchable(CURVE);
    await dropped.at(T0);
    for (let i = 0; i < 4; i += 1) {
      await dropped.at(T0 + WINDOW + 1);
    }
    assert.equal(suspectNotes(dropped.h), 0);
    await dropped.at(T0 + WINDOW + 2);
    assert.equal(suspectNotes(dropped.h), 1);
  });
  it('counted per venue', async () => {
    const pc = switchable(CURVE);
    const ps = switchable(SWAP);
    for (let i = 0; i < 4; i += 1) {
      await pc.at(T0 + i);
      await ps.at(T0 + i);
    }
    assert.equal(suspectNotes(pc.h) + suspectNotes(ps.h), 0);
  });
  it('a throwing note changes nothing and is not repeated (R25; P: a throwing note)', async () => {
    const ref = switchable(CURVE);
    const p = switchable(CURVE);
    p.h.script.builderSuspect = () => {
      throw new Error(`note-gone-marker ${p.h.pw.cands[0]?.owner ?? ''}`);
    };
    let last: Outcome | null = null;
    let want: Outcome | null = null;
    for (let i = 0; i < 6; i += 1) {
      last = await p.at(T0 + i * MIN);
      want = await ref.at(T0 + i * MIN);
    }
    assert.deepEqual(last?.check, want?.check);
    assert.equal(suspectNotes(p.h), 1, 'called once');
    assert.ok(!show(last).includes('note-gone-marker'));
  });
  it('C57: a hook failure never counts and never clears (P: a hook failure counted)', async () => {
    const p = switchable(CURVE);
    p.set('hook');
    for (let i = 0; i < 6; i += 1) {
      expectCheck(await p.at(T0 + i * MIN), 'reject', 'probe-honeypot', { why: 'hook' });
    }
    assert.equal(suspectNotes(p.h), 0);
    const q = switchable(CURVE);
    for (let i = 0; i < 4; i += 1) {
      await q.at(T0 + i * MIN);
    }
    q.set('hook');
    await q.at(T0 + 4 * MIN);
    assert.equal(suspectNotes(q.h), 0);
    q.set('wrong');
    await q.at(T0 + 5 * MIN);
    assert.equal(suspectNotes(q.h), 1, 'the hook did not clear the four before it');
  });
});

describe('selfTest(venue) (s.19.11, C104)', () => {
  it('no pass: not green on either venue', () => {
    const p = switchable(CURVE);
    assert.equal(p.h.probe.selfTest('pump-curve'), 'not-green');
    assert.equal(p.h.probe.selfTest('pumpswap'), 'not-green');
  });
  it('green from the pass to 29:59.999, not at 30:00.000 (R24; P: 29:59 and 30:00)', async () => {
    const p = switchable(CURVE);
    p.set('pass');
    await p.at(T0);
    for (const [dt, want] of [
      [0, 'green'],
      [1, 'green'],
      [WINDOW - 1, 'green'],
      [WINDOW, 'not-green'],
      [WINDOW + 1, 'not-green'],
    ] as const) {
      p.h.now = T0 + dt;
      assert.equal(p.h.probe.selfTest('pump-curve'), want, `at +${String(dt)} ms`);
    }
    p.h.now = T0;
    assert.equal(p.h.probe.selfTest('pumpswap'), 'not-green', 'per venue');
  });
  it('a clock going back, NaN, Infinity, a string or a throw: not green (P: a clock going back; NaN never green)', async () => {
    const p = switchable(CURVE);
    p.set('pass');
    await p.at(T0);
    for (const now of [T0 - 1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, String(T0)]) {
      p.h.now = now;
      assert.equal(p.h.probe.selfTest('pump-curve'), 'not-green', String(now));
    }
    p.h.script.mono = () => {
      throw new Error('clock-gone');
    };
    assert.equal(p.h.probe.selfTest('pump-curve'), 'not-green');
  });
  it('a pass recorded at a NaN or throwing clock never makes it green; the run itself is unchanged (R26)', async () => {
    for (const bad of [() => Number.NaN, () => assert.fail('clock-gone-marker')]) {
      const p = switchable(CURVE);
      p.set('pass');
      p.h.script.mono = bad;
      const o = await p.h.run();
      expectCheck(o, 'pass', null, { lossBps: 12 });
      assert.ok(!show(o).includes('clock-gone-marker'));
      delete p.h.script.mono;
      p.h.now = T0;
      assert.equal(p.h.probe.selfTest('pump-curve'), 'not-green');
    }
  });
  it('a later pass on a finite clock is green again', async () => {
    const p = switchable(SWAP);
    p.set('pass');
    await p.at(T0);
    p.set('wrong');
    await p.at(T0 + WINDOW + 5);
    assert.equal(p.h.probe.selfTest('pumpswap'), 'not-green');
    p.set('pass');
    await p.at(T0 + WINDOW + 10);
    assert.equal(p.h.probe.selfTest('pumpswap'), 'green');
  });
});

/** Five runs of the same one-candidate setup on one probe: the number of builderSuspect notes. */
async function notesAfterFive(spec: PWorldSpec, setup: (h: Harness) => void, over: CtxOver = {}): Promise<{ notes: number; o: Outcome }> {
  const h = harness(pworld(spec));
  setup(h);
  let o: Outcome | null = null;
  for (let i = 0; i < 5; i += 1) {
    h.now = T0 + i * MIN;
    o = await h.run(over);
  }
  assert.deepEqual(h.errors, []);
  return { notes: suspectNotes(h), o: o ?? assert.fail() };
}
const other32 = (i: number): Uint8Array => synthBytes(i, PSALT.stranger);
const ZERO8: readonly null[] = Array.from({ length: 8 }, () => null);
const setVenue = (h: Harness, data: Uint8Array, owner = h.pw.venueAccount.owner): void => {
  h.chain.set(h.pw.pool, acct(owner, data, h.pw.venueAccount.lamports));
};

describe('which results count (R27)', () => {
  const counted: readonly [string, PWorldSpec, (h: Harness) => void, CtxOver?][] = [
    ['venue-read', CURVE, (h) => setVenue(h, h.pw.venueAccount.data, PROGRAMS.system)],
    ['venue-read (pool mint)', SWAP, (h) => setVenue(h, withBytes(h.pw.venueAccount.data, 43, other32(2)))],
    ['config', CURVE, (h) => h.chain.set(h.pw.configKey, null)],
    ['recipients', CURVE, (h) => h.chain.set(h.pw.configKey, acct(PROGRAMS.pump, buildPumpGlobal({ buybackFeeRecipients: ZERO8 })))],
    [
      'a builder refusal (input, R9)',
      CURVE,
      (h) => h.chain.set(synthKey(3, PSALT.stranger), h.pw.venueAccount),
      { request: { ...pworld(CURVE).w.request, pool: synthKey(3, PSALT.stranger) } },
    ],
    ['probe-wrong', SWAP, (h) => (h.script.simulate = failWith(h, 'pump-fees', 6000))],
    ['event', CURVE, (h) => (h.script.simulate = passWith(h, { payloads: (e) => [e, e] }))],
    [
      'quote',
      CURVE,
      (h) => {
        h.script.quote = () => 'bad-reserves';
      },
    ],
    ['above-quote', SWAP, (h) => (h.script.simulate = passWith(h, { proceeds: QUOTE + 101n * BP }))],
  ];
  for (const [name, spec, setup, over] of counted) {
    it(`${name} counts: five make one note`, async () => {
      const { notes, o } = await notesAfterFive(spec, setup, over);
      assert.equal(notes, 1, show(o));
    });
  }
  const notCounted: readonly [string, PWorldSpec, (h: Harness) => void][] = [
    ['creator-moved', CURVE, (h) => setVenue(h, withBytes(h.pw.venueAccount.data, CURVE_OFF.creator, other32(1)))],
    ['pool-short', SWAP, (h) => setVenue(h, h.pw.venueAccount.data.slice(0, 299))],
    ['curve-complete (pre-read)', CURVE, (h) => setVenue(h, withByte(h.pw.venueAccount.data, CURVE_OFF.complete, 1))],
    ['no-holder unfit', CURVE, (h) => h.seat(h.pw.cands[0] ?? assert.fail(), { wallet: walletAccount(1n) })],
    ['read-failed (pre)', CURVE, (h) => (h.script.accounts = () => Promise.resolve(failure({ kind: 'timeout' })))],
    ['read-failed (sim)', CURVE, (h) => (h.script.simulate = () => Promise.resolve(failure({ kind: 'timeout' })))],
    ['log-flood', CURVE, (h) => (h.script.simulate = () => Promise.resolve(failure({ kind: 'bad-response', code: 'lines' })))],
    ['honeypot (token)', CURVE, (h) => (h.script.simulate = failWith(h, 'token-2022', 17))],
    ['balance (6023)', CURVE, (h) => (h.script.simulate = failWith(h, 'pump', 6023))],
    ['liquidity (6063)', SWAP, (h) => (h.script.simulate = failWith(h, 'pumpswap', 6063))],
    ['code', CURVE, (h) => (h.script.simulate = failWith(h, 'pump', 6000))],
    ['non-custom', CURVE, (h) => (h.script.simulate = failWith(h, 'pump', null))],
    ['attribution', CURVE, (h) => (h.script.simulate = failWith(h, 'pump', 6005, { errCustom: 6006 }))],
    ['slot', CURVE, (h) => (h.script.simulate = passWith(h, { edit: (s) => (s.s1 = 5_000n) }))],
    ['shape', CURVE, (h) => (h.script.simulate = passWith(h, { edit: (s) => (s.fee = null) }))],
    ['accumulator', CURVE, (h) => (h.script.simulate = passWith(h, { edit: (s, tx) => (s.balances !== null ? (s.balances.pre[tx.watched[0] ?? -1] = 0n) : undefined) }))],
    ['mismatch (decrease)', CURVE, (h) => (h.script.simulate = passWith(h, { decrease: 1n }))],
    ['mismatch (event-net)', CURVE, (h) => (h.script.simulate = passWith(h, { netOut: PROCEEDS + 1n }))],
    ['loss-high', CURVE, (h) => (h.script.simulate = passWith(h, { proceeds: QUOTE - 101n * BP }))],
    ['zero-out (6003)', CURVE, (h) => (h.script.simulate = failWith(h, 'pump', 6003))],
  ];
  for (const [name, spec, setup] of notCounted) {
    it(`${name} does not count`, async () => {
      const { notes, o } = await notesAfterFive(spec, setup);
      assert.equal(notes, 0, show(o));
    });
  }
  it('the quote counted only for the event quote: a passing quote with a failing moveBps quote counts nothing', async () => {
    const { notes, o } = await notesAfterFive(CURVE, (h) => {
      h.script.quote = (read) => ((read as { curve?: { virtualQuote?: bigint } }).curve?.virtualQuote === 40_000_000_000n ? defaultSellQuote(h, read) : 'bad-reserves');
    });
    expectCheck(o, 'pass', null);
    assert.equal(notes, 0);
  });
});

// Added by the main session after the planted-bug run (PHASE3_DESIGN s.19.20 item 4).
describe('main session: the self-test edges the planted-bug run found open (s.19.11)', () => {
  const eventSteps: readonly [string, string, PWorldSpec, (h: Harness) => void][] = [
    ['decode (curve)', 'decode', CURVE, (h) => (h.script.simulate = passWith(h, { payloads: (e) => [e.slice(0, 20)] }))],
    ['decode (pool)', 'decode', SWAP, (h) => (h.script.simulate = passWith(h, { payloads: (e) => [e.slice(0, 20)] }))],
    ['bind (curve)', 'bind', CURVE, (h) => (h.script.simulate = passWith(h, { trade: { isBuy: 1 } }))],
    ['bind (pool)', 'bind', SWAP, (h) => (h.script.simulate = passWith(h, { sell: { baseAmountIn: 1n } }))],
    ['reserves (curve)', 'reserves', CURVE, (h) => (h.script.simulate = passWith(h, { reserves: { vq: 40_000_000_000n, vt: 0n } }))],
    ['reserves (pool)', 'reserves', SWAP, (h) => (h.script.simulate = passWith(h, { reserves: { B: 0n, QB: 1n, V: 1n } }))],
    ['no payload', 'payload', CURVE, (h) => (h.script.simulate = passWith(h, { payloads: () => [] }))],
  ];
  for (const [name, at, spec, setup] of eventSteps) {
    it(`an event failure at ${name} counts: five make one note`, async () => {
      const { notes, o } = await notesAfterFive(spec, setup);
      expectCheck(o, 'reject', 'probe-inconclusive', { why: 'event', at });
      assert.equal(notes, 1, show(o));
    });
  }
  it("a pass clears its own probe's earlier counted attempt", async () => {
    const h = harness(pworld({ ...CURVE, candidates: 2 }));
    const wrong = failWith(h, 'pump', 6094);
    const pass = passWith(h);
    let first = true;
    h.script.simulate = (tx: SentTx, n: number) => (first && n === 1 ? pass(tx) : wrong(tx));
    h.now = T0;
    expectCheck(await h.run(), 'pass', null, { attempts: 2 });
    first = false;
    for (let i = 1; i <= 2; i += 1) {
      h.now = T0 + i * MIN;
      await h.run(); // two counted attempts each
    }
    assert.equal(suspectNotes(h), 0, 'four counted since the pass');
    h.now = T0 + 3 * MIN;
    await h.run();
    assert.equal(suspectNotes(h), 1);
  });
  it('results read before the last pass (a clock going back) are dropped', async () => {
    const p = switchable(CURVE);
    p.set('pass');
    await p.at(T0);
    p.set('wrong');
    for (let i = 0; i < 6; i += 1) {
      await p.at(T0 - 10 * MIN + i * MIN);
    }
    assert.equal(suspectNotes(p.h), 0);
  });
  it('a result read at an infinite clock is not counted', async () => {
    const p = switchable(CURVE);
    await p.at(Number.POSITIVE_INFINITY);
    for (let i = 0; i < 4; i += 1) {
      await p.at(T0 + i * MIN);
    }
    assert.equal(suspectNotes(p.h), 0, 'four finite results');
    await p.at(T0 + 4 * MIN);
    assert.equal(suspectNotes(p.h), 1);
  });
  it('a throwing builderSuspect leaves the run that called it with its own check', async () => {
    const p = switchable(CURVE);
    p.h.script.builderSuspect = () => {
      throw new Error('note-gone');
    };
    let o: Outcome | null = null;
    for (let i = 0; i < 5; i += 1) {
      o = await p.at(T0 + i * MIN);
    }
    expectCheck(o ?? assert.fail(), 'reject', 'probe-inconclusive', { why: 'probe-wrong', program: 'pump', code: 6094 });
    assert.equal(suspectNotes(p.h), 1);
  });
  it("the summary names the last built instruction, not a later pre-read's plan", async () => {
    const pw = pworld({ venue: 'pump-curve', program: 'spl', candidates: 2 });
    const h = harness(pw);
    h.script.simulate = failWith(h, 'pump', 6023);
    const cashbackCurve = acct(pw.venueAccount.owner, withByte(pw.venueAccount.data, CURVE_OFF.cashback, 1), pw.venueAccount.lamports);
    h.script.accounts = (keys, n) => Promise.resolve(okAccounts(keys.map((k, i) => (n === 1 && i === 0 ? cashbackCurve : n === 1 && i === 2 ? null : (h.chain.get(k) ?? null)))));
    const o = await h.run();
    expectCheck(o, 'reject', 'probe-inconclusive', { why: 'balance', attempts: 1, tried: 2 });
    assert.equal(o.summary.instruction, 'sell-v3');
  });
});
