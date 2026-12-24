// Step 3k-6b, tests first (D14): safety/held.ts, the trial sale of a coin we hold (PHASE3_DESIGN s.24.24, P235 to P240): what
// it reads and in which order, every word it answers, when it asks nothing, and its time. The sale itself is
// probe-held.test.ts's, the wiring held-wiring.test.ts's, random answers held.property.test.ts's. Fakes: held-fixtures.ts.
// Every answer of a rig is checked there: frozen, { kind, code } only, a code of the list, so no address can be in it (D13).
//
// Readings (the design is silent, or its words allow two things):
// - R655: a request whose field throws when it is read is `unclear` without a question; `bad-request` and `internal` both fit.
// - R656: a holder query that failed for any reason but `too-large`, or was not judged, is `unclear` and reaches no probe.
//   Row 8 of the table says `holders`, the text under it `read-failed` or `stale-read` ("an answer counts like in the vet"):
//   each of the three is accepted. holdersOf itself does not look at `judged`, so held.ts has to.
// - R657: an answer that is no object at all: `read-failed` or `internal`. A call that throws or rejects: `internal`, as "a
//   throw anywhere" says, though the vet calls that `read-failed`.
// - R658: with the time over after the last read, the probe may be asked (its `mayAsk` then says no) or not (`late`): no
//   request goes out and the answer is `unclear` either way.
// - R659: a selfTest that throws is `internal`, one that answers anything but the word 'green' is `honeypot-unproven`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import ts from 'typescript';
import { EXIT_LOOP_RULES } from '../../../src/app/exit-loop.ts';
import { createBudgetGovernor } from '../../../src/chain/budget.ts';
import type { CallOpts } from '../../../src/chain/client.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import { METHOD_TABLE, type Priority } from '../../../src/chain/limits.ts';
import type { Address } from '../../../src/core/solana.ts';
import { HELD_RULES, createHeldProbe, type HeldDeps, type HeldOutcome, type HeldRequest } from '../../../src/safety/held.ts';
import { holderQueries } from '../../../src/safety/holders.ts';
import { FAILURES, okAnswer } from './holder-fixtures.ts';
import { P1_SAFETY, failWith, okAccounts as okPre, passWith, walletAccount } from './probe-fixtures.ts';
import { BEGAN, MAX_LOSS_BPS, UNCLEAR_WORDS, c95World, checked, realRig, requestOf, rig, type Rig } from './held-fixtures.ts';
import { creatorBytesOf, creatorOf, holdersOfWorld, okAccounts, readOf, show, world, type Call, type CallKind, type Program, type VetVenue, type World } from './vet-fixtures.ts';

const VENUES = ['pump-curve', 'pumpswap'] as const;
const PROGRAMS_OF = ['spl', 'token-2022'] as const;
const U64_MAX = (1n << 64n) - 1n;
const LAST = 45_000;
const MIN = 60_000;

const kindsOf = (r: Rig): CallKind[] => r.rec.calls.map((c) => c.kind);
const readsOf = (venue: VetVenue, program: Program): CallKind[] => [...(venue === 'pumpswap' ? (['pool'] as const) : []), 'batch', 'holders-1', ...(program === 'spl' ? [] : (['holders-2'] as const))];
/** The recorder's own answer to a batch or a pool read. */
const ownAccounts = (w: World, c: Call): unknown => okAccounts((c.keys ?? []).map((k) => w.chain.get(k) ?? null), w.contextSlot);

describe('the way through', () => {
  for (const venue of VENUES) {
    for (const program of PROGRAMS_OF) {
      it(`${venue}, ${program}: the reads in order, one at a time, each P1 'safety' (P: P0); then the probe once, with what they said`, async () => {
        const w = world({ venue, program });
        const r = rig(createHeldProbe, w);
        assert.deepEqual(await r.ask({ tokens: 7n }), { kind: 'sells', code: 'sells' });
        assert.deepEqual(kindsOf(r), readsOf(venue, program));
        assert.equal(r.rec.maxInFlight(), 1);
        const calls = r.rec.calls;
        for (const c of calls) {
          assert.deepEqual(c.opts, P1_SAFETY, c.kind);
        }
        // the vet's batch without the metadata account, its last (PumpSwap's list has the mint, learned vaults and all)
        assert.deepEqual(calls.filter((c) => c.kind === 'batch').map((c) => c.keys), [w.batchKeys.slice(0, -1)]);
        assert.deepEqual(calls.filter((c) => c.kind === 'pool').map((c) => c.keys), venue === 'pumpswap' ? [[w.pool]] : []);
        assert.deepEqual(calls.filter((c) => c.method === 'programAccounts').map((c) => c.query), holderQueries(w.mint, program));
        const holders = holdersOfWorld(w);
        assert.ok(holders.ok);
        const { request, read, holders: list, creator, tokenProgram, maxLossBps, tokens, mayAsk } = r.probe.asked[0] ?? assert.fail('the probe was asked');
        assert.equal(r.probe.asked.length, 1);
        assert.deepEqual([request.venue, request.mint, request.pool], [venue, w.mint, w.pool]);
        assert.deepEqual([read, list, creator, tokenProgram, maxLossBps, tokens], [readOf(w), holders.holders, w.creator, program, MAX_LOSS_BPS, 7n]);
        assert.equal(mayAsk(), true);
        assert.deepEqual([r.gate.asked, r.bound.reads], [[venue], 1]);
      });
    }
  }
});

describe('its answers (P238)', () => {
  it('sells only for pass; every other word of the probe but honeypot is unclear with that word; anything else is internal', async () => {
    const r = rig(createHeldProbe, world({ program: 'spl' }));
    r.probe.green = () => 'green';
    for (const word of UNCLEAR_WORDS) {
      r.probe.word = () => word;
      assert.deepEqual(await r.ask(), { kind: 'unclear', code: word });
    }
    const wrong: readonly (() => unknown)[] = [
      () => 'sells', () => 'Pass', () => 'toString', () => '', () => null, () => undefined, () => 1, () => ({ outcome: 'pass' }), () => ['pass'],
      () => {
        throw new Error('gone');
      },
      () => Promise.reject(new Error('gone')),
    ];
    for (const word of wrong) {
      r.probe.word = word;
      assert.deepEqual(await r.ask(), { kind: 'unclear', code: 'internal' }, String(word));
    }
  });

  it('honeypot only while the self-test of this venue is green when the probe has answered (P: ignored, or asked before)', async () => {
    for (const venue of VENUES) {
      const r = rig(createHeldProbe, world({ venue, program: 'spl' }));
      r.probe.word = () => 'honeypot';
      r.probe.green = (v) => (v === venue ? 'green' : 'not-green');
      assert.deepEqual(await r.ask(), { kind: 'honeypot', code: 'honeypot' });
      assert.deepEqual(r.probe.tested.filter((v) => v !== venue), []);
      for (const other of ['not-green', true, 'GREEN', null, undefined]) {
        r.probe.green = () => other;
        assert.deepEqual(await r.ask(), { kind: 'unclear', code: 'honeypot-unproven' }, String(other));
      }
      r.probe.green = () => {
        throw new Error('gone'); // R659
      };
      assert.deepEqual(await r.ask(), { kind: 'unclear', code: 'internal' });
      for (const [before, after, code] of [['green', 'not-green', 'honeypot-unproven'], ['not-green', 'green', 'honeypot']] as const) {
        let now: string = before;
        r.probe.green = () => now;
        r.probe.word = () => {
          now = after;
          return 'honeypot';
        };
        assert.equal((await r.ask()).code, code, `${before}, then ${after}`);
      }
    }
  });

  it('its own pass makes the self-test green: a honeypot 5 minutes and 1,799,999 ms later counts, at 1,800,000 ms or with no pass ever it does not (P)', async () => {
    const r = realRig(createHeldProbe, c95World('pump-curve', 'token-2022', 0), 7n);
    const hook = failWith(r.h, 'other', 1, { hook: true });
    r.h.script.simulate = hook;
    assert.equal((await r.ask()).code, 'honeypot-unproven', 'no pass ever');
    r.h.script.simulate = passWith(r.h);
    assert.equal((await r.ask()).code, 'sells');
    r.h.script.simulate = hook;
    for (const [after, code] of [[5 * MIN, 'honeypot'], [1_799_999, 'honeypot'], [1_800_000, 'honeypot-unproven']] as const) {
      r.clock.now = BEGAN + after;
      assert.equal((await r.ask()).code, code, String(after));
    }
  });
});

describe('it asks nothing', () => {
  it('while the venue is not enabled: only the word true opens it, a throw does not (P239)', async () => {
    for (const venue of VENUES) {
      const r = rig(createHeldProbe, world({ venue }));
      const closed: readonly (() => unknown)[] = [() => false, () => 1, () => 'true', () => 0n, () => null, () => undefined, () => ({}), () => Promise.resolve(true)];
      const gates = [...closed, (): unknown => { throw new Error('gone'); }];
      for (const gate of gates) {
        r.gate.enabled = gate;
        r.clock.now = Number.NaN; // the gate comes before the clock
        assert.deepEqual(await r.ask(), { kind: 'unclear', code: 'not-enabled' }, String(gate));
      }
      assert.deepEqual([r.rec.calls.length, r.probe.asked.length, r.gate.asked.length], [0, 0, gates.length]);
      r.gate.enabled = (v) => v !== venue;
      assert.equal((await r.ask()).code, 'not-enabled', 'it is asked for the venue of the request');
    }
  });

  it('for a request that is not one, before it asks for the venue; the bounds of tokens are 1 and 2^64 - 1 (P)', async () => {
    const w = world({ program: 'spl' });
    const r = rig(createHeldProbe, w);
    const bad: readonly Readonly<Record<string, unknown>>[] = [
      ...[0n, -1n, U64_MAX + 1n, 1, '1', Number.NaN, null, undefined].map((tokens) => ({ tokens })),
      ...['raydium-cpmm', 'pump', 'PUMPSWAP', '', null, undefined, ['pump-curve']].map((venue) => ({ venue })),
      ...['', 'abc', ` ${w.mint}`, `${w.mint}1`, w.mint.slice(1), 5, null, undefined].flatMap((key) => [{ mint: key }, { pool: key }]),
    ];
    for (const over of bad) {
      assert.deepEqual(await r.ask(over), { kind: 'unclear', code: 'bad-request' }, show(over));
    }
    for (const none of [null, undefined, 5, 'x', []]) {
      assert.equal(checked(await r.held(none as unknown as HeldRequest)).code, 'bad-request');
    }
    for (const field of ['mint', 'venue', 'pool', 'tokens']) {
      const hostile = Object.defineProperty({ ...requestOf(w) }, field, { get: () => { throw new Error(w.mint); } });
      assert.ok(['bad-request', 'internal'].includes(checked(await r.held(hostile)).code), field); // R655
    }
    assert.deepEqual([r.rec.calls.length, r.gate.asked.length, r.probe.asked.length], [0, 0, 0]);
    for (const tokens of [1n, U64_MAX]) {
      assert.equal((await r.ask({ tokens })).code, 'sells');
    }
    assert.deepEqual(r.probe.asked.map((c) => c.tokens), [1n, U64_MAX]);
  });

  it('it reads each field of the request once: one that changes afterwards changes nothing', async () => {
    const w = world({ program: 'spl' });
    const r = rig(createHeldProbe, w);
    const reads = new Map<string | symbol, number>();
    const later: Readonly<Record<string, unknown>> = { mint: w.pool, venue: 'pumpswap', pool: w.mint, tokens: 0n };
    const changing = new Proxy({ ...requestOf(w) } as Record<string, unknown>, {
      get: (t, k) => {
        reads.set(k, (reads.get(k) ?? 0) + 1);
        return reads.get(k) === 1 ? t[String(k)] : later[String(k)];
      },
    });
    assert.equal(checked(await r.held(changing as unknown as HeldRequest)).code, 'sells');
    assert.deepEqual([...reads.values()].filter((n) => n !== 1), []);
    assert.equal(r.probe.asked[0]?.tokens, 1_000n);
  });

  it('a pool that is not the coin\'s own is refused before any read', async () => {
    for (const venue of VENUES) {
      const r = rig(createHeldProbe, world({ venue }));
      assert.equal((await r.ask({ pool: world({ venue, index: 1 }).pool })).code, 'pool');
      assert.deepEqual(r.rec.calls, []);
    }
  });
});

describe('a read that says no ends it: no further question, no probe', () => {
  const stops = (r: Rig, after: readonly CallKind[]): void => {
    assert.deepEqual([kindsOf(r), r.probe.asked.length], [after, 0]);
  };

  it('the pool and the batch: failed, stale, unjudged, without a slot, one account short or over; a throw', async () => {
    const cases: readonly (readonly [string, (w: World, c: Call) => unknown, readonly string[]])[] = [
      ...Object.values(FAILURES).map((failure) => [failure.kind, () => ({ ok: false, failure }), [failure.kind === 'stale' ? 'stale-read' : 'read-failed']] as const),
      ['unjudged', (w, c) => ({ ...(ownAccounts(w, c) as object), judged: false }), ['stale-read']],
      ['judged is a word', (w, c) => ({ ...(ownAccounts(w, c) as object), judged: 'true' }), ['stale-read']],
      ['ok is 1', (w, c) => ({ ...(ownAccounts(w, c) as object), ok: 1 }), ['read-failed', 'internal']],
      ['no slot', (w, c) => ({ ...(ownAccounts(w, c) as object), contextSlot: null }), ['read-failed']],
      ['a slot that is a number', (w, c) => ({ ...(ownAccounts(w, c) as object), contextSlot: 1_000 }), ['read-failed']],
      ['one short', (w, c) => okAccounts((c.keys ?? []).slice(1).map((k) => w.chain.get(k) ?? null), w.contextSlot), ['read-failed']],
      ['one over', (w, c) => okAccounts([...(c.keys ?? []).map((k) => w.chain.get(k) ?? null), null], w.contextSlot), ['read-failed']],
      ['no list', (w, c) => ({ ...(ownAccounts(w, c) as object), value: { length: (c.keys ?? []).length } }), ['read-failed']],
      ['null', () => null, ['read-failed', 'internal']], // R657
      ['a throw', () => { throw new Error('gone'); }, ['internal']],
    ];
    const w = world({ venue: 'pumpswap', program: 'spl' });
    for (const kind of ['pool', 'batch'] as const) {
      for (const [name, answer, codes] of cases) {
        const r = rig(createHeldProbe, w);
        r.rec.script[kind] = (c) => answer(w, c);
        const { code } = await r.ask();
        assert.ok(codes.includes(code), `${kind}, ${name}: ${code}`);
        stops(r, kind === 'pool' ? ['pool'] : ['pool', 'batch']);
      }
    }
  });

  it('what the accounts say: a pool that cannot be read, a finished curve (with reserves or without), a mint that is none', async () => {
    const curve = { venue: 'pump-curve', program: 'spl' } as const;
    const swap = { venue: 'pumpswap', program: 'spl' } as const;
    const cut = (w: World): void => {
      const a = w.chain.get(w.mint) ?? assert.fail('a mint');
      w.chain.set(w.mint, { ...a, space: a.space - 1, data: a.data.slice(0, -1) });
    };
    const cases: readonly (readonly [string, World, (w: World) => void, string, readonly CallKind[]])[] = [
      ['no curve', world(curve), (w) => void w.chain.set(w.pool, null), 'pool', ['batch']],
      ['a newer curve', world({ ...curve, curveLen: 207 }), () => undefined, 'pool', ['batch']],
      ['no pool', world(swap), (w) => void w.chain.set(w.pool, null), 'pool', ['pool']],
      ['no vault', world(swap), (w) => void w.chain.set(w.batchKeys[2] as string, null), 'pool', ['pool', 'batch']],
      ['finished, its reserves still there', world({ ...curve, curve: { complete: 1 } }), () => undefined, 'curve-complete', ['batch']],
      ['finished and emptied', world({ ...curve, curve: { complete: 1, virtualQuote: 0n, virtualToken: 0n, realQuote: 0n, realToken: 0n } }), () => undefined, 'curve-complete', ['batch']],
      ['no mint', world(curve), (w) => void w.chain.set(w.mint, null), 'mint', ['batch']],
      ['a mint one byte short', world(curve), cut, 'mint', ['batch']],
      ['a Token-2022 mint cut off', world({ ...swap, program: 'token-2022' }), cut, 'mint', ['pool', 'batch']],
    ];
    for (const [name, w, change, code, after] of cases) {
      const r = rig(createHeldProbe, w);
      change(w);
      assert.equal((await r.ask()).code, code, name);
      stops(r, after);
    }
  });

  it('no creator (the zero key): no-creator, and no holder query (P); else it is the one in the batch, not in the first read', async () => {
    for (const venue of VENUES) {
      const r = rig(createHeldProbe, world({ venue, creator: null }));
      assert.equal((await r.ask()).code, 'no-creator');
      stops(r, readsOf(venue, 'spl').slice(0, -1));
    }
    const w = world({ venue: 'pumpswap', program: 'spl' });
    const moved = world({ venue: 'pumpswap', program: 'spl', creator: creatorBytesOf(9) });
    const r = rig(createHeldProbe, w);
    r.rec.script.batch = (c) => ownAccounts(moved, c);
    assert.equal((await r.ask()).code, 'sells');
    assert.equal(r.probe.asked[0]?.creator, creatorOf(9));
  });

  it('the holders: too-large at the first and at the second query is too-many-holders; a sum that does not match, a failure and an unjudged list say nothing either', async () => {
    const w = world({ program: 'token-2022' });
    for (const kind of ['holders-1', 'holders-2'] as const) {
      const own = (kind === 'holders-1' ? w.holderAnswers[1] : w.holderAnswers[2]) as unknown as { readonly value: readonly never[] };
      const cases: readonly (readonly [string, () => unknown, readonly string[]])[] = [
        ...Object.values(FAILURES).map((failure) => [failure.kind, () => ({ ok: false, failure }), failure.kind === 'too-large' ? ['too-many-holders'] : ['holders', 'read-failed', 'stale-read']] as const), // R656
        ['unjudged', () => ({ ...own, judged: false }), ['holders', 'stale-read']],
        ['null', () => null, ['holders', 'read-failed', 'internal']],
        ['a throw', () => { throw new Error('gone'); }, ['internal']],
      ];
      for (const [name, answer, codes] of cases) {
        const r = rig(createHeldProbe, w);
        r.rec.script[kind] = answer;
        const { code } = await r.ask();
        assert.ok(codes.includes(code), `${kind}, ${name}: ${code}`);
        stops(r, kind === 'holders-1' ? ['batch', 'holders-1'] : ['batch', 'holders-1', 'holders-2']);
      }
      const r = rig(createHeldProbe, w);
      r.rec.script[kind] = () => okAnswer(own.value.slice(1), 1_001n);
      assert.equal((await r.ask()).code, 'holders');
      stops(r, ['batch', 'holders-1', 'holders-2']);
    }
  });
});

describe('its time (P240)', () => {
  it('45,000 ms is the loop\'s 60,000 less the longest timeout a call may have', () => {
    assert.deepEqual(HELD_RULES, { lastAskMs: LAST });
    assert.ok(Object.isFrozen(HELD_RULES));
    const longest = Math.max(...(['getMultipleAccounts', 'getProgramAccounts', 'simulateTransaction'] as const).map((m) => METHOD_TABLE[m].timeoutMs));
    assert.equal(longest, 15_000);
    assert.ok(HELD_RULES.lastAskMs + longest <= EXIT_LOOP_RULES.probeLostMs);
  });

  it('each call may begin 44,999 ms after the first reading, none at 45,000, nor with a clock that throws, gives no number, went back or jumped (P)', async () => {
    const w = world({ venue: 'pumpswap', program: 'token-2022' });
    const all = readsOf('pumpswap', 'token-2022');
    const gone = (): never => {
      throw new Error('no clock');
    };
    for (const [later, on] of [[LAST - 1, true], [0, true], [LAST, false], [LAST + 1, false], [3_600_000, false], [-1, false], [Number.NaN, false], [Number.POSITIVE_INFINITY, false], ['x', false], [gone, false]] as const) {
      const at = typeof later === 'number' ? BEGAN + later : later;
      // `n` calls go out before the clock changes; at 0 it is another at its second reading, before the first call
      for (let n = 0; n <= all.length; n += 1) {
        const r = rig(createHeldProbe, w);
        let first = true;
        const start = (): unknown => {
          if (!first && n === 0) {
            r.clock.now = at;
            return typeof at === 'function' ? at() : at;
          }
          first = false;
          return BEGAN;
        };
        r.clock.now = start;
        r.rec.onCall = () => {
          if (r.rec.calls.length === n) {
            r.clock.now = at;
          }
        };
        const o = await r.ask();
        const what = `${String(later)} after ${n} calls: ${show(o)}`;
        if (on) {
          assert.deepEqual([kindsOf(r), o.code], [all, 'sells'], what);
        } else {
          assert.deepEqual(kindsOf(r), all.slice(0, n), what);
          assert.equal(o.kind, 'unclear', what);
          assert.ok(o.code === 'late' || (n === all.length && o.code === 'read-failed'), what); // R658
        }
        assert.ok(r.probe.asked.every((c) => c.mayAsk() === on), what);
      }
    }
    for (const now of [Number.NaN, Number.NEGATIVE_INFINITY, null, '5', 5n, gone]) {
      const r = rig(createHeldProbe, w);
      r.clock.now = now;
      assert.deepEqual([(await r.ask()).code, r.rec.calls.length], ['clock', 0], 'no first reading');
    }
  });

  it('with the real probe, every call answering only when its time is up: the last begins before 45,000 ms, and the answer is there by 60,000', async () => {
    const r = realRig(createHeldProbe, c95World('pumpswap', 'token-2022', 0), 7n);
    let now = BEGAN;
    const began: number[] = [];
    r.clock.now = () => now;
    const takes = (ms: number): void => {
      began.push(now - BEGAN);
      now += ms;
    };
    r.rec.onCall = (c) => takes(c.method === 'accounts' ? 5_000 : 15_000);
    r.h.script.accounts = (keys) => {
      takes(5_000);
      return Promise.resolve(okPre(keys.map((k) => r.h.chain.get(k) ?? null)));
    };
    r.h.script.simulate = (tx) => {
      takes(5_000);
      return passWith(r.h)(tx);
    };
    assert.equal((await r.ask()).code, 'read-failed', 'the simulation would begin at 45,000 ms: it does not');
    assert.deepEqual(began, [0, 5_000, 10_000, 25_000, 40_000]);
    assert.ok(now - BEGAN <= EXIT_LOOP_RULES.probeLostMs);
    assert.equal(r.h.sims.length, 0);
  });

  it('it has no memory: a call left hanging disturbs no later one, whose time is its own', async () => {
    const w = world({ program: 'spl' });
    const r = rig(createHeldProbe, w);
    let answer: ((v: unknown) => void) | null = null;
    r.rec.script.batch = (c) => (answer === null ? new Promise((done) => { answer = done; }) : ownAccounts(w, c));
    const lost = r.ask({ tokens: 1n });
    r.clock.now = BEGAN + MIN;
    assert.equal((await r.ask({ tokens: 2n })).code, 'sells');
    const again = r.ask({ tokens: 3n });
    (answer as ((v: unknown) => void) | null)?.(okAccounts([], 1_000n));
    assert.equal((await lost).code, 'read-failed');
    assert.equal((await again).code, 'sells');
    assert.deepEqual(r.probe.asked.map((c) => c.tokens), [2n, 3n]);
  });
});

describe('with the real probe', () => {
  it('both venues, both programs: exactly the tokens held are in the bytes sent, however few or many (P: the buy\'s quote)', async () => {
    let index = 0;
    for (const venue of VENUES) {
      for (const program of PROGRAMS_OF) {
        for (const tokens of [1n, 7n, 4_999_999_999_999n]) {
          const r = realRig(createHeldProbe, c95World(venue, program, index), tokens);
          assert.deepEqual(await r.ask(), { kind: 'sells', code: 'sells' }, `${venue} ${program} ${tokens}`);
          assert.deepEqual([r.h.errors, r.h.sims.map((s) => s.tx?.amount)], [[], [tokens]]);
          assert.deepEqual(r.h.quotes.filter((q) => q.side !== 'sell' || q.amount !== tokens), []);
          assert.deepEqual([...r.h.pre, ...r.h.sims].map((c) => c.opts), [P1_SAFETY, P1_SAFETY]);
        }
        index += 1;
      }
    }
  });

  it('a creator that changed between the batch and the pre-read, a holder\'s wallet gone, a bound that is no number: unclear, and nothing is simulated', async () => {
    for (const venue of VENUES) {
      const c = c95World(venue, 'token-2022', 0);
      const moved = world({ venue, program: 'token-2022', creator: creatorBytesOf(9) });
      const r = realRig(createHeldProbe, c, 7n);
      r.h.chain.set(c.w.pool, moved.chain.get(c.w.pool) ?? null);
      assert.equal((await r.ask()).code, 'inconclusive');
      const empty = realRig(createHeldProbe, c, 7n);
      for (const x of c.pw.cands) {
        empty.h.seat(x, { wallet: walletAccount(0n) });
      }
      assert.equal((await empty.ask()).code, 'no-holder');
      const values: readonly (() => unknown)[] = [() => Number.NaN, () => -1, () => 501, () => '100', () => { throw new Error('gone'); }];
      for (const value of values) {
        const b = realRig(createHeldProbe, c, 7n);
        b.bound.value = value;
        assert.equal((await b.ask()).kind, 'unclear', String(value));
        assert.equal(b.h.sims.length, 0);
      }
      assert.deepEqual([r.h.sims.length, empty.h.sims.length], [0, 0]);
    }
  });

  it('the real governor with four other requests out: it is denied, answers unclear, and the two places of P0 are still there (P237, P: at P0)', async () => {
    const w = world({ program: 'spl' });
    const r = rig(createHeldProbe, w);
    const events: ChainEvent[] = [];
    const governor = createBudgetGovernor({ provider: 'public-mainnet', mono: { nowMs: () => BEGAN }, events: { event: (e) => void events.push(e) } });
    const asked: Priority[] = [];
    const real = r.deps.client;
    const client = {
      ...real,
      accounts: async (keys: readonly Address[], opts: CallOpts) => {
        asked.push(opts.priority);
        const g = governor.acquire('getMultipleAccounts', opts.priority);
        if (!g.ok) {
          return { ok: false, failure: { kind: 'denied', reason: g.reason, retryAtMs: g.retryAtMs } } as const;
        }
        const answer = await real.accounts(keys, opts);
        governor.settle(g.ticket, { decodedBytes: 1, status: 200, rate: null });
        return answer;
      },
    };
    for (let i = 0; i < 4; i += 1) {
      assert.ok(governor.acquire('getMultipleAccounts', 'P1').ok);
    }
    const held = createHeldProbe({ ...r.deps, client });
    assert.deepEqual(checked(await held(requestOf(w))), { kind: 'unclear', code: 'read-failed' });
    assert.deepEqual([asked, r.probe.asked.length], [['P1'], 0]);
    assert.ok(governor.acquire('getMultipleAccounts', 'P0').ok && governor.acquire('getMultipleAccounts', 'P0').ok);
    assert.deepEqual(events.filter((e) => e.code === 'chain-p0-denied'), []);
  });
});

describe('the maker and the file', () => {
  it('a missing part is a TypeError', () => {
    const { deps } = rig(createHeldProbe, world());
    const make = (d: unknown): (() => unknown) => () => createHeldProbe(d as HeldDeps);
    const bad: readonly unknown[] = [
      null,
      undefined,
      ...(['client', 'probe', 'maxLossBps', 'enabled', 'mono'] as const).flatMap((k) => [{ ...deps, [k]: undefined }, { ...deps, [k]: null }, { ...deps, [k]: {} }]),
      { ...deps, client: { accounts: deps.client.accounts } },
      { ...deps, client: { programAccounts: deps.client.programAccounts } },
      { ...deps, probe: { held: deps.probe.held } },
      { ...deps, probe: { selfTest: deps.probe.selfTest } },
    ];
    for (const d of bad) {
      assert.throws(make(d), TypeError, show(Object.entries(d ?? {}).filter(([, v]) => typeof v !== 'function').map(([k]) => k)));
    }
  });

  it('it names no simulate, no console, no process, no log and no alert, and its client is a Pick of the two reads (C60, D13)', () => {
    const text = readFileSync(new URL('../../../src/safety/held.ts', import.meta.url), 'utf8');
    const sf = ts.createSourceFile('held.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const words = new Set<string>();
    let client = '';
    const walk = (n: ts.Node): void => {
      if (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) {
        words.add(n.text);
      }
      if (ts.isInterfaceDeclaration(n) && n.name.text === 'HeldDeps') {
        client = n.members.find((m) => m.name?.getText(sf) === 'client')?.getText(sf).replace(/\s+/g, '') ?? '';
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
    assert.deepEqual(['simulate', 'console', 'process', 'alert', 'alerts', 'log', 'write'].filter((x) => words.has(x)), []);
    assert.match(client, /^readonlyclient:Pick<ReadClient,'accounts'\|'programAccounts'>;?$/);
  });

  it('two calls for the same coin give equal answers, not one object with a memory', async () => {
    const r = rig(createHeldProbe, world({ program: 'spl' }));
    const [a, b]: HeldOutcome[] = [await r.ask(), await r.ask()];
    assert.deepEqual(a, b);
    assert.equal(r.rec.calls.length, 4, 'each reads for itself');
  });
});
