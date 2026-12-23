// Properties of app/records.ts, step 3i-3 (PHASE3_DESIGN s.22.4, s.22.11). Written from the text before the code (D14).
// (1) the chosen ten equal a plain reference for any coins, in any order;
// (2) any verdict the real vet gives over the vet's fixtures is stored, and nothing of a third party is in any cell of the
//     file: no creator tag, no pool, no holder, no creator address (C19, C112); made busy, it is not stored;
// (3) any run of calls while the database, both clocks, the guard and the sinks do what they like: no function throws;
//     `verdict` is true exactly when a row of it is there; a write is all or nothing; and none begins in a pause, on a
//     clock that is not trusted, or after close;
// (4) a coin with an amount over 2^64 - 1 is left out and counted, and changes nothing for the others (P173, s.22.14).
// Planted bugs: the sort by legs first or by text in another order; the pool or the creator's tag in a column; true
// before the commit; a throw let through; a pause that ends early (each was seen caught in a throwaway copy).
// fast-check prints the seed and the case.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { busiest } from '../../../src/app/records.ts';
import { AddressError } from '../../../src/core/redact.ts';
import { U64_MAX } from '../../../src/core/units.ts';
import type { FlowMinuteRecord } from '../../../src/fomo/flow.ts';
import type { HourReading } from '../../../src/fomo/anchors.ts';
import { checkResult } from '../../../src/safety/policy.ts';
import { NOT_BUILT, vetOnce, type VetVerdict } from '../../../src/safety/vet.ts';
import type { StorageErrorCode } from '../../../src/storage/sqlite.ts';
import { mintOf } from '../../unit/fomo/flow-window-fixtures.ts';
import {
  MONO_NOW,
  SOL,
  passingDeploy,
  rejectOf,
  rules,
  show,
  stubProbe,
  tunablesWith,
  vetDeps,
  verdictOf,
  world,
  type CallKind,
  type DepsOpts,
  type Program,
  type VetVenue,
  type WorldSpec,
} from '../../unit/safety/vet-fixtures.ts';
import { count } from '../../unit/storage/helpers.ts';
import { PAUSE, everyCell, hourOf, minuteOf, recordsWorld, type Knobs, type RecordsWorld } from '../../unit/app/records-world.ts';
import { T } from '../../unit/app/world.ts';

describe('the ten of a minute against a plain reference (P160)', () => {
  it('for any coins, whatever their order: the best one taken out ten times', () => {
    const coin = fc.record({ buyers: fc.integer({ min: 0, max: 4 }), legs: fc.integer({ min: 0, max: 4 }) });
    fc.assert(
      fc.property(fc.array(coin, { maxLength: 26 }), fc.infiniteStream(fc.nat()), (shapes, order) => {
        const coins = shapes.map((s, i) => minuteOf(i, s.buyers, s.legs));
        const left = shapes.map((s, i) => ({ mint: mintOf(i), ...s })).filter((c) => c.legs > 0);
        const active = left.length;
        const want: string[] = [];
        while (want.length < 10 && left.length > 0) {
          let best = 0;
          left.forEach((c, i) => {
            const b = left[best] as (typeof left)[number];
            if (c.buyers > b.buyers || (c.buyers === b.buyers && (c.legs > b.legs || (c.legs === b.legs && c.mint < b.mint)))) {
              best = i;
            }
          });
          want.push(...left.splice(best, 1).map((c) => c.mint));
        }
        const pool = [...coins];
        const shuffled: FlowMinuteRecord[] = [];
        while (pool.length > 0) {
          shuffled.push(...pool.splice((order.next().value as number) % pool.length, 1));
        }
        const got = busiest(shuffled);
        assert.equal(got.coins, active);
        assert.deepEqual(got.rows.map((r) => [r.mint, r.minutes]), want.flatMap((m) => [1, 5, 15].map((k) => [m, k])));
        assert.ok(got.rows.every((r) => r.minutes === 1 || r.accelerationBps === null));
      }),
      { numRuns: 500 },
    );
  });
});

describe('an invented sum changes nothing for the others (P173)', () => {
  it('for any coins and any amounts around 2^64 in any window: the answer is that of the coins whose nine amounts all fit, and the number of the others', () => {
    const amount = fc.oneof({ weight: 6, arbitrary: fc.bigInt({ min: 0n, max: 10n ** 12n }) }, { weight: 2, arbitrary: fc.constantFrom(U64_MAX - 1n, U64_MAX) }, { weight: 1, arbitrary: fc.bigInt({ min: U64_MAX + 1n, max: 2n ** 80n }) });
    const sums = fc.record({ buyLamports: amount, sellLamports: amount, medianBuyLamports: fc.option(amount) });
    // legs from 1: whether a coin without a trade in 5 minutes may count as impossible the text does not say
    const coin = fc.record({ buyers: fc.integer({ min: 0, max: 4 }), legs: fc.integer({ min: 1, max: 4 }), one: sums, five: sums, fifteen: sums });
    let left = 0;
    let kept = 0;
    fc.assert(
      fc.property(fc.array(coin, { maxLength: 24 }), (shapes) => {
        const coins = shapes.map((s, i) => minuteOf(i, s.buyers, s.legs, { one: s.one, five: s.five, fifteen: s.fifteen }));
        const fits = coins.filter((_c, i) => [shapes[i]?.one, shapes[i]?.five, shapes[i]?.fifteen].every((s) => Object.values(s ?? {}).every((x) => (x ?? 0n) < 2n ** 64n)));
        const got = busiest(coins);
        assert.deepEqual(got, { ...busiest(fits), impossible: coins.length - fits.length });
        assert.equal(got.coins, fits.length);
        left += got.impossible;
        kept += got.coins;
        const w = recordsWorld();
        w.r.sample(coins);
        assert.deepEqual([w.r.counts().failed, w.r.counts().slow, w.r.counts().impossible, w.r.counts().flowRows, w.told, w.tx.alerts.seen], [0, 0, got.impossible, got.rows.length, [], []]);
        w.db.close();
      }),
      { numRuns: 60 },
    );
    assert.ok(left > 0 && kept > 0, `both kinds were met: ${String(left)} left out, ${String(kept)} kept`);
  });
});

/** What makes a vet end somewhere: a change of the world, of the vet's parts, of its settings or of one answer. */
interface Ending {
  readonly name: string;
  readonly spec?: Partial<WorldSpec>;
  readonly opts?: DepsOpts;
  readonly tunables?: Parameters<typeof tunablesWith>[0];
  readonly broken?: CallKind;
}
const thrower = (): never => {
  throw new Error('a part that throws');
};
const ENDINGS: readonly Ending[] = [
  { name: 'none' },
  ...(['pool', 'batch', 'holders-1', 'holders-2'] as const).map((broken): Ending => ({ name: `${broken} throws`, broken })),
  { name: 'complete', spec: { curve: { complete: 1 } } },
  { name: 'newer', spec: { curveLen: 207, poolLen: 302 } },
  { name: 'disabled', spec: { globalConfig: { disableFlags: 1 } } },
  { name: 'mayhem', spec: { curve: { mayhem: 1 }, pool: { mayhem: 1 } } },
  { name: 'no creator', spec: { creator: null } },
  { name: 'metaplex-absent', spec: { metaplex: 'absent' } },
  { name: 'unseen', opts: { firstSeen: () => null } },
  { name: 'young', opts: { firstSeen: () => MONO_NOW - 1_000 } },
  { name: 'kept rent unknown', opts: { keptRent: () => null } },
  { name: 'rent throws', opts: { rent: thrower } },
  { name: 'probe throws', opts: { probe: stubProbe(thrower) } },
  { name: 'no probe', opts: { probe: NOT_BUILT } },
  { name: 'tagger throws', opts: { tagger: { tag: thrower } } },
  { name: 'venue changed', opts: { deploy: passingDeploy(checkResult('deploy', 'reject', 'venue-changed', { program: 'pump', why: 'slot', known: '1', read: '2' })) } },
  { name: 'thin', tunables: { safety: { minLiquidityLamports: 1_000n * SOL } } },
];

describe('any verdict of the real vet is stored, and nobody of it is in the file (C19, C112)', () => {
  it('every ending, on each venue and program', async () => {
    const seen = new Set<string>();
    const w = recordsWorld();
    let rows = 0n;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<VetVenue>('pump-curve', 'pumpswap'),
        fc.constantFrom<Program>('spl', 'token-2022'),
        fc.integer({ min: 0, max: 2 }),
        fc.constantFrom(...ENDINGS),
        fc.constantFrom('r1-0123456789abcdef', ''),
        async (venue, program, index, ending, version) => {
          const coin = world({ venue, program, index, ...ending.spec });
          const d = vetDeps(coin, ending.opts ?? {});
          if (ending.broken !== undefined) {
            d.rec.script[ending.broken] = thrower;
          }
          const v = await vetOnce(d.deps, coin.request, rules(ending.tunables === undefined ? undefined : tunablesWith(ending.tunables), version));
          const known = version !== '' || v.verdict === 'reject'; // a pass has its rules (s.22.2)
          w.pass(PAUSE); // the pause of a refused one before
          assert.equal(w.r.verdict(v), known, `${ending.name}: ${show(v)}`);
          rows += known ? 1n : 0n;
          assert.equal(count(w.db, 'safety_verdicts'), rows);
          assert.equal(w.r.verdict(Object.freeze({ ...v, busy: 'voided' }) as VetVerdict), false);
          assert.equal(count(w.db, 'safety_verdicts'), rows, 'a busy one is not');
          seen.add(`${v.verdict}:${v.reason ?? ''}`);
          const text = everyCell(w.db);
          for (const other of [v.creatorKey, coin.pool, coin.creator, ...coin.holderAddresses]) {
            assert.ok(other === null || !text.includes(other), `${ending.name}: ${other ?? ''}`);
          }
        },
      ),
      { numRuns: 200 },
    );
    assert.ok(seen.has('pass:') && seen.size >= 10, [...seen].join(' '));
  });
});

// ---------------------------------------------------------------- whatever everything around it does

const CODES: readonly StorageErrorCode[] = ['busy', 'full', 'io', 'constraint', 'bad-param', 'corrupt', 'poisoned', 'tx-failed', 'closed', 'bad-cell', 'other'];
const junk = fc.oneof(fc.anything(), fc.constantFrom<unknown>(undefined, null, Number.NaN, -1, 2n ** 70n, 'throws'));
/** Stands for a proxy that throws at every touch; fast-check, which looks into its values, only sees the word. */
const TOUCHY = 'an object that throws at every touch';
const HOSTILE: unknown = new Proxy({}, { get: thrower, has: thrower, ownKeys: thrower, getOwnPropertyDescriptor: thrower, getPrototypeOf: thrower });

const failure = fc.record({
  at: fc.oneof(fc.constantFrom<'begin' | 'commit'>('begin', 'commit'), fc.integer({ min: 1, max: 8 })),
  code: fc.oneof(fc.constantFrom(...CODES), fc.record({ thrown: fc.oneof(junk, fc.constantFrom<unknown>(TOUCHY, new Error('words'), new AddressError('a-place', 'address'))) })),
});
const change: fc.Arbitrary<Partial<Knobs> & { readonly wall?: number }> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ fail: fc.option(failure), waitMs: fc.constantFrom(0, 0, 0, 100, 251), flushMs: fc.constantFrom(0, 0, 150, 250, 5_000) }) },
  { weight: 2, arbitrary: fc.record({ trusted: fc.oneof({ weight: 3, arbitrary: fc.constant<unknown>(true) }, junk) }) },
  { weight: 1, arbitrary: fc.record({ mono: fc.oneof(fc.constantFrom<unknown>('throws', Number.NaN, 'x', undefined), fc.integer({ min: 0, max: 9_000_000 })) }) },
  { weight: 1, arbitrary: fc.record({ wall: fc.oneof(fc.constantFrom(Number.NaN, -1, 1.5, 0), fc.integer({ min: T - 5_000, max: T + 5_000 })) }) },
);
type Op =
  | { readonly kind: 'change'; readonly k: Partial<Knobs> & { readonly wall?: number } }
  | { readonly kind: 'pass'; readonly ms: number }
  | { readonly kind: 'verdict'; readonly i: number }
  | { readonly kind: 'sample'; readonly n: number }
  | { readonly kind: 'hours'; readonly n: number }
  | { readonly kind: 'load' | 'close' }
  | { readonly kind: 'junk'; readonly fn: 'verdict' | 'sample' | 'hours'; readonly given: unknown };
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: change.map((k): Op => ({ kind: 'change', k })) },
  { weight: 5, arbitrary: fc.constantFrom(1, 60_000, PAUSE - 1, PAUSE, PAUSE + 5_000).map((ms): Op => ({ kind: 'pass', ms })) },
  { weight: 8, arbitrary: fc.nat({ max: 7 }).map((i): Op => ({ kind: 'verdict', i })) },
  { weight: 4, arbitrary: fc.nat({ max: 3 }).map((n): Op => ({ kind: 'sample', n })) },
  { weight: 3, arbitrary: fc.nat({ max: 4 }).map((n): Op => ({ kind: 'hours', n })) },
  { weight: 1, arbitrary: fc.constantFrom<Op>({ kind: 'load' }, { kind: 'load' }, { kind: 'close' }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant<'junk'>('junk'), fn: fc.constantFrom<'verdict' | 'sample' | 'hours'>('verdict', 'sample', 'hours'), given: fc.oneof(junk, fc.array(junk, { maxLength: 3 }), fc.constant(TOUCHY)) }) },
);

/** Runs first each time: rows of all three tables are old once the clock is set on, and only a sample may take them. */
const OLD_ROWS: Op[] = [
  { kind: 'change', k: { wall: 0 } }, { kind: 'verdict', i: 0 },
  { kind: 'change', k: { wall: T } }, { kind: 'verdict', i: 1 }, { kind: 'sample', n: 0 },
  { kind: 'hours', n: 2 }, { kind: 'sample', n: 2 }, { kind: 'verdict', i: 2 },
  { kind: 'change', k: { wall: T + 400 * 86_400_000 } }, { kind: 'verdict', i: 3 }, { kind: 'hours', n: 3 }, { kind: 'sample', n: 1 },
];
const real = (v: unknown): unknown => (v === TOUCHY ? HOSTILE : v);
const finite = (w: RecordsWorld): number | null => (typeof w.k.mono === 'number' && Number.isFinite(w.k.mono) ? w.k.mono : null);
const rowsOf = (w: RecordsWorld): readonly number[] => ['safety_verdicts', 'flow_minutes', 'flow_baselines'].map((t) => Number(count(w.db, t)));

describe('whatever the database, the clocks, the guard, the sinks and the input do', () => {
  it('no function throws, `verdict` is true exactly when its row is there, every write is whole, and none begins when none may', () => {
    let stored = 0;
    let refused = 0;
    fc.assert(
      fc.property(fc.array(op, { minLength: 5, maxLength: 40 }), fc.boolean(), (ops, sinkThrows) => {
        const w = recordsWorld();
        if (sinkThrows) {
          (w.tx.alerts as { alert: unknown }).alert = thrower;
        }
        const verdicts = Array.from({ length: 8 }, (_v, i) => (i % 2 === 0 ? verdictOf({}, i) : rejectOf('too-young', i === 7 ? { reason: 'busy', busy: 'voided' } : {}, i)));
        const has = new Set<number>();
        let isClosed = false;
        /** No write may begin before this reading of the monotonic clock; null: none is known. */
        let until: number | null = null;
        for (const o of ops) {
          const before = rowsOf(w);
          const [begun, counts] = [w.begun(), w.r.counts()];
          const mayBegin = (): boolean => !isClosed && w.k.trusted === true && (until === null || finite(w) === null || (finite(w) as number) >= until);
          const allowed = mayBegin();
          let grew: readonly number[] = [0, 0, 0];
          switch (o.kind) {
            case 'change': {
              const { wall, ...k } = o.k;
              Object.assign(w.k, k);
              const { fail } = w.k;
              if (fail !== null && typeof fail.code === 'object') {
                w.k.fail = { ...fail, code: { thrown: real(fail.code.thrown) } };
              }
              if (k.mono !== undefined || 'mono' in k) {
                until = null; // the clock was set, not run: what is left of a pause cannot be said from outside
              }
              if (wall !== undefined) {
                w.tx.clock.set(wall);
              }
              break;
            }
            case 'pass':
              if (finite(w) !== null) {
                w.pass(o.ms);
              }
              break;
            case 'verdict': {
              const got = w.r.verdict(verdicts[o.i] as VetVerdict);
              const isNew = (rowsOf(w)[0] ?? 0) - (before[0] ?? 0);
              assert.equal(typeof got, 'boolean');
              assert.equal(got, has.has(o.i) || isNew === 1, 'true exactly when it is stored');
              assert.ok(!(has.has(o.i) && isNew > 0), 'never twice');
              assert.ok(o.i !== 7 || !got, 'a busy one never');
              if (got) {
                has.add(o.i);
                stored += 1;
              } else {
                refused += 1;
              }
              grew = [isNew, 0, 0];
              break;
            }
            case 'sample': {
              assert.equal(w.r.sample(Array.from({ length: o.n }, (_v, i) => minuteOf(i, i + 1))), undefined);
              const added = w.r.counts().flowRows - counts.flowRows; // the file is held to it below
              assert.ok(added === 0 || added === 3 * o.n, `whole or nothing: ${String(added)}`);
              grew = [0, added, 0];
              break;
            }
            case 'hours': {
              assert.equal(w.r.hours(Array.from({ length: o.n }, (_v, i) => hourOf(T, i + 1))), undefined);
              const added = (rowsOf(w)[2] ?? 0) - (before[2] ?? 0);
              assert.ok(added >= 0 && added <= o.n);
              grew = [0, 0, added];
              break;
            }
            case 'load': {
              const got = w.r.readHours();
              assert.ok(Array.isArray(got) && got.length <= rowsOf(w)[2]!);
              break;
            }
            case 'close':
              w.r.close();
              isClosed = true;
              break;
            case 'junk':
              if (o.fn === 'verdict') {
                assert.equal(w.r.verdict(real(o.given) as VetVerdict), false);
              } else if (o.fn === 'sample') {
                w.r.sample(real(o.given) as readonly FlowMinuteRecord[]);
              } else {
                w.r.hours(real(o.given) as readonly HourReading[]);
              }
              break;
          }
          const now = w.r.counts();
          // a clock that was set far on makes old rows of any table due: a sample may take those, and says how many it took
          const pruned = now.pruned - counts.pruned;
          const after = rowsOf(w);
          const most = before.map((n, i) => n + (grew[i] ?? 0));
          const sum = (ns: readonly number[]): number => ns.reduce((a, n) => a + n, 0);
          assert.ok(pruned === 0 || o.kind === 'sample' || (o.kind === 'junk' && o.fn === 'sample'), `${o.kind}: only a sample prunes`);
          assert.ok(after.every((n, i) => n <= (most[i] ?? 0)), `${o.kind}: no other table`);
          assert.equal(sum(after), sum(most) - pruned, `${o.kind}: every row is accounted for`);
          assert.ok(w.begun() - begun <= 1, 'one transaction at most');
          assert.ok(allowed || w.begun() === begun, `${o.kind}: a write began when none may`);
          for (const [k, n] of Object.entries(now)) {
            assert.ok(Number.isFinite(n) && n >= counts[k as keyof typeof counts], `${k} only grows`);
          }
          if (now.failed > counts.failed || now.slow > counts.slow) {
            until = finite(w) === null ? null : (finite(w) as number) + PAUSE;
          }
        }
        if (w.db.get('SELECT 1 AS one') !== undefined) {
          w.db.close();
        }
      }),
      { numRuns: 400, examples: [[OLD_ROWS, false]] },
    );
    assert.ok(stored > 200 && refused > 200, `both were seen: ${String(stored)} and ${String(refused)}`);
  });
});
