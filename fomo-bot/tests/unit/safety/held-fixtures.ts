// What the tests of the held probe share (PHASE3_DESIGN s.24.24, step 3k-6b), written before src/safety/held.ts (D14).
// - c95World: a coin whose holder answers (vet-fixtures.ts) and probe accounts (probe-fixtures.ts) belong together, so that
//   one call goes through every read and the real probe. It moved here from tests/unit/app/safety-entry.test.ts (C95, R36).
// - rig: the held probe over a recording client, a clock a test sets, and a probe with settable words; realRig: the same with
//   the real createProbe, whose own client records too. Every answer the rig gives is checked on the way: two fields,
//   frozen, a code of the list, and a kind that agrees with it.
// Every key is synthetic (D13). This file takes only types from held.ts: a test hands its maker in.
import assert from 'node:assert/strict';
import { DEFAULT_TUNABLES } from '../../../src/config/tunables.ts';
import type { HeldDeps, HeldOutcome, HeldRequest } from '../../../src/safety/held.ts';
import type { HeldContext } from '../../../src/safety/probe.ts';
import { pumpGlobalPda, swapGlobalConfigPda } from '../../../src/venues/pda.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { acct } from '../ingest/pool-fixtures.ts';
import { buildPumpGlobal, buildSwapGlobalConfig } from '../venues/layouts.ts';
import type { Holding } from './holder-fixtures.ts';
import type { MintSpec } from './mint-fixtures.ts';
import { PLANNED, harness, holderAccountsOf, holderOf, keysOnCurve, tokenProgramIdOf, type Harness, type PW } from './probe-fixtures.ts';
import { SUPPLY, creatorBytesOf, holderAccountOf, readOf, recorder, show, world, type Program, type Recorder, type VetVenue, type World } from './vet-fixtures.ts';

/** The salt of the C95 holders' keys (free: pool-fixtures 1 to 4, holder 20 to 24, mint 40 to 42, vet 60 to 65, deploy 71, metaplex 90 and 91, probe 150 to 156). */
const C95_SALT = 160;

export interface C95World {
  readonly w: World;
  /** The same world as probe-fixtures.ts's harness takes it (its seats: the creator and the 20 holders). */
  readonly pw: PW;
}

/** R36: vet-fixtures.ts's default world, its 20 ordinary holders on-curve wallets holding their ATAs. */
export function c95World(venue: VetVenue, program: Program, index: number, mint?: Partial<MintSpec>): C95World {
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

// ---------------------------------------------------------------- the held probe over fakes

export type Maker = (d: HeldDeps) => (r: HeldRequest) => Promise<HeldOutcome>;

/** The words of ProbeOutcome but its pass and its honeypot (safety/vet.ts), each an `unclear` with that word. */
export const UNCLEAR_WORDS = Object.freeze(['mismatch', 'loss-high', 'inconclusive', 'no-holder', 'log-flood', 'venue-disabled', 'curve-complete', 'build-failed', 'read-failed'] as const);
/** Every code there is (the table of s.24.24). */
export const CODES: ReadonlySet<string> = new Set([
  'sells', 'honeypot', 'honeypot-unproven', 'bad-request', 'not-enabled', 'clock', 'late', 'stale-read', 'pool', 'no-creator', 'mint', 'too-many-holders', 'holders', 'internal', ...UNCLEAR_WORDS,
]);

/** When a call begins on the rig's clock, unless a test sets another. */
export const BEGAN = 50_000_000;
export const MAX_LOSS_BPS = DEFAULT_TUNABLES.safety.maxProbeLossBps;

export interface Rig {
  readonly w: World;
  readonly rec: Recorder;
  /** What the clock answers; a function is called at each reading (and may throw). */
  readonly clock: { now: unknown };
  /** The probe's part: the word it answers, what the self-test says, and what each was asked. */
  readonly probe: { word: (c: HeldContext) => unknown; green: (venue: unknown) => unknown; readonly asked: HeldContext[]; readonly tested: unknown[] };
  readonly gate: { enabled: (venue: unknown) => unknown; readonly asked: unknown[] };
  readonly bound: { value: () => unknown; reads: number };
  readonly deps: HeldDeps;
  readonly held: (r: HeldRequest) => Promise<HeldOutcome>;
  /** One call for the rig's coin, `over` its request; the answer checked. */
  ask(over?: Readonly<Record<string, unknown>>): Promise<HeldOutcome>;
}

/** An answer as the design has it: { kind, code }, frozen, the code of the list, and the two of them agreeing. */
export function checked(o: HeldOutcome): HeldOutcome {
  assert.deepEqual(Object.keys(o).sort(), ['code', 'kind'], show(o));
  assert.ok(Object.isFrozen(o), 'frozen');
  assert.ok(CODES.has(o.code), `a code of the list: ${show(o)}`);
  assert.equal(o.kind, o.code === 'sells' || o.code === 'honeypot' ? o.code : 'unclear', show(o));
  return o;
}

export const requestOf = (w: World, over: Readonly<Record<string, unknown>> = {}): HeldRequest => Object.freeze({ mint: w.mint, venue: w.venue, pool: w.pool, tokens: 1_000n, ...over }) as HeldRequest;

/** The held probe over `w`. The fake probe asks `mayAsk` once, as the real one does before a request, and says 'pass'. */
export function rig(make: Maker, w: World, real: Harness['probe'] | null = null): Rig {
  const rec = recorder(w);
  const clock: Rig['clock'] = { now: BEGAN };
  const probe: Rig['probe'] = { word: (c) => (c.mayAsk() ? 'pass' : 'read-failed'), green: () => 'not-green', asked: [], tested: [] };
  const gate: Rig['gate'] = { enabled: () => true, asked: [] };
  const bound: Rig['bound'] = { value: () => MAX_LOSS_BPS, reads: 0 };
  const deps = {
    client: rec.client,
    probe: real ?? {
      held: (c: HeldContext) => {
        probe.asked.push(c);
        return Promise.resolve(probe.word(c));
      },
      selfTest: (venue: unknown) => {
        probe.tested.push(venue);
        return probe.green(venue);
      },
    },
    maxLossBps: () => {
      bound.reads += 1;
      return bound.value();
    },
    enabled: (venue: unknown) => {
      gate.asked.push(venue);
      return gate.enabled(venue);
    },
    mono: { nowMs: (): unknown => (typeof clock.now === 'function' ? (clock.now as () => unknown)() : clock.now) },
  } as unknown as HeldDeps;
  const held = make(deps);
  return { w, rec, clock, probe, gate, bound, deps, held, ask: async (over = {}) => checked(await held(requestOf(w, over))) };
}

/**
 * The held probe with the real sell probe over one coin. The scripted pricer's buy quote is PLANNED, never `tokens`; a
 * simulated sale passes unless the test sets another answer in `h.script`. Both parts read the rig's clock.
 */
export function realRig(make: Maker, c: C95World, tokens: bigint): Rig & { readonly h: Harness } {
  const h = harness(c.pw, { planned: tokens, script: { planned: () => Object.freeze({ out: PLANNED, venueFee: 0n }) } });
  const r = rig(make, c.w, h.probe);
  h.script.mono = () => r.deps.mono.nowMs();
  return { ...r, h, ask: (over = {}) => r.ask({ tokens, ...over }) };
}
