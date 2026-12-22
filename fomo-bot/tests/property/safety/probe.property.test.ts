// Property tests of safety/probe.ts (step 3f-3, PHASE3_DESIGN s.19.2, s.19.8, s.19.9, s.19.12 and s.19.17), written
// before the code (D14) over tests/unit/safety/probe-fixtures.ts's injected fakes (no network, no key):
// - C87 over every fixture and fault: the check, the summary and every argument the notes, rent and random deps receive
//   pass assertNoAddress, hold no holder, account, recipient or creator address and none of the event payload's bytes
//   (base64, hex, a number list), and no thrown message is kept (P: the holder or a recipient in the numbers, a throw's
//   message kept);
// - every answer is well formed: a 'sell-probe' CheckResult within s.18.16's bound, a summary of s.19.2 step 7's six
//   fields, and the outcome and the code agree as s.19.9's table says;
// - never a throw on hostile deps: the promise always resolves, whatever the client, rent, pricer, random source, clock,
//   notes, holder list or context answer (values of the wrong type, throwing getters, proxies, rejections);
// - S9's loss rule and S1's slot window over their whole ranges.
// Readings R1 to R27 are in the headers of the three unit files (probe.test.ts, probe-sim.test.ts, probe-selftest.test.ts).
// Review R3's fix round (tests first, D14), risk 1 over every fixture and fault: the summary's instruction is
// 'swap-sell' on PumpSwap; on a curve the last built kind, else the decoded curve's cashback kind, and null while no
// pre-read's curve was decoded (probe.test.ts's R31 and R32); an `internal` keeps it null.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { ChainFailure } from '../../../src/chain/rpc.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { slot } from '../../../src/core/solana.ts';
import { CHECK_RESULT_RULES } from '../../../src/safety/policy.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { acct, synthBytes } from '../../unit/ingest/pool-fixtures.ts';
import {
  BP,
  NONE_SUMMARY,
  PLANNED,
  PROCEEDS,
  PSALT,
  QUOTE,
  S0,
  failWith,
  failure,
  harness,
  leaksIn,
  okAccounts,
  outputsOf,
  passWith,
  pworld,
  show,
  walletAccount,
  wsolAccount,
  type FailProgram,
  type Harness,
  type Outcome,
  type PWorldSpec,
} from '../../unit/safety/probe-fixtures.ts';
import { CURVE_OFF, POOL_OFF, buildPumpGlobal, buildSwapGlobalConfig, withByte, withBytes } from '../../unit/venues/layouts.ts';

// A probe run here costs a few milliseconds (a handful of PDA derivations, one decoded transaction); 200 to 400 cases.
fc.configureGlobal({ numRuns: 300 });

const SPECS: readonly PWorldSpec[] = [
  { venue: 'pump-curve', program: 'token-2022' },
  { venue: 'pump-curve', program: 'spl' },
  { venue: 'pump-curve', program: 'token-2022', cashback: true },
  { venue: 'pumpswap', program: 'token-2022' },
  { venue: 'pumpswap', program: 'spl' },
  { venue: 'pumpswap', program: 'token-2022', cashback: true },
];
const MARK = 'leak-marker-c87';
const secretMessage = (h: Harness): string => `${MARK} ${h.pw.cands[0]?.owner ?? ''} ${h.pw.creator} ${h.pw.recipients[0] ?? ''}`;
const thrower = (h: Harness) => (): never => {
  throw new Error(secretMessage(h));
};
const KINDS: readonly ChainFailure[] = [
  { kind: 'timeout' },
  { kind: 'transport' },
  { kind: 'stale', contextSlot: slot(1n) },
  { kind: 'denied', reason: 'shed', retryAtMs: 0 },
  { kind: 'bad-response', code: 'lines' },
  { kind: 'bad-response', code: 'json' },
  { kind: 'rpc', code: -32000 },
];
const F7_CODES: readonly (readonly [FailProgram, number])[] = [
  ['token-2022', 17],
  ['token-2022', 1],
  ['token-2022', 42],
  ['token-2022', 3],
  ['spl-token', 17],
  ['spl-token', 37],
  ['pump', 6005],
  ['pump', 6023],
  ['pump', 6003],
  ['pump', 6094],
  ['pump', 2006],
  ['pump', 6000],
  ['pumpswap', 6021],
  ['pumpswap', 6004],
  ['pumpswap', 6063],
  ['pumpswap', 6079],
  ['pump-fees', 1],
  ['system', 1],
  ['other', 1],
];
const other32 = (i: number): Uint8Array => synthBytes(i, PSALT.stranger);
const setVenue = (h: Harness, data: Uint8Array, owner = h.pw.venueAccount.owner): void => {
  h.chain.set(h.pw.pool, acct(owner, data, h.pw.venueAccount.lamports));
};
const first = (h: Harness) => h.pw.cands[0] ?? assert.fail('a candidate');

/** Every fault of s.19.17's 3f-3 row, each applied to a fresh harness; `k` is a free parameter. */
const FAULTS: readonly (readonly [string, (h: Harness, k: number) => void])[] = [
  ['none', () => undefined],
  ['pre throw', (h) => (h.script.accounts = thrower(h))],
  ['pre reject', (h) => (h.script.accounts = () => Promise.reject(new Error(secretMessage(h))))],
  ['pre failure', (h, k) => (h.script.accounts = () => Promise.resolve(failure(KINDS[k % KINDS.length] ?? { kind: 'timeout' })))],
  ['pre unjudged', (h) => (h.script.accounts = (keys) => Promise.resolve(okAccounts(keys.map((x) => h.chain.get(x) ?? null), S0, false)))],
  ['pre short', (h) => (h.script.accounts = (keys) => Promise.resolve(okAccounts(keys.slice(1).map((x) => h.chain.get(x) ?? null))))],
  ['complete', (h) => (h.pw.venue === 'pump-curve' ? setVenue(h, withByte(h.pw.venueAccount.data, CURVE_OFF.complete, 1)) : undefined)],
  ['mayhem', (h) => setVenue(h, withByte(h.pw.venueAccount.data, h.pw.venue === 'pump-curve' ? CURVE_OFF.mayhem : POOL_OFF.mayhem, 1))],
  ['creator moved', (h) => setVenue(h, withBytes(h.pw.venueAccount.data, h.pw.venue === 'pump-curve' ? CURVE_OFF.creator : POOL_OFF.coinCreator, other32(1)))],
  ['config null', (h) => h.chain.set(h.pw.configKey, null)],
  ['flags', (h) => (h.pw.venue === 'pumpswap' ? h.chain.set(h.pw.configKey, acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({ disableFlags: 1 }))) : undefined)],
  ['recipients', (h) => h.chain.set(h.pw.configKey, h.pw.venue === 'pump-curve' ? acct(PROGRAMS.pump, buildPumpGlobal({ buybackFeeRecipients: Array.from({ length: 8 }, () => null) })) : acct(PROGRAMS.pumpswap, buildSwapGlobalConfig({ buybackFeeRecipients: Array.from({ length: 8 }, () => null) })))],
  ['wallet null', (h) => h.seat(first(h), { wallet: null })],
  ['wallet floor', (h, k) => h.seat(first(h), { wallet: walletAccount(BigInt(k)) })],
  ['token null', (h) => h.seat(first(h), { token: null })],
  ['balance', (h) => h.seat(first(h), {}, PLANNED - 1n)],
  ['acc null', (h) => h.seat(first(h), { acc: null })],
  ['wsol exists', (h) => h.seat(first(h), { wsol: wsolAccount(first(h).ownerBytes) })],
  ['rent null', (h) => (h.script.rent = () => null)],
  ['rent throws', (h) => (h.script.rent = thrower(h))],
  ['planned bad', (h, k) => (h.script.planned = () => (k % 2 === 0 ? 'bad-reserves' : { out: 0n, venueFee: 0n }))],
  ['planned throws', (h) => (h.script.planned = thrower(h))],
  ['random throws', (h) => (h.script.random = thrower(h))],
  ['random bad', (h, k) => (h.script.random = () => [Number.NaN, 1, -1, 2][k % 4])],
  ['sim throw', (h) => (h.script.simulate = thrower(h))],
  ['sim reject', (h) => (h.script.simulate = () => Promise.reject(new Error(secretMessage(h))))],
  ['sim failure', (h, k) => (h.script.simulate = () => Promise.resolve(failure(KINDS[k % KINDS.length] ?? { kind: 'timeout' })))],
  ['sim unjudged', (h) => (h.script.simulate = passWith(h, { edit: (s) => (s.judged = false) }))],
  ['sim not executed', (h) => (h.script.simulate = passWith(h, { edit: (s) => (s.executed = false) }))],
  ['sim raw logs', (h) => (h.script.simulate = passWith(h, { edit: (s) => (s.rawLogs = true) }))],
  ['sim broken logs', (h) => (h.script.simulate = passWith(h, { edit: (s) => (s.logs = s.logs.slice(0, 2)) }))],
  [
    'sim F7',
    (h, k) => {
      const [p, c] = F7_CODES[k % F7_CODES.length] ?? ['pump', 6000];
      h.script.simulate = failWith(h, p, c);
    },
  ],
  ['sim hook', (h) => (h.script.simulate = failWith(h, 'other', 1, { hook: true }))],
  ['sim attribution', (h) => (h.script.simulate = failWith(h, h.pw.venue === 'pump-curve' ? 'pump' : 'pumpswap', 6005, { errCustom: 6006 }))],
  ['sim slot gap', (h, k) => (h.script.simulate = passWith(h, { edit: (s) => (s.s1 = S0 + BigInt((k % 60) - 10)) }))],
  ['sim decrease', (h, k) => (h.script.simulate = passWith(h, { decrease: PLANNED + BigInt((k % 5) - 2) }))],
  ['sim shape', (h) => (h.script.simulate = passWith(h, { edit: (s) => (s.balances = null) }))],
  ['sim zero-out', (h) => (h.script.simulate = passWith(h, { proceeds: 0n, netOut: 0n }))],
  ['event doubled', (h) => (h.script.simulate = passWith(h, { payloads: (e) => [e, e] }))],
  ['event user', (h) => (h.script.simulate = passWith(h, h.pw.venue === 'pump-curve' ? { trade: { user: other32(2) } } : { sell: { user: other32(2) } }))],
  ['event net', (h, k) => (h.script.simulate = passWith(h, { netOut: PROCEEDS + BigInt((k % 3) + 1) }))],
  ['quote bad', (h) => (h.script.quote = () => 'bad-reserves')],
  ['quote throws', (h) => (h.script.quote = thrower(h))],
  ['loss', (h, k) => (h.script.simulate = passWith(h, { proceeds: QUOTE - BigInt((k % 700) - 350) * BP }))],
  [
    'notes throw',
    (h) => {
      h.script.builderSuspect = thrower(h);
      h.script.sellDisabled = thrower(h);
    },
  ],
  ['mono throws', (h) => (h.script.mono = thrower(h))],
];

const OUTCOME_OF: Readonly<Record<string, string>> = {
  'probe-honeypot': 'honeypot',
  'probe-mismatch': 'mismatch',
  'probe-loss-high': 'loss-high',
  'curve-complete': 'curve-complete',
  'probe-venue-disabled': 'venue-disabled',
  'probe-log-flood': 'log-flood',
  'probe-no-holder': 'no-holder',
};
const OUTCOMES = new Set(['pass', 'honeypot', 'mismatch', 'loss-high', 'inconclusive', 'no-holder', 'log-flood', 'venue-disabled', 'curve-complete', 'build-failed', 'read-failed']);

/** s.18.16's CheckResult bound, s.19.2 step 7's summary and s.19.9's outcome and code. */
function wellFormed(o: Outcome): void {
  assert.equal(typeof o, 'object');
  const { check, summary } = o;
  assert.equal(check.name, 'sell-probe', show(o));
  assert.ok(['pass', 'reject', 'error'].includes(check.result), show(o));
  const entries = Object.entries(check.numbers);
  assert.ok(entries.length <= CHECK_RESULT_RULES.maxNumbers, show(o));
  for (const [k, v] of entries) {
    assert.ok(k.length <= CHECK_RESULT_RULES.maxTextChars, k);
    assert.ok((typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= CHECK_RESULT_RULES.maxTextChars), `${k}: ${String(v)}`);
  }
  assert.deepEqual(Object.keys(summary).sort(), ['attempts', 'instruction', 'lossBps', 'method', 'outcome', 'simSlot']);
  assert.ok(OUTCOMES.has(summary.outcome), show(o));
  assert.ok([0, 1, 2].includes(summary.attempts), show(o));
  assert.ok(summary.lossBps === null || Number.isSafeInteger(summary.lossBps), show(o));
  assert.ok(summary.simSlot === null || typeof summary.simSlot === 'bigint', show(o));
  assert.ok(summary.instruction === null || ['sell-v3', 'sell-v2', 'swap-sell'].includes(summary.instruction), show(o));
  if (check.code === 'internal') {
    assert.equal(check.result, 'error');
    if (['context', 'random', 'probe-throw'].includes(String(check.numbers['why']))) {
      assert.deepEqual({ ...summary }, { ...NONE_SUMMARY }, show(o));
    }
    return;
  }
  assert.equal(summary.method, 'holder-sim', show(o));
  if (check.result === 'pass') {
    assert.equal(check.code, null);
    assert.equal(summary.outcome, 'pass');
  } else if (check.result === 'error') {
    assert.ok(check.code === 'read-failed' || check.code === 'stale-read', show(o));
    assert.equal(summary.outcome, 'read-failed');
  } else if (check.code === 'probe-inconclusive') {
    assert.equal(summary.outcome, check.numbers['why'] === 'build' ? 'build-failed' : 'inconclusive', show(o));
  } else {
    assert.equal(summary.outcome, OUTCOME_OF[String(check.code)], show(o));
  }
  if (summary.lossBps !== null) {
    assert.ok(summary.outcome === 'pass' || summary.outcome === 'loss-high', show(o));
  }
  if (summary.outcome === 'pass') {
    assert.equal(summary.lossBps, check.numbers['lossBps']);
  }
}

/** C87 on everything the probe handed out. */
function noLeak(h: Harness, o: Outcome): void {
  assertNoAddress(o.check, [], 'probe-property-check');
  assertNoAddress(o.summary, [], 'probe-property-summary');
  assertNoAddress(
    h.notes.map((n) => n.args),
    [],
    'probe-property-notes',
  );
  assertNoAddress(h.rents, [], 'probe-property-rent');
  assertNoAddress(h.randoms, [], 'probe-property-random');
  assert.deepEqual(leaksIn(h, outputsOf(h, o)), [], show(o));
  assert.ok(!show(outputsOf(h, o)).includes(MARK), 'no thrown message kept');
}

describe('C87 over every fixture and fault (s.19.12)', () => {
  it('no address, payload or message leaves the probe; every answer is well formed', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          world: fc.nat({ max: SPECS.length - 1 }),
          candidates: fc.integer({ min: 1, max: 3 }),
          fault: fc.nat({ max: FAULTS.length - 1 }),
          k: fc.nat({ max: 100_000 }),
          u: fc.array(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), { minLength: 1, maxLength: 6 }),
          maxLossBps: fc.integer({ min: 0, max: 500 }),
        }),
        async (x) => {
          const h = harness(pworld({ ...SPECS[x.world], candidates: x.candidates }));
          let i = 0;
          h.script.random = () => x.u[i++ % x.u.length];
          const fault = FAULTS[x.fault] ?? assert.fail();
          fault[1](h, x.k);
          const o = await h.run({ maxLossBps: x.maxLossBps });
          assert.deepEqual(h.errors, []);
          wellFormed(o);
          noLeak(h, o);
        },
      ),
      { numRuns: 300 },
    );
  });
});

/** The faults of FAULTS that break every pre-read's answer, so no pre-read's venue account is ever decoded. */
const PRE_BROKEN: ReadonlySet<string> = new Set(['pre throw', 'pre reject', 'pre failure', 'pre unjudged', 'pre short']);

describe('the summary instruction over every fixture and fault (review R3 risk 1; R31, R32)', () => {
  it("PumpSwap: 'swap-sell'; a curve: the last built kind, else the decoded cashback kind, null while nothing decoded", async () => {
    assert.deepEqual(
      [...PRE_BROKEN].filter((name) => !FAULTS.some(([n]) => n === name)),
      [],
      'every name is a fault of FAULTS',
    );
    await fc.assert(
      fc.asyncProperty(
        fc.record({ world: fc.nat({ max: SPECS.length - 1 }), candidates: fc.integer({ min: 1, max: 3 }), fault: fc.nat({ max: FAULTS.length - 1 }), k: fc.nat({ max: 100_000 }) }),
        async (x) => {
          const spec = SPECS[x.world] ?? assert.fail('a world');
          const h = harness(pworld({ ...spec, candidates: x.candidates }));
          const [name, apply] = FAULTS[x.fault] ?? assert.fail('a fault');
          apply(h, x.k);
          const o = await h.run();
          assert.deepEqual(h.errors, []);
          if (o.check.code === 'internal') {
            assert.equal(o.summary.instruction, null, `${name}: ${show(o)}`);
            return;
          }
          const last = h.sims[h.sims.length - 1];
          const decodedKind = spec.cashback === true ? 'sell-v2' : 'sell-v3';
          const want = spec.venue === 'pumpswap' ? 'swap-sell' : last !== undefined ? last.tx?.kind : h.pre.length === 0 || PRE_BROKEN.has(name) ? null : decodedKind;
          assert.equal(o.summary.instruction, want, `${name}: ${show(o)}`);
        },
      ),
      { numRuns: 300 },
    );
  });
});

const weird = (): readonly (() => unknown)[] => [
  () => null,
  () => undefined,
  () => 0,
  () => Number.NaN,
  () => -1,
  () => 'x',
  () => 1n,
  () => ({}),
  () => [],
  () => () => 1,
  () => Promise.resolve(null),
  () => Promise.reject(new Error(MARK)),
  () => ({ ok: true }),
  () => ({ ok: true, value: null, contextSlot: null, judged: true }),
  () => ({ ok: true, value: [1, 'x', { owner: 5, data: 'x' }, null, null, null, null], contextSlot: slot(2_000n), judged: true }),
  () => ({ ok: true, value: { err: 'x', executed: 'yes', logs: 5 }, contextSlot: slot(2_007n), judged: true }),
  () => ({ ok: true, value: { err: null, executed: true, logs: [1, 2], unitsConsumed: 1n, fee: 'x', balances: { pre: 1 }, tokens: null, returnData: null }, contextSlot: slot(2_007n), judged: true }),
  () => ({ ok: false }),
  () => ({ ok: false, failure: null }),
  () => ({ ok: false, failure: { kind: 42 } }),
  () => ({ ok: false, failure: { kind: MARK } }),
  () =>
    new Proxy(
      {},
      {
        get() {
          throw new Error(MARK);
        },
      },
    ),
  () =>
    Object.defineProperty({}, 'ok', {
      get() {
        throw new Error(MARK);
      },
    }),
  () => ({ out: 'x', venueFee: 0n }),
  () => ({ out: -5n, venueFee: 0n }),
  () => ({ out: PLANNED, venueFee: 'x' }),
];
const HOSTILE = weird();
/** For the client: every value, rejections included (the probe awaits them). */
const pick = (k: number | null): (() => unknown) | undefined => (k === null ? undefined : HOSTILE[k % HOSTILE.length]);
/** For the synchronous deps and values (rent, pricer, random, clock, holders, context): no rejected promise, which no
 *  synchronous caller could handle (an unhandled rejection would be the fixture's, not the probe's). */
const SYNC = HOSTILE.filter((_f, i) => i !== 11);
const pickSync = (k: number | null): (() => unknown) | undefined => (k === null ? undefined : SYNC[k % SYNC.length]);

type Hostile = 'accounts' | 'simulate' | 'planned' | 'quote' | 'rent' | 'random' | 'mono' | 'holder';
const CONTEXT = ['request', 'read', 'holders', 'creator', 'tokenProgram', 'maxLossBps'] as const;
interface HostileCase extends Readonly<Record<Hostile, number | null>> {
  readonly world: number;
  readonly notes: boolean;
  readonly ctx: (typeof CONTEXT)[number] | null;
  readonly ctxValue: number;
}
const TAME: HostileCase = Object.freeze({ world: 0, accounts: null, simulate: null, planned: null, quote: null, rent: null, random: null, mono: null, holder: null, notes: false, ctx: null, ctxValue: 0 });

/** One probe with these hostile answers: it resolves, well formed, and keeps no address and no text of theirs. */
async function hostileRun(x: HostileCase): Promise<void> {
  const h = harness(pworld(SPECS[x.world] ?? assert.fail()));
  const a = pick(x.accounts);
  if (a !== undefined) {
    h.script.accounts = a;
  }
  const s = pick(x.simulate);
  if (s !== undefined) {
    h.script.simulate = s;
  }
  const p = pickSync(x.planned);
  if (p !== undefined) {
    h.script.planned = p;
  }
  const q = pickSync(x.quote);
  if (q !== undefined) {
    h.script.quote = q;
  }
  const r = pickSync(x.rent);
  if (r !== undefined) {
    h.script.rent = r;
  }
  const u = pickSync(x.random);
  if (u !== undefined) {
    h.script.random = u;
  }
  const m = pickSync(x.mono);
  if (m !== undefined) {
    h.script.mono = m;
  }
  if (x.notes) {
    h.script.builderSuspect = thrower(h);
    h.script.sellDisabled = thrower(h);
  }
  const hv = pickSync(x.holder);
  if (hv !== undefined) {
    h.holders = [hv(), ...h.holders, hv()] as never;
  }
  const over = x.ctx === null ? {} : { [x.ctx]: pickSync(x.ctxValue)?.() };
  let o: Outcome;
  try {
    o = await h.run(over);
  } catch (e) {
    assert.fail(`run rejected: ${String(e)}`);
  }
  wellFormed(o);
  assertNoAddress(o.check, [], 'probe-hostile-check');
  assertNoAddress(o.summary, [], 'probe-hostile-summary');
  assert.ok(!show(o).includes(MARK));
  assert.equal(h.probe.selfTest('pump-curve') === 'green' || h.probe.selfTest('pump-curve') === 'not-green', true);
}

describe('never a throw on hostile deps (s.19.2)', () => {
  // the random cases below mix up to nine hostile answers, and the first one ends most probes before the others are reached
  it('each hostile answer alone, at each dep, on each venue', async () => {
    const worlds = (['pump-curve', 'pumpswap'] as const).map((v) => SPECS.findIndex((s) => s.venue === v));
    assert.ok(worlds.every((w) => w >= 0));
    for (const world of worlds) {
      for (let k = 0; k < HOSTILE.length; k += 1) {
        await hostileRun({ ...TAME, world, accounts: k });
        await hostileRun({ ...TAME, world, simulate: k });
      }
      for (let k = 0; k < SYNC.length; k += 1) {
        for (const dep of ['planned', 'quote', 'rent', 'random', 'mono', 'holder'] as const) {
          await hostileRun({ ...TAME, world, [dep]: k });
        }
        for (const ctx of CONTEXT) {
          await hostileRun({ ...TAME, world, ctx, ctxValue: k });
        }
      }
    }
  });

  it('the promise resolves to a well-formed answer, whatever the deps answer', async () => {
    const opt = fc.option(fc.nat({ max: 10_000 }), { nil: null });
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          world: fc.nat({ max: SPECS.length - 1 }),
          accounts: opt,
          simulate: opt,
          planned: opt,
          quote: opt,
          rent: opt,
          random: opt,
          mono: opt,
          notes: fc.boolean(),
          holder: opt,
          ctx: fc.option(fc.constantFrom(...CONTEXT), { nil: null }),
          ctxValue: fc.nat({ max: 10_000 }),
        }),
        hostileRun,
      ),
      { numRuns: 300 },
    );
  });
});

describe('S9 and S1 over their ranges (s.19.8)', () => {
  it('lossBps L against bound m: pass iff -m <= L <= m, loss-high iff L > m, above-quote iff L < -m', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: -600, max: 600 }), fc.integer({ min: 0, max: 500 }), fc.nat({ max: SPECS.length - 1 }), async (L, m, w) => {
        const h = harness(pworld({ ...SPECS[w], candidates: 1 }));
        h.script.simulate = passWith(h, { proceeds: QUOTE - BigInt(L) * BP });
        const o = await h.run({ maxLossBps: m });
        if (L > m) {
          assert.equal(o.check.code, 'probe-loss-high', show(o));
          assert.equal(o.check.numbers['lossBps'], L);
          assert.equal(o.check.numbers['bound'], m);
        } else if (L < -m) {
          assert.equal(o.check.code, 'probe-inconclusive', show(o));
          assert.equal(o.check.numbers['why'], 'above-quote');
        } else {
          assert.equal(o.check.result, 'pass', show(o));
          assert.equal(o.check.numbers['lossBps'], L);
        }
      }),
      { numRuns: 150 },
    );
  });
  it('the slot gap g: a pass iff 0 <= g <= 25', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: -40, max: 80 }), fc.nat({ max: SPECS.length - 1 }), async (g, w) => {
        const h = harness(pworld({ ...SPECS[w], candidates: 1 }));
        h.script.simulate = passWith(h, { edit: (s) => (s.s1 = S0 + BigInt(g)) });
        const o = await h.run();
        if (g >= 0 && g <= 25) {
          assert.equal(o.check.result, 'pass', show(o));
          assert.equal(o.check.numbers['slots'], g);
        } else {
          assert.equal(o.check.numbers['why'], 'slot', show(o));
        }
      }),
      { numRuns: 150 },
    );
  });
});
