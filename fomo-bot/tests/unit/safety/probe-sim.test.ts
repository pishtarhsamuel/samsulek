// Step 3f-3, tests first (D14): safety/probe.ts's judgement of the simulation (PHASE3_DESIGN s.19.5 J1 to J9, s.19.6
// F1 to F7 with every code of the table by its program, s.19.7 the event and the quote basis, s.19.8 S1 to S9 and
// proceeds, s.19.9's numbers). Written from the design text before the module exists, over the injected fakes of
// probe-fixtures.ts: the simulation answers are built from the transaction the probe sent (decoded independently),
// their logs from ingest/logs.ts's grammar through chain/decode.ts. Test names carry s.19.17's planted bugs as "(P: ...)".
//
// Readings (numbered after probe.test.ts's R1 to R13):
// R14 moveBps is pinned exactly on a curve (Qpre on the pre-read curve's reserves); on a pool its basis is open (the
//     pre-read reads no vault), so only "an integer when present" is pinned. A failing Qpre never changes the outcome.
// R15 A stopping judgement carries the numbers s.19.9 lists for its outcome: honeypot {why, code, attempts, tried},
//     curve-complete and loss-high zero-out {attempts, tried}, venue-disabled {why}. A run that ends with no pass and no
//     stop is `probe-inconclusive` {why: the last why, attempts, tried}, plus `program` and `code` for the 'probe-wrong'
//     and 'code' rows (s.19.9's "program?, code?"). F4's `index`, S1's `slots` and S9's lossBps/bound on an
//     above-quote are not pinned in that final result.
// R16 The event's `at` is pinned only where s.19.7 writes it: 'frame' (step 1) and 'reserves' (step 5).
// R17 A thrown or rejected simulate: the number of attempts in the summary is not pinned (the call was made, no answer).
// R18 J4's errors carry {why} and `read` 'sim' or absent; J3's stale-read carries {why: 'stale'}, `read` not pinned.
// R19 J6 (parseLogs throws on lines chain/decode.ts did not make) is `internal` {why: 'logs'}; its summary is not pinned.
// R20 The zero-out reject's summary lossBps is not pinned (s.19.2 step 7 says loss-high; zero-out has no lossBps).
// R21 The helper term of proceeds (post - pre at helperIndex) is an equivalent mutant while S4 holds both at 0: no
//     answer that passes S4 can tell it apart (C107 keeps it for a loosened S4). Not tested by behaviour.
// R22 Each judged attempt marked "self-test: yes" is one counted result; the per-code counting below uses
//     single-simulation runs (one candidate), where per-attempt and per-probe counting agree.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ChainFailure } from '../../../src/chain/rpc.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address, slot, type Address } from '../../../src/core/solana.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { synthBytes } from '../ingest/pool-fixtures.ts';
import { buildSellEvent, buildTradeEvent } from '../venues/event-layouts.ts';
import {
  BP,
  EQB,
  EV,
  EVQ,
  EVT,
  EB,
  FEE,
  PLANNED,
  PROCEEDS,
  PSALT,
  QUOTE,
  S0,
  S1,
  ZERO_OVERLAY_FIELDS,
  answerOf,
  dataLine,
  defaultSellQuote,
  expectCheck,
  expectInternal,
  failDraft,
  failLines,
  failText,
  failWith,
  failure,
  harness,
  idOf,
  ixErr,
  passWith,
  prefixLines,
  pworld,
  sellLines,
  sellNotes,
  show,
  suspectNotes,
  venueId,
  type FailProgram,
  type Harness,
  type Outcome,
  type PVenue,
  type PWorldSpec,
  type PassOpts,
  type SentTx,
  type SimDraft,
  type CtxOver,
} from './probe-fixtures.ts';
import { bytesOf } from './vet-fixtures.ts';

const CURVE: PWorldSpec = { venue: 'pump-curve', program: 'token-2022' };
const SWAP: PWorldSpec = { venue: 'pumpswap', program: 'token-2022' };
const COMBOS: readonly PWorldSpec[] = [CURVE, { venue: 'pump-curve', program: 'spl' }, SWAP, { venue: 'pumpswap', program: 'spl' }];
type Sim = (tx: SentTx, n: number) => unknown;
const addrOf = (b: Uint8Array): Address => address(base58Of(b));

/** One probe over `candidates` qualified holders, the simulation scripted by `make(h)`. */
async function sim(spec: PWorldSpec, make: (h: Harness) => Sim, candidates = 1, over: CtxOver = {}): Promise<{ h: Harness; o: Outcome }> {
  const h = harness(pworld({ ...spec, candidates }));
  h.script.simulate = make(h);
  const o = await h.run(over);
  assert.deepEqual(h.errors, [], 'the fixture decoded every transaction');
  return { h, o };
}
/** A pass with options for every simulation. */
const passing = (o: PassOpts) => (h: Harness) => passWith(h, o);
/** A draft edited before it is answered. */
const edited = (edit: (s: SimDraft, tx: SentTx, h: Harness) => void, o: PassOpts = {}) => (h: Harness) => passWith(h, { ...o, edit: (s, tx) => edit(s, tx, h) });
/** The first simulation answered by `first`, every later one a pass. */
const thenPass = (first: (h: Harness) => Sim) => (h: Harness) => {
  const f = first(h);
  const p = passWith(h);
  return (tx: SentTx, n: number) => (n === 0 ? f(tx, n) : p(tx));
};
const expectNext = async (spec: PWorldSpec, make: (h: Harness) => Sim, why: string, extra: Record<string, number | string> = {}): Promise<void> => {
  const one = await sim(spec, make, 1);
  expectCheck(one.o, 'reject', 'probe-inconclusive', { why, attempts: 1, tried: 1, ...extra });
  assert.equal(one.o.summary.outcome, 'inconclusive');
  assert.equal(one.o.summary.attempts, 1);
  assert.notEqual(one.o.summary.simSlot, null);
  const two = await sim(spec, thenPass(make), 2);
  expectCheck(two.o, 'pass', null, { attempts: 2, tried: 2 });
  assert.equal(two.h.sims.length, 2);
};
const expectStop = async (spec: PWorldSpec, make: (h: Harness) => Sim, result: 'reject' | 'error', code: Outcome['check']['code'], numbers: Record<string, number | string> = {}): Promise<Outcome> => {
  const { h, o } = await sim(spec, make, 2);
  expectCheck(o, result, code, numbers);
  assert.equal(h.sims.length, 1, `the probe ends: ${show(o)}`);
  return o;
};
const okSim = (d: SimDraft): Promise<unknown> => Promise.resolve(answerOf(d));
const notExecuted = (h: Harness) => (tx: SentTx) => {
  const d = failDraft(h, tx, ixErr(tx.sellIndex, 1), []);
  d.executed = false;
  d.err = null;
  d.fee = null;
  return okSim(d);
};

describe('J1 to J4 (s.19.5): an answer that is not a simulation ends the probe', () => {
  it('J1: a throw or a rejection: error read-failed {read: sim, why: throw} (R17)', async () => {
    for (const make of [() => () => assert.fail('sim-gone-marker'), () => () => Promise.reject(new Error('sim-gone-marker'))]) {
      const o = await expectStop(CURVE, make, 'error', 'read-failed', { read: 'sim', why: 'throw' });
      assert.equal(o.summary.outcome, 'read-failed');
      assert.equal(o.summary.simSlot, null);
      assert.ok(!show(o).includes('sim-gone-marker'));
    }
  });
  it("J2: bad-response 'lines': reject probe-log-flood {attempts, tried} (P: lines read as read-failed, C29)", async () => {
    const o = await expectStop(SWAP, () => () => Promise.resolve(failure({ kind: 'bad-response', code: 'lines' })), 'reject', 'probe-log-flood', { attempts: 1, tried: 1 });
    assert.equal(o.summary.outcome, 'log-flood');
  });
  it('J3: stale is stale-read {why: stale}; any other failure is read-failed {read: sim, why: kind} (R18)', async () => {
    await expectStop(CURVE, () => () => Promise.resolve(failure({ kind: 'stale', contextSlot: slot(5n) })), 'error', 'stale-read', { why: 'stale' });
    const kinds: readonly ChainFailure[] = [
      { kind: 'denied', reason: 'method-cap', retryAtMs: 0 },
      { kind: 'bad-response', code: 'shape' },
      { kind: 'timeout' },
      { kind: 'rate-limited', retryAtMs: 0 },
      { kind: 'http', status: 500 },
      { kind: 'rpc', code: -32002 },
      { kind: 'our-bug', code: -32602 },
    ];
    for (const f of kinds) {
      const o = await expectStop(CURVE, () => () => Promise.resolve(failure(f)), 'error', 'read-failed', { read: 'sim', why: f.kind });
      assert.equal(o.summary.outcome, 'read-failed');
    }
  });
  it('J4: judged not true is stale-read {why: unjudged}; no context slot is read-failed {why: no-context} (R18)', async () => {
    for (const judged of [false, 'yes', undefined]) {
      const o = await expectStop(CURVE, edited((s) => (s.judged = judged)), 'error', 'stale-read', { why: 'unjudged' });
      assert.ok(o.check.numbers['read'] === undefined || o.check.numbers['read'] === 'sim');
    }
    const o = await expectStop(CURVE, edited((s) => (s.s1 = null)), 'error', 'read-failed', { why: 'no-context' });
    assert.ok(o.check.numbers['read'] === undefined || o.check.numbers['read'] === 'sim');
    await expectStop(
      CURVE,
      edited((s) => {
        s.s1 = null;
        s.judged = false;
      }),
      'error',
      'stale-read',
      { why: 'unjudged' },
    );
  });
});

describe('J5 to J7 (s.19.5)', () => {
  it('J5: executed false is inconclusive {why: not-executed}, the next holder', async () => {
    await expectNext(CURVE, notExecuted, 'not-executed');
  });
  it('J5 before J6: an unexecuted answer with unreadable logs is not-executed', async () => {
    await expectNext(
      CURVE,
      (h) => (tx) => {
        const d = failDraft(h, tx, ixErr(0, 1), ['not a decoded line']);
        d.executed = false;
        d.rawLogs = true;
        return okSim(d);
      },
      'not-executed',
    );
  });
  it('J6: logs parseLogs refuses (not made by chain/decode.ts): internal {why: logs}, the probe ends (R19)', async () => {
    const { h, o } = await sim(
      CURVE,
      edited((s) => {
        s.rawLogs = true;
      }),
      2,
    );
    expectInternal(o, 'logs');
    assert.equal(h.sims.length, 1);
  });
  it('J7: broken logs are logs-broken, truncated logs are logs-truncated, the next holder', async () => {
    const v = venueId(pworld(CURVE));
    await expectNext(CURVE, edited((s) => (s.logs = [`Program ${v} invoke [1]`, 'Program log: Instruction: Sell'])), 'logs-broken');
    await expectNext(CURVE, edited((s) => (s.logs = ['Program data: AAAA', ...s.logs])), 'logs-broken');
    await expectNext(CURVE, edited((s) => (s.logs = [...s.logs.slice(0, 3), 'Log truncated'])), 'logs-truncated');
  });
  it('J7 before the error: broken or truncated logs of a failed sell are never attributed (P: broken logs attributed, C62)', async () => {
    const pw = pworld(CURVE);
    const v = venueId(pw);
    await expectNext(CURVE, (h) => (tx) => okSim(failDraft(h, tx, ixErr(0, 6005), [`Program ${v} invoke [1]`, `Program ${v} failed: custom program error: 0x1775`, `Program ${v} success`])), 'logs-broken');
    await expectNext(CURVE, (h) => (tx) => okSim(failDraft(h, tx, ixErr(0, 6005), [`Program ${v} invoke [1]`, 'Log truncated'])), 'logs-truncated');
  });
});

describe('F1 to F6 (s.19.6), in order', () => {
  it('F1: a transaction-level error is tx-error', async () => {
    await expectNext(CURVE, (h) => (tx) => okSim(failDraft(h, tx, Object.freeze({ kind: 'other', name: 'InsufficientFundsForFee' }), failLines(h.pw, 'pump', 6005))), 'tx-error');
    await expectNext(CURVE, (h) => (tx) => okSim(failDraft(h, tx, Object.freeze({ kind: 'unit', name: 'AccountInUse' }), sellLines(h.pw, []))), 'tx-error');
  });
  it('F2: no failed line is no-failed-line', async () => {
    await expectNext(CURVE, (h) => (tx) => okSim(failDraft(h, tx, ixErr(0, 6005), sellLines(h.pw, []))), 'no-failed-line');
  });
  it('F3: the failure index or code disagreeing with err is attribution (P: index or code disagreement ignored, P70)', async () => {
    await expectNext(SWAP, (h) => failWith(h, 'pumpswap', 6004, { index: 0 }), 'attribution');
    await expectNext(CURVE, (h) => failWith(h, 'pump', 6005, { errCustom: 6006 }), 'attribution');
    await expectNext(CURVE, (h) => failWith(h, 'pump', 6005, { errCustom: null }), 'attribution');
    await expectNext(CURVE, (h) => failWith(h, 'pump', null, { errCustom: 6005 }), 'attribution');
  });
  it('F4: a failure of the wSOL create or close is helper, whatever its code (P: the helper index judged by code)', async () => {
    const s = PROGRAMS['spl-token'];
    const a = PROGRAMS.ata;
    await expectNext(SWAP, (h) => (tx) => okSim(failDraft(h, tx, ixErr(0, 17), [`Program ${a} invoke [1]`, `Program ${s} invoke [2]`, `Program ${s} failed: custom program error: 0x11`, `Program ${a} failed: custom program error: 0x11`])), 'helper');
    await expectNext(
      SWAP,
      (h) => (tx) => {
        const v = venueId(h.pw);
        return okSim(failDraft(h, tx, ixErr(2, 6021), [...prefixLines(h.pw), `Program ${v} invoke [1]`, `Program ${v} success`, `Program ${s} invoke [1]`, `Program ${s} failed: ${failText(6021)}`]));
      },
      'helper',
    );
  });
  it('F5: a failure inside a Token-2022 frame is probe-honeypot {why: hook}, whatever program it names (P: a hook failure attributed to its program)', async () => {
    for (const [spec, program, code] of [
      [CURVE, 'other', 1],
      [CURVE, 'pump', 6005],
      [CURVE, 'spl-token', 1],
      [SWAP, 'pumpswap', 6063],
      [SWAP, 'other', 0],
    ] as const) {
      const o = await expectStop(spec, (h) => failWith(h, program, code, { hook: true }), 'reject', 'probe-honeypot', { why: 'hook' });
      assert.equal(o.summary.outcome, 'honeypot');
      assert.equal(o.summary.attempts, 1);
    }
  });
  it('F6: a builtin error (no Custom code) is non-custom', async () => {
    await expectNext(CURVE, (h) => failWith(h, 'pump', null), 'non-custom');
    await expectNext(CURVE, (h) => failWith(h, 'token-2022', null), 'non-custom');
  });
});

type Expect =
  | { readonly stop: 'honeypot' | 'curve-complete' | 'zero-out' | 'disabled' }
  | { readonly next: 'balance' | 'holder-guard' | 'liquidity' | 'probe-wrong' | 'code' };
const C: PVenue = 'pump-curve';
const W: PVenue = 'pumpswap';
/** s.19.6's F7 table, code by code with its program, and each code's neighbours (P: each code moved to its neighbour class). */
const F7: readonly (readonly [FailProgram, readonly number[], PVenue, Expect])[] = [
  ['token-2022', [17, 37, 67], C, { stop: 'honeypot' }],
  ['token-2022', [17], W, { stop: 'honeypot' }],
  ['token-2022', [1], C, { next: 'balance' }],
  ['token-2022', [42], C, { next: 'holder-guard' }],
  ['token-2022', [3, 4, 11, 18], C, { next: 'probe-wrong' }],
  ['token-2022', [0, 2, 5, 16, 36, 38, 41, 43, 66, 68], C, { next: 'code' }],
  ['spl-token', [17], C, { stop: 'honeypot' }],
  ['spl-token', [1], C, { next: 'balance' }],
  ['spl-token', [3, 4, 11, 18], C, { next: 'probe-wrong' }],
  ['spl-token', [37, 42, 67], C, { next: 'probe-wrong' }],
  ['spl-token', [3], W, { next: 'probe-wrong' }],
  ['spl-token', [0, 2, 5, 16, 19], C, { next: 'code' }],
  ['pump', [6005], C, { stop: 'curve-complete' }],
  ['pump', [6023], C, { next: 'balance' }],
  ['pump', [6003], C, { stop: 'zero-out' }],
  ['pump', [6094], C, { next: 'probe-wrong' }],
  ['pump', [6022, 6057, 6062, 6072, 6073, 6074], C, { next: 'probe-wrong' }],
  ['pump', [100, 2006, 5999], C, { next: 'probe-wrong' }],
  ['pump', [99, 6000, 6004, 6006, 6021, 6024, 6063, 6079, 6093, 6095, 6113], C, { next: 'code' }],
  ['pumpswap', [6021], W, { stop: 'disabled' }],
  ['pumpswap', [6004], W, { stop: 'zero-out' }],
  ['pumpswap', [6063], W, { next: 'liquidity' }],
  ['pumpswap', [6001, 6013, 6053, 6058, 6059, 6060, 6061, 6062, 6079, 6080], W, { next: 'probe-wrong' }],
  ['pumpswap', [100, 5999], W, { next: 'probe-wrong' }],
  ['pumpswap', [99, 6000, 6003, 6005, 6020, 6022, 6023, 6064, 6078, 6081, 6087, 6094], W, { next: 'code' }],
  ['pump-fees', [0, 6000, 6005], C, { next: 'probe-wrong' }],
  ['pump-fees', [6021], W, { next: 'probe-wrong' }],
  ['system', [1], C, { next: 'code' }],
  ['ata', [3], C, { next: 'code' }],
  ['other', [1, 17, 6005], C, { next: 'code' }],
  ['other', [6021], W, { next: 'code' }],
];

describe('F7 (s.19.6): every code with its program; the counted ones note after five runs (R15, R22)', () => {
  for (const [program, codes, venue, expect] of F7) {
    for (const code of codes) {
      const spec: PWorldSpec = { venue, program: 'token-2022' };
      const name = 'stop' in expect ? expect.stop : expect.next;
      it(`${program} ${String(code)} on ${venue}: ${name}`, async () => {
        const make = (h: Harness): Sim => failWith(h, program, code);
        if ('stop' in expect) {
          const { h, o } = await sim(spec, make, 2);
          assert.equal(h.sims.length, 1, `stop: ${show(o)}`);
          if (expect.stop === 'honeypot') {
            expectCheck(o, 'reject', 'probe-honeypot', { why: 'token', code, attempts: 1, tried: 1 });
            assert.equal(o.summary.outcome, 'honeypot');
          } else if (expect.stop === 'curve-complete') {
            expectCheck(o, 'reject', 'curve-complete', { attempts: 1, tried: 1 });
            assert.equal(o.summary.outcome, 'curve-complete');
          } else if (expect.stop === 'zero-out') {
            expectCheck(o, 'reject', 'probe-loss-high', { why: 'zero-out', attempts: 1, tried: 1 });
            assert.equal(o.summary.outcome, 'loss-high');
          } else {
            expectCheck(o, 'reject', 'probe-venue-disabled', { why: 'sell' });
            assert.equal(o.summary.outcome, 'venue-disabled');
            assert.equal(sellNotes(h), 1, 'the sellDisabled note (P: 6021 without the note)');
            assert.deepEqual(h.notes.find((n) => n.name === 'sellDisabled')?.args, ['pumpswap']);
          }
          if (expect.stop !== 'disabled') {
            assert.equal(sellNotes(h), 0);
          }
          return;
        }
        const named = expect.next === 'probe-wrong' || expect.next === 'code';
        const extra: Record<string, number | string> = named ? { program, code } : {};
        await expectNext(spec, make, expect.next, extra);
        // five single-simulation runs on one probe: only probe-wrong codes count for the self-test
        const h = harness(pworld({ ...spec, candidates: 1 }));
        h.script.simulate = make(h);
        for (let i = 0; i < 5; i += 1) {
          h.now = 1_000_000 + i * 1_000;
          await h.run();
        }
        assert.equal(suspectNotes(h), expect.next === 'probe-wrong' ? 1 : 0, `the builder-suspect note for ${program} ${String(code)}`);
      });
    }
  }
});

describe('S1 to S5 (s.19.8)', () => {
  it('S1: 0 and 25 slots pass, 26 slots and a negative gap are slot (P: `<`, the gap unchecked on success)', async () => {
    for (const gap of [0n, 25n]) {
      const { o } = await sim(CURVE, edited((s) => (s.s1 = S0 + gap)));
      expectCheck(o, 'pass', null, { slots: Number(gap) });
    }
    await expectNext(CURVE, edited((s) => (s.s1 = S0 + 26n)), 'slot');
    await expectNext(CURVE, edited((s) => (s.s1 = S0 - 1n)), 'slot');
  });
  it('S2: balances, their lengths, the fee and both token lists must be there: else shape', async () => {
    const edits: readonly ((s: SimDraft) => void)[] = [
      (s) => (s.balances = null),
      (s) => s.balances?.pre.pop(),
      (s) => s.balances?.post.push(1n),
      (s) => (s.fee = null),
      (s) => (s.tokens.pre = null),
      (s) => (s.tokens.post = null),
    ];
    for (const e of edits) {
      await expectNext(CURVE, edited(e), 'shape');
    }
  });
  it('S3: the decrease is exactly plannedTokens, one entry each side, the mint and the seller (P each)', async () => {
    const mismatch = async (make: (h: Harness) => Sim, spec: PWorldSpec = CURVE): Promise<void> => {
      const o = await expectStop(spec, make, 'reject', 'probe-mismatch', { why: 'decrease', attempts: 1, tried: 1 });
      assert.equal(o.summary.outcome, 'mismatch');
    };
    await mismatch(passing({ decrease: PLANNED + 1n }));
    await mismatch(passing({ decrease: PLANNED - 1n }));
    await mismatch(passing({ decrease: PLANNED - 1n }), SWAP);
    await mismatch(edited((s) => s.tokens.pre?.push(s.tokens.pre[0] ?? assert.fail())));
    await mismatch(edited((s) => s.tokens.post?.push(s.tokens.post[0] ?? assert.fail())));
    await mismatch(edited((s) => (s.tokens.post = [])));
    const other = synthBytes(5, PSALT.stranger);
    await mismatch(edited((s) => (s.tokens.post = (s.tokens.post ?? []).map((e) => ({ ...e, owner: addrOf(other) })))));
    await mismatch(edited((s) => (s.tokens.pre = (s.tokens.pre ?? []).map((e) => ({ ...e, owner: addrOf(other) })))));
    await mismatch(edited((s) => (s.tokens.pre = (s.tokens.pre ?? []).map((e) => ({ ...e, mint: addrOf(other) })))));
    await mismatch(edited((s) => (s.tokens.post = (s.tokens.post ?? []).map((e) => ({ ...e, owner: null })))));
  });
  it('S4: a watched account without a pre balance is accumulator (P: a created accumulator passed)', async () => {
    await expectNext(CURVE, edited((s, tx) => (s.balances !== null ? (s.balances.pre[tx.watched[0] ?? -1] = 0n) : undefined)), 'accumulator');
    await expectNext({ ...CURVE, cashback: true }, edited((s, tx) => (s.balances !== null ? (s.balances.pre[tx.watched[0] ?? -1] = 0n) : undefined)), 'accumulator');
    for (const w of [0, 1]) {
      await expectNext({ ...SWAP, cashback: true }, edited((s, tx) => (s.balances !== null ? (s.balances.pre[tx.watched[w] ?? -1] = 0n) : undefined)), 'accumulator');
    }
  });
  it('S4: PumpSwap: the WSOL ATA 0 before and after and absent from the post token list, else helper', async () => {
    await expectNext(SWAP, edited((s, tx) => (s.balances !== null ? (s.balances.post[tx.helperIndex ?? -1] = 2_039_280n) : undefined)), 'helper');
    await expectNext(SWAP, edited((s, tx) => (s.balances !== null ? (s.balances.pre[tx.helperIndex ?? -1] = 2_039_280n) : undefined)), 'helper');
    await expectNext(
      SWAP,
      edited((s, tx) => {
        const e = s.tokens.post?.[0] ?? assert.fail();
        s.tokens.post?.push({ ...e, accountIndex: tx.helperIndex ?? -1, amount: 0n as never });
      }),
      'helper',
    );
  });
  it('proceeds = post[0] - pre[0] + fee: the fee is added back (P: fee dropped; R21 for the helper term)', async () => {
    for (const spec of COMBOS) {
      for (const fee of [FEE, 105_000n]) {
        const { o } = await sim(spec, passing({ fee }));
        expectCheck(o, 'pass', null, { proceeds: PROCEEDS.toString() });
      }
    }
  });
  it('S5: proceeds 0 or below is probe-loss-high {why: zero-out}, the probe ends (R20)', async () => {
    for (const proceeds of [0n, -1n, -FEE]) {
      const o = await expectStop(CURVE, passing({ proceeds, netOut: 0n }), 'reject', 'probe-loss-high', { why: 'zero-out' });
      assert.equal(o.summary.outcome, 'loss-high');
    }
  });
});

describe('the event (s.19.7 steps 1 to 6)', () => {
  it('step 1: the depth-1 frame at the sell index must be the venue: else {why: event, at: frame} (R16)', async () => {
    const other = idOf('other');
    await expectNext(CURVE, passing({ lines: (data) => [`Program ${other} invoke [1]`, ...data, `Program ${other} success`] }), 'event', { at: 'frame' });
    await expectNext(SWAP, passing({ lines: () => [...prefixLines(pworld(SWAP)), `Program ${PROGRAMS['spl-token']} invoke [1]`, `Program ${PROGRAMS['spl-token']} success`] }), 'event', { at: 'frame' });
  });
  it('step 2: the payload in a depth-2 frame is no event (P: depth 2 accepted)', async () => {
    for (const spec of [CURVE, SWAP]) {
      const pw = pworld(spec);
      const v = venueId(pw);
      await expectNext(
        spec,
        passing({ lines: (data) => [...prefixLines(pw), `Program ${v} invoke [1]`, `Program ${v} invoke [2]`, ...data, `Program ${v} success`, `Program ${v} success`, ...(spec.venue === 'pumpswap' ? [`Program ${PROGRAMS['spl-token']} invoke [1]`, `Program ${PROGRAMS['spl-token']} success`] : [])] }),
        'event',
      );
    }
  });
  it('step 2: exactly one payload and no odd data line (P: two payloads accepted)', async () => {
    for (const spec of [CURVE, SWAP]) {
      await expectNext(spec, passing({ payloads: (e) => [e, e] }), 'event');
      await expectNext(spec, passing({ payloads: () => [] }), 'event');
      await expectNext(spec, edited((s, _tx, h) => (s.logs = sellLines(h.pw, ['Program data: AAAA BBBB', ...s.logs.filter((l) => l.startsWith('Program data: '))]))), 'event');
    }
  });
  it('step 3: the payload decodes with the venue decoder', async () => {
    await expectNext(CURVE, passing({ payloads: () => [buildSellEvent()] }), 'event');
    await expectNext(SWAP, passing({ payloads: () => [buildTradeEvent()] }), 'event');
    await expectNext(CURVE, passing({ payloads: (e) => [e.subarray(0, 100)] }), 'event');
    await expectNext(SWAP, passing({ payloads: (e) => [e.subarray(0, 300)] }), 'event');
  });
  it('step 4: the event binds to this sell: mint, user, a sell, the amount; pool, user, base in (P: user or amount unchecked)', async () => {
    const other = synthBytes(8, PSALT.stranger);
    await expectNext(CURVE, passing({ trade: { mint: other } }), 'event');
    await expectNext(CURVE, passing({ trade: { user: other } }), 'event');
    await expectNext(CURVE, passing({ trade: { isBuy: 1 } }), 'event');
    await expectNext(CURVE, passing({ trade: { tokenAmount: PLANNED + 1n } }), 'event');
    await expectNext(CURVE, passing({ trade: { tokenAmount: PLANNED - 1n } }), 'event');
    await expectNext(SWAP, passing({ sell: { pool: other } }), 'event');
    await expectNext(SWAP, passing({ sell: { user: other } }), 'event');
    await expectNext(SWAP, passing({ sell: { baseAmountIn: PLANNED + 1n } }), 'event');
  });
  it('step 5: curve vt below 1 is {at: reserves}; vt 1 goes on (R16)', async () => {
    await expectNext(CURVE, passing({ reserves: { vq: EVQ, vt: 0n } }), 'event', { at: 'reserves' });
    const { o } = await sim(CURVE, passing({ reserves: { vq: EVQ, vt: 1n } }));
    expectCheck(o, 'pass', null);
  });
  it('step 5: pool B or Q = poolQuoteBefore + the event virtual quote (signed) at most 0 is {at: reserves} (P: Q at most 0 accepted)', async () => {
    await expectNext(SWAP, passing({ reserves: { B: 0n, QB: EQB, V: EV } }), 'event', { at: 'reserves' });
    await expectNext(SWAP, passing({ reserves: { B: EB, QB: 1_000_000_000n, V: -1_000_000_000n } }), 'event', { at: 'reserves' });
    await expectNext(SWAP, passing({ reserves: { B: EB, QB: 1_000_000_000n, V: -2_000_000_000n } }), 'event', { at: 'reserves' });
    const { o } = await sim(SWAP, passing({ reserves: { B: EB, QB: 85_000_000_000n, V: -1_000_000_000n } }));
    expectCheck(o, 'pass', null);
  });
  it('step 6: the payout differing from proceeds is probe-mismatch {why: event-net}, the probe ends (P: net mismatch inconclusive instead of mismatch)', async () => {
    for (const spec of [CURVE, { ...CURVE, cashback: true }, SWAP]) {
      for (const d of [1n, -1n]) {
        const o = await expectStop(spec, passing({ netOut: PROCEEDS + d }), 'reject', 'probe-mismatch', { why: 'event-net', attempts: 1, tried: 1 });
        assert.equal(o.summary.outcome, 'mismatch');
      }
    }
  });
});

describe('the quote basis (s.19.7, P62, U38)', () => {
  const sells = (h: Harness): Harness['quotes'] => h.quotes.filter((q) => q.side === 'sell');
  it("curve: the quote is the pricer's on the vet read with the event's pre-trade vq and vt (P: on the pre-read's, on post-trade reserves)", async () => {
    const { h, o } = await sim(CURVE, passing({}));
    expectCheck(o, 'pass', null, { quote: QUOTE.toString() });
    const q = sells(h).find((x) => (x.read as { curve?: { virtualQuote?: bigint } }).curve?.virtualQuote === EVQ);
    assert.ok(q !== undefined, show(sells(h).map((x) => x.read)));
    assert.equal(q.amount, PLANNED);
    assert.equal((q.read as { curve: { virtualToken: bigint } }).curve.virtualToken, EVT);
    assert.deepEqual({ ...(q.overlay as object) }, { ...ZERO_OVERLAY_FIELDS });
    assert.ok(sells(h).length <= 2, 'at most the quote and the moveBps quote');
  });
  it('pool: tokenReserve B, effectiveQuote QB + V of the event, quoteReserve min(vet, Q) (P: (U38) Q with the pre-read Pool virtual quote)', async () => {
    const pw = pworld(SWAP);
    for (const r of [
      { B: EB, QB: EQB, V: EV },
      { B: EB, QB: 80_000_000_000n, V: 2_000_000_000n },
    ]) {
      const { h, o } = await sim(SWAP, passing({ reserves: r }));
      expectCheck(o, 'pass', null, { quote: QUOTE.toString() });
      const q = r.QB + r.V;
      const want = q < pw.read.quoteReserve ? q : pw.read.quoteReserve;
      const hit = sells(h).find((x) => (x.read as { tokenReserve?: bigint }).tokenReserve === r.B);
      assert.ok(hit !== undefined);
      assert.equal((hit.read as { effectiveQuote: bigint }).effectiveQuote, q);
      assert.equal((hit.read as { quoteReserve: bigint }).quoteReserve, want);
    }
    assert.ok(80_000_000_000n + 2_000_000_000n < pw.read.quoteReserve, 'the second case takes Q');
    assert.ok(EQB + EV > pw.read.quoteReserve, 'the first case takes the vet value');
  });
  const bad: readonly [string, () => unknown][] = [
    ['curve-complete', () => 'curve-complete'],
    ['bad-reserves', () => 'bad-reserves'],
    ['a throw', () => assert.fail('quote-gone-marker')],
    ['out 0', () => ({ out: 0n, venueFee: 0n })],
    ['null', () => null],
  ];
  for (const [name, answer] of bad) {
    it(`a quote of ${name} is inconclusive {why: quote}, the next holder`, async () => {
      await expectNext(
        CURVE,
        (h) => {
          h.script.quote = (read) => (h.sims.length <= 1 ? answer() : defaultSellQuote(h, read));
          return passWith(h);
        },
        'quote',
      );
    });
  }
  it('a failing quote on the pre-read reserves (moveBps) never changes the outcome (R14)', async () => {
    const { o } = await sim(CURVE, (h) => {
      h.script.quote = (read) => ((read as { curve?: { virtualQuote?: bigint } }).curve?.virtualQuote === EVQ ? { out: QUOTE, venueFee: 0n } : 'bad-reserves');
      return passWith(h);
    });
    expectCheck(o, 'pass', null, { lossBps: 12 });
  });
});

describe('S9: the loss (s.19.8)', () => {
  const at = (bps: bigint, half = false): bigint => QUOTE - bps * BP - (half ? (bps >= 0n ? BP / 2n : -BP / 2n) : 0n);
  it('at the bound passes, bound + 1 is probe-loss-high {lossBps, bound} (P: `>=`)', async () => {
    const pass = await sim(CURVE, passing({ proceeds: at(100n) }));
    expectCheck(pass.o, 'pass', null, { lossBps: 100 });
    const o = await expectStop(CURVE, passing({ proceeds: at(101n) }), 'reject', 'probe-loss-high', { lossBps: 101, bound: 100 });
    assert.equal(o.summary.outcome, 'loss-high');
    assert.equal(o.summary.lossBps, 101);
  });
  it('-bound passes, -bound - 1 is inconclusive {why: above-quote}, the next holder', async () => {
    const pass = await sim(CURVE, passing({ proceeds: at(-100n) }));
    expectCheck(pass.o, 'pass', null, { lossBps: -100 });
    await expectNext(CURVE, passing({ proceeds: at(-101n) }), 'above-quote');
  });
  it('ceil on both sides: 100.5 bps is 101, -100.5 bps is -100 (P: floor; ceil on negatives)', async () => {
    await expectStop(CURVE, passing({ proceeds: at(100n, true) }), 'reject', 'probe-loss-high', { lossBps: 101, bound: 100 });
    const neg = await sim(CURVE, passing({ proceeds: at(-100n, true) }));
    expectCheck(neg.o, 'pass', null, { lossBps: -100 });
    const small = await sim(CURVE, passing({ proceeds: QUOTE - 1n }));
    expectCheck(small.o, 'pass', null, { lossBps: 1 });
  });
  it('bound = min(maxLossBps, 500): 0, 50 and 500 (P: the bound above 500 used)', async () => {
    for (const [m, ok, over] of [
      [0, 0n, 1n],
      [50, 50n, 51n],
      [500, 500n, 501n],
    ] as const) {
      const pass = await sim(CURVE, passing({ proceeds: at(ok) }), 1, { maxLossBps: m });
      expectCheck(pass.o, 'pass', null, { lossBps: Number(ok) });
      const { o } = await sim(CURVE, passing({ proceeds: at(over) }), 1, { maxLossBps: m });
      expectCheck(o, 'reject', 'probe-loss-high', { lossBps: Number(over), bound: m });
    }
    const neg = await sim(CURVE, passing({ proceeds: at(-1n) }), 1, { maxLossBps: 0 });
    expectCheck(neg.o, 'reject', 'probe-inconclusive', { why: 'above-quote' });
  });
  it('the loss is judged on every venue and form', async () => {
    for (const spec of [...COMBOS, { ...CURVE, cashback: true }, { ...SWAP, cashback: true }]) {
      await expectStop(spec, passing({ proceeds: at(101n) }), 'reject', 'probe-loss-high', { lossBps: 101, bound: 100 });
    }
  });
});

describe('the summary of simulated runs (s.19.2 step 7)', () => {
  it('attempts count the simulations; simSlot is the last simulation context slot', async () => {
    const { o } = await sim(
      CURVE,
      (h) => {
        const n = notExecuted(h);
        const p = passWith(h, { edit: (s) => (s.s1 = S0 + 11n) });
        return (tx, i) => (i === 0 ? n(tx) : p(tx));
      },
      2,
    );
    assert.deepEqual({ ...o.summary }, { method: 'holder-sim', instruction: 'sell-v3', outcome: 'pass', attempts: 2, lossBps: 12, simSlot: slot(S0 + 11n) });
  });
  it('a loss-high summary carries its lossBps; other rejects carry null', async () => {
    const hi = await sim(SWAP, passing({ proceeds: QUOTE - 150n * BP }));
    assert.equal(hi.o.summary.lossBps, 150);
    assert.equal(hi.o.summary.instruction, 'swap-sell');
    const no = await sim(SWAP, passing({ netOut: PROCEEDS + 1n }));
    assert.equal(no.o.summary.lossBps, null);
  });
  it('the dataLine helper and the default lines agree with the parser (fixture self-check)', () => {
    const pw = pworld(CURVE);
    assert.ok(sellLines(pw, [dataLine(new Uint8Array([1, 2, 3]))]).some((l) => l.startsWith('Program data: ')));
    assert.ok(failLines(pw, 'other', 1).length > 0);
    assert.equal(EV, 4_000_000_000n);
    assert.equal(S1 - S0, 7n);
    assert.ok(bytesOf(pw.creator).length === 32);
  });
});

// Added by the main session after the planted-bug run (s.19.20 item 4): the hostile-shape backstops of s.19.8 and
// s.19.5, each failing closed (never a pass).
describe('main session: hostile answer shapes fail closed (s.19.5, s.19.8)', () => {
  it('a payer balance that is not a bigint is shape, the next holder (never a pass)', async () => {
    await expectNext(
      CURVE,
      edited((s) => {
        (s.balances as { pre: unknown[] }).pre[0] = '1';
      }),
      'shape',
    );
  });
  it('a token entry that is not an object is a decrease mismatch: the probe ends', async () => {
    const o = await expectStop(
      CURVE,
      edited((s) => {
        (s.tokens.pre as unknown[]).push(null);
      }),
      'reject',
      'probe-mismatch',
      { why: 'decrease', attempts: 1, tried: 1 },
    );
    assert.equal(o.summary.outcome, 'mismatch');
  });
  it('a simulation value that is not an object is read-failed {read: sim, why: shape}: the probe ends', async () => {
    const o = await expectStop(CURVE, () => () => Promise.resolve(Object.freeze({ ok: true, value: null, contextSlot: slot(S1), latencyMs: 1, judged: true })), 'error', 'read-failed', {
      read: 'sim',
      why: 'shape',
    });
    assert.equal(o.summary.outcome, 'read-failed');
  });
  it('a known program outside the table (Jupiter) is judged as other: its name is not kept', async () => {
    const jup = PROGRAMS['jupiter-v6'];
    const e = failText(6001);
    const lines = [`Program ${PROGRAMS.pump} invoke [1]`, `Program ${jup} invoke [2]`, `Program ${jup} failed: ${e}`, `Program ${PROGRAMS.pump} failed: ${e}`];
    const { o } = await sim(CURVE, (h) => failWith(h, 'other', 6001, { lines }), 1);
    expectCheck(o, 'reject', 'probe-inconclusive', { why: 'code', program: 'other', code: 6001, attempts: 1, tried: 1 });
  });
});
