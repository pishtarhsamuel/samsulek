// Step 3e-3 (PHASE3_DESIGN s.18.8; C72, C99): a verdict from safety/cache.ts's service through entryVerdictOf into the
// real entry step (app/entry-step.ts) and T1. The service is built here with a stub pass probe and a fixed first-seen
// (never wired in production: data-plane.test.ts pins NEVER_SEEN, and NOT_BUILT until 3f-4 wires createProbe), the
// kept-rent seam at 0 (R1) and the real pricer. A pump create_v2 coin (Token-2022, `18:64 19:n`) on its canonical PumpSwap pool passes the vet, gives a
// SafetyVerdict and reaches T1 with a plan; the same coin with a TransferFeeConfig (type 1, 0 bps, no authorities)
// rejects at 'extensions', gives no SafetyVerdict and no plan. creatorKey goes in as the signal's creator: with the
// tag among T1's blocked creators the entry is refused 'creator-blocked'; without it, sent, and no stored row holds the
// tag afterwards. Written before src/safety/cache.ts, vet.ts and app/data-plane.ts exist (D14). Every key is synthetic.
// 3f repeats the first case with the real probe (C95).
//
// Step 3f-4 (PHASE3_DESIGN s.19.13, C95; s.19.17's 3f-4 row): C72 again, end to end, with the real createProbe of
// safety/probe.ts in place of the stub. Its client is a fake that answers the pre-read from 3f's synthetic accounts
// (tests/unit/safety/probe-fixtures.ts's seats) and the simulation from the transaction the probe sent (its passDraft);
// the probe's candidates come from the vet's own holder reads, never from the test. The create_v2 coin on its PumpSwap
// pool (and on its curve) passes the vet with a probe pass, entryVerdictOf gives a SafetyVerdict and the entry step
// reaches T1 with a plan (P: a stub probe left in); with a TransferFeeConfig it rejects at 'extensions' and the probe
// client is never called. Written from the design text before the 3f-4 change (D14). Every key is synthetic.
//
// Readings (vet-reads.test.ts's R1 to R9 apply); this file adds:
// - R25 the service's wall clock is the entry step's clock (T), so entryVerdictOf's "now" is the verdict's checkedAt.
// - R34 (3f-4, C95) the probe is built as createSafety builds it (s.19.1): the paper pricer ({exactQuote}, P50), the
//   rent source the vet has (one AccountRent answering 0, 165 and 170, as production hands one `w.rent` to both), a
//   random source answering 0 (the first candidate of the vet's list), the vet's monotonic clock and recording notes.
//   Only its client is the test's: a fake holding only `accounts` and `simulate`, separate from the vet's client.
// - R35 (3f-4, C95) the pass is honest against the paper model: the simulated event's pre-trade reserves are the vet's
//   own read (curve: virtual SOL and tokens; pool: base, vault plus virtual quote), so s.19.7's quote on them is
//   paper-model's quote on the vet's read, and the payout is that quote less 12 bps (lossBps 12, within the default
//   bound of 100). No number of the pass comes from the probe's own output.
// - R36 (3f-4, C95) the world's 20 ordinary holders (the default shares: 1.49% each) are on-curve wallets holding their
//   ATAs (synthetic keys, salt C95_SALT), so the vet's holder list has qualified candidates at ranks 11 to 20; the
//   creator keeps the default 0.2% in a non-ATA account. Everything else is vet-fixtures.ts's default world.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buyCapsOf } from '../../../src/app/caps.ts';
import { entryVerdictOf } from '../../../src/app/data-plane.ts';
import { entryStep, type EntrySignal, type EntryStepDeps } from '../../../src/app/entry-step.ts';
import type { CallOpts, ReadClient } from '../../../src/chain/client.ts';
import type { Account, SimResult } from '../../../src/chain/decode.ts';
import type { ChainResult } from '../../../src/chain/rpc.ts';
import { HARD_CAPS } from '../../../src/config/caps.ts';
import { DEFAULT_TUNABLES } from '../../../src/config/tunables.ts';
import type { Address } from '../../../src/core/solana.ts';
import { lamports, microLamportsPerCu, type Lamports } from '../../../src/core/units.ts';
import { NO_OVERLAY, exactQuote } from '../../../src/execution/paper-model.ts';
import { createSafetyService, createVerdictCache } from '../../../src/safety/cache.ts';
import { createProbe } from '../../../src/safety/probe.ts';
import type { ProbeStep, VetDeps, VetVerdict } from '../../../src/safety/vet.ts';
import { pumpGlobalPda, swapGlobalConfigPda } from '../../../src/venues/pda.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { addBan } from '../../../src/storage/repo-flags.ts';
import { dump } from '../storage/helpers.ts';
import { acct } from '../ingest/pool-fixtures.ts';
import { buildPumpGlobal, buildSwapGlobalConfig } from '../venues/layouts.ts';
import type { Holding } from '../safety/holder-fixtures.ts';
import { concat, createV2Tlv, tlvEntry, transferFeeConfig, type MintSpec } from '../safety/mint-fixtures.ts';
import { RENT0, S0, S1, harness, holderAccountsOf, holderOf, keysOnCurve, okAccounts, passWith, preKeys, sentTx, tokenProgramIdOf, type Harness, type PW } from '../safety/probe-fixtures.ts';
import {
  MONO_NOW,
  PASS_SUMMARY,
  RENT_165,
  RENT_170,
  SUPPLY,
  VERSION,
  creatorBytesOf,
  holderAccountOf,
  holdersOfWorld,
  readOf,
  recorder,
  rules,
  show,
  vetDeps,
  world,
  type DepsOpts,
  type Program,
  type Recorder,
  type VetVenue,
  type World,
} from '../safety/vet-fixtures.ts';
import { KEPT_RENT_ZERO_COST } from './entry-cost-fixtures.ts';
import { RENT, WINDOW, txWorld, type TxWorld } from './tx-world.ts';
import { T } from './world.ts';

/** The service over one world, its clock the entry step's (R25); `o` replaces vetDeps' defaults (C95: the probe, the rent). */
async function vetOf(w: World, o: DepsOpts = {}, rec: Recorder = recorder(w)): Promise<VetVerdict> {
  const d = vetDeps(w, { ...o, clocks: { mono: MONO_NOW, wall: T } }, rec);
  const { voidVenues: _v, ...rest } = d.deps;
  void _v;
  const service = createSafetyService(rest as Omit<VetDeps, 'voidVenues'>, { snapshot: () => rules() }, createVerdictCache());
  const v = await service.vet(w.request);
  assert.ok(typeof v === 'object', 'not a bad request');
  return v;
}

function stepDeps(tw: TxWorld, w: World): EntryStepDeps {
  let n = 0;
  return {
    engine: tw.deps,
    pools: { read: () => Promise.resolve(readOf(w)) },
    fees: { p75: () => microLamportsPerCu(100_000n) },
    accountRent: { rentFor: (bytes) => (bytes === 165 ? RENT_165 : bytes === 170 ? RENT_170 : null) },
    cost: KEPT_RENT_ZERO_COST, // 3e-4: the cost rule at the plan's size on this read, with the kept-rent seam at 0 as the vet's (R1)
    observe: () => undefined,
    ids: {
      positionId: () => `ps_${(n += 1).toString(16).padStart(32, '0')}`,
      orderId: () => `or_${(n += 1).toString(16).padStart(32, '0')}`,
    },
  };
}

const signalOf = (w: World, creator: string | null): EntrySignal =>
  Object.freeze({
    strategy: 'momentum',
    mint: w.mint,
    creator,
    sizeHint: 'normal',
    windowStartMs: WINDOW,
    confidenceBps: 7_500,
    inputsAsOf: T - 1_000,
    reasons: Object.freeze(['flow-up']),
    inputs: Object.freeze({ netFlowLamports: 123_456n }),
  });

const RESERVE = buyCapsOf(DEFAULT_TUNABLES, RENT).reserve;

describe('C72: a vet\'s pass through entryVerdictOf, the entry step and T1 (s.18.8)', () => {
  it('a pump create_v2 coin on its PumpSwap pool passes the vet, gives a SafetyVerdict, and the entry step reaches T1 with a plan', async () => {
    const w = world({ venue: 'pumpswap', program: 'token-2022' });
    const v = await vetOf(w);
    assert.equal(v.verdict, 'pass', show(v.checks));
    const sv = entryVerdictOf(v, T, VERSION, RESERVE);
    assert.ok(sv !== null);
    assert.deepEqual([sv.pool.id, sv.pool.venue, sv.tokenAccountBytes, sv.wsolHelper], [w.pool, 'pumpswap', 170, true]);
    const tw = txWorld();
    const out = await entryStep(stepDeps(tw, w), signalOf(w, v.creatorKey), sv);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
    const plan = out.outcome.plan;
    assert.deepEqual([plan.mint, plan.pool, plan.venue], [w.mint, w.pool, 'pumpswap']);
    assert.ok(plan.inAmount >= sv.poolMinTrade, 'at least the vet\'s minimum trade');
    assert.equal(out.request.market.rentRequired, RENT_170, 'the rent of the Token-2022 account size (C39)');
    // C99: the tag reached T1's blocks and nothing stored it
    assert.ok(v.creatorKey !== null);
    assert.ok(!dump(tw.db).includes(v.creatorKey), 'no stored row holds the creator tag');
  });

  it('the same coin with a TransferFeeConfig (type 1, 0 bps, no authorities): rejected at extensions, no SafetyVerdict, no plan (P: type 1 allowed)', async () => {
    const w0 = world({ venue: 'pumpswap', program: 'token-2022' });
    const tlv = concat(tlvEntry(1, transferFeeConfig({ bps: 0, configAuthority: null, withdrawAuthority: null })), createV2Tlv({ pointer: { address: w0.mint }, metadata: { mint: w0.mint } }));
    const w = world({ venue: 'pumpswap', program: 'token-2022', mint: { tlv } });
    const v = await vetOf(w);
    assert.equal(v.verdict, 'reject');
    assert.deepEqual(
      [v.checks.find((c) => c.name === 'extensions')?.code, v.reason],
      ['extension-rejected', 'extension-rejected'],
    );
    assert.equal(entryVerdictOf(v, T, VERSION, RESERVE), null);
    // and no caller can make an entry from it: there is no SafetyVerdict to hand the entry step (C99)
  });

  it('creatorKey as the signal\'s creator: a tag among T1\'s blocked creators is refused creator-blocked (C99; P: the tag stored, the creator text compared)', async () => {
    const w = world({ venue: 'pumpswap', program: 'token-2022', index: 1 });
    const v = await vetOf(w);
    const sv = entryVerdictOf(v, T, VERSION, RESERVE);
    assert.ok(sv !== null && v.creatorKey !== null);
    const tw = txWorld();
    tw.db.transaction((tx) => addBan(tx, { kind: 'creator-ban', key: v.creatorKey as string, until: null, reason: 'safety:creator', at: T - 1 }));
    const out = await entryStep(stepDeps(tw, w), signalOf(w, v.creatorKey), sv);
    assert.ok(out.kind === 'sent' && out.outcome.kind === 'refused', show(out));
    assert.equal(out.outcome.stage, 'blocked');
    assert.ok(out.outcome.reasons.includes('creator-blocked'), show(out.outcome.reasons));
    // another coin's tag in the list does not block this one
    const other = world({ venue: 'pumpswap', program: 'token-2022', index: 2 });
    const ov = await vetOf(other);
    const osv = entryVerdictOf(ov, T, VERSION, RESERVE);
    assert.ok(osv !== null && ov.creatorKey !== v.creatorKey);
    const sent = await entryStep(stepDeps(tw, other), signalOf(other, ov.creatorKey), osv);
    assert.ok(sent.kind === 'sent' && sent.outcome.kind === 'approved', show(sent));
  });
});

// ---------------------------------------------------------------- C95 (3f-4): C72 with the real probe

/** The salt of the C95 holders' keys (free: pool-fixtures 1 to 4, holder 20 to 24, mint 40 to 42, vet 60 to 65, deploy 71, metaplex 90 and 91, probe 150 to 156). */
const C95_SALT = 160;

interface C95World {
  readonly w: World;
  /** The same world as probe-fixtures.ts's harness takes it (its seats: the creator and the 20 holders). */
  readonly pw: PW;
}

/** R36: vet-fixtures.ts's default world, its 20 ordinary holders on-curve wallets holding their ATAs. */
function c95World(venue: VetVenue, program: Program, index: number, mint?: Partial<MintSpec>): C95World {
  const spec = { venue, program, index, ...(mint === undefined ? {} : { mint }) };
  const plain = world(spec);
  const tokenProgramId = tokenProgramIdOf(program);
  const base = { mint: plain.mint, tokenProgramId };
  const venueShare = (SUPPLY * 7n) / 10n;
  const creatorShare = SUPPLY / 500n;
  const each = (SUPPLY - venueShare - creatorShare) / 20n;
  const creatorBytes = creatorBytesOf(index);
  const creatorHolder = holderOf(base, creatorBytes, creatorShare, 0, holderAccountOf(index * 100 + 98));
  const holders = keysOnCurve(20, C95_SALT, true, index * 40).map((b) => holderOf(base, b, each, 0));
  const query: 1 | 2 = program === 'spl' ? 1 : 2;
  const holdings: Holding[] = [
    { owner: plain.pool, amount: venueShare, pubkey: holderAccountOf(index * 100 + 99), query: 1 },
    { owner: creatorHolder.owner, amount: creatorShare, pubkey: creatorHolder.account, query },
    ...holders.map((h): Holding => ({ owner: h.owner, amount: h.amount, pubkey: h.account, query })),
  ];
  const w = world({ ...spec, holdings });
  assert.equal(w.pool, plain.pool, 'the holdings change no venue account');
  assert.equal(w.creator, creatorHolder.owner);
  const pw: PW = Object.freeze({
    venue,
    program,
    cashback: false,
    w,
    read: readOf(w),
    mint: w.mint,
    pool: w.pool,
    creator: creatorHolder.owner,
    creatorBytes,
    tokenProgramId,
    top: Object.freeze([]),
    creatorHolder,
    cands: Object.freeze(holders),
    holders: holderAccountsOf([creatorHolder, ...holders]),
    venueAccount: w.chain.get(w.pool) ?? assert.fail('the venue account'),
    configKey: venue === 'pump-curve' ? pumpGlobalPda() : swapGlobalConfigPda(),
    config: venue === 'pump-curve' ? acct(PROGRAMS.pump, buildPumpGlobal()) : acct(PROGRAMS.pumpswap, buildSwapGlobalConfig()),
    recipients: Object.freeze([]),
  });
  return { w, pw };
}

interface C95Run {
  /** The real createProbe's service, as createSafety builds it (R34). */
  readonly probe: ProbeStep;
  /** The one rent source of the vet and the probe. */
  readonly rentOf: (bytes: number) => Lamports | null;
  /** Every call the probe's client got. */
  readonly pre: { readonly keys: readonly Address[]; readonly opts: unknown }[];
  readonly sims: { readonly opts: unknown; readonly payer: Address }[];
  readonly notes: unknown[][];
  readonly draws: { n: number };
  /** R35: the paper model's numbers on the vet's own read. */
  readonly planned: bigint;
  readonly quote: bigint;
  readonly proceeds: bigint;
  readonly lossBps: number;
}

const ceilDiv = (n: bigint, d: bigint): bigint => (n > 0n ? (n + d - 1n) / d : n / d);
const copyOf = (a: Account | null): Account | null => (a === null ? null : Object.freeze({ ...a, data: a.data.slice() }));

/** R34, R35: the real probe over a C95 world; its client answers from the harness's seats and passDraft. */
function c95Probe(c: C95World): C95Run {
  const read = c.pw.read;
  const buy = exactQuote('buy', HARD_CAPS.positionLamports, read, NO_OVERLAY);
  assert.ok(typeof buy === 'object', 'plannedTokens');
  const h: Harness = harness(c.pw, { planned: buy.out });
  const sell = exactQuote('sell', buy.out, read, NO_OVERLAY);
  assert.ok(typeof sell === 'object', 'the quote');
  const quote = sell.out;
  const proceeds = quote - (quote * 12n) / 10_000n;
  const lossBps = Number(ceilDiv((quote - proceeds) * 10_000n, quote));
  assert.equal(lossBps, 12);
  // the event's pre-trade reserves are the vet's read: the probe's replaced read R is the vet's read (s.19.7)
  const effective = read.effectiveQuote ?? 0n;
  const reserves = read.curve !== null ? { vq: read.curve.virtualQuote, vt: read.curve.virtualToken } : { B: read.tokenReserve, QB: read.quoteReserve, V: effective - read.quoteReserve };
  const pre: C95Run['pre'] = [];
  const sims: C95Run['sims'] = [];
  const notes: unknown[][] = [];
  const draws = { n: 0 };
  const client: Pick<ReadClient, 'accounts' | 'simulate'> = {
    accounts: (keys: readonly Address[], opts: CallOpts): Promise<ChainResult<readonly (Account | null)[]>> => {
      pre.push({ keys: [...keys], opts });
      return Promise.resolve(okAccounts(keys.map((k) => copyOf(h.chain.get(k) ?? null))));
    },
    simulate: (tx: Uint8Array, opts: CallOpts): Promise<ChainResult<SimResult>> => {
      const sent = sentTx(c.pw, tx.slice());
      sims.push({ opts, payer: sent.seller });
      return passWith(h, { proceeds, reserves })(sent);
    },
  };
  const rentOf = (bytes: number): Lamports | null => (bytes === 0 ? lamports(RENT0) : bytes === 165 ? RENT_165 : bytes === 170 ? RENT_170 : null);
  const probe = createProbe({
    client,
    rent: { rentFor: rentOf },
    pricer: { exactQuote },
    random: {
      unitInterval: (): number => {
        draws.n += 1;
        return 0;
      },
    },
    mono: { nowMs: (): number => MONO_NOW },
    notes: {
      builderSuspect: (venue): void => void notes.push(['builderSuspect', venue]),
      sellDisabled: (venue): void => void notes.push(['sellDisabled', venue]),
    },
  });
  return { probe, rentOf, pre, sims, notes, draws, planned: buy.out, quote, proceeds, lossBps };
}

/** The first holder of the vet's own list the cheap filter keeps (rank above 10, not the creator, enough tokens). */
function firstCandidate(c: C95World, planned: bigint): Address {
  const list = holdersOfWorld(c.w);
  assert.ok(list.ok, show(list));
  const first = list.holders.find((x) => x.rank > 10 && x.owner !== c.w.creator && x.amount >= planned);
  assert.ok(first !== undefined, 'a qualified holder in the vet\'s list');
  return first.owner;
}

describe('C95: C72 with the real createProbe (s.19.13, 3f-4)', () => {
  const cases = [
    { venue: 'pumpswap', program: 'token-2022', index: 0, what: 'a pump create_v2 coin on its PumpSwap pool' },
    { venue: 'pump-curve', program: 'token-2022', index: 1, what: 'a pump create_v2 coin on its curve' },
    { venue: 'pumpswap', program: 'spl', index: 2, what: 'a legacy SPL pump coin on its PumpSwap pool' },
    { venue: 'pump-curve', program: 'spl', index: 3, what: 'a legacy SPL pump coin on its curve' },
  ] as const;
  for (const { venue, program, index, what } of cases) {
    it(`${what} passes the vet with the probe's own pass, gives a SafetyVerdict, and the entry step reaches T1 with a plan (P: a stub probe left in)`, async () => {
      const c = c95World(venue, program, index);
      const r = c95Probe(c);
      const rec = recorder(c.w);
      const v = await vetOf(c.w, { probe: r.probe, rent: r.rentOf }, rec);
      assert.equal(v.verdict, 'pass', show(v.checks));
      // the probe's pass, not a stub's: its numbers are the paper model's on the vet's read (R35)
      const kind = venue === 'pumpswap' ? 'swap-sell' : 'sell-v3';
      const check = v.checks.find((x) => x.name === 'sell-probe');
      assert.ok(check !== undefined, show(v.checks));
      assert.deepEqual([check.result, check.code], ['pass', null], show(check));
      const want: Record<string, string | number> = { instruction: kind, attempts: 1, tried: 1, lossBps: r.lossBps, slots: Number(S1 - S0), quote: r.quote.toString(), proceeds: r.proceeds.toString() };
      for (const [k, x] of Object.entries(want)) {
        assert.equal(check.numbers[k], x, `${k}: ${show(check)}`);
      }
      assert.deepEqual({ ...v.probe }, { method: 'holder-sim', instruction: kind, outcome: 'pass', attempts: 1, lossBps: r.lossBps, simSlot: S1 });
      assert.notDeepEqual({ ...v.probe }, { ...PASS_SUMMARY });
      // one pre-read of the first qualified holder of the vet's own list, then one simulation of its sale, P1 'safety'
      const owner = firstCandidate(c, r.planned);
      assert.deepEqual(
        r.pre.map((x) => x.keys),
        [preKeys(c.pw, owner)],
      );
      assert.deepEqual(
        r.sims.map((x) => x.payer),
        [owner],
      );
      for (const x of [...r.pre, ...r.sims]) {
        assert.deepEqual({ ...(x.opts as object) }, { priority: 'P1', feature: 'safety' });
      }
      assert.equal(r.draws.n, 1, 'one draw: the first candidate qualified');
      assert.deepEqual(r.notes, []);
      // the vet's own client read the venue and the holders and nothing of the holder the probe read
      const kinds = [...(venue === 'pumpswap' ? ['pool'] : []), 'batch', 'holders-1', ...(program === 'spl' ? [] : ['holders-2'])];
      assert.deepEqual(
        rec.calls.map((x) => x.kind),
        kinds,
      );
      const holderKeys = new Set<string>(preKeys(c.pw, owner).slice(2));
      assert.ok(!rec.calls.some((x) => (x.keys ?? []).some((k) => holderKeys.has(k))));
      // entryVerdictOf and the entry step, as C72
      const sv = entryVerdictOf(v, T, VERSION, RESERVE);
      assert.ok(sv !== null, show(v));
      const bytes = program === 'spl' ? 165 : 170;
      assert.deepEqual([sv.pool.id, sv.pool.venue, sv.tokenAccountBytes, sv.wsolHelper], [c.w.pool, venue, bytes, true]);
      const tw = txWorld();
      const out = await entryStep(stepDeps(tw, c.w), signalOf(c.w, v.creatorKey), sv);
      assert.ok(out.kind === 'sent' && out.outcome.kind === 'approved', show(out));
      const plan = out.outcome.plan;
      assert.deepEqual([plan.mint, plan.pool, plan.venue], [c.w.mint, c.w.pool, venue]);
      assert.ok(plan.inAmount >= sv.poolMinTrade, 'at least the vet\'s minimum trade');
      assert.equal(out.request.market.rentRequired, program === 'spl' ? RENT_165 : RENT_170, 'the rent of the token account size (C39)');
    });
  }

  it('the same coin with a TransferFeeConfig (type 1, 0 bps, no authorities): rejected at extensions, no SafetyVerdict, and the probe client never called (P: the probe before stage D)', async () => {
    const plain = world({ venue: 'pumpswap', program: 'token-2022' });
    const tlv = concat(tlvEntry(1, transferFeeConfig({ bps: 0, configAuthority: null, withdrawAuthority: null })), createV2Tlv({ pointer: { address: plain.mint }, metadata: { mint: plain.mint } }));
    const c = c95World('pumpswap', 'token-2022', 0, { tlv });
    const r = c95Probe(c);
    const rec = recorder(c.w);
    const v = await vetOf(c.w, { probe: r.probe, rent: r.rentOf }, rec);
    assert.equal(v.verdict, 'reject');
    assert.deepEqual(
      [v.checks.find((x) => x.name === 'extensions')?.code, v.reason],
      ['extension-rejected', 'extension-rejected'],
    );
    // the vet stopped at stage D's stop (s.18.4): no cost, holder, creator or probe check, and no holder read
    for (const name of ['cost-rule', 'holders', 'creator', 'sell-probe'] as const) {
      assert.ok(!v.checks.some((x) => x.name === name), `${name}: ${show(v.checks)}`);
    }
    assert.ok(!rec.calls.some((x) => x.method === 'programAccounts'), 'no holder read');
    assert.equal(v.probe.method, 'none');
    assert.deepEqual([r.pre.length, r.sims.length, r.draws.n, r.notes.length], [0, 0, 0, 0], 'the probe made no call and drew nothing');
    assert.equal(entryVerdictOf(v, T, VERSION, RESERVE), null);
  });
});
