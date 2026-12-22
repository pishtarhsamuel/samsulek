// safety/deploy.ts, step 3e-2: DEPLOY_SLOTS, DEPLOY_RULES, VENUE_PROGRAMS and createDeployWatch (PHASE3_DESIGN s.18.1's
// deploy block, s.18.2 (how an answer is judged), s.18.3 (the deploy-slot check), s.18.11, s.18.12 P40, s.18.14 C92;
// VERIFIED_FACTS s.14 "C67: the six ProgramData PDAs" and s.17's C92 rows). Written from the design text before the
// code exists (D14). A recording fake client answers from a scripted chain of four ProgramData accounts (45 bytes each,
// as a {0, 45} slice returns them: the tag u32 3, the deploy slot u64 LE at 4..12, the Option authority at 12..45 with a
// synthetic body, never the real upgrade authorities VERIFIED_FACTS s.17 names: D13); a fake MonoClock is moved by
// hand; the notes and voidVenues are recorded. Each test names the planted bug it aims at (P: ...), as s.18.13's 3e-2
// row lists them.
//
// Readings of points the text leaves open (each named where it is tested):
// - R1, voidVenues is called once per newly latched program, with that program's venues (s.18.3 step 4: "For it ...
//   then voidVenues(those venues) once"): two programs changed in one read make two calls;
// - R2, whether a read that holds only changes already latched becomes "the last good one" (s.18.3 step 5: "No change
//   among the four") is not pinned: where it would matter the tests move the clock 10 minutes on, so both readings
//   read again;
// - R3, a read failure's numbers are exactly {why} (s.18.3: "errors as s.18.2");
// - R4, `judged` must be exactly true (1 or 'true' is unjudged), and `contextSlot` null is checked after it;
// - R5, a throwing voidVenues changes nothing either: never a throw, the latch kept, the reject returned;
// - R6, DEPLOY_RULES and VENUE_PROGRAMS are frozen all the way down, and latched() is a frozen list of frozen entries;
// - R7, a hostile monotonic reading (a throw, NaN) never gives a pass without a read in that same check;
// - R8, a venue other than 'pump-curve' or 'pumpswap' is never a pass and triggers no note or void;
// - R9, a latch keeps the why it was latched with;
// - R10, the tests never move the clock during a read, so "the time of a good read" may be taken before or after it;
// - R11, all four answers are judged whichever venue was asked: a change of a program that does not affect the venue
//   asked is still latched, noted and voided in that check, and the asked venue passes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ReadClient } from '../../../src/chain/client.ts';
import type { Account } from '../../../src/chain/decode.ts';
import type { ChainResult } from '../../../src/chain/rpc.ts';
import type { MonoClock } from '../../../src/core/clock.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { address, type Address, type Slot } from '../../../src/core/solana.ts';
import type { Lamports } from '../../../src/core/units.ts';
import type { Venue } from '../../../src/risk/plan.ts';
import * as deployFile from '../../../src/safety/deploy.ts';
import {
  DEPLOY_RULES,
  DEPLOY_SLOTS,
  VENUE_PROGRAMS,
  createDeployWatch,
  type DeployNotes,
  type DeployProgram,
  type DeployWatch,
  type DeployWhy,
} from '../../../src/safety/deploy.ts';
import type { CheckResult } from '../../../src/safety/policy.ts';
import { programDataPda } from '../../../src/venues/pda.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { synthBytes, synthKey } from '../ingest/pool-fixtures.ts';
import { FAILURES, FAILURE_KINDS, throwingProxy } from './holder-fixtures.ts';

// ---------------------------------------------------------------- the types (s.18.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<DeployProgram, 'pump' | 'pumpswap' | 'pump-fees' | 'token-2022'>,
  true satisfies Same<DeployWhy, 'missing' | 'owner' | 'layout' | 'slot'>,
  true satisfies Same<typeof DEPLOY_SLOTS, Readonly<Record<DeployProgram, Slot>>>,
  true satisfies Same<typeof VENUE_PROGRAMS, Readonly<Record<'pump-curve' | 'pumpswap', readonly DeployProgram[]>>>,
  true satisfies Same<Parameters<DeployNotes['deployChanged']>, [Venue, DeployProgram]>,
  true satisfies Same<Parameters<DeployWatch['check']>, ['pump-curve' | 'pumpswap']>,
  true satisfies Same<ReturnType<DeployWatch['check']>, Promise<CheckResult>>,
  true satisfies Same<ReturnType<DeployWatch['latched']>, readonly { program: DeployProgram; why: DeployWhy }[]> | Same<ReturnType<DeployWatch['latched']>, readonly { readonly program: DeployProgram; readonly why: DeployWhy }[]>,
];

// ---------------------------------------------------------------- the facts (VERIFIED_FACTS s.17, C92)

/**
 * VERIFIED_FACTS s.17, rows "Deploy slots for PHASE3_DESIGN s.5.5 check 0: no change since s.14" (read 2026-12-14
 * 09:49Z) and "C92: deploy slots read again at 14:47Z: still no change" (call #709, slot 481,447,988): each program's
 * ProgramData PDA (s.14), its full length and its deploy slot. Written out here, not taken from deploy.ts.
 */
const C92 = Object.freeze({
  pump: { pda: address('B5MvUwXdiW1NMM6QFFD3ssPKBujD4zMohncbM73Z2BQu'), space: 10_485_760, slot: 477_469_970n },
  pumpswap: { pda: address('6naEzKeUuFh1Jeeu51NXQgr5qkXgXtc9WKNct4xynVJc'), space: 10_485_760, slot: 477_469_907n },
  'pump-fees': { pda: address('75Uu23mqWBb8LM8vDppqC1mQAnCcBuLXhVaDezVMQLRw'), space: 948_989, slot: 471_854_409n },
  'token-2022': { pda: address('DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY'), space: 1_382_061, slot: 460_497_271n },
} satisfies Record<DeployProgram, { pda: Address; space: number; slot: bigint }>);

const ORDER: readonly DeployProgram[] = ['pump', 'pumpswap', 'pump-fees', 'token-2022'];
const LOADER = address('BPFLoaderUpgradeab1e11111111111111111111111');
const KEYS: readonly Address[] = ORDER.map((p) => C92[p].pda);
const OPTS = { priority: 'P1', feature: 'safety', slice: { offset: 0, length: 45 } };
/** Which venues each program's change affects (s.18.3 step 4). */
const AFFECTS: Readonly<Record<DeployProgram, readonly Venue[]>> = {
  pump: ['pump-curve'],
  pumpswap: ['pumpswap'],
  'pump-fees': ['pump-curve', 'pumpswap'],
  'token-2022': ['pump-curve', 'pumpswap'],
};
const VENUES_ASKED = ['pump-curve', 'pumpswap'] as const;
const DEPLOY_SALT = 71;
const PASS: CheckResult = { name: 'deploy', result: 'pass', code: null, numbers: { programs: 3 } };
const T0 = 5_000_000;

// ---------------------------------------------------------------- the fake chain and client

interface PdSpec {
  readonly slot?: bigint;
  readonly tag?: number;
  readonly option?: number;
  readonly length?: number;
  readonly owner?: Address;
}

function pdAccount(p: DeployProgram, s: PdSpec = {}): Account {
  const d = new Uint8Array(Math.max(45, s.length ?? 45));
  const view = new DataView(d.buffer);
  view.setUint32(0, s.tag ?? 3, true);
  view.setBigUint64(4, s.slot ?? C92[p].slot, true);
  d[12] = s.option ?? 1;
  d.set(synthBytes(ORDER.indexOf(p), DEPLOY_SALT), 13);
  return Object.freeze({
    lamports: 1_141_440n as Lamports,
    owner: s.owner ?? LOADER,
    executable: false,
    rentEpoch: (1n << 64n) - 1n,
    space: C92[p].space,
    data: d.slice(0, s.length ?? 45),
  });
}

type Answer = ChainResult<readonly (Account | null)[]>;
type Chain = Record<DeployProgram, Account | null>;

const goodChain = (): Chain => ({ pump: pdAccount('pump'), pumpswap: pdAccount('pumpswap'), 'pump-fees': pdAccount('pump-fees'), 'token-2022': pdAccount('token-2022') });
const okAnswer = (value: readonly (Account | null)[], o: { readonly contextSlot?: bigint | null; readonly judged?: unknown } = {}): Answer =>
  ({ ok: true, value, contextSlot: (o.contextSlot === undefined ? 481_447_988n : o.contextSlot) as Slot | null, latencyMs: 9, judged: o.judged === undefined ? true : o.judged }) as Answer;

interface World {
  readonly watch: DeployWatch;
  readonly calls: { readonly keys: readonly Address[]; readonly opts: unknown }[];
  readonly touched: Set<string>;
  readonly mono: { now: number };
  chain: Chain;
  /** Answers used first, one per call; then the chain answers. */
  readonly script: ((keys: readonly Address[]) => Promise<Answer>)[];
  readonly notes: (readonly [Venue, DeployProgram])[];
  readonly voids: (readonly Venue[])[];
  /** 'note:<venue>:<program>' and 'void:<venues>' in the order they happened. */
  readonly log: string[];
}

function world(o: { readonly notes?: DeployNotes['deployChanged']; readonly voidVenues?: (v: readonly Venue[]) => void; readonly mono?: MonoClock } = {}): World {
  const calls: World['calls'] = [];
  const touched = new Set<string>();
  const mono = { now: T0 };
  const notes: World['notes'] = [];
  const voids: World['voids'] = [];
  const log: string[] = [];
  const script: World['script'] = [];
  const w = { calls, touched, mono, chain: goodChain(), script, notes, voids, log } as Omit<World, 'watch'> & { watch?: DeployWatch };
  const accounts = (keys: readonly Address[], opts: unknown): Promise<Answer> => {
    const copy = [...keys];
    calls.push({ keys: copy, opts: structuredClone(opts) });
    const s = script.shift();
    if (s !== undefined) {
      return s(copy);
    }
    return Promise.resolve(okAnswer(Object.freeze(ORDER.map((p) => w.chain[p]))));
  };
  const client = new Proxy(
    { accounts },
    {
      get(t, k, r) {
        touched.add(String(k));
        return Reflect.get(t, k, r) as unknown;
      },
    },
  ) as unknown as Pick<ReadClient, 'accounts'>;
  const watch = createDeployWatch({
    client,
    mono: o.mono ?? { nowMs: () => mono.now },
    notes: {
      deployChanged: (venue: Venue, program: DeployProgram): void => {
        notes.push([venue, program]);
        log.push(`note:${venue}:${program}`);
        o.notes?.(venue, program);
      },
    },
    voidVenues: (venues: readonly Venue[]): void => {
      const list = [...venues].sort();
      voids.push(list);
      log.push(`void:${list.join(',')}`);
      o.voidVenues?.(venues);
    },
  });
  w.watch = watch;
  return w as World;
}

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? '<undefined>' : x));
  } catch {
    return typeof v;
  }
};

function wellFormed(c: CheckResult): void {
  assert.ok(Object.isFrozen(c), `a frozen CheckResult: ${show(c)}`);
  assert.ok(Object.isFrozen(c.numbers));
  assert.deepEqual(Object.keys(c).sort(), ['code', 'name', 'numbers', 'result']);
  assert.equal(c.name, 'deploy');
  assert.equal(c.code === null, c.result === 'pass', show(c));
  for (const v of Object.values(c.numbers)) {
    assert.ok(typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)), show(c));
  }
  assert.doesNotThrow(() => assertNoAddress(c, [], 'safety-check'), `no address in ${show(c)}`);
}

/** watch.check: never rejects, a well-formed 'deploy' result; the number of reads it made. */
async function check(w: World, venue: unknown): Promise<{ readonly r: CheckResult; readonly reads: number }> {
  const before = w.calls.length;
  let r: CheckResult | undefined;
  let p: Promise<CheckResult> | undefined;
  assert.doesNotThrow(() => {
    p = w.watch.check(venue as 'pump-curve');
  }, 'check never throws');
  assert.ok(p instanceof Promise);
  await assert.doesNotReject(async () => {
    r = await p;
  }, 'check never rejects');
  assert.ok(r !== undefined);
  wellFormed(r);
  return { r, reads: w.calls.length - before };
}

function latched(w: World): { program: DeployProgram; why: DeployWhy }[] {
  const l = w.watch.latched();
  assert.ok(Array.isArray(l) && Object.isFrozen(l), 'R6: a frozen list');
  for (const e of l) {
    assert.ok(Object.isFrozen(e), 'R6: frozen entries');
    assert.deepEqual(Object.keys(e).sort(), ['program', 'why']);
  }
  assert.doesNotThrow(() => assertNoAddress(l, [], 'deploy-latched'));
  return [...l].map((e) => ({ program: e.program, why: e.why })).sort((a, b) => ORDER.indexOf(a.program) - ORDER.indexOf(b.program));
}

const changed = (program: DeployProgram, why: DeployWhy, read?: bigint): CheckResult => ({
  name: 'deploy',
  result: 'reject',
  code: 'venue-changed',
  numbers: read === undefined ? { program, why, known: String(C92[program].slot) } : { program, why, known: String(C92[program].slot), read: String(read) },
});
const readError = (code: 'read-failed' | 'stale-read', why: string): CheckResult => ({ name: 'deploy', result: 'error', code, numbers: { why } });

/** The chain change that gives each why for a program. */
function changeOf(p: DeployProgram, why: DeployWhy): Account | null {
  switch (why) {
    case 'missing':
      return null;
    case 'owner':
      return pdAccount(p, { owner: synthKey(ORDER.indexOf(p), DEPLOY_SALT) });
    case 'layout':
      return pdAccount(p, { tag: 2 });
    case 'slot':
      return pdAccount(p, { slot: C92[p].slot + 1n });
  }
}

// ---------------------------------------------------------------- constants

describe('DEPLOY_SLOTS, DEPLOY_RULES and VENUE_PROGRAMS (s.18.1, s.18.3; VERIFIED_FACTS s.17 C92)', () => {
  it('the types of s.18.1 hold (tsc)', () => {
    assert.equal(TYPES_PINNED.length, 8);
  });

  it("DEPLOY_SLOTS equal VERIFIED_FACTS s.17's C92 rows exactly, frozen (P: any slot off by one)", () => {
    assert.deepEqual({ ...DEPLOY_SLOTS }, { pump: 477_469_970n, pumpswap: 477_469_907n, 'pump-fees': 471_854_409n, 'token-2022': 460_497_271n });
    for (const p of ORDER) {
      assert.equal(DEPLOY_SLOTS[p], C92[p].slot, p);
      assert.equal(typeof DEPLOY_SLOTS[p], 'bigint');
    }
    assert.ok(Object.isFrozen(DEPLOY_SLOTS));
  });

  it('DEPLOY_RULES: 600,000 ms, the slice {0, 45}, the order pump, pumpswap, pump-fees, token-2022; frozen all the way down (R6)', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(DEPLOY_RULES)), { maxAgeMs: 600_000, slice: { offset: 0, length: 45 }, order: ['pump', 'pumpswap', 'pump-fees', 'token-2022'] });
    assert.ok(Object.isFrozen(DEPLOY_RULES));
    assert.ok(Object.isFrozen(DEPLOY_RULES.slice), 'the slice');
    assert.ok(Object.isFrozen(DEPLOY_RULES.order), 'the order');
  });

  it("VENUE_PROGRAMS: the curve pump, pump-fees, token-2022; the pool pumpswap, pump-fees, token-2022; frozen all the way down (P: pump-fees for one venue)", () => {
    assert.deepEqual(JSON.parse(JSON.stringify(VENUE_PROGRAMS)), { 'pump-curve': ['pump', 'pump-fees', 'token-2022'], pumpswap: ['pumpswap', 'pump-fees', 'token-2022'] });
    assert.ok(Object.isFrozen(VENUE_PROGRAMS));
    assert.ok(Object.isFrozen(VENUE_PROGRAMS['pump-curve']) && Object.isFrozen(VENUE_PROGRAMS.pumpswap));
  });

  it('the four keys this test expects are the ProgramData PDAs of the four programs (s.14), in DEPLOY_RULES.order', () => {
    const ids: Record<DeployProgram, Address> = { pump: PROGRAMS.pump, pumpswap: PROGRAMS.pumpswap, 'pump-fees': PROGRAMS['pump-fees'], 'token-2022': PROGRAMS['token-2022'] };
    assert.deepEqual(
      DEPLOY_RULES.order.map((p) => programDataPda(ids[p as DeployProgram])),
      KEYS,
    );
  });

  it('the file exports exactly DEPLOY_RULES, DEPLOY_SLOTS, VENUE_PROGRAMS and createDeployWatch at run time', () => {
    assert.deepEqual(Object.keys(deployFile).sort(), ['DEPLOY_RULES', 'DEPLOY_SLOTS', 'VENUE_PROGRAMS', 'createDeployWatch']);
  });
});

// ---------------------------------------------------------------- the read

describe('the read: one accounts call of the four ProgramData, slice {0, 45}, P1 safety (s.18.2, s.18.3 step 3)', () => {
  for (const venue of VENUES_ASKED) {
    it(`${venue}: the first check makes exactly one call, the four keys in DEPLOY_RULES.order, and passes {programs: 3} (P: no slice, P0)`, async () => {
      const w = world();
      const { r, reads } = await check(w, venue);
      assert.deepEqual(r, PASS);
      assert.equal(reads, 1);
      assert.deepEqual(w.calls[0]?.keys, KEYS);
      assert.deepEqual(w.calls[0]?.opts, OPTS);
      assert.deepEqual([...w.touched], ['accounts'], 'the client: accounts only');
      assert.deepEqual(latched(w), []);
      assert.deepEqual(w.notes, []);
      assert.deepEqual(w.voids, []);
    });
  }

  it('an extra account in the answer, or one short, is read-failed {why: length} (s.18.2 rule 5)', async () => {
    for (const value of [ORDER.map(() => null).slice(0, 3), [...ORDER.map((p) => pdAccount(p)), pdAccount('pump')], []]) {
      const w = world();
      w.script.push(() => Promise.resolve(okAnswer(value)));
      const { r } = await check(w, 'pump-curve');
      assert.deepEqual(r, readError('read-failed', 'length'), `${value.length} entries`);
      assert.deepEqual(latched(w), []);
    }
  });
});

// ---------------------------------------------------------------- the cache

describe('the last good read: 599,999 ms cached, 600,000 re-read, a backward reading re-reads (s.18.3 step 2)', () => {
  it('599,999 ms after a good read: a pass with no read; at 600,000: one read (P: never re-read; `<=`)', async () => {
    const w = world();
    assert.equal((await check(w, 'pump-curve')).reads, 1);
    w.mono.now = T0 + 599_999;
    assert.deepEqual(await check(w, 'pump-curve'), { r: PASS, reads: 0 });
    assert.deepEqual(await check(w, 'pumpswap'), { r: PASS, reads: 0 }, 'one cache for both venues');
    w.mono.now = T0 + 600_000;
    assert.deepEqual(await check(w, 'pump-curve'), { r: PASS, reads: 1 });
  });

  it('the same instant (age 0) is cached; the re-read becomes the new last good read', async () => {
    const w = world();
    await check(w, 'pumpswap');
    assert.equal((await check(w, 'pumpswap')).reads, 0, 'age 0');
    w.mono.now = T0 + 600_000;
    assert.equal((await check(w, 'pumpswap')).reads, 1);
    w.mono.now = T0 + 1_199_999;
    assert.equal((await check(w, 'pump-curve')).reads, 0, 'cached from the re-read');
    w.mono.now = T0 + 1_200_000;
    assert.equal((await check(w, 'pump-curve')).reads, 1);
  });

  it('a monotonic reading below the last good one is due: it re-reads (P: a negative age read as fresh)', async () => {
    const w = world();
    await check(w, 'pump-curve');
    w.mono.now = T0 - 1;
    assert.deepEqual(await check(w, 'pump-curve'), { r: PASS, reads: 1 });
    w.mono.now = T0 - 600_000;
    assert.deepEqual(await check(w, 'pump-curve'), { r: PASS, reads: 1 }, 'far back');
  });

  it('R7: a monotonic clock that throws or reads NaN never gives a pass without a read in that check', async () => {
    let mode: 'ok' | 'throw' | 'nan' = 'ok';
    const now = { t: T0 };
    const w = world({
      mono: {
        nowMs: (): number => {
          if (mode === 'throw') {
            throw new Error('a hostile clock');
          }
          return mode === 'nan' ? Number.NaN : now.t;
        },
      },
    });
    await check(w, 'pump-curve');
    for (const m of ['throw', 'nan'] as const) {
      mode = m;
      const { r, reads } = await check(w, 'pump-curve');
      assert.ok(r.result !== 'pass' || reads === 1, `${m}: ${show(r)} after ${reads} reads`);
      mode = 'ok';
    }
  });
});

// ---------------------------------------------------------------- the four programs, each why

describe('each why per program: missing, owner, layout, slot; latched; the venues it affects (s.18.3 step 4)', () => {
  for (const p of ORDER) {
    for (const why of ['missing', 'owner', 'layout', 'slot'] as const) {
      it(`${p} ${why}: latched, reject on ${AFFECTS[p].join(' and ')}, a pass on the other (R11)`, async () => {
        const w = world();
        w.chain[p] = changeOf(p, why);
        const first = AFFECTS[p][0] ?? 'pump-curve';
        const { r, reads } = await check(w, first);
        assert.equal(reads, 1);
        const want = why === 'slot' ? changed(p, 'slot', C92[p].slot + 1n) : changed(p, why);
        assert.deepEqual(r, want);
        assert.deepEqual(latched(w), [{ program: p, why }]);
        for (const venue of VENUES_ASKED) {
          const again = await check(w, venue);
          if (AFFECTS[p].includes(venue)) {
            assert.deepEqual(again, { r: want, reads: 0 }, `${venue}: latched, no further read (P)`);
          } else {
            assert.deepEqual(again.r, PASS, `${venue} is not affected by ${p} (P: pump-fees for one venue)`);
          }
        }
      });
    }
  }

  it('a slot one below DEPLOY_SLOTS is a change too, with the read slot in the numbers (P: `>` for `!==`)', async () => {
    for (const p of ORDER) {
      const w = world();
      w.chain[p] = pdAccount(p, { slot: C92[p].slot - 1n });
      const { r } = await check(w, AFFECTS[p][0] ?? 'pump-curve');
      assert.deepEqual(r, changed(p, 'slot', C92[p].slot - 1n), p);
    }
  });

  it("the slot is decoded little-endian and compared whole: pump's slot written big-endian is a change", async () => {
    const w = world();
    const acc = pdAccount('pump');
    const d = acc.data.slice();
    new DataView(d.buffer).setBigUint64(4, C92.pump.slot, false);
    w.chain.pump = { ...acc, data: d };
    const { r } = await check(w, 'pump-curve');
    assert.equal(r.code, 'venue-changed');
    assert.equal(r.numbers['why'], 'slot');
  });

  it('decodeProgramData decides owner and layout: 44 or 46 bytes, Option tag 2, `space` 44 are layout', async () => {
    for (const bad of [pdAccount('pumpswap', { length: 44 }), pdAccount('pumpswap', { length: 46 }), pdAccount('pumpswap', { option: 2 }), { ...pdAccount('pumpswap'), space: 44 }]) {
      const w = world();
      w.chain.pumpswap = bad;
      assert.deepEqual((await check(w, 'pumpswap')).r, changed('pumpswap', 'layout'));
    }
  });

  it("the authority's body is not judged: tag 0 (none) or another body is no change", async () => {
    const w = world();
    w.chain['token-2022'] = pdAccount('token-2022', { option: 0 });
    assert.deepEqual((await check(w, 'pump-curve')).r, PASS);
    assert.deepEqual(latched(w), []);
  });

  it('a hostile entry in the answer (a throwing proxy) is a layout change: fail closed', async () => {
    const w = world();
    w.chain['pump-fees'] = throwingProxy(pdAccount('pump-fees'));
    assert.deepEqual((await check(w, 'pumpswap')).r, changed('pump-fees', 'layout'));
  });

  it('missing first, then the decoder\'s why, then the slot: a null entry is missing, never layout', async () => {
    const w = world();
    w.chain.pump = null;
    assert.deepEqual((await check(w, 'pump-curve')).r, changed('pump', 'missing'));
  });
});

// ---------------------------------------------------------------- the reject's program: the first latched in order

describe("the reject names the first latched program of the venue in DEPLOY_RULES.order (s.18.3 step 1)", () => {
  it('pump-fees and token-2022 changed in one read: both venues report pump-fees', async () => {
    const w = world();
    w.chain['pump-fees'] = changeOf('pump-fees', 'missing');
    w.chain['token-2022'] = changeOf('token-2022', 'slot');
    assert.deepEqual((await check(w, 'pump-curve')).r, changed('pump-fees', 'missing'));
    assert.deepEqual((await check(w, 'pumpswap')).r, changed('pump-fees', 'missing'));
    assert.deepEqual(latched(w), [
      { program: 'pump-fees', why: 'missing' },
      { program: 'token-2022', why: 'slot' },
    ]);
  });

  it('pump and token-2022 changed in one read: the curve reports pump, the pool token-2022', async () => {
    const w = world();
    w.chain.pump = changeOf('pump', 'owner');
    w.chain['token-2022'] = changeOf('token-2022', 'layout');
    assert.deepEqual((await check(w, 'pumpswap')).r, changed('token-2022', 'layout'));
    assert.deepEqual((await check(w, 'pump-curve')).r, changed('pump', 'owner'));
  });

  it('all four changed: the curve pump, the pool pumpswap; all four latched', async () => {
    const w = world();
    for (const p of ORDER) {
      w.chain[p] = changeOf(p, 'slot');
    }
    assert.deepEqual((await check(w, 'pump-curve')).r, changed('pump', 'slot', C92.pump.slot + 1n));
    assert.deepEqual((await check(w, 'pumpswap')).r, changed('pumpswap', 'slot', C92.pumpswap.slot + 1n));
    assert.deepEqual(
      latched(w).map((e) => e.program),
      ORDER,
    );
  });
});

// ---------------------------------------------------------------- notes and voids

describe('notes.deployChanged per affected venue, then voidVenues once, per NEW latch (s.18.3 step 4)', () => {
  for (const p of ORDER) {
    it(`${p}: a note for each of ${AFFECTS[p].join(', ')}, then one void of them; never again (P: on every vet)`, async () => {
      const w = world();
      w.chain[p] = changeOf(p, 'slot');
      await check(w, 'pump-curve');
      assert.deepEqual(
        w.notes,
        AFFECTS[p].map((v) => [v, p]),
      );
      assert.deepEqual(w.voids, [[...AFFECTS[p]].sort()]);
      assert.deepEqual(w.log, [...AFFECTS[p].map((v) => `note:${v}:${p}`), `void:${[...AFFECTS[p]].sort().join(',')}`], 'the notes before the void');
      // more vets on both venues, now and after 10 and 20 minutes: no second note or void
      for (const t of [0, 600_000, 1_200_000]) {
        w.mono.now = T0 + t;
        await check(w, 'pump-curve');
        await check(w, 'pumpswap');
      }
      assert.equal(w.notes.length, AFFECTS[p].length);
      assert.equal(w.voids.length, 1);
    });
  }

  it('R1: two programs changed in one read: notes for both, one void per program', async () => {
    const w = world();
    w.chain.pump = changeOf('pump', 'slot');
    w.chain['pump-fees'] = changeOf('pump-fees', 'missing');
    await check(w, 'pumpswap');
    assert.deepEqual(
      [...w.notes].map(([v, p]) => `${v}:${p}`).sort(),
      ['pump-curve:pump', 'pump-curve:pump-fees', 'pumpswap:pump-fees'],
    );
    assert.deepEqual(
      [...w.voids].map((v) => v.join(',')).sort(),
      ['pump-curve', 'pump-curve,pumpswap'],
    );
  });

  it('a later read that finds another program changed latches that one too, with its own note and void', async () => {
    const w = world();
    w.chain.pump = changeOf('pump', 'slot');
    await check(w, 'pump-curve');
    w.mono.now = T0 + 600_000; // both readings of R2 read again
    w.chain.pumpswap = changeOf('pumpswap', 'missing');
    const { r, reads } = await check(w, 'pumpswap');
    assert.equal(reads, 1);
    assert.deepEqual(r, changed('pumpswap', 'missing'));
    assert.deepEqual(
      w.notes.map(([v, p]) => `${v}:${p}`),
      ['pump-curve:pump', 'pumpswap:pumpswap'],
    );
    assert.equal(w.voids.length, 2);
  });

  it('a throwing note changes nothing: the other notes still come, the void still comes, the reject is returned (P)', async () => {
    const w = world({
      notes: (venue): void => {
        if (venue === 'pump-curve') {
          throw new Error('a note that throws');
        }
      },
    });
    w.chain['token-2022'] = changeOf('token-2022', 'slot');
    const { r } = await check(w, 'pump-curve');
    assert.deepEqual(r, changed('token-2022', 'slot', C92['token-2022'].slot + 1n));
    assert.deepEqual(
      w.notes.map(([v]) => v).sort(),
      ['pump-curve', 'pumpswap'],
    );
    assert.deepEqual(w.voids, [['pump-curve', 'pumpswap']]);
    assert.deepEqual(latched(w), [{ program: 'token-2022', why: 'slot' }]);
    assert.deepEqual((await check(w, 'pumpswap')).r, changed('token-2022', 'slot', C92['token-2022'].slot + 1n));
  });

  it('R5: a throwing voidVenues changes nothing either: the reject, the latch kept, no throw', async () => {
    const w = world({
      voidVenues: (): void => {
        throw new Error('a void that throws');
      },
    });
    w.chain.pumpswap = changeOf('pumpswap', 'owner');
    assert.deepEqual((await check(w, 'pumpswap')).r, changed('pumpswap', 'owner'));
    assert.deepEqual(latched(w), [{ program: 'pumpswap', why: 'owner' }]);
    assert.deepEqual(await check(w, 'pumpswap'), { r: changed('pumpswap', 'owner'), reads: 0 });
  });
});

// ---------------------------------------------------------------- the latch holds

describe('a latch holds until a restart: a good read never clears it (s.18.3; P40; P: cleared by a good read)', () => {
  it('pump latched, then the chain back to the known slot: the curve still rejects with no read, 10 and 30 minutes on', async () => {
    const w = world();
    w.chain.pump = changeOf('pump', 'slot');
    await check(w, 'pump-curve');
    w.chain = goodChain();
    for (const t of [1, 600_000, 1_800_000]) {
      w.mono.now = T0 + t;
      assert.deepEqual(await check(w, 'pump-curve'), { r: changed('pump', 'slot', C92.pump.slot + 1n), reads: 0 }, `${t} ms`);
      assert.deepEqual((await check(w, 'pumpswap')).r, PASS, 'the pool, whose programs are good, passes (it may read)');
      assert.deepEqual(await check(w, 'pump-curve'), { r: changed('pump', 'slot', C92.pump.slot + 1n), reads: 0 }, 'after a good read of all four');
    }
    assert.deepEqual(latched(w), [{ program: 'pump', why: 'slot' }]);
  });

  it('R2, settled (main session): a read that still shows a latched change is not a good read; the other venue reads on each vet', async () => {
    // s.18.3 step 5 read literally: "no change among the four", latched ones included (the stricter reading: more reads)
    const w = world();
    w.chain.pump = changeOf('pump', 'slot');
    await check(w, 'pump-curve');
    for (const t of [1, 2, 599_999]) {
      w.mono.now = T0 + t;
      assert.deepEqual(await check(w, 'pumpswap'), { r: PASS, reads: 1 }, `${t} ms: pump still changed, so no last good read`);
    }
    w.chain = goodChain();
    w.mono.now = T0 + 600_000;
    assert.deepEqual(await check(w, 'pumpswap'), { r: PASS, reads: 1 }, 'all four known again: a good read');
    w.mono.now = T0 + 600_001;
    assert.deepEqual(await check(w, 'pumpswap'), { r: PASS, reads: 0 }, 'cached from the good read');
    assert.deepEqual(await check(w, 'pump-curve'), { r: changed('pump', 'slot', C92.pump.slot + 1n), reads: 0 }, 'the latch holds');
  });

  it('R9: a latch keeps its first why: pump latched for its slot, later missing, still slot', async () => {
    const w = world();
    w.chain.pump = changeOf('pump', 'slot');
    await check(w, 'pump-curve');
    w.chain.pump = null;
    w.mono.now = T0 + 600_000;
    await check(w, 'pumpswap');
    assert.deepEqual(latched(w), [{ program: 'pump', why: 'slot' }]);
    assert.deepEqual((await check(w, 'pump-curve')).r, changed('pump', 'slot', C92.pump.slot + 1n));
  });

  it('a new watch (a restart) starts with nothing latched', async () => {
    const w = world();
    w.chain.pump = changeOf('pump', 'slot');
    await check(w, 'pump-curve');
    const fresh = world();
    assert.deepEqual(latched(fresh), []);
    assert.deepEqual((await check(fresh, 'pump-curve')).r, PASS);
  });
});

// ---------------------------------------------------------------- a failed read

describe('a failed read: the error of s.18.2, nothing latched, nothing cached as good (s.18.3 step 3; P41)', () => {
  const failing: readonly (readonly [string, (keys: readonly Address[]) => Promise<Answer>, CheckResult])[] = [
    [
      'the call throws',
      () => {
        throw new Error(`a transport bug naming ${synthKey(3, DEPLOY_SALT)}`);
      },
      readError('read-failed', 'throw'),
    ],
    ['the promise rejects', () => Promise.reject(new Error(`naming ${synthKey(4, DEPLOY_SALT)}`)), readError('read-failed', 'throw')],
    ['the promise rejects with a non-error', () => Promise.reject(synthKey(5, DEPLOY_SALT)), readError('read-failed', 'throw')],
    ...FAILURE_KINDS.map(
      (kind) =>
        [`a failure of kind ${kind}`, () => Promise.resolve({ ok: false, failure: FAILURES[kind] } as Answer), kind === 'stale' ? readError('stale-read', 'stale') : readError('read-failed', kind)] as const,
    ),
    ['a failure of a kind the client does not have', () => Promise.resolve({ ok: false, failure: { kind: 'svc-gone' } } as unknown as Answer), readError('read-failed', 'unknown')],
    ['judged false', () => Promise.resolve(okAnswer(ORDER.map((p) => pdAccount(p)), { judged: false })), readError('stale-read', 'unjudged')],
    ['R4: judged 1', () => Promise.resolve(okAnswer(ORDER.map((p) => pdAccount(p)), { judged: 1 })), readError('stale-read', 'unjudged')],
    ['R4: judged absent', () => Promise.resolve(okAnswer(ORDER.map((p) => pdAccount(p)), { judged: null })), readError('stale-read', 'unjudged')],
    ['no context slot', () => Promise.resolve(okAnswer(ORDER.map((p) => pdAccount(p)), { contextSlot: null })), readError('read-failed', 'no-context')],
    ['R4: unjudged and no context slot: unjudged first', () => Promise.resolve(okAnswer(ORDER.map((p) => pdAccount(p)), { judged: false, contextSlot: null })), readError('stale-read', 'unjudged')],
    ['three entries', () => Promise.resolve(okAnswer(ORDER.slice(0, 3).map((p) => pdAccount(p)))), readError('read-failed', 'length')],
    ['five entries', () => Promise.resolve(okAnswer([...ORDER.map((p) => pdAccount(p)), null])), readError('read-failed', 'length')],
    ['a value that is no array', () => Promise.resolve({ ok: true, value: null, contextSlot: 1n, latencyMs: 1, judged: true } as unknown as Answer), readError('read-failed', 'length')],
    ['a value that is an object with four entries', () => Promise.resolve({ ok: true, value: { length: 4 }, contextSlot: 1n, latencyMs: 1, judged: true } as unknown as Answer), readError('read-failed', 'length')],
  ];

  for (const [what, answer, want] of failing) {
    it(`${what}: ${want.code} {why: ${want.numbers['why']}}; the next check reads again (P: cached as good)`, async () => {
      const w = world();
      w.script.push(answer);
      const { r, reads } = await check(w, 'pump-curve');
      assert.equal(reads, 1);
      assert.deepEqual(r, want, 'R3: numbers exactly {why}; a thrown message is never kept');
      assert.deepEqual(latched(w), []);
      assert.deepEqual(w.notes, []);
      assert.deepEqual(w.voids, []);
      const next = await check(w, 'pump-curve');
      assert.deepEqual(next, { r: PASS, reads: 1 }, 'the next vet reads again');
    });
  }

  it('an unjudged, stale or short answer that shows a changed program never latches it (P: a failed read latches)', async () => {
    const changedValue = (): (Account | null)[] => ORDER.map((p) => (p === 'pump' ? changeOf('pump', 'slot') : pdAccount(p)));
    const bad: readonly (() => Promise<Answer>)[] = [
      () => Promise.resolve(okAnswer(changedValue(), { judged: false })),
      () => Promise.resolve(okAnswer(changedValue(), { contextSlot: null })),
      () => Promise.resolve(okAnswer(changedValue().slice(0, 3))),
    ];
    for (const answer of bad) {
      const w = world();
      w.script.push(answer);
      const { r } = await check(w, 'pump-curve');
      assert.equal(r.result, 'error');
      assert.deepEqual(latched(w), []);
      assert.deepEqual(w.notes, []);
    }
  });

  it('a failed read after an expired good one: the error, and the next check reads again', async () => {
    const w = world();
    await check(w, 'pump-curve');
    w.mono.now = T0 + 600_000;
    w.script.push(() => Promise.resolve({ ok: false, failure: FAILURES.timeout } as Answer));
    assert.deepEqual((await check(w, 'pumpswap')).r, readError('read-failed', 'timeout'));
    assert.deepEqual(await check(w, 'pumpswap'), { r: PASS, reads: 1 });
  });

  it('a failure while a program is latched for the other venue: the asked venue gets the error, the latch is kept', async () => {
    const w = world();
    w.chain.pump = changeOf('pump', 'slot');
    await check(w, 'pump-curve');
    w.mono.now = T0 + 600_000;
    w.script.push(() => Promise.resolve({ ok: false, failure: FAILURES['rate-limited'] } as Answer));
    assert.deepEqual((await check(w, 'pumpswap')).r, readError('read-failed', 'rate-limited'));
    assert.deepEqual(latched(w), [{ program: 'pump', why: 'slot' }]);
  });
});

// ---------------------------------------------------------------- hostile input

describe('never a throw: hostile venues, clients and notes (s.18.1)', () => {
  it('R8: a venue other than the curve or the pool is not a pass, and voids nothing for itself', async () => {
    for (const venue of ['raydium-cpmm', 'pump', '', null, undefined, 42, throwingProxy({})]) {
      const w = world();
      const { r } = await check(w, venue);
      assert.notEqual(r.result, 'pass', show(venue));
      assert.deepEqual(w.notes, []);
      assert.deepEqual(w.voids, []);
    }
  });

  it('a client whose accounts is no function, or a client that is a throwing proxy: an error, never a pass', async () => {
    const options = (client: unknown): Parameters<typeof createDeployWatch>[0] =>
      ({ client, mono: { nowMs: (): number => T0 }, notes: { deployChanged: (): void => undefined }, voidVenues: (): void => undefined }) as unknown as Parameters<typeof createDeployWatch>[0];
    for (const client of [{ accounts: 42 }, {}, null, throwingProxy({ accounts: (): never => { throw new Error('x'); } })]) {
      let watch: DeployWatch | undefined;
      assert.doesNotThrow(() => {
        watch = createDeployWatch(options(client));
      }, 'createDeployWatch never throws');
      assert.ok(watch !== undefined);
      const r = await watch.check('pump-curve');
      wellFormed(r);
      assert.equal(r.result, 'error', show(r));
    }
  });

  it('added by the main session: options that cannot be read make a watch whose every check is internal, never a throw', async () => {
    let watch: DeployWatch | undefined;
    assert.doesNotThrow(() => {
      watch = createDeployWatch(throwingProxy({}) as unknown as Parameters<typeof createDeployWatch>[0]);
    });
    assert.ok(watch !== undefined);
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      assert.deepEqual(await watch.check(venue), { name: 'deploy', result: 'error', code: 'internal', numbers: {} });
    }
    assert.deepEqual(watch.latched(), []);
    assert.ok(Object.isFrozen(watch) && Object.isFrozen(watch.latched()));
  });

  it('notes or voidVenues that are not functions: the change is still latched and rejected', async () => {
    const w0 = world();
    w0.chain.pump = changeOf('pump', 'slot');
    const accounts = (): Promise<Answer> => Promise.resolve(okAnswer(ORDER.map((p) => w0.chain[p])));
    const watch = createDeployWatch({
      client: { accounts } as unknown as Pick<ReadClient, 'accounts'>,
      mono: { nowMs: (): number => T0 },
      notes: { deployChanged: 42 } as unknown as DeployNotes,
      voidVenues: null as unknown as (v: readonly Venue[]) => void,
    });
    const r = await watch.check('pump-curve');
    wellFormed(r);
    assert.deepEqual(r, changed('pump', 'slot', C92.pump.slot + 1n));
  });

  it('every result of this file passes the address scan (checked in each call above), and so does latched()', async () => {
    const w = world();
    for (const p of ORDER) {
      w.chain[p] = changeOf(p, 'owner');
    }
    await check(w, 'pump-curve');
    assert.doesNotThrow(() => assertNoAddress(w.watch.latched(), [], 'deploy-latched'));
  });
});
