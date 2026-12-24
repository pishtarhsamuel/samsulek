// Step 3k-6b, tests first (D14): safety/probe.ts's second entrance, `held` (PHASE3_DESIGN s.24.24, P236 to P238): the same
// path and the same judgement as a vet's `run`, for the tokens we hold instead of the planned buy, with `mayAsk` before each
// request. Over probe-fixtures.ts's fakes, whose pricer answers a buy with PLANNED: no test here holds exactly that, but the
// one that compares the two entrances. `run` itself is pinned by the older probe tests and by the bytes it sends (below).
//
// Readings:
// - R660: "a context it cannot read" covers tokens outside 1 to 2^64 - 1 and a `mayAsk` that is no function: 'inconclusive'
//   without a request.
// - R661: only the word true from `mayAsk` lets a request go. A value that is no boolean is a fault of ours.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import type { HeldContext } from '../../../src/safety/probe.ts';
import type { ProbeOutcome } from '../../../src/safety/vet.ts';
import { HOLD, P1_SAFETY, PLANNED, QUOTE, BP, failWith, failure, harness, okAccounts, passWith, pworld, suspectNotes, walletAccount, type Harness, type PWorldSpec, type PassOpts } from './probe-fixtures.ts';

const WORLDS: readonly PWorldSpec[] = (['pump-curve', 'pumpswap'] as const).flatMap((venue) => [{ venue, program: 'spl' }, { venue, program: 'token-2022' }, { venue, program: 'token-2022', cashback: true }] as const);
const NOW = 50_000_000;
const WINDOW = 1_800_000;
const buyQuote = (): unknown => Object.freeze({ out: PLANNED, venueFee: 0n });

const contextOf = (h: Harness, tokens: unknown, over: Readonly<Record<string, unknown>> = {}): HeldContext =>
  ({
    request: { venue: h.pw.venue, mint: h.pw.mint, pool: h.pw.pool },
    read: h.pw.read,
    holders: h.holders,
    creator: h.pw.creator,
    tokenProgram: h.pw.program,
    maxLossBps: 100,
    tokens,
    mayAsk: () => true,
    ...over,
  }) as unknown as HeldContext;

/** A probe over a world whose simulated sale is one of `tokens`, while a buy would be quoted at PLANNED. */
const holding = (spec: PWorldSpec, tokens: bigint): Harness => harness(pworld(spec), { planned: tokens, script: { planned: buyQuote } });

describe('exactly the tokens held', () => {
  for (const spec of WORLDS) {
    it(`${String(spec.venue)}, ${String(spec.program)}${spec.cashback === true ? ', cashback' : ''}: 1, 7 and all a holder has are what is sold; no buy is ever quoted (P: the buy's quote)`, async () => {
      for (const tokens of [1n, 7n, HOLD]) {
        const h = holding(spec, tokens);
        assert.equal(await h.probe.held(contextOf(h, tokens)), 'pass');
        assert.deepEqual([h.errors, h.sims.map((s) => s.tx?.amount)], [[], [tokens]]);
        assert.ok(h.quotes.length > 0 && h.quotes.every((q) => q.side === 'sell' && q.amount === tokens));
        assert.deepEqual([...h.pre, ...h.sims].map((c) => c.opts), [P1_SAFETY, P1_SAFETY]);
      }
    });
  }

  it('a holder with one unit less is not taken, by the list or by the pre-read (P)', async () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const h = holding({ venue }, HOLD + 1n);
      assert.equal(await h.probe.held(contextOf(h, HOLD + 1n)), 'no-holder');
      assert.deepEqual([h.pre.length, h.sims.length], [0, 0]);
      const p = holding({ venue }, HOLD);
      const [first, second] = p.pw.cands;
      assert.ok(first !== undefined && second !== undefined);
      p.seat(first, {}, HOLD - 1n); // it sold one since the list was read
      assert.equal(await p.probe.held(contextOf(p, HOLD)), 'pass');
      assert.deepEqual([p.pre.length, p.sims.map((s) => s.tx?.seller)], [2, [second.owner]]);
    }
  });

  it('a decrease of one unit less or more is no pass, nor is one of the planned buy (P)', async () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      for (const decrease of [6n, 8n, 0n, PLANNED]) {
        const h = holding({ venue }, 7n);
        h.script.simulate = passWith(h, { decrease });
        assert.equal(await h.probe.held(contextOf(h, 7n)), 'mismatch', String(decrease));
      }
      const h = holding({ venue }, 7n);
      h.script.simulate = passWith(h, { trade: { tokenAmount: 6n }, sell: { baseAmountIn: 6n } }); // the event names another amount
      assert.equal(await h.probe.held(contextOf(h, 7n)), 'inconclusive');
    }
  });
});

describe('one path with run', () => {
  const scripts: Readonly<Record<string, (h: Harness) => void>> = {
    pass: () => undefined,
    hook: (h) => void (h.script.simulate = failWith(h, 'other', 1, { hook: true })),
    short: (h) => void (h.script.simulate = passWith(h, { decrease: PLANNED - 1n })),
    'at the bound': (h) => void (h.script.simulate = passWith(h, { proceeds: QUOTE - 100n * BP } satisfies PassOpts)),
    'over the bound': (h) => void (h.script.simulate = passWith(h, { proceeds: QUOTE - 101n * BP } satisfies PassOpts)),
    'our builder is wrong': (h) => void (h.script.simulate = failWith(h, h.pw.venue === 'pumpswap' ? 'pumpswap' : 'pump', h.pw.venue === 'pumpswap' ? 6061 : 6094)),
    'the venue says stop': (h) => void (h.script.simulate = failWith(h, h.pw.venue === 'pumpswap' ? 'pumpswap' : 'pump', h.pw.venue === 'pumpswap' ? 6021 : 6005)),
    'a flood of log lines': (h) => void (h.script.simulate = () => Promise.resolve(failure({ kind: 'bad-response', code: 'lines' }))),
    'the simulation times out': (h) => void (h.script.simulate = () => Promise.resolve(failure({ kind: 'timeout' }))),
    'the pre-read fails': (h) => void (h.script.accounts = () => Promise.resolve(failure({ kind: 'transport' }))),
    'an unjudged pre-read': (h) => void (h.script.accounts = (keys) => Promise.resolve(okAccounts(keys.map(() => null), 1n, false))),
    'no wallet will do': (h) => h.pw.cands.forEach((x) => h.seat(x, { wallet: walletAccount(0n) })),
    'nobody holds enough': (h) => void (h.holders = []),
    'the random source fails': (h) => void (h.script.random = () => 1),
  };

  it('with the same tokens the two say the same word, read the same accounts, send the same bytes and give the same notes; run asks the buy\'s quote, held does not', async () => {
    const words = new Set<ProbeOutcome>();
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      for (const [name, set] of Object.entries(scripts)) {
        const [vet, held] = [harness(pworld({ venue })), harness(pworld({ venue }))];
        for (const h of [vet, held]) {
          h.script.random = () => 0.5;
          set(h);
        }
        const { summary } = await vet.run();
        const word = await held.probe.held(contextOf(held, PLANNED));
        words.add(word);
        assert.equal(word, summary.outcome, `${venue}, ${name}`);
        const sent = (h: Harness): unknown => ({ pre: h.pre, sims: h.sims.map((s) => [s.bytes, s.opts]), notes: h.notes, green: h.probe.selfTest(venue) });
        assert.deepEqual(sent(held), sent(vet), `${venue}, ${name}`);
        assert.deepEqual([vet, held].map((h) => h.quotes.filter((q) => q.side === 'buy').length), [1, 0], name);
      }
    }
    assert.deepEqual([...words].sort(), ['curve-complete', 'honeypot', 'inconclusive', 'log-flood', 'loss-high', 'mismatch', 'no-holder', 'pass', 'read-failed', 'venue-disabled']);
  });

  it('run sends the bytes it sent before this step', async () => {
    const sums: string[] = [];
    for (const spec of WORLDS) {
      const h = harness(pworld(spec));
      await h.run();
      sums.push(createHash('sha256').update(h.sims[0]?.bytes ?? assert.fail('a simulation')).digest('hex').slice(0, 16));
    }
    assert.deepEqual(sums, ['e0154669e283d132', '027684e38a3c1bed', '8910c618a351c969', '681bc0c610e35c71', 'ee9ae7846e651805', '000a2b932c3f44be']);
  });
});

describe('mayAsk', () => {
  it('is asked before the pre-read and before the simulation, for each holder; no request goes after a no (P)', async () => {
    const wrong = (h: Harness): void => void (h.script.simulate = failWith(h, 'pump', 6094)); // each holder's sale fails: two simulations
    const full = holding({ venue: 'pump-curve' }, 7n);
    wrong(full);
    const order: string[] = [];
    const ask = (): boolean => {
      order.push(`${full.pre.length}/${full.sims.length}`);
      return true;
    };
    assert.equal(await full.probe.held(contextOf(full, 7n, { mayAsk: ask })), 'inconclusive');
    assert.deepEqual(order, ['0/0', '1/0', '1/1', '2/1']);
    const no: readonly (() => unknown)[] = [() => false, () => { throw new Error('gone'); }, () => undefined, () => 1]; // R661
    for (const answer of no) {
      for (let yes = 0; yes < 4; yes += 1) {
        const h = holding({ venue: 'pump-curve' }, 7n);
        wrong(h);
        let n = 0;
        const mayAsk = (): unknown => ((n += 1) <= yes ? true : answer());
        assert.equal(await h.probe.held(contextOf(h, 7n, { mayAsk })), 'read-failed', `${String(answer)} after ${yes}`);
        assert.equal(h.pre.length + h.sims.length, yes);
      }
    }
  });
});

describe('the self-test (P238)', () => {
  const wrong = (h: Harness): void => void (h.script.simulate = failWith(h, 'pump', 6094));

  it('a held pass makes it green for 1,799,999 ms and no longer (P)', async () => {
    const h = holding({ venue: 'pump-curve' }, 7n);
    assert.equal(h.probe.selfTest('pump-curve'), 'not-green');
    assert.equal(await h.probe.held(contextOf(h, 7n)), 'pass');
    for (const [after, says] of [[0, 'green'], [WINDOW - 1, 'green'], [WINDOW, 'not-green']] as const) {
      h.now = NOW + after;
      assert.deepEqual([h.probe.selfTest('pump-curve'), h.probe.selfTest('pumpswap')], [says, 'not-green'], String(after));
    }
  });

  it('five results of held probes that say our builder is wrong give the note once; they count with a vet\'s, and a held pass clears them', async () => {
    const one = holding({ venue: 'pump-curve', candidates: 1 }, 7n);
    wrong(one);
    for (let i = 1; i <= 7; i += 1) {
      await one.probe.held(contextOf(one, 7n));
      assert.equal(suspectNotes(one), i < 5 ? 0 : 1, String(i));
    }
    assert.deepEqual(one.notes, [{ name: 'builderSuspect', args: ['pump-curve'] }]);
    const both = harness(pworld({ venue: 'pump-curve', candidates: 1 }));
    wrong(both);
    for (let i = 0; i < 4; i += 1) {
      await both.run();
    }
    delete both.script.simulate;
    assert.equal(await both.probe.held(contextOf(both, PLANNED)), 'pass');
    wrong(both);
    for (let i = 0; i < 4; i += 1) {
      await both.run();
    }
    assert.equal(suspectNotes(both), 0, 'the four before the pass are gone');
    await both.probe.held(contextOf(both, PLANNED));
    assert.equal(suspectNotes(both), 1);
  });
});

describe('it never throws', () => {
  it('a context it cannot read, tokens out of bounds included: inconclusive, and no request (R660)', async () => {
    const h = holding({ venue: 'pump-curve' }, 7n);
    const thrower = new Proxy({}, { get: () => { throw new Error(h.pw.creator); } });
    const bad: readonly unknown[] = [
      null, undefined, 5, thrower,
      ...[0n, -1n, 1n << 64n, 7, '7', null, undefined].map((tokens) => contextOf(h, tokens)),
      ...[{ request: null }, { request: thrower }, { read: null }, { holders: null }, { creator: null }, { creator: 'x' }, { tokenProgram: 'spl-token' }, { mayAsk: undefined }, { mayAsk: true }].map((over) => contextOf(h, 7n, over)),
      ...[Number.NaN, -1, 501, '100', undefined].map((maxLossBps) => contextOf(h, 7n, { maxLossBps })),
      contextOf(h, 7n, { request: { venue: 'raydium-cpmm', mint: h.pw.mint, pool: h.pw.pool } }),
    ];
    for (const [i, c] of bad.entries()) {
      assert.equal(await h.probe.held(c as HeldContext), 'inconclusive', `context ${i}`);
    }
    assert.deepEqual([h.pre.length, h.sims.length, h.notes.length], [0, 0, 0]);
  });
});
