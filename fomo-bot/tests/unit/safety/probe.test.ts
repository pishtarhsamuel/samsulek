// Step 3f-3, tests first (D14): safety/probe.ts's PROBE_RULES, the context checks, plannedTokens, the candidates, the
// pre-read and its answer rules, the venue stops, the unfit rows, the instruction choice and the budgets (PHASE3_DESIGN
// s.19.1, s.19.2 steps 1 to 5, s.19.4, s.19.9, s.19.10; the 3f-3 row of s.19.17). Written from the design text before
// the module exists, over the injected fakes of probe-fixtures.ts (no network, no key, nothing signed or sent).
// Test names carry the planted bugs of s.19.17 they catch as "(P: ...)".
//
// Readings (s.19 is unreviewed; where it is open, these tests take one reading and say so):
// R1  `tried` counts the pre-reads made; `examined` counts the candidates examined (the on-curve and ATA tests run).
// R2  Examination failures alone (no pre-read made) end as `probe-no-holder` with why 'none' or 'unfit' (s.19.2 step 3
//     says 'none', s.19.14's second row says 'unfit'): both accepted, no read is made, `examined` is pinned. s.19.4
//     names no unfit why for an off-curve owner or a non-ATA account, so no count key is pinned for them. An empty
//     cheap filter is 'none' with examined 0, no draw and no read.
// R3  Each unfit count of s.19.9 ("plus one count per unfit why") has the why's own name as its key
//     (numbers['wallet-floor'] = 1), pinned for the whys that occurred; absent whys are not pinned.
// R4  The lazy Fisher-Yates over the filtered list (in the holders' order): the first draw takes filtered[floor(u x n)].
//     Later positions are pinned only as distinct, qualified and drawn lazily: exactly one draw when the first
//     candidate passes and n >= 2. Bad `u` values are tested with n >= 2.
// R5  A throwing random source or context getter is `internal` with why 'random' / 'context' or 'probe-throw'.
// R6  `read: 'pre'` is pinned on the throw, 'stale' and other-kind rows (s.19.4 writes it there); on the unjudged,
//     no-context and length rows `read` is 'pre' or absent. The rent error {why: 'rent'}: `read` not pinned.
// R7  A build refusal carries {why: 'build', refused} and a venue-disabled reject {why}: only those keys are pinned
//     (attempts and tried not, for either).
// R8  The summary's instruction when nothing was built ("the venue's planned kind"): 'swap-sell' on PumpSwap; on a
//     curve 'sell-v3' or 'sell-v2' (the cashback flag is the pre-read's). An `internal` from the context, the random
//     source or a throw has NOT_BUILT's summary shape (s.19.9's last row). (Narrowed by R31 in review R3's fix round:
//     on a curve, null until a pre-read's curve account was decoded.)
// R9  A request.pool that is not curvePda(mint) (the curve account placed at it) reaches the builder, whose 'input'
//     refusal is `probe-inconclusive` {why: 'build', refused: 'input'}, outcome build-failed (P77).
// R10 The mayhem stop's outcome is build-failed ({why: 'build', refused: 'mayhem'}, s.19.9); whether it counts for the
//     self-test is not pinned.
// R11 A null venue or config account stops as its decoder's null would ('venue-read' / 'config').
// R12 The context's six fields are each read at most once (s.19.2 step 1: "each field read once").
// R13 maxLossBps accepted at 0 and 500; 501, -1, fractions, NaN, strings and unsafe integers are `internal` context.
//
// Review R3's fix round, tests first (D14; risk 1 and risk note 6 of the R3 risk-guardian row in docs/REVIEWS.md, C102
// difference 1 in PHASE3_DESIGN s.19.22). Readings, numbered after the 3f-3 series' R30 (import-graph.test.ts):
// R31 On a pump curve the summary's instruction is null until the curve account of a pre-read has been decoded
//     (decodeCurve gave a curve: neither null nor 'newer'); from then on it is that curve's cashback kind ('sell-v2'
//     with the flag, 'sell-v3' without), and the built kind once a transaction was built. "Before any decode": a bad
//     plannedTokens, an empty cheap filter, examination failures only, every pre-read answer error (a throw, a
//     rejection, a failure, unjudged, no context slot, a wrong length) and a curve account that is missing, not an
//     account, not owned by pump.fun or 'newer' (venue-read), on a cashback curve too. After the decode: the venue
//     stops (curve-complete, mayhem, creator-moved, config, recipients), every holder row, the rent error, a build
//     refusal and a pass. On PumpSwap it is 'swap-sell' from the start (one sell instruction, a cashback pool's too).
//     An `internal` (the bad random source among them) keeps NOT_BUILT's summary, instruction null, on both venues.
// R32 A curve decoded by an earlier pre-read keeps its kind when a later pre-read's answer fails (the kind is known
//     once any pre-read decoded). Whether a later pre-read whose own curve does not decode keeps it is not pinned.
// R33 PROBE_RULES.maxLossBpsHard is the upper end of TUNABLE_BOUNDS.safety.maxProbeLossBps (config/caps.ts), and the
//     probe's context takes exactly that range: its two ends accepted, one beyond either end `internal` context.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Account } from '../../../src/chain/decode.ts';
import type { ChainFailure } from '../../../src/chain/rpc.ts';
import { TUNABLE_BOUNDS } from '../../../src/config/caps.ts';
import { slot, type Address } from '../../../src/core/solana.ts';
import { PROGRAMS, WSOL } from '../../../src/venues/programs.ts';
import { acct, synthBytes, synthKey } from '../ingest/pool-fixtures.ts';
import { CURVE_OFF, GLOBAL_DEFAULTS, POOL_OFF, buildPumpGlobal, buildSwapGlobalConfig, keyBytes, keyOf, withByte, withBytes } from '../venues/layouts.ts';
import {
  CURVE_FLOOR,
  HARD_POSITION,
  HOLD,
  MOVE_BPS,
  P1_SAFETY,
  PLANNED,
  PROBE_RULES,
  PROCEEDS,
  PSALT,
  QUOTE,
  S1,
  SWAP_FLOOR,
  ZERO_OVERLAY_FIELDS,
  accumulatorAccount,
  expectCheck,
  expectInternal,
  expectNoneSummary,
  failWith,
  failure,
  harness,
  holderOf,
  keysOnCurve,
  okAccounts,
  passWith,
  preKeys,
  pworld,
  seatKeys,
  sellNotes,
  show,
  tokenAccount,
  walletAccount,
  wsolAccount,
  type Harness,
  type HarnessOpts,
  type Holder,
  type Outcome,
  type PW,
  type PWorldSpec,
  type CtxOver,
} from './probe-fixtures.ts';
import { bytesOf } from './vet-fixtures.ts';

const COMBOS: readonly PWorldSpec[] = [
  { venue: 'pump-curve', program: 'token-2022' },
  { venue: 'pump-curve', program: 'spl' },
  { venue: 'pumpswap', program: 'token-2022' },
  { venue: 'pumpswap', program: 'spl' },
];
const CURVE: PWorldSpec = { venue: 'pump-curve', program: 'token-2022' };
const SWAP: PWorldSpec = { venue: 'pumpswap', program: 'token-2022' };

async function go(spec: PWorldSpec, setup: (h: Harness) => void = () => undefined, over: CtxOver = {}, o: HarnessOpts = {}): Promise<{ h: Harness; o: Outcome }> {
  const h = harness(pworld(spec), o);
  setup(h);
  const out = await h.run(over);
  assert.deepEqual(h.errors, [], 'the fixture decoded every transaction');
  return { h, o: out };
}
const walletsRead = (h: Harness): Address[] => h.pre.map((p) => p.keys[2] ?? assert.fail('a wallet key'));
const setVenue = (h: Harness, data: Uint8Array, owner: Address = h.pw.venueAccount.owner): void => {
  h.chain.set(h.pw.pool, acct(owner, data, h.pw.venueAccount.lamports));
};
const setConfig = (h: Harness, a: Account | null): void => {
  h.chain.set(h.pw.configKey, a);
};
const expectPass = (o: Outcome): void => expectCheck(o, 'pass', null);
const curveInstructionOk = (o: Outcome): boolean => o.summary.instruction === 'sell-v3' || o.summary.instruction === 'sell-v2';

describe('PROBE_RULES (s.19.1)', () => {
  it('holds the design numbers, frozen, with the judging table as data', () => {
    const { judge, selfTest, ...rest } = PROBE_RULES;
    assert.deepEqual(rest, { maxExamined: 64, maxPreReads: 3, maxSimulations: 2, slotWindow: 25, top: 10, signatureFee: 5_000n, minOut: 1n, minPoolBytes: 300, maxLossBpsHard: 500 });
    assert.deepEqual({ ...selfTest }, { windowMs: 1_800_000, errors: 5 });
    assert.ok(Object.isFrozen(PROBE_RULES) && Object.isFrozen(selfTest));
    assert.ok(typeof judge === 'object' && judge !== null, 'the judging table is data (P79)');
  });
  it("maxLossBpsHard is the tunable maxProbeLossBps's upper end; the context takes exactly the tunable's range (R33; review R3 risk note 6)", async () => {
    const [lo, hi] = TUNABLE_BOUNDS.safety.maxProbeLossBps;
    assert.equal(PROBE_RULES.maxLossBpsHard, hi, 'a change of one without the other fails here');
    for (const m of [lo, hi]) {
      const { h, o } = await go(CURVE, () => undefined, { maxLossBps: m });
      assert.notEqual(o.check.code, 'internal', `${String(m)} accepted: ${show(o)}`);
      assert.equal(h.sims.length, 1);
    }
    for (const m of [lo - 1, hi + 1]) {
      const { h, o } = await go(CURVE, () => undefined, { maxLossBps: m });
      expectInternal(o, 'context');
      assert.equal(h.pre.length, 0, `${String(m)} refused before any read`);
    }
  });
});

describe('a default probe passes on every venue and token program (the fixture agrees with s.19)', () => {
  for (const spec of COMBOS) {
    it(`${String(spec.venue)} / ${String(spec.program)}`, async () => {
      const { h, o } = await go(spec);
      expectPass(o);
      expectCheck(o, 'pass', null, { attempts: 1, tried: 1, lossBps: 12, slots: 7, quote: QUOTE.toString(), proceeds: PROCEEDS.toString() });
      const kind = spec.venue === 'pumpswap' ? 'swap-sell' : 'sell-v3';
      assert.equal(o.check.numbers['instruction'], kind);
      assert.deepEqual({ ...o.summary }, { method: 'holder-sim', instruction: kind, outcome: 'pass', attempts: 1, lossBps: 12, simSlot: slot(S1) });
      if (spec.venue === 'pump-curve') {
        assert.equal(o.check.numbers['moveBps'], MOVE_BPS, 'moveBps on the curve (R14 of probe-sim.test.ts)');
      } else {
        assert.ok(Number.isInteger(o.check.numbers['moveBps']), 'moveBps a number on the pool');
      }
      assert.equal(h.pre.length, 1);
      assert.equal(h.sims.length, 1);
      assert.equal(h.sims[0]?.tx?.seller, h.pw.cands[0]?.owner);
    });
  }
});

describe('context checks (s.19.2 step 1)', () => {
  const bad: readonly [string, CtxOver][] = [
    ['request null', { request: null }],
    ['request.venue unknown', { request: { ...pworld(CURVE).w.request, venue: 'raydium' } }],
    ['tokenProgram unknown', { tokenProgram: 'token' }],
    ['tokenProgram missing', { tokenProgram: undefined }],
    ['maxLossBps 501', { maxLossBps: 501 }],
    ['maxLossBps -1', { maxLossBps: -1 }],
    ['maxLossBps 1.5', { maxLossBps: 1.5 }],
    ['maxLossBps NaN', { maxLossBps: Number.NaN }],
    ['maxLossBps "100"', { maxLossBps: '100' }],
    ['maxLossBps 100n', { maxLossBps: 100n }],
    ['maxLossBps 2^53', { maxLossBps: 2 ** 53 }],
    ['holders null', { holders: null }],
    ['holders an object', { holders: { length: 0 } }],
    ['creator not an address', { creator: 'not-an-address' }],
    ['creator null', { creator: null }],
    ['creator a number', { creator: 42 }],
  ];
  for (const [name, over] of bad) {
    it(`${name}: internal {why: 'context'}, NOT_BUILT's summary, no call (R13)`, async () => {
      const { h, o } = await go(CURVE, () => undefined, over);
      expectInternal(o, 'context');
      expectNoneSummary(o);
      assert.equal(h.pre.length + h.sims.length, 0);
    });
  }
  it('maxLossBps 0 and 500 are accepted (R13)', async () => {
    for (const m of [0, 500]) {
      const { h, o } = await go(CURVE, () => undefined, { maxLossBps: m });
      assert.notEqual(o.check.code, 'internal', show(o));
      assert.equal(h.sims.length, 1);
    }
  });
  it('a context that is not an object, or a throwing getter, is internal and the promise never rejects (R5)', async () => {
    const pw = pworld(CURVE);
    for (const c of [null, undefined, 42, 'ctx']) {
      const h = harness(pw);
      const o = await h.probe.run(c as never);
      expectInternal(o, ['context', 'probe-throw']);
      expectNoneSummary(o);
    }
    const h = harness(pw);
    const ctx = { request: pw.w.request, read: pw.read, holders: pw.holders, creator: pw.creator, tokenProgram: pw.program };
    Object.defineProperty(ctx, 'maxLossBps', {
      get() {
        throw new Error(`hostile getter ${pw.cands[0]?.owner ?? ''}`);
      },
      enumerable: true,
    });
    const o = await h.probe.run(ctx as never);
    expectInternal(o, ['context', 'probe-throw']);
    assert.ok(!show(o).includes('hostile'), 'the message is not kept');
  });
  it('each context field is read at most once (R12)', async () => {
    const pw = pworld(CURVE);
    const h = harness(pw);
    const counts = new Map<string, number>();
    const base: Record<string, unknown> = { request: pw.w.request, read: pw.read, holders: pw.holders, creator: pw.creator, tokenProgram: pw.program, maxLossBps: 100 };
    const ctx = {};
    for (const [k, v] of Object.entries(base)) {
      Object.defineProperty(ctx, k, {
        get() {
          counts.set(k, (counts.get(k) ?? 0) + 1);
          return v;
        },
        enumerable: true,
      });
    }
    const o = await h.probe.run(ctx as never);
    expectPass(o);
    for (const [k, n] of counts) {
      assert.ok(n <= 1, `${k} read ${String(n)} times`);
    }
  });
});

describe('plannedTokens (s.19.2 step 2)', () => {
  it('one buy quote of HARD_CAPS.positionLamports at the vet read, zero overlay, before any read (P: the tunable cap)', async () => {
    const { h } = await go(CURVE);
    const buys = h.quotes.filter((q) => q.side === 'buy');
    assert.equal(buys.length, 1);
    assert.equal(h.quotes[0]?.side, 'buy');
    assert.equal(HARD_POSITION, 60_000_000n);
    assert.equal(buys[0]?.amount, 60_000_000n);
    assert.deepEqual(buys[0]?.read, h.pw.read);
    assert.deepEqual({ ...(buys[0]?.overlay as object) }, { ...ZERO_OVERLAY_FIELDS });
  });
  it('the amount sold is the injected pricer answer (P: a pricer copy)', async () => {
    const planned = 3_000_000_000_000n;
    const { h, o } = await go(CURVE, () => undefined, {}, { planned });
    expectPass(o);
    assert.equal(h.sims[0]?.tx?.amount, planned);
    assert.equal(h.sims[0]?.tx?.minOut, 1n, 'minimum out 1 (PROBE_RULES.minOut)');
  });
  const answers: readonly [string, () => unknown][] = [
    ['curve-complete', () => 'curve-complete'],
    ['bad-reserves', () => 'bad-reserves'],
    ['a throw', () => assert.fail('pricer down')],
    ['out 0', () => ({ out: 0n, venueFee: 0n })],
    ['out 2^64', () => ({ out: 1n << 64n, venueFee: 0n })],
    ['out -1', () => ({ out: -1n, venueFee: 0n })],
    ['out a number', () => ({ out: 5, venueFee: 0n })],
    ['null', () => null],
  ];
  for (const [name, planned] of answers) {
    it(`${name}: probe-inconclusive {why: 'planned'}, no read`, async () => {
      const { h, o } = await go(CURVE, (x) => {
        x.script.planned = planned;
      });
      expectCheck(o, 'reject', 'probe-inconclusive', { why: 'planned' });
      assert.equal(o.summary.outcome, 'inconclusive');
      assert.equal(o.summary.method, 'holder-sim');
      assert.equal(o.summary.attempts, 0);
      assert.equal(o.summary.simSlot, null);
      assert.equal(h.pre.length, 0);
      assert.ok(!show(o).includes('pricer down'));
    });
  }
  it('out 1 and out 2^64 - 1 are in range (the probe goes on)', async () => {
    const one = await go(CURVE, (x) => {
      x.script.planned = () => ({ out: 1n, venueFee: 0n });
    });
    assert.notEqual(one.o.check.numbers['why'], 'planned');
    assert.equal(one.h.pre.length, 1);
    const max = await go(CURVE, (x) => {
      x.script.planned = () => ({ out: (1n << 64n) - 1n, venueFee: 0n });
    });
    expectCheck(max.o, 'reject', 'probe-no-holder', { why: 'none', examined: 0 });
  });
});

/** The ten top owners (ranks 1 to 10) of the world, then `rest` from rank 11 on. */
function withTop(pw: PW, rest: readonly ((rank: number) => Holder)[]): Holder[] {
  return [...pw.top, ...rest.map((f, i) => f(11 + i))];
}
const base = (pw: PW): { readonly mint: Address; readonly tokenProgramId: Address } => ({ mint: pw.mint, tokenProgramId: pw.tokenProgramId });

describe('candidates: the cheap filter (s.19.4 step 1)', () => {
  it('rank 10 is out, rank 11 is in (P: rank >= 10)', async () => {
    const pw = pworld(CURVE);
    const ks = keysOnCurve(12, PSALT.extra);
    const hs = ks.map((b, j) => holderOf(base(pw), b, HOLD + BigInt(100 - j), j + 1));
    const { h, o } = await go(CURVE, () => undefined, {}, { holders: hs });
    expectPass(o);
    assert.equal(walletsRead(h)[0], hs[10]?.owner, 'rank 11 is the first kept');
  });
  it('an amount of exactly plannedTokens is kept (P: `>` for the amount)', async () => {
    const pw = pworld(CURVE);
    const [x, y] = keysOnCurve(2, PSALT.extra);
    const hs = withTop(pw, [(r) => holderOf(base(pw), x ?? assert.fail(), PLANNED, r), (r) => holderOf(base(pw), y ?? assert.fail(), PLANNED, r)]);
    const { h, o } = await go(CURVE, () => undefined, {}, { holders: hs });
    expectPass(o);
    assert.equal(walletsRead(h)[0], hs[10]?.owner);
  });
  it('an amount of plannedTokens - 1 is filtered out', async () => {
    const pw = pworld(CURVE);
    const [x, y] = keysOnCurve(2, PSALT.extra);
    const hs = withTop(pw, [(r) => holderOf(base(pw), x ?? assert.fail(), HOLD, r), (r) => holderOf(base(pw), y ?? assert.fail(), PLANNED - 1n, r)]);
    const { h, o } = await go(CURVE, (z) => z.seat(hs[10] ?? assert.fail(), {}, PLANNED - 1n), {}, { holders: hs });
    expectCheck(o, 'reject', 'probe-no-holder');
    assert.deepEqual(walletsRead(h), [hs[10]?.owner], 'only the holder of HOLD is read (its balance then fails)');
  });
  it('the creator is filtered out (P: the creator kept)', async () => {
    const { h, o } = await go(CURVE);
    expectPass(o);
    assert.ok(!walletsRead(h).includes(h.pw.creator));
    assert.equal(h.pw.creatorHolder.rank, 11, 'the creator would be the first kept without the filter');
  });
  it('nothing passes the filter: probe-no-holder {why: none, examined: 0}, no draw, no read', async () => {
    const pw = pworld(CURVE);
    const lists: readonly (readonly Holder[])[] = [[], pw.top, [...pw.top, pw.creatorHolder], withTop(pw, [(r) => holderOf(base(pw), keysOnCurve(1, PSALT.extra)[0] ?? assert.fail(), PLANNED - 1n, r)])];
    for (const hs of lists) {
      const { h, o } = await go(CURVE, () => undefined, {}, { holders: hs });
      expectCheck(o, 'reject', 'probe-no-holder', { why: 'none', examined: 0 });
      assert.equal(o.summary.outcome, 'no-holder');
      assert.equal(o.summary.attempts, 0);
      assert.equal(h.randoms.length, 0);
      assert.equal(h.pre.length, 0);
    }
  });
});

describe('candidates: the lazy shuffle (s.19.4 step 2)', () => {
  it('the first draw takes filtered[floor(u x n)] (R4)', async () => {
    const a = await go({ ...CURVE, candidates: 3 }, (h) => {
      h.script.random = () => 0.99;
    });
    expectPass(a.o);
    assert.equal(walletsRead(a.h)[0], a.h.pw.cands[2]?.owner);
    const b = await go({ ...CURVE, candidates: 4 }, (h) => {
      h.script.random = () => 0.5;
    });
    assert.equal(walletsRead(b.h)[0], b.h.pw.cands[2]?.owner);
    const c = await go({ ...CURVE, candidates: 3 }, (h) => {
      h.script.random = () => 1 - 2 ** -53;
    });
    assert.equal(walletsRead(c.h)[0], c.h.pw.cands[2]?.owner, 'the largest u below 1 is valid');
  });
  it('later candidates are drawn from the shuffle, distinct (P: no shuffle, the first 3 taken)', async () => {
    const { h, o } = await go({ ...CURVE, candidates: 5 }, (x) => {
      x.script.random = () => 0.99;
      for (const c of x.pw.cands) {
        x.seat(c, {}, PLANNED - 1n);
      }
    });
    expectCheck(o, 'reject', 'probe-no-holder', { why: 'unfit', tried: 3, balance: 3 });
    const read = walletsRead(h);
    assert.equal(read.length, 3);
    assert.equal(new Set(read).size, 3);
    assert.equal(read[0], h.pw.cands[4]?.owner);
    assert.notDeepEqual(read, h.pw.cands.slice(0, 3).map((c) => c.owner));
    for (const w of read) {
      assert.ok(h.pw.cands.some((c) => c.owner === w));
    }
    assert.ok(h.randoms.length >= 3, 'a draw per candidate');
  });
  it('lazy: exactly one draw when the first candidate passes', async () => {
    const { h, o } = await go({ ...CURVE, candidates: 3 });
    expectPass(o);
    assert.equal(h.randoms.length, 1);
    assert.deepEqual(h.randoms[0], [], 'random receives nothing');
  });
  const badU: readonly [string, unknown][] = [
    ['NaN', Number.NaN],
    ['-0.0001', -0.0001],
    ['1', 1],
    ['1.5', 1.5],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['a string', '0.5'],
    ['null', null],
    ['undefined', undefined],
    ['a bigint', 0n],
  ];
  for (const [name, u] of badU) {
    it(`u ${name}: internal {why: 'random'}, NOT_BUILT's summary, no read`, async () => {
      const { h, o } = await go({ ...CURVE, candidates: 3 }, (x) => {
        x.script.random = () => u;
      });
      expectInternal(o, 'random');
      expectNoneSummary(o);
      assert.equal(h.pre.length, 0);
    });
  }
  it('a throwing random source: internal, the message not kept (R5)', async () => {
    const { h, o } = await go({ ...CURVE, candidates: 3 }, (x) => {
      x.script.random = () => assert.fail(`rng down ${x.pw.cands[0]?.owner ?? ''}`);
    });
    expectInternal(o, ['random', 'probe-throw']);
    expectNoneSummary(o);
    assert.ok(!show(o).includes('rng down'));
    assert.equal(h.pre.length, 0);
  });
});

describe('candidates: the examination (s.19.4 step 3, P65)', () => {
  it('an off-curve owner (a PDA) is skipped without a read (P: a PDA owner accepted)', async () => {
    const pw = pworld(CURVE);
    const off = keysOnCurve(1, PSALT.off, false)[0] ?? assert.fail();
    const good = keysOnCurve(1, PSALT.extra)[0] ?? assert.fail();
    const hs = withTop(pw, [(r) => holderOf(base(pw), off, HOLD, r), (r) => holderOf(base(pw), good, HOLD, r)]);
    const { h, o } = await go(CURVE, () => undefined, {}, { holders: hs });
    expectPass(o);
    assert.deepEqual(walletsRead(h), [hs[11]?.owner]);
  });
  it('an account that is not the owner ATA is skipped without a read (P: a non-ATA accepted)', async () => {
    const pw = pworld(CURVE);
    const [x, good] = keysOnCurve(2, PSALT.extra);
    const hs = withTop(pw, [(r) => holderOf(base(pw), x ?? assert.fail(), HOLD, r, synthKey(7, PSALT.stranger)), (r) => holderOf(base(pw), good ?? assert.fail(), HOLD, r)]);
    const { h, o } = await go(CURVE, () => undefined, {}, { holders: hs });
    expectPass(o);
    assert.deepEqual(walletsRead(h), [hs[11]?.owner]);
  });
  it('the ATA is derived under ctx tokenProgram: an ATA under the other program is skipped', async () => {
    const pw = pworld(CURVE);
    const [x, good] = keysOnCurve(2, PSALT.extra);
    const other = { mint: pw.mint, tokenProgramId: PROGRAMS['spl-token'] };
    const hs = withTop(pw, [(r) => holderOf(other, x ?? assert.fail(), HOLD, r), (r) => holderOf(base(pw), good ?? assert.fail(), HOLD, r)]);
    const { h, o } = await go(CURVE, () => undefined, {}, { holders: hs });
    expectPass(o);
    assert.deepEqual(walletsRead(h), [hs[11]?.owner]);
  });
  it('only failing examinations: probe-no-holder, examined counted, no read (R2)', async () => {
    const pw = pworld(CURVE);
    const offs = keysOnCurve(3, PSALT.off, false);
    const ons = keysOnCurve(2, PSALT.extra);
    const hs = withTop(pw, [
      ...offs.map((b) => (r: number) => holderOf(base(pw), b, HOLD, r)),
      ...ons.map((b, i) => (r: number) => holderOf(base(pw), b, HOLD, r, synthKey(20 + i, PSALT.stranger))),
    ]);
    const { h, o } = await go(CURVE, () => undefined, {}, { holders: hs });
    expectCheck(o, 'reject', 'probe-no-holder', { examined: 5 });
    assert.ok(['none', 'unfit'].includes(String(o.check.numbers['why'])), show(o));
    assert.equal(h.pre.length, 0);
    assert.equal(h.sims.length, 0);
  });
  it('at most 64 examined: the 65th is never reached; the 64th is (P: no bound)', async () => {
    const pw = pworld(CURVE);
    const offs = keysOnCurve(64, PSALT.off, false);
    const good = keysOnCurve(1, PSALT.extra)[0] ?? assert.fail();
    const far = await go(CURVE, () => undefined, {}, { holders: withTop(pw, [...offs.map((b) => (r: number) => holderOf(base(pw), b, HOLD, r)), (r) => holderOf(base(pw), good, HOLD, r)]) });
    expectCheck(far.o, 'reject', 'probe-no-holder', { examined: 64 });
    assert.equal(far.h.pre.length, 0);
    const near = await go(CURVE, () => undefined, {}, { holders: withTop(pw, [...offs.slice(0, 63).map((b) => (r: number) => holderOf(base(pw), b, HOLD, r)), (r) => holderOf(base(pw), good, HOLD, r)]) });
    expectPass(near.o);
    assert.equal(near.h.pre.length, 1);
  });
});

describe('the pre-read (s.19.4)', () => {
  it('curve: [curve, Global, wallet, token account, pump accumulator], P1 safety, no slice (P: P0)', async () => {
    for (const program of ['token-2022', 'spl'] as const) {
      const { h } = await go({ venue: 'pump-curve', program });
      assert.deepEqual(h.pre[0]?.keys, preKeys(h.pw, h.pw.cands[0]?.owner ?? assert.fail()));
      assert.deepEqual({ ...(h.pre[0]?.opts as object) }, { ...P1_SAFETY });
      assert.equal(h.pre[0]?.argc, 2);
    }
  });
  it('PumpSwap: seven keys, the accumulator pair read on every pool (P: keys 5 and 6 only on cashback pools)', async () => {
    for (const cashback of [false, true]) {
      const { h, o } = await go({ ...SWAP, cashback });
      expectPass(o);
      const owner = h.pw.cands[0]?.owner ?? assert.fail();
      const k = seatKeys(h.pw, owner);
      assert.deepEqual(h.pre[0]?.keys, [h.pw.pool, h.pw.configKey, owner, k.token, k.wsol, k.acc, k.accWsol]);
      assert.deepEqual({ ...(h.pre[0]?.opts as object) }, { ...P1_SAFETY });
    }
  });
  const fail = (f: unknown) => (): Promise<unknown> => Promise.resolve(failure(f as ChainFailure));
  const rows: readonly [string, (keys: readonly Address[], n: number) => unknown, 'read-failed' | 'stale-read', Record<string, string>][] = [
    ['a throw', () => assert.fail('svc-gone-marker'), 'read-failed', { read: 'pre', why: 'throw' }],
    ['a rejection', () => Promise.reject(new Error('svc-gone-marker')), 'read-failed', { read: 'pre', why: 'throw' }],
    ['stale', fail({ kind: 'stale', contextSlot: slot(1n) }), 'stale-read', { read: 'pre', why: 'stale' }],
    ['timeout', fail({ kind: 'timeout' }), 'read-failed', { read: 'pre', why: 'timeout' }],
    ['transport', fail({ kind: 'transport' }), 'read-failed', { read: 'pre', why: 'transport' }],
    ['denied', fail({ kind: 'denied', reason: 'method-cap', retryAtMs: 0 }), 'read-failed', { read: 'pre', why: 'denied' }],
    ['rate-limited', fail({ kind: 'rate-limited', retryAtMs: 0 }), 'read-failed', { read: 'pre', why: 'rate-limited' }],
    ['http', fail({ kind: 'http', status: 503 }), 'read-failed', { read: 'pre', why: 'http' }],
    ['bad-response', fail({ kind: 'bad-response', code: 'shape' }), 'read-failed', { read: 'pre', why: 'bad-response' }],
    ['node-behind', fail({ kind: 'node-behind', code: -32016, nodeSlot: null }), 'read-failed', { read: 'pre', why: 'node-behind' }],
    ['not-readable', fail({ kind: 'not-readable', code: -32007, permanent: false }), 'read-failed', { read: 'pre', why: 'not-readable' }],
    ['rpc', fail({ kind: 'rpc', code: -32000 }), 'read-failed', { read: 'pre', why: 'rpc' }],
    ['shutdown', fail({ kind: 'shutdown' }), 'read-failed', { read: 'pre', why: 'shutdown' }],
    ['too-large', fail({ kind: 'too-large' }), 'read-failed', { read: 'pre', why: 'too-large' }],
    ['a kind the client does not have', fail({ kind: 'svc-gone-marker' }), 'read-failed', { read: 'pre', why: 'unknown' }],
  ];
  for (const [name, answer, code, numbers] of rows) {
    it(`${name}: ${code} ${show(numbers)}, the probe ends (P: next holder instead)`, async () => {
      const { h, o } = await go({ ...CURVE, candidates: 3 }, (x) => {
        x.script.accounts = answer;
      });
      expectCheck(o, 'error', code, numbers);
      assert.equal(h.pre.length, 1);
      assert.equal(h.sims.length, 0);
      assert.equal(o.summary.outcome, 'read-failed');
      assert.equal(o.summary.attempts, 0);
      assert.equal(o.summary.simSlot, null);
      assert.ok(!show(o).includes('svc-gone-marker'));
    });
  }
  const loose: readonly [string, (h: Harness) => (keys: readonly Address[]) => unknown, 'read-failed' | 'stale-read', string][] = [
    ['judged false', (h) => (keys) => Promise.resolve(okAccounts(keys.map((k) => h.chain.get(k) ?? null), 2_000n, false)), 'stale-read', 'unjudged'],
    ['judged not a boolean', (h) => (keys) => Promise.resolve(okAccounts(keys.map((k) => h.chain.get(k) ?? null), 2_000n, 'yes')), 'stale-read', 'unjudged'],
    ['no context slot', (h) => (keys) => Promise.resolve(okAccounts(keys.map((k) => h.chain.get(k) ?? null), null)), 'read-failed', 'no-context'],
    ['one entry short', (h) => (keys) => Promise.resolve(okAccounts(keys.slice(1).map((k) => h.chain.get(k) ?? null))), 'read-failed', 'length'],
    ['one entry more', (h) => (keys) => Promise.resolve(okAccounts([...keys.map((k) => h.chain.get(k) ?? null), null])), 'read-failed', 'length'],
    ['not an array', () => () => Promise.resolve({ ok: true, value: 'x', contextSlot: slot(2_000n), latencyMs: 1, judged: true }), 'read-failed', 'length'],
  ];
  for (const [name, make, code, why] of loose) {
    it(`${name}: ${code} {why: ${why}}, the probe ends (R6)`, async () => {
      const { h, o } = await go({ ...CURVE, candidates: 3 }, (x) => {
        x.script.accounts = make(x);
      });
      expectCheck(o, 'error', code, { why });
      assert.ok(o.check.numbers['read'] === undefined || o.check.numbers['read'] === 'pre', show(o));
      assert.equal(h.pre.length, 1);
      assert.equal(h.sims.length, 0);
    });
  }
  it('judged false with no context slot is unjudged (the order of s.19.4)', async () => {
    const { o } = await go(CURVE, (x) => {
      x.script.accounts = (keys) => Promise.resolve(okAccounts(keys.map((k) => x.chain.get(k) ?? null), null, false));
    });
    expectCheck(o, 'error', 'stale-read', { why: 'unjudged' });
  });
});

const ZERO8: readonly null[] = Array.from({ length: 8 }, () => null);
const ZERO7: readonly null[] = Array.from({ length: 7 }, () => null);
const other32 = (i: number): Uint8Array => synthBytes(i, PSALT.stranger);
const curveData = (h: Harness): Uint8Array => h.pw.venueAccount.data;

/** A stop at the venue accounts: one pre-read, no simulation, whatever the candidates left. */
async function stop(spec: PWorldSpec, setup: (h: Harness) => void): Promise<{ h: Harness; o: Outcome }> {
  const r = await go({ ...spec, candidates: 3 }, setup);
  assert.equal(r.h.pre.length, 1, `one pre-read: ${show(r.o)}`);
  assert.equal(r.h.sims.length, 0, 'no simulation');
  return r;
}
const inconclusive = (o: Outcome, why: string): void => {
  expectCheck(o, 'reject', 'probe-inconclusive', { why });
  assert.equal(o.summary.outcome, 'inconclusive');
};

describe('venue stops (s.19.4): each ends the probe', () => {
  it('curve: decodeCurve null (not owned by pump.fun) or newer (207 B): venue-read', async () => {
    inconclusive((await stop(CURVE, (h) => setVenue(h, curveData(h), PROGRAMS.system))).o, 'venue-read');
    inconclusive(
      (
        await stop(CURVE, (h) => {
          const d = new Uint8Array(207);
          d.set(curveData(h));
          setVenue(h, d);
        })
      ).o,
      'venue-read',
    );
    inconclusive((await stop(CURVE, (h) => h.chain.set(h.pw.pool, null))).o, 'venue-read');
  });
  it('curve complete: reject curve-complete {attempts 0, tried 1}', async () => {
    const { o } = await stop(CURVE, (h) => setVenue(h, withByte(curveData(h), CURVE_OFF.complete, 1)));
    expectCheck(o, 'reject', 'curve-complete', { attempts: 0, tried: 1 });
    assert.equal(o.summary.outcome, 'curve-complete');
  });
  it('mayhem (curve and pool): probe-inconclusive {why: build, refused: mayhem}, build-failed (R10)', async () => {
    const a = await stop(CURVE, (h) => setVenue(h, withByte(curveData(h), CURVE_OFF.mayhem, 1)));
    expectCheck(a.o, 'reject', 'probe-inconclusive', { why: 'build', refused: 'mayhem' });
    assert.equal(a.o.summary.outcome, 'build-failed');
    const b = await stop(SWAP, (h) => setVenue(h, withByte(curveData(h), POOL_OFF.mayhem, 1)));
    expectCheck(b.o, 'reject', 'probe-inconclusive', { why: 'build', refused: 'mayhem' });
    assert.equal(b.o.summary.outcome, 'build-failed');
  });
  it('the creator moved or zero: creator-moved (curve creator, pool coinCreator)', async () => {
    for (const [spec, off] of [
      [CURVE, CURVE_OFF.creator],
      [SWAP, POOL_OFF.coinCreator],
    ] as const) {
      inconclusive((await stop(spec, (h) => setVenue(h, withBytes(curveData(h), off, other32(1))))).o, 'creator-moved');
      inconclusive((await stop(spec, (h) => setVenue(h, withBytes(curveData(h), off, new Uint8Array(32))))).o, 'creator-moved');
    }
  });
  it('PumpSwap: decodeSwapPool null or newer, base mint not the mint, quote mint not WSOL: venue-read', async () => {
    inconclusive((await stop(SWAP, (h) => setVenue(h, curveData(h), PROGRAMS.system))).o, 'venue-read');
    inconclusive(
      (
        await stop(SWAP, (h) => {
          const d = new Uint8Array(302);
          d.set(curveData(h));
          d[301] = 1;
          setVenue(h, d);
        })
      ).o,
      'venue-read',
    );
    inconclusive((await stop(SWAP, (h) => setVenue(h, withBytes(curveData(h), POOL_OFF.baseMint, other32(2))))).o, 'venue-read');
    inconclusive((await stop(SWAP, (h) => setVenue(h, withBytes(curveData(h), POOL_OFF.quoteMint, other32(3))))).o, 'venue-read');
  });
  it('PumpSwap: a pool of 299 B is pool-short; 300 B goes on (P67)', async () => {
    inconclusive((await stop(SWAP, (h) => setVenue(h, curveData(h).slice(0, 299)))).o, 'pool-short');
    const { o } = await go(SWAP, (h) => setVenue(h, curveData(h).slice(0, 300)));
    expectPass(o);
  });
  it('Global or GlobalConfig null, short or long: config', async () => {
    for (const a of [null, acct(PROGRAMS.pump, buildPumpGlobal({}, 1_103)), acct(PROGRAMS.pump, buildPumpGlobal({}, 1_105))]) {
      inconclusive((await stop(CURVE, (h) => setConfig(h, a))).o, 'config');
    }
    for (const a of [null, acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({}, 948)), acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({}, 950))]) {
      inconclusive((await stop(SWAP, (h) => setConfig(h, a))).o, 'config');
    }
  });
  it('PumpSwap disable flags set: reject probe-venue-disabled {why: flags} and one sellDisabled note (R7)', async () => {
    for (const flags of [1, 2, 16]) {
      const { h, o } = await stop(SWAP, (x) => setConfig(x, acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({ disableFlags: flags }))));
      expectCheck(o, 'reject', 'probe-venue-disabled', { why: 'flags' });
      assert.equal(o.summary.outcome, 'venue-disabled');
      assert.equal(sellNotes(h), 1);
      assert.deepEqual(h.notes.find((n) => n.name === 'sellDisabled')?.args, ['pumpswap']);
    }
  });
  it('the recipient lists the form needs, empty: recipients', async () => {
    inconclusive((await stop(CURVE, (h) => setConfig(h, acct(PROGRAMS.pump, buildPumpGlobal({ buybackFeeRecipients: ZERO8 }))))).o, 'recipients');
    inconclusive(
      (await stop({ ...CURVE, cashback: true }, (h) => setConfig(h, acct(PROGRAMS.pump, buildPumpGlobal({ feeRecipient: null, feeRecipients: ZERO7 }))))).o,
      'recipients',
    );
    inconclusive((await stop(SWAP, (h) => setConfig(h, acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({ protocolFeeRecipients: ZERO8 }))))).o, 'recipients');
    inconclusive((await stop(SWAP, (h) => setConfig(h, acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({ buybackFeeRecipients: ZERO8 }))))).o, 'recipients');
  });
  it('sell_v3 does not need the fee recipients: an empty fee list goes on', async () => {
    const { o } = await go(CURVE, (h) => setConfig(h, acct(PROGRAMS.pump, buildPumpGlobal({ feeRecipient: null, feeRecipients: ZERO7 }))));
    expectPass(o);
  });
  it('the order of the table', async () => {
    const both = (h: Harness, ...edits: readonly [number, Uint8Array][]): void => {
      let d = curveData(h);
      for (const [off, b] of edits) {
        d = withBytes(d, off, b);
      }
      setVenue(h, d);
    };
    expectCheck((await stop(CURVE, (h) => both(h, [CURVE_OFF.complete, Uint8Array.of(1)], [CURVE_OFF.creator, other32(4)]))).o, 'reject', 'curve-complete');
    expectCheck((await stop(CURVE, (h) => both(h, [CURVE_OFF.mayhem, Uint8Array.of(1)], [CURVE_OFF.creator, other32(4)]))).o, 'reject', 'probe-inconclusive', { why: 'build' });
    expectCheck(
      (
        await stop(CURVE, (h) => {
          both(h, [CURVE_OFF.complete, Uint8Array.of(1)]);
          setConfig(h, null);
        })
      ).o,
      'reject',
      'curve-complete',
    );
    inconclusive((await stop(SWAP, (h) => both(h, [POOL_OFF.coinCreator, other32(5)], [POOL_OFF.baseMint, other32(6)]))).o, 'creator-moved');
    inconclusive((await stop(SWAP, (h) => setVenue(h, withBytes(curveData(h), POOL_OFF.baseMint, other32(6)).slice(0, 299)))).o, 'venue-read');
    inconclusive(
      (
        await stop(SWAP, (h) => {
          setVenue(h, curveData(h).slice(0, 299));
          setConfig(h, null);
        })
      ).o,
      'pool-short',
    );
    const dis = await stop(SWAP, (h) => setConfig(h, acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({ disableFlags: 1, protocolFeeRecipients: ZERO8 }))));
    expectCheck(dis.o, 'reject', 'probe-venue-disabled', { why: 'flags' });
  });
});

/** One candidate (unfit by `patch`): probe-no-holder {why: unfit, tried 1, <why>: 1}; two (the second fit): a pass. */
async function unfit(spec: PWorldSpec, why: string, patch: (h: Harness, c: Holder) => void): Promise<void> {
  const one = await go({ ...spec, candidates: 1 }, (h) => patch(h, h.pw.cands[0] ?? assert.fail()));
  expectCheck(one.o, 'reject', 'probe-no-holder', { why: 'unfit', tried: 1, examined: 1, [why]: 1 });
  assert.equal(one.o.summary.outcome, 'no-holder');
  assert.equal(one.h.sims.length, 0);
  const two = await go({ ...spec, candidates: 2 }, (h) => patch(h, h.pw.cands[0] ?? assert.fail()));
  expectCheck(two.o, 'pass', null, { tried: 2, attempts: 1 });
  assert.equal(two.h.sims[0]?.tx?.seller, two.h.pw.cands[1]?.owner);
}

describe('unfit rows (s.19.4): the next candidate, counted by why (R3)', () => {
  it('wallet-missing', async () => {
    for (const spec of COMBOS) {
      await unfit(spec, 'wallet-missing', (h, c) => h.seat(c, { wallet: null }));
    }
  });
  it('wallet-kind: not System, space not 0, executable', async () => {
    await unfit(CURVE, 'wallet-kind', (h, c) => h.seat(c, { wallet: walletAccount(undefined, { owner: PROGRAMS['spl-token'] }) }));
    await unfit(CURVE, 'wallet-kind', (h, c) => h.seat(c, { wallet: walletAccount(undefined, { space: 1, data: new Uint8Array(1) }) }));
    await unfit(SWAP, 'wallet-kind', (h, c) => h.seat(c, { wallet: walletAccount(undefined, { executable: true }) }));
  });
  it('wallet-floor on a curve: rent(0) + 5,000 = 334,600; below is unfit, at it is fit (P: the old constant)', async () => {
    await unfit(CURVE, 'wallet-floor', (h, c) => h.seat(c, { wallet: walletAccount(CURVE_FLOOR - 1n) }));
    const { o } = await go(CURVE, (h) => h.seat(h.pw.cands[0] ?? assert.fail(), { wallet: walletAccount(CURVE_FLOOR) }));
    expectPass(o);
  });
  it('wallet-floor on PumpSwap: plus rent(165) = 1,089,075 (P: the ATA rent missing on PumpSwap)', async () => {
    await unfit(SWAP, 'wallet-floor', (h, c) => h.seat(c, { wallet: walletAccount(SWAP_FLOOR - 1n) }));
    await unfit(SWAP, 'wallet-floor', (h, c) => h.seat(c, { wallet: walletAccount(CURVE_FLOOR) }));
    const { o } = await go(SWAP, (h) => h.seat(h.pw.cands[0] ?? assert.fail(), { wallet: walletAccount(SWAP_FLOOR) }));
    expectPass(o);
  });
  it('the floor is the node rent of the day', async () => {
    const setRent = (h: Harness): void => {
      h.script.rent = (b) => (b === 0 ? 400_000n : b === 165 ? 800_000n : null);
    };
    await unfit(CURVE, 'wallet-floor', (h, c) => {
      setRent(h);
      h.seat(c, { wallet: walletAccount(404_999n) });
    });
    await unfit(SWAP, 'wallet-floor', (h, c) => {
      setRent(h);
      h.seat(c, { wallet: walletAccount(1_204_999n) });
    });
    const { o, h } = await go(SWAP, (x) => {
      setRent(x);
      x.seat(x.pw.cands[0] ?? assert.fail(), { wallet: walletAccount(1_205_000n) });
    });
    expectPass(o);
    for (const args of h.rents) {
      assert.ok(args.length === 1 && (args[0] === 0 || args[0] === 165), `rent asked only byte counts: ${show(args)}`);
    }
  });
  it('rent unknown: error read-failed {why: rent}, the probe ends (P: rent null read as 0) (R6)', async () => {
    for (const [spec, nul] of [
      [CURVE, 0],
      [SWAP, 0],
      [SWAP, 165],
    ] as const) {
      const { h, o } = await go({ ...spec, candidates: 3 }, (x) => {
        x.script.rent = (b) => (b === nul ? null : b === 0 ? 329_600n : 754_475n);
      });
      expectCheck(o, 'error', 'read-failed', { why: 'rent' });
      assert.equal(o.summary.outcome, 'read-failed');
      assert.equal(h.pre.length, 1);
      assert.equal(h.sims.length, 0);
    }
  });
  it('account-unfit: null, malformed, frozen, another program, another mint, another owner', async () => {
    await unfit(CURVE, 'account-unfit', (h, c) => h.seat(c, { token: null }));
    await unfit(CURVE, 'account-unfit', (h, c) => h.seat(c, { token: tokenAccount(h.pw, c.ownerBytes, HOLD, { len: 164 }) }));
    await unfit(CURVE, 'account-unfit', (h, c) => h.seat(c, { token: tokenAccount(h.pw, c.ownerBytes, HOLD, { state: 2 }) }));
    await unfit(CURVE, 'account-unfit', (h, c) => h.seat(c, { token: tokenAccount(h.pw, c.ownerBytes, HOLD, { program: 'spl' }) }));
    await unfit({ venue: 'pump-curve', program: 'spl' }, 'account-unfit', (h, c) => h.seat(c, { token: tokenAccount(h.pw, c.ownerBytes, HOLD, { program: 'token-2022' }) }));
    await unfit(SWAP, 'account-unfit', (h, c) => h.seat(c, { token: tokenAccount(h.pw, c.ownerBytes, HOLD, { mint: WSOL }) }));
    await unfit(SWAP, 'account-unfit', (h, c) => h.seat(c, { token: tokenAccount(h.pw, other32(9), HOLD) }));
  });
  it('balance: below plannedTokens is unfit; exactly plannedTokens is fit', async () => {
    await unfit(CURVE, 'balance', (h, c) => h.seat(c, {}, PLANNED - 1n));
    const { o } = await go(CURVE, (h) => h.seat(h.pw.cands[0] ?? assert.fail(), {}, PLANNED));
    expectPass(o);
  });
  it('curve: the pump.fun accumulator null or not owned by pump.fun', async () => {
    await unfit(CURVE, 'accumulator', (h, c) => h.seat(c, { acc: null }));
    await unfit(CURVE, 'accumulator', (h, c) => h.seat(c, { acc: accumulatorAccount(h.pw, PROGRAMS.system) }));
    await unfit({ ...CURVE, cashback: true }, 'accumulator', (h, c) => h.seat(c, { acc: accumulatorAccount(h.pw, PROGRAMS.pumpswap) }));
  });
  it('PumpSwap: an existing WSOL ATA is wsol-exists', async () => {
    await unfit(SWAP, 'wsol-exists', (h, c) => h.seat(c, { wsol: wsolAccount(c.ownerBytes) }));
    await unfit({ ...SWAP, cashback: true }, 'wsol-exists', (h, c) => h.seat(c, { wsol: wsolAccount(c.ownerBytes) }));
  });
  it('PumpSwap cashback pool: the PumpSwap accumulator and its WSOL ATA must exist with their owners', async () => {
    const cb: PWorldSpec = { ...SWAP, cashback: true };
    await unfit(cb, 'cashback-accounts', (h, c) => h.seat(c, { acc: null }));
    await unfit(cb, 'cashback-accounts', (h, c) => h.seat(c, { acc: accumulatorAccount(h.pw, PROGRAMS.pump) }));
    await unfit(cb, 'cashback-accounts', (h, c) => h.seat(c, { accWsol: null }));
    await unfit(cb, 'cashback-accounts', (h, c) => h.seat(c, { accWsol: wsolAccount(bytesOf(seatKeys(h.pw, c.owner).acc), PROGRAMS['token-2022']) }));
  });
  it('a pool without the cashback flag does not need the accumulator pair', async () => {
    const { o } = await go(SWAP, (h) => h.seat(h.pw.cands[0] ?? assert.fail(), { acc: null, accWsol: null }));
    expectPass(o);
  });
  it('the order of the rows', async () => {
    await unfit(CURVE, 'wallet-missing', (h, c) => h.seat(c, { wallet: null, token: null, acc: null }));
    await unfit(CURVE, 'wallet-kind', (h, c) => h.seat(c, { wallet: walletAccount(1n, { executable: true }) }));
    await unfit(CURVE, 'wallet-floor', (h, c) => h.seat(c, { wallet: walletAccount(1n), token: null }));
    await unfit(CURVE, 'account-unfit', (h, c) => h.seat(c, { token: tokenAccount(h.pw, c.ownerBytes, 1n, { state: 2 }), acc: null }));
    await unfit(CURVE, 'balance', (h, c) => h.seat(c, { acc: null }, 1n));
    await unfit({ ...SWAP, cashback: true }, 'wsol-exists', (h, c) => h.seat(c, { wsol: wsolAccount(c.ownerBytes), acc: null }));
  });
  it('mixed whys are each counted; three unfit candidates make probe-no-holder {tried 3}', async () => {
    const { h, o } = await go({ ...CURVE, candidates: 4 }, (x) => {
      const [a, b, c] = x.pw.cands;
      x.seat(a ?? assert.fail(), { wallet: null });
      x.seat(b ?? assert.fail(), {}, PLANNED - 1n);
      x.seat(c ?? assert.fail(), { acc: null });
    });
    expectCheck(o, 'reject', 'probe-no-holder', { why: 'unfit', tried: 3, 'wallet-missing': 1, balance: 1, accumulator: 1 });
    assert.equal(h.pre.length, 3, 'at most 3 pre-reads: the fourth candidate is never read');
  });
});

describe('the instruction (s.19.4, P63) and the recipients (P71)', () => {
  it('curve: sell_v3 (17 accounts) without the cashback flag, sell_v2 (26) with it, from the pre-read', async () => {
    const a = await go(CURVE);
    assert.equal(a.h.sims[0]?.tx?.kind, 'sell-v3');
    assert.equal(a.h.sims[0]?.tx?.sellAccounts.length, 17);
    const b = await go({ ...CURVE, cashback: true });
    expectPass(b.o);
    assert.equal(b.h.sims[0]?.tx?.kind, 'sell-v2');
    assert.equal(b.h.sims[0]?.tx?.sellAccounts.length, 26);
    assert.equal(b.o.summary.instruction, 'sell-v2');
    const c = await go(CURVE, (h) => setVenue(h, withByte(curveData(h), CURVE_OFF.cashback, 1)));
    assert.equal(c.h.sims[0]?.tx?.kind, 'sell-v2', 'the flag of the pre-read, not of the vet read');
  });
  it('PumpSwap: the sell with 24 accounts, 26 on a cashback pool, after the ATA create', async () => {
    for (const cashback of [false, true]) {
      const { h, o } = await go({ ...SWAP, cashback });
      expectPass(o);
      assert.equal(h.sims[0]?.tx?.kind, 'swap-sell');
      assert.equal(h.sims[0]?.tx?.sellAccounts.length, cashback ? 26 : 24);
      assert.equal(h.sims[0]?.tx?.d.ixs.length, 3);
    }
  });
  it('a 6094 on sell_v3 is never retried as sell_v2: the next holder gets sell_v3 (P: v3 first then v2 on 6094)', async () => {
    const { h, o } = await go({ ...CURVE, candidates: 2 }, (x) => {
      const fail = failWith(x, 'pump', 6094);
      const pass = passWith(x);
      x.script.simulate = (tx, n) => (n === 0 ? fail(tx) : pass(tx));
    });
    expectCheck(o, 'pass', null, { attempts: 2, tried: 2 });
    assert.deepEqual(
      h.sims.map((s) => s.tx?.kind),
      ['sell-v3', 'sell-v3'],
    );
    assert.notEqual(h.sims[0]?.tx?.seller, h.sims[1]?.tx?.seller);
  });
  it('the recipients are the first entries of the live lists, read on every attempt', async () => {
    const v3 = await go(CURVE, (h) => setConfig(h, acct(PROGRAMS.pump, buildPumpGlobal({ buybackFeeRecipients: [null, keyBytes(201), keyBytes(202), ...ZERO8.slice(3)] }))));
    expectPass(v3.o);
    assert.equal(v3.h.sims[0]?.tx?.sellAccounts[13], keyOf(201));
    const v2 = await go({ ...CURVE, cashback: true }, (h) => setConfig(h, acct(PROGRAMS.pump, buildPumpGlobal({ feeRecipient: null }))));
    expectPass(v2.o);
    assert.equal(v2.h.sims[0]?.tx?.sellAccounts[6], keyOf(13), 'fee_recipient empty: the first of fee_recipients[7]');
    assert.equal(v2.h.sims[0]?.tx?.sellAccounts[8], keyOf(31));
    const v2b = await go({ ...CURVE, cashback: true });
    assert.equal(v2b.h.sims[0]?.tx?.sellAccounts[6], keyOf(11), 'fee_recipient first');
    assert.ok(GLOBAL_DEFAULTS.feeRecipient !== null);
    const sw = await go(SWAP, (h) => setConfig(h, acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({ protocolFeeRecipients: [null, keyBytes(211), ...ZERO8.slice(2)] }))));
    expectPass(sw.o);
    const acc = sw.h.sims[0]?.tx?.sellAccounts ?? assert.fail();
    assert.equal(acc[9], keyOf(211));
    assert.equal(acc[acc.length - 2], keyOf(89));
    assert.equal(acc[7], sw.h.pw.w.learned?.baseVault, 'the vaults of the pre-read pool');
    assert.equal(acc[8], sw.h.pw.w.learned?.quoteVault);
  });
  it('the simulation is P1 safety, the bytes the builder made', async () => {
    const { h } = await go(SWAP);
    assert.deepEqual({ ...(h.sims[0]?.opts as object) }, { ...P1_SAFETY });
    assert.equal(h.sims[0]?.tx?.seller, h.pw.cands[0]?.owner);
    assert.equal(h.sims[0]?.tx?.amount, PLANNED);
  });
  it('a builder refusal is probe-inconclusive {why: build, refused}, build-failed (R9, P77)', async () => {
    const stranger = synthKey(3, PSALT.stranger);
    const { h, o } = await go(
      { ...CURVE, candidates: 3 },
      (x) => {
        x.chain.set(stranger, x.pw.venueAccount);
      },
      { request: { ...pworld(CURVE).w.request, pool: stranger } },
    );
    expectCheck(o, 'reject', 'probe-inconclusive', { why: 'build', refused: 'input' });
    assert.equal(o.summary.outcome, 'build-failed');
    assert.ok(curveInstructionOk(o), show(o));
    assert.equal(o.summary.instruction, 'sell-v3', 'the decoded curve has no cashback flag (R31)');
    assert.equal(h.sims.length, 0);
  });
});

describe('budgets (s.19.10, P64)', () => {
  const notExecuted = (_h: Harness) => (): Promise<unknown> =>
    Promise.resolve({ ok: true, value: { err: null, executed: false, logs: [], unitsConsumed: 0n, fee: null, balances: null, tokens: { pre: null, post: null }, returnData: null }, contextSlot: slot(S1), latencyMs: 1, judged: true });
  it('at most 2 simulations (P: 3 simulations)', async () => {
    const { h, o } = await go({ ...CURVE, candidates: 5 }, (x) => {
      x.script.simulate = notExecuted(x);
    });
    expectCheck(o, 'reject', 'probe-inconclusive', { why: 'not-executed', attempts: 2, tried: 2 });
    assert.equal(h.sims.length, 2);
    assert.equal(h.pre.length, 2, 'no pre-read after the second simulation');
    assert.equal(o.summary.attempts, 2);
    assert.equal(o.summary.simSlot, slot(S1));
    assert.equal(o.summary.lossBps, null);
  });
  it('at most 3 pre-reads', async () => {
    const { h, o } = await go({ ...CURVE, candidates: 5 }, (x) => {
      for (const c of x.pw.cands) {
        x.seat(c, { wallet: null });
      }
    });
    expectCheck(o, 'reject', 'probe-no-holder', { why: 'unfit', tried: 3, 'wallet-missing': 3 });
    assert.equal(h.pre.length, 3);
  });
  it('unfit, a next outcome, unfit: three pre-reads and one simulation; the last why is kept', async () => {
    const { h, o } = await go({ ...CURVE, candidates: 4 }, (x) => {
      const [a, , c] = x.pw.cands;
      x.seat(a ?? assert.fail(), { wallet: null });
      x.seat(c ?? assert.fail(), { wallet: null });
      x.script.simulate = notExecuted(x);
    });
    expectCheck(o, 'reject', 'probe-inconclusive', { why: 'not-executed', attempts: 1, tried: 3 });
    assert.equal(h.pre.length, 3);
    assert.equal(h.sims.length, 1);
  });
});

// Added by the main session after the planted-bug run (PHASE3_DESIGN s.19.20 item 4): two edges a second candidate
// could hide.
describe('main session: edges a second candidate hid (s.19.4)', () => {
  it('a wallet at exactly the floor is fit: the only candidate passes (P: <=, the old constant)', async () => {
    for (const [spec, floor] of [
      [CURVE, CURVE_FLOOR],
      [SWAP, SWAP_FLOOR],
    ] as const) {
      const { h, o } = await go({ ...spec, candidates: 1 }, (x) => x.seat(x.pw.cands[0] ?? assert.fail(), { wallet: walletAccount(floor) }));
      expectCheck(o, 'pass', null, { tried: 1, attempts: 1 });
      assert.equal(h.sims[0]?.tx?.seller, h.pw.cands[0]?.owner);
    }
  });
  it('the venue stops come before the holder rows: a mayhem curve or pool stops at the first pre-read even when that holder is unfit', async () => {
    for (const [spec, off] of [
      [CURVE, CURVE_OFF.mayhem],
      [SWAP, POOL_OFF.mayhem],
    ] as const) {
      const { o } = await stop(spec, (h) => {
        setVenue(h, withByte(curveData(h), off, 1));
        h.seat(h.pw.cands[0] ?? assert.fail(), { wallet: null });
      });
      expectCheck(o, 'reject', 'probe-inconclusive', { why: 'build', refused: 'mayhem' });
      assert.equal(o.summary.outcome, 'build-failed');
    }
  });
});

// Review R3's fix round, tests first (D14): risk 1 (C102 difference 1), the summary's instruction (R31, R32).
describe('R3 risk 1: on a curve the summary instruction is null until a pre-read decoded the curve (R31, R32)', () => {
  const CURVES: readonly PWorldSpec[] = [CURVE, { venue: 'pump-curve', program: 'spl' }, { ...CURVE, cashback: true }, { venue: 'pump-curve', program: 'spl', cashback: true }];
  const POOLS: readonly PWorldSpec[] = [SWAP, { venue: 'pumpswap', program: 'spl' }, { ...SWAP, cashback: true }];
  const label = (s: PWorldSpec): string => `${String(s.venue)}/${String(s.program)}${s.cashback === true ? '/cashback' : ''}`;
  const flagKind = (s: PWorldSpec): 'sell-v2' | 'sell-v3' => (s.cashback === true ? 'sell-v2' : 'sell-v3');
  const fails = (f: ChainFailure) => (): Promise<unknown> => Promise.resolve(failure(f));
  const fromChain = (h: Harness, keys: readonly Address[]): (Account | null)[] => keys.map((k) => h.chain.get(k) ?? null);
  const noRead = (o: Outcome, h: Harness): void => assert.equal(h.pre.length, 0, `no pre-read: ${show(o)}`);
  type Run = (s: PWorldSpec) => Promise<{ h: Harness; o: Outcome }>;
  type Case = readonly [string, Run, (o: Outcome, h: Harness) => void];
  const planned = (answer: unknown): Run => (s) =>
    go(s, (h) => {
      h.script.planned = () => answer;
    });
  const preRead = (answer: (h: Harness) => (keys: readonly Address[], n: number) => unknown): Run => (s) =>
    go(s, (h) => {
      h.script.accounts = answer(h);
    });
  const holdersOf = (make: (pw: PW) => readonly ((rank: number) => Holder)[]): Run => (x) => {
    const pw = pworld(x);
    return go(x, () => undefined, {}, { holders: withTop(pw, make(pw)) });
  };
  const noReadAnd = (result: 'reject', code: Outcome['check']['code'], numbers: Readonly<Record<string, number | string>>) => (o: Outcome, h: Harness): void => {
    expectCheck(o, result, code, numbers);
    noRead(o, h);
  };

  /** Every ending before any pre-read's venue account was decoded, the same on both venues. */
  const early: readonly Case[] = [
    ['plannedTokens not a quote', planned(null), noReadAnd('reject', 'probe-inconclusive', { why: 'planned' })],
    ['plannedTokens 0', planned(Object.freeze({ out: 0n, venueFee: 0n })), noReadAnd('reject', 'probe-inconclusive', { why: 'planned' })],
    ['an empty cheap filter', (x) => go(x, () => undefined, {}, { holders: pworld(x).top }), noReadAnd('reject', 'probe-no-holder', { why: 'none', examined: 0 })],
    [
      'examination failures only: owners off the curve',
      holdersOf((pw) => keysOnCurve(3, PSALT.off, false).map((b) => (r: number) => holderOf(base(pw), b, HOLD, r))),
      noReadAnd('reject', 'probe-no-holder', { examined: 3 }),
    ],
    [
      'examination failures only: accounts that are not the ATA',
      holdersOf((pw) => keysOnCurve(2, PSALT.extra).map((b, i) => (r: number) => holderOf(base(pw), b, HOLD, r, synthKey(30 + i, PSALT.stranger)))),
      noReadAnd('reject', 'probe-no-holder', { examined: 2 }),
    ],
    ['a pre-read throw', preRead(() => () => assert.fail('svc-gone')), (o) => expectCheck(o, 'error', 'read-failed', { read: 'pre', why: 'throw' })],
    ['a pre-read rejection', preRead(() => () => Promise.reject(new Error('svc-gone'))), (o) => expectCheck(o, 'error', 'read-failed', { read: 'pre', why: 'throw' })],
    ['a pre-read timeout', preRead(() => fails({ kind: 'timeout' })), (o) => expectCheck(o, 'error', 'read-failed', { read: 'pre', why: 'timeout' })],
    ['a stale pre-read', preRead(() => fails({ kind: 'stale', contextSlot: slot(1n) })), (o) => expectCheck(o, 'error', 'stale-read', { read: 'pre', why: 'stale' })],
    ['an unjudged pre-read', preRead((h) => (keys) => Promise.resolve(okAccounts(fromChain(h, keys), 2_000n, false))), (o) => expectCheck(o, 'error', 'stale-read', { why: 'unjudged' })],
    ['a pre-read with no context slot', preRead((h) => (keys) => Promise.resolve(okAccounts(fromChain(h, keys), null))), (o) => expectCheck(o, 'error', 'read-failed', { why: 'no-context' })],
    ['a pre-read one entry short', preRead((h) => (keys) => Promise.resolve(okAccounts(fromChain(h, keys.slice(1))))), (o) => expectCheck(o, 'error', 'read-failed', { why: 'length' })],
  ];
  /** The venue account read but not decoded: missing, not an account, another owner, a 'newer' layout (venue-read). */
  const undecoded = (s: PWorldSpec): readonly Case[] => {
    const newer = s.venue === 'pump-curve' ? 207 : 302;
    const venueRead = (o: Outcome, h: Harness): void => {
      inconclusive(o, 'venue-read');
      assert.equal(h.pre.length, 1);
      assert.equal(h.sims.length, 0);
    };
    return [
      ['the venue account missing', (x) => go(x, (h) => h.chain.set(h.pw.pool, null)), venueRead],
      ['the venue entry not an account', preRead((h) => (keys) => Promise.resolve(okAccounts([{ owner: 5 } as unknown as Account, ...fromChain(h, keys.slice(1))]))), venueRead],
      ['the venue account of another owner', (x) => go(x, (h) => setVenue(h, curveData(h), PROGRAMS.system)), venueRead],
      [
        `a newer layout (${String(newer)} B)`,
        (x) =>
          go(x, (h) => {
            const d = new Uint8Array(newer);
            d.set(curveData(h));
            d[newer - 1] = 1;
            setVenue(h, d);
          }),
        venueRead,
      ],
    ];
  };
  const summaryOf = (o: Outcome): Record<string, unknown> => ({ ...o.summary });

  for (const s of CURVES) {
    for (const [name, run, check] of [...early, ...undecoded(s)]) {
      it(`${label(s)}: ${name}: instruction null, the cashback flag unknown (R31; P: 'sell-v3' before any decode)`, async () => {
        const { h, o } = await run(s);
        check(o, h);
        assert.equal(o.summary.method, 'holder-sim', show(o));
        assert.equal(o.summary.instruction, null, show(o));
        assert.equal(o.summary.attempts, 0);
        assert.equal(h.sims.length, 0);
      });
    }
  }
  for (const s of POOLS) {
    for (const [name, run, check] of [...early, ...undecoded(s)]) {
      it(`${label(s)}: ${name}: instruction 'swap-sell' from the start (R31; P: null on PumpSwap)`, async () => {
        const { h, o } = await run(s);
        check(o, h);
        assert.equal(o.summary.method, 'holder-sim', show(o));
        assert.equal(o.summary.instruction, 'swap-sell', show(o));
        assert.equal(h.sims.length, 0);
      });
    }
  }
  it("a bad random source is internal on both venues: NOT_BUILT's summary, instruction null (R31, R8)", async () => {
    for (const s of [...CURVES, ...POOLS]) {
      for (const u of [Number.NaN, 1, -0.5]) {
        const { h, o } = await go({ ...s, candidates: 3 }, (x) => {
          x.script.random = () => u;
        });
        expectInternal(o, 'random');
        expectNoneSummary(o);
        noRead(o, h);
      }
    }
  });

  /** Every ending after a pre-read decoded the curve (or the pool). */
  const decoded = (s: PWorldSpec): readonly Case[] => {
    const isCurve = s.venue === 'pump-curve';
    const stops: Case[] = [
      ['mayhem', (x) => go(x, (h) => setVenue(h, withByte(curveData(h), isCurve ? CURVE_OFF.mayhem : POOL_OFF.mayhem, 1))), (o) => expectCheck(o, 'reject', 'probe-inconclusive', { why: 'build', refused: 'mayhem' })],
      ['creator-moved', (x) => go(x, (h) => setVenue(h, withBytes(curveData(h), isCurve ? CURVE_OFF.creator : POOL_OFF.coinCreator, other32(1)))), (o) => inconclusive(o, 'creator-moved')],
      ['config: the Global or GlobalConfig missing', (x) => go(x, (h) => setConfig(h, null)), (o) => inconclusive(o, 'config')],
      [
        'recipients: no buyback recipient',
        (x) => go(x, (h) => setConfig(h, isCurve ? acct(PROGRAMS.pump, buildPumpGlobal({ buybackFeeRecipients: ZERO8 })) : acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({ buybackFeeRecipients: ZERO8 })))),
        (o) => inconclusive(o, 'recipients'),
      ],
      [
        'a holder unfit row (wallet-missing), the only candidate',
        (x) => go({ ...x, candidates: 1 }, (h) => h.seat(h.pw.cands[0] ?? assert.fail(), { wallet: null })),
        (o) => expectCheck(o, 'reject', 'probe-no-holder', { why: 'unfit', tried: 1, 'wallet-missing': 1 }),
      ],
      [
        'a holder unfit row (balance), the only candidate',
        (x) => go({ ...x, candidates: 1 }, (h) => h.seat(h.pw.cands[0] ?? assert.fail(), {}, PLANNED - 1n)),
        (o) => expectCheck(o, 'reject', 'probe-no-holder', { why: 'unfit', tried: 1, balance: 1 }),
      ],
      [
        'the rent unknown',
        (x) =>
          go(x, (h) => {
            h.script.rent = () => null;
          }),
        (o) => expectCheck(o, 'error', 'read-failed', { why: 'rent' }),
      ],
      [
        'an earlier pre-read decoded, a later one fails (R32)',
        (x) =>
          go({ ...x, candidates: 2 }, (h) => {
            h.seat(h.pw.cands[0] ?? assert.fail(), { wallet: null });
            h.script.accounts = (keys, n) => (n === 0 ? Promise.resolve(okAccounts(fromChain(h, keys))) : Promise.resolve(failure({ kind: 'timeout' })));
          }),
        (o, h) => {
          expectCheck(o, 'error', 'read-failed', { read: 'pre', why: 'timeout' });
          assert.equal(h.pre.length, 2);
        },
      ],
    ];
    if (isCurve) {
      stops.unshift(['curve-complete', (x) => go(x, (h) => setVenue(h, withByte(curveData(h), CURVE_OFF.complete, 1))), (o) => expectCheck(o, 'reject', 'curve-complete', { attempts: 0, tried: 1 })]);
      const stranger = synthKey(3, PSALT.stranger);
      stops.push([
        'a build refusal (input)',
        (x) =>
          go(
            x,
            (h) => {
              h.chain.set(stranger, h.pw.venueAccount);
            },
            { request: { ...pworld(x).w.request, pool: stranger } },
          ),
        (o) => {
          expectCheck(o, 'reject', 'probe-inconclusive', { why: 'build', refused: 'input' });
          assert.equal(o.summary.outcome, 'build-failed');
        },
      ]);
    } else {
      stops.push(['venue-disabled flags', (x) => go(x, (h) => setConfig(h, acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({ disableFlags: 1 })))), (o) => expectCheck(o, 'reject', 'probe-venue-disabled', { why: 'flags' })]);
    }
    return stops;
  };

  for (const s of [...CURVES, ...POOLS]) {
    const want = s.venue === 'pump-curve' ? flagKind(s) : 'swap-sell';
    for (const [name, run, check] of decoded(s)) {
      it(`${label(s)}: ${name}: after the decode, instruction '${want}' (R31, R32; P: null kept after the decode)`, async () => {
        const { h, o } = await run(s);
        check(o, h);
        assert.equal(o.summary.instruction, want, show(o));
        assert.equal(h.sims.length, 0, 'nothing built');
        assert.ok(h.pre.length >= 1);
      });
    }
    it(`${label(s)}: a pass names the built kind '${want}' (R31)`, async () => {
      const { h, o } = await go(s);
      expectPass(o);
      assert.equal(h.sims[0]?.tx?.kind, want);
      assert.deepEqual(summaryOf(o), { method: 'holder-sim', instruction: want, outcome: 'pass', attempts: 1, lossBps: 12, simSlot: slot(S1) });
      assert.equal(o.check.numbers['instruction'], want);
    });
  }

  it('a cashback flag only in the vet read or in bytes that do not decode never names sell_v2 (R31; P: the kind from the vet read)', async () => {
    // the vet's read is of a cashback curve, the pre-read's curve is not owned by pump.fun: null, not sell_v2
    const a = await go({ ...CURVE, cashback: true }, (h) => setVenue(h, withByte(curveData(h), CURVE_OFF.cashback, 1), PROGRAMS.system));
    inconclusive(a.o, 'venue-read');
    assert.equal(a.o.summary.instruction, null, show(a.o));
    // the vet's read has no flag, the pre-read decodes a cashback curve that is complete: sell_v2 (the pre-read's flag)
    const b = await go(CURVE, (h) => setVenue(h, withByte(withByte(curveData(h), CURVE_OFF.cashback, 1), CURVE_OFF.complete, 1)));
    expectCheck(b.o, 'reject', 'curve-complete');
    assert.equal(b.o.summary.instruction, 'sell-v2', show(b.o));
    // and the other way round: the vet's read has the flag, the pre-read's curve has none: sell_v3
    const c = await go({ ...CURVE, cashback: true }, (h) => setVenue(h, withByte(withByte(curveData(h), CURVE_OFF.cashback, 0), CURVE_OFF.complete, 1)));
    expectCheck(c.o, 'reject', 'curve-complete');
    assert.equal(c.o.summary.instruction, 'sell-v3', show(c.o));
  });
});
