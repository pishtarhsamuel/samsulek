// app/pool-reader.ts, step 3c-3 (PHASE3_DESIGN s.16.3 and s.5.10; the 3c-3 contract's "app/pool-reader.ts"; C2, C45,
// C46, C48, C49, C68). Written from the contract before reading the code. A fake client records every call and answers
// from a scripted chain (or with a promise that never resolves, a late answer, a reject or a throw); fake timers and a
// fake monotonic clock are moved by hand. Each numbered rule of the contract has its tests: bad input, priorities and
// features, refusals without a read, the one 6 s bound over both calls of a PumpSwap first read (C45) with the late
// answer ignored, the key cache (LRU at 256), minSlot and the per-pool slot memory (C2, 4,096 pools), 'newer' noted at
// P0 and P1 only (C49), a P3 failure just null (C48), the counts per code, and every success frozen and passing
// checkedRead (C46). Every null is counted under exactly one code, every success under none.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POOL_READ_CODES, createPoolReader, type CountingPoolReader, type PoolReadCode, type PoolReadCounts, type PoolReadWhy } from '../../../src/app/pool-reader.ts';
import type { ReadClient } from '../../../src/chain/client.ts';
import type { Account } from '../../../src/chain/decode.ts';
import type { ChainResult } from '../../../src/chain/rpc.ts';
import type { MonoClock, Timers } from '../../../src/core/clock.ts';
import type { Address, Slot } from '../../../src/core/solana.ts';
import { checkedRead, type PoolRead, type ReadTarget } from '../../../src/execution/paper-model.ts';
import { poolReadOf } from '../../../src/ingest/pools.ts';
import type { Venue } from '../../../src/risk/plan.ts';
import { curvePda } from '../../../src/venues/pda.ts';
import { setOf } from '../venues/fee-ref.ts';
import { PROGRAM, buildCurve, buildFeeConfig, buildSwapGlobalConfig, buildSwapPool, buildTokenAccount, keyBytes, keyOf } from '../venues/layouts.ts';
import { EMPTIED, MINT, SALT, acct, bytesOf, curveWorld, mintOf, swapWorld, synthKey, type CurveWorld, type SwapWorld } from '../ingest/pool-fixtures.ts';

type Accounts = readonly (Account | null)[];
type Result = ChainResult<Accounts>;
type Answer = (keys: readonly Address[], opts: Readonly<Record<string, unknown>>) => Promise<Result>;

const SLOT = 1_000n as Slot;
/** P157's code (by way of string: these tests were written before the type had it). */
const COMPLETE = 'curve-complete' as string as PoolReadCode;
const ALL_CODES: readonly PoolReadCode[] = [
  'venue-unsupported',
  'missing',
  'newer',
  'malformed',
  'quote-not-sol',
  'fee-unexpected',
  'not-canonical',
  'wrong-mint',
  'venue-disabled',
  COMPLETE,
  'read-failed',
  'timeout',
  'below-min',
  'slot-back',
  'no-context',
  'bad-input',
  'error',
];

const okAnswer = (value: Accounts, contextSlot: Slot | null): Result => ({ ok: true, value, contextSlot, latencyMs: 3, judged: true });
const failed: Result = { ok: false, failure: { kind: 'timeout' } };

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const never = (): Promise<Result> => new Promise<Result>(() => undefined);

/** Lets every pending promise job and immediate run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

interface Timer {
  readonly ms: number;
  readonly fn: () => void;
  cancelled: boolean;
  fired: boolean;
}

interface Harness {
  readonly reader: CountingPoolReader;
  readonly calls: { readonly keys: readonly Address[]; readonly opts: Readonly<Record<string, unknown>> }[];
  /** 'after:<ms>', 'call:<n keys>' in the order they happened. */
  readonly log: string[];
  readonly timers: Timer[];
  readonly chain: Map<string, Account>;
  readonly slot: { value: Slot | null };
  /** Answers used first, one per call; then the chain answers. */
  readonly script: Answer[];
  readonly notes: Venue[];
  readonly mono: { now: number };
  /** Client members the reader touched (only 'accounts' is allowed). */
  readonly touched: Set<string>;
  /** Fires every timer that is neither cancelled nor fired yet. */
  fire(): void;
}

function put(chain: Map<string, Account>, w: { readonly keys: readonly Address[]; readonly accounts: Accounts }): void {
  w.keys.forEach((k, i) => {
    const a = w.accounts[i];
    if (a !== null && a !== undefined) {
      chain.set(k, a);
    }
  });
}

const CURVE = curveWorld();
const POOL = swapWorld();

function harness(o: { notes?: (v: Venue) => void; timers?: Partial<Timers>; mono?: MonoClock } = {}): Harness {
  const calls: Harness['calls'] = [];
  const log: string[] = [];
  const timers: Timer[] = [];
  const chain = new Map<string, Account>();
  put(chain, CURVE);
  put(chain, POOL);
  const slot = { value: SLOT as Slot | null };
  const script: Answer[] = [];
  const notes: Venue[] = [];
  const mono = { now: 50_000 };
  const touched = new Set<string>();
  const accounts = (keys: readonly Address[], opts: Readonly<Record<string, unknown>>): Promise<Result> => {
    const copy = [...keys];
    calls.push({ keys: copy, opts: { ...opts } });
    log.push(`call:${copy.length}`);
    const s = script.shift();
    if (s !== undefined) {
      return s(copy, opts);
    }
    return Promise.resolve(okAnswer(copy.map((k) => chain.get(k) ?? null), slot.value));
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
  const fakeTimers: Timers = {
    after: (ms, fn) => {
      log.push(`after:${ms}`);
      const t: Timer = { ms, fn, cancelled: false, fired: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    timeoutSignal: () => new AbortController().signal,
    ...o.timers,
  };
  const reader = createPoolReader({
    client,
    timers: fakeTimers,
    mono: o.mono ?? { nowMs: () => mono.now },
    venues: {
      layoutNewer: (v: Venue): void => {
        notes.push(v);
        o.notes?.(v);
      },
    },
  });
  return {
    reader,
    calls,
    log,
    timers,
    chain,
    slot,
    script,
    notes,
    mono,
    touched,
    fire: () => {
      for (const t of timers) {
        if (!t.cancelled && !t.fired) {
          t.fired = true;
          t.fn();
        }
      }
    },
  };
}

/** The codes that moved between two snapshots, and the answered and nearMulti moves. */
function diff(a: PoolReadCounts, b: PoolReadCounts): { answered: number; nearMulti: number; refused: Partial<Record<PoolReadCode, number>> } {
  const refused: Partial<Record<PoolReadCode, number>> = {};
  for (const c of Object.keys(b.refused) as PoolReadCode[]) {
    const d = b.refused[c] - a.refused[c];
    if (d !== 0) {
      refused[c] = d;
    }
  }
  return { answered: b.answered - a.answered, nearMulti: b.nearMulti - a.nearMulti, refused };
}

/** One read to its end (no timer fired): its answer and what it counted. No defaults: undefined is passed as given. */
async function run(h: Harness, want: unknown, minSlot: unknown, priority: unknown): Promise<{ r: PoolRead | null; d: ReturnType<typeof diff> }> {
  const before = h.reader.counts();
  const p = h.reader.read(want as ReadTarget, minSlot as Slot, priority as 'P0' | 'P1' | 'P3');
  const r = await p;
  return { r, d: diff(before, h.reader.counts()) };
}

/** A read that must end null, counted under exactly `code` (and nothing else); minSlot and priority as given. */
async function refusedRaw(h: Harness, code: PoolReadCode, want: unknown, minSlot: unknown, priority: unknown): Promise<void> {
  const { r, d } = await run(h, want, minSlot, priority);
  assert.equal(r, null, `expected null (${code})`);
  assert.deepEqual(d, { answered: 0, nearMulti: 0, refused: { [code]: 1 } }, `counted under ${code} only`);
}
const refusedAs = (h: Harness, code: PoolReadCode, want: unknown, minSlot: bigint = 0n, priority: 'P0' | 'P1' | 'P3' = 'P1'): Promise<void> =>
  refusedRaw(h, code, want, minSlot, priority);

/** A read that must succeed: frozen, passing checkedRead unchanged, equal to poolReadOf's read; counted once. */
async function answered(h: Harness, want: ReadTarget, minSlot: bigint = 0n, priority: 'P0' | 'P1' | 'P3' = 'P1'): Promise<PoolRead> {
  const { r, d } = await run(h, want, minSlot, priority);
  assert.ok(r !== null, `expected a read, the counts moved: ${JSON.stringify(d.refused)}`);
  assert.equal(d.answered, 1);
  assert.deepEqual(d.refused, {});
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.fees.near) && Object.isFrozen(r.fees.all), 'frozen');
  const c = checkedRead(r, want);
  assert.equal(typeof c, 'object', `checkedRead: ${String(c)}`);
  assert.deepEqual(c, r);
  return r;
}

const curveKeys = (w: CurveWorld): readonly Address[] => w.keys;
function nth<T>(list: readonly T[], i: number): T {
  const v = list[i];
  assert.ok(v !== undefined, `item ${i}`);
  return v;
}
const fullKeys = (w: SwapWorld): readonly Address[] => w.keys;

describe('counts(): every code, a fresh frozen snapshot', () => {
  it('POOL_READ_CODES holds each of the 17 codes once (no unchecked; curve-complete since P157), frozen', () => {
    assert.equal(POOL_READ_CODES.length, ALL_CODES.length);
    assert.deepEqual([...POOL_READ_CODES].sort(), [...ALL_CODES].sort());
    assert.ok(Object.isFrozen(POOL_READ_CODES));
    assert.ok(!(POOL_READ_CODES as readonly string[]).includes('unchecked'));
  });

  it('a new reader counts 0 for every code, answered and nearMulti; nothing read', () => {
    const h = harness();
    const c = h.reader.counts();
    assert.equal(c.answered, 0);
    assert.equal(c.nearMulti, 0);
    assert.deepEqual(Object.keys(c.refused).sort(), [...ALL_CODES].sort());
    for (const code of ALL_CODES) {
      assert.equal(c.refused[code], 0, code);
    }
    assert.equal(h.calls.length, 0);
  });

  it('each call gives a fresh frozen snapshot that later reads do not change', async () => {
    const h = harness();
    const a = h.reader.counts();
    assert.ok(Object.isFrozen(a) && Object.isFrozen(a.refused));
    assert.notEqual(h.reader.counts(), a);
    await answered(h, CURVE.want);
    await refusedAs(h, 'bad-input', null);
    assert.equal(a.answered, 0);
    assert.equal(a.refused['bad-input'], 0);
    const b = h.reader.counts();
    assert.equal(b.answered, 1);
    assert.equal(b.refused['bad-input'], 1);
  });
});

describe('rule 1: bad input is refused with no read; the priority names the feature', () => {
  it('a priority other than P0, P1, P3 is bad-input', async () => {
    const h = harness();
    for (const p of ['P2', 'P4', 'p0', '', undefined, null, 0, 'P1 ']) {
      await refusedRaw(h, 'bad-input', CURVE.want, 0n, p);
    }
    assert.equal(h.calls.length, 0);
  });

  it('a minSlot that is not a bigint at or above 0 is bad-input', async () => {
    const h = harness();
    for (const m of [-1n, 0, 5, '5', null, undefined, 1.5]) {
      await refusedRaw(h, 'bad-input', CURVE.want, m, 'P1');
    }
    assert.equal(h.calls.length, 0);
  });

  it('a want that is not an object with string venue, pool and mint is bad-input', async () => {
    const h = harness();
    const bad: unknown[] = [
      null,
      undefined,
      'pump-curve',
      7,
      { venue: 'pump-curve', pool: CURVE.want.pool },
      { venue: 1, pool: CURVE.want.pool, mint: MINT },
      { venue: 'pump-curve', pool: 5, mint: MINT },
      { venue: 'pump-curve', pool: CURVE.want.pool, mint: null },
      // a getter that throws is not a string: bad input, not 'error'
      {
        venue: 'pump-curve',
        pool: CURVE.want.pool,
        get mint(): string {
          throw new Error('hostile getter');
        },
      },
      new Proxy(
        {},
        {
          get(): never {
            throw new Error('hostile proxy');
          },
        },
      ),
    ];
    for (const w of bad) {
      await refusedAs(h, 'bad-input', w);
    }
    assert.equal(h.calls.length, 0);
  });

  it('strings that are not addresses are not bad input: poolKeys refuses them (wrong-mint), still with no read', async () => {
    const h = harness();
    await refusedAs(h, 'wrong-mint', { venue: 'pump-curve', pool: 'x', mint: 'y' });
    await refusedAs(h, 'wrong-mint', { venue: 'pumpswap', pool: POOL.want.pool, mint: 'not-a-mint' });
    assert.equal(h.calls.length, 0);
  });

  it('P0 reads as exit-marks, P1 as plan-reread, P3 as twins; no slice', async () => {
    for (const [priority, feature] of [
      ['P0', 'exit-marks'],
      ['P1', 'plan-reread'],
      ['P3', 'twins'],
    ] as const) {
      const h = harness();
      await answered(h, CURVE.want, 0n, priority);
      await answered(h, POOL.want, 0n, priority);
      assert.equal(h.calls.length, 3, 'a curve read, then a PumpSwap first read of two calls');
      for (const c of h.calls) {
        assert.equal(c.opts['priority'], priority);
        assert.equal(c.opts['feature'], feature);
        assert.equal(c.opts['slice'], undefined, 'whole accounts');
      }
    }
  });
});

describe('rule 2: poolKeys refusals, counted under their code, with no read', () => {
  it('Raydium CPMM and an unknown venue are venue-unsupported', async () => {
    const h = harness();
    await refusedAs(h, 'venue-unsupported', { ...POOL.want, venue: 'raydium-cpmm' });
    await refusedAs(h, 'venue-unsupported', { ...POOL.want, venue: 'orca' });
    assert.equal(h.calls.length, 0);
  });

  it('a curve not at its mint\'s PDA is wrong-mint; a PumpSwap pool that is not canonical is not-canonical', async () => {
    const h = harness();
    await refusedAs(h, 'wrong-mint', { ...CURVE.want, pool: curvePda(mintOf(5)) });
    await refusedAs(h, 'not-canonical', { ...POOL.want, pool: CURVE.want.pool });
    await refusedAs(h, 'not-canonical', { ...POOL.want, pool: keyOf(9) });
    assert.equal(h.calls.length, 0);
  });
});

describe('rule 3: one 6 s bound over the whole read (C45)', () => {
  it('the bound (6,000 ms) is started before the first client call, once for both calls of a PumpSwap first read', async () => {
    const h = harness();
    await answered(h, CURVE.want);
    assert.deepEqual(h.log, ['after:6000', 'call:3']);
    h.log.length = 0;
    await answered(h, POOL.want);
    assert.deepEqual(h.log, ['after:6000', 'call:1', 'call:6']);
  });

  it('a curve read that never resolves ends null at the bound, counted as timeout', async () => {
    const h = harness();
    h.script.push(never);
    const before = h.reader.counts();
    const p = h.reader.read(CURVE.want, 0n as Slot, 'P0');
    await settle();
    h.fire();
    assert.equal(await p, null);
    assert.deepEqual(diff(before, h.reader.counts()).refused, { timeout: 1 });
  });

  it('a PumpSwap first read whose second call never resolves ends null at the same bound (both calls inside one bound)', async () => {
    const h = harness();
    h.script.push((keys) => Promise.resolve(okAnswer(keys.map((k) => h.chain.get(k) ?? null), SLOT)), never);
    const before = h.reader.counts();
    const p = h.reader.read(POOL.want, 0n as Slot, 'P1');
    await settle();
    assert.equal(h.calls.length, 2);
    assert.equal(h.timers.length, 1, 'one bound only');
    h.fire();
    assert.equal(await p, null);
    assert.deepEqual(diff(before, h.reader.counts()), { answered: 0, nearMulti: 0, refused: { timeout: 1 } });
  });

  it('(ADDED) when the bound fires during the first call of a PumpSwap first read, the second call is never made', async () => {
    const h = harness();
    const late = deferred<Result>();
    h.script.push(() => late.promise);
    const before = h.reader.counts();
    const p = h.reader.read(POOL.want, 0n as Slot, 'P1');
    await settle();
    h.fire();
    assert.equal(await p, null);
    late.resolve(okAnswer([POOL.accounts[0] ?? null], SLOT));
    await settle();
    assert.equal(h.calls.length, 1, 'no read after the bound');
    assert.deepEqual(diff(before, h.reader.counts()), { answered: 0, nearMulti: 0, refused: { timeout: 1 } });
  });

  it('the late answer is ignored entirely: no key cache (the next read learns again)', async () => {
    const h = harness();
    const late = deferred<Result>();
    h.script.push(() => late.promise);
    const p = h.reader.read(POOL.want, 0n as Slot, 'P1');
    await settle();
    h.fire();
    assert.equal(await p, null);
    late.resolve(okAnswer([POOL.accounts[0] ?? null], SLOT));
    await settle();
    h.calls.length = 0;
    await answered(h, POOL.want);
    assert.deepEqual(
      h.calls.map((c) => c.keys),
      [[POOL.want.pool], fullKeys(POOL)],
      'learned again: the pool alone first',
    );
  });

  it('the late answer is ignored entirely: no slot memory (a later read at a lower slot is accepted)', async () => {
    const h = harness();
    const late = deferred<Result>();
    h.script.push(() => late.promise);
    const p = h.reader.read(CURVE.want, 0n as Slot, 'P1');
    await settle();
    h.fire();
    assert.equal(await p, null);
    late.resolve(okAnswer(CURVE.accounts, 2_000n as Slot));
    await settle();
    h.slot.value = 1_500n as Slot;
    await answered(h, CURVE.want);
  });

  it('the late answer is ignored entirely: no note and no count for a late newer layout, nor for a late success', async () => {
    const h = harness();
    const newer = deferred<Result>();
    h.script.push(() => newer.promise);
    const before = h.reader.counts();
    const p = h.reader.read(CURVE.want, 0n as Slot, 'P0');
    await settle();
    h.fire();
    assert.equal(await p, null);
    const n = curveWorld({ curveLen: 207 });
    newer.resolve(okAnswer(n.accounts, SLOT));
    await settle();
    assert.deepEqual(h.notes, []);
    const good = deferred<Result>();
    h.script.push(() => good.promise);
    const p2 = h.reader.read(CURVE.want, 0n as Slot, 'P0');
    await settle();
    h.fire();
    assert.equal(await p2, null);
    good.resolve(okAnswer(CURVE.accounts, SLOT));
    await settle();
    assert.deepEqual(diff(before, h.reader.counts()), { answered: 0, nearMulti: 0, refused: { timeout: 2 } });
  });

  it('a late reject after the bound counts nothing more and does not escape', async () => {
    const h = harness();
    const late = deferred<Result>();
    h.script.push(() => late.promise);
    const before = h.reader.counts();
    const p = h.reader.read(CURVE.want, 0n as Slot, 'P1');
    await settle();
    h.fire();
    assert.equal(await p, null);
    late.reject(new Error('late'));
    await settle();
    assert.deepEqual(diff(before, h.reader.counts()).refused, { timeout: 1 });
  });

  it('the monotonic check: 6,000 ms of work is in time, 6,001 ms is a timeout', async () => {
    const h = harness();
    h.script.push((keys) => {
      h.mono.now += 6_000;
      return Promise.resolve(okAnswer(keys.map((k) => h.chain.get(k) ?? null), SLOT));
    });
    await answered(h, CURVE.want);
    h.script.push((keys) => {
      h.mono.now += 6_001;
      return Promise.resolve(okAnswer(keys.map((k) => h.chain.get(k) ?? null), SLOT));
    });
    await refusedAs(h, 'timeout', CURVE.want);
  });

  it('the monotonic check covers both calls of a PumpSwap first read (4,000 + 2,001 ms)', async () => {
    const h = harness();
    const slow =
      (ms: number): Answer =>
      (keys) => {
        h.mono.now += ms;
        return Promise.resolve(okAnswer(keys.map((k) => h.chain.get(k) ?? null), SLOT));
      };
    h.script.push(slow(4_000), slow(2_001));
    await refusedAs(h, 'timeout', POOL.want);
    const h2 = harness();
    h2.script.push(
      (keys) => {
        h2.mono.now += 4_000;
        return Promise.resolve(okAnswer(keys.map((k) => h2.chain.get(k) ?? null), SLOT));
      },
      (keys) => {
        h2.mono.now += 2_000;
        return Promise.resolve(okAnswer(keys.map((k) => h2.chain.get(k) ?? null), SLOT));
      },
    );
    await answered(h2, POOL.want);
  });

  it('a bound that fires after the read has ended changes nothing', async () => {
    const h = harness();
    await answered(h, CURVE.want);
    h.script.push(() => Promise.reject(new Error('down')));
    await refusedAs(h, 'error', CURVE.want);
    const before = h.reader.counts();
    h.fire();
    await settle();
    assert.deepEqual(diff(before, h.reader.counts()), { answered: 0, nearMulti: 0, refused: {} });
  });
});

describe('rule 4: a PumpSwap first read learns the keys from the pool account', () => {
  it('the first call asks for the pool alone, then the full read for the six keys in poolKeys order', async () => {
    const h = harness();
    await answered(h, POOL.want);
    assert.deepEqual(
      h.calls.map((c) => c.keys),
      [[POOL.want.pool], fullKeys(POOL)],
    );
  });

  it('a failed first call is read-failed: one call, never retried', async () => {
    const h = harness();
    h.script.push(() => Promise.resolve(failed));
    await refusedAs(h, 'read-failed', POOL.want);
    assert.equal(h.calls.length, 1);
  });

  it('learnPoolKeys refusals end the read under their code: missing, wrong-mint, quote-not-sol, malformed', async () => {
    const cases: readonly (readonly [PoolReadCode, Account | null])[] = [
      ['missing', null],
      ['wrong-mint', swapWorld({ pool: { baseMint: bytesOf(mintOf(7)) } }).accounts[0] ?? null],
      ['quote-not-sol', swapWorld({ pool: { quoteMint: keyBytes(62) } }).accounts[0] ?? null],
      ['malformed', acct(PROGRAM.pump, (POOL.accounts[0] ?? acct(PROGRAM.pump, new Uint8Array(1))).data)],
    ];
    for (const [code, pool] of cases) {
      const h = harness();
      h.script.push(() => Promise.resolve(okAnswer([pool], SLOT)));
      await refusedAs(h, code, POOL.want);
      assert.equal(h.calls.length, 1, `${code}: no full read`);
    }
  });

  it('a newer pool layout on the first call is newer, noted at P0 and P1 (pumpswap), not at P3', async () => {
    const newerPool = acct(PROGRAM.pumpswap, buildSwapPool(302, {}));
    for (const [priority, notes] of [
      ['P0', ['pumpswap']],
      ['P1', ['pumpswap']],
      ['P3', []],
    ] as const) {
      const h = harness();
      h.script.push(() => Promise.resolve(okAnswer([newerPool], SLOT)));
      await refusedAs(h, 'newer', POOL.want, 0n, priority);
      assert.deepEqual(h.notes, notes, priority);
    }
  });
});

describe('rule 4 and 7: the key cache (learned once, reused, at most 256 pools, LRU, dropped on a refusal)', () => {
  it('learned once, then reused: the second read is one call', async () => {
    const h = harness();
    await answered(h, POOL.want);
    h.calls.length = 0;
    await answered(h, POOL.want);
    assert.deepEqual(
      h.calls.map((c) => c.keys),
      [fullKeys(POOL)],
    );
  });

  it('256 other pools learned after a pool drop its keys: it learns again', async () => {
    const h = harness();
    const others = Array.from({ length: 256 }, (_v, i) => swapWorld({ index: i + 1 }));
    for (const w of others) {
      put(h.chain, w);
    }
    await answered(h, POOL.want);
    for (const w of others.slice(0, 255)) {
      await answered(h, w.want);
    }
    h.calls.length = 0;
    await answered(h, POOL.want);
    assert.equal(h.calls.length, 1, 'with 255 others the pool is still cached');
    await answered(h, nth(others, 255).want);
    h.calls.length = 0;
    await answered(h, nth(others, 0).want);
    assert.equal(h.calls.length, 2, 'the least recently used (the first other, not the pool read just before) was dropped');
    h.calls.length = 0;
    await answered(h, POOL.want);
    assert.equal(h.calls.length, 1, 'the pool, used recently, is still cached');
  });

  it('with 256 others learned in a row the first pool is dropped', async () => {
    const h = harness();
    const others = Array.from({ length: 256 }, (_v, i) => swapWorld({ index: i + 1 }));
    for (const w of others) {
      put(h.chain, w);
    }
    await answered(h, POOL.want);
    for (const w of others) {
      await answered(h, w.want);
    }
    h.calls.length = 0;
    await answered(h, POOL.want);
    assert.equal(h.calls.length, 2);
  });

  it('a PumpSwap refusal by poolReadOf (venue-disabled) drops the keys; the next read learns again and caches them again', async () => {
    const h = harness();
    await answered(h, POOL.want);
    const gc = POOL.keys[5];
    assert.ok(gc !== undefined);
    h.chain.set(gc, acct(PROGRAM.pumpswap, buildSwapGlobalConfig({ disableFlags: 1 })));
    h.calls.length = 0;
    await refusedAs(h, 'venue-disabled', POOL.want);
    assert.equal(h.calls.length, 1, 'the cached keys were used');
    const restored = POOL.accounts[5];
    assert.ok(restored);
    h.chain.set(gc, restored);
    h.calls.length = 0;
    await answered(h, POOL.want);
    assert.equal(h.calls.length, 2, 'dropped: learned again');
    h.calls.length = 0;
    await answered(h, POOL.want);
    assert.equal(h.calls.length, 1, 're-learned and cached');
  });

  it('cached keys are re-checked: a pool account naming another quote vault is malformed, the keys dropped, the new vault learned', async () => {
    const h = harness();
    await answered(h, POOL.want);
    const newVault = synthKey(0, SALT.other);
    const moved = swapWorld({ pool: { quoteVault: bytesOf(newVault) } });
    h.chain.set(POOL.want.pool, moved.accounts[0] ?? acct(PROGRAM.pumpswap, new Uint8Array(0)));
    h.chain.set(newVault, acct(PROGRAM.splToken, buildTokenAccount(165, { mint: bytesOf(POOL.learned.quoteMint), owner: bytesOf(POOL.want.pool), amount: 85_000_000_000n })));
    h.calls.length = 0;
    await refusedAs(h, 'malformed', POOL.want);
    assert.deepEqual(
      h.calls.map((c) => c.keys),
      [fullKeys(POOL)],
      'the old keys, from the cache',
    );
    h.calls.length = 0;
    await answered(h, POOL.want);
    assert.deepEqual(h.calls[0]?.keys, [POOL.want.pool]);
    assert.equal(h.calls[1]?.keys[2], newVault, 'the new quote vault, learned from the pool');
  });
});

describe('rule 5: the full read', () => {
  it('a failed full read is read-failed, never retried (curve; PumpSwap after learning)', async () => {
    const h = harness();
    h.script.push(() => Promise.resolve(failed));
    await refusedAs(h, 'read-failed', CURVE.want);
    assert.equal(h.calls.length, 1);
    const h2 = harness();
    h2.script.push((keys) => Promise.resolve(okAnswer(keys.map((k) => h2.chain.get(k) ?? null), SLOT)), () => Promise.resolve(failed));
    await refusedAs(h2, 'read-failed', POOL.want);
    assert.equal(h2.calls.length, 2);
  });

  it('an answer without a context slot is no-context', async () => {
    const h = harness();
    h.slot.value = null;
    await refusedAs(h, 'no-context', CURVE.want);
  });

  it('an answer with another number of accounts than keys is malformed', async () => {
    const h = harness();
    h.script.push(() => Promise.resolve(okAnswer(CURVE.accounts.slice(0, 2), SLOT)));
    await refusedAs(h, 'malformed', CURVE.want);
    h.script.push(() => Promise.resolve(okAnswer([...CURVE.accounts, null], SLOT)));
    await refusedAs(h, 'malformed', CURVE.want);
  });

  it('an emptied, finished curve (P157) is null and counted under curve-complete alone, once a read, at every priority, one call each and no note', async () => {
    const h = harness();
    put(h.chain, curveWorld({ curve: EMPTIED }));
    for (const priority of ['P0', 'P1', 'P3'] as const) {
      await refusedAs(h, COMPLETE, CURVE.want, 0n, priority);
    }
    assert.equal(h.calls.length, 3);
    assert.deepEqual(h.notes, []);
    const c = h.reader.counts();
    assert.deepEqual([c.answered, c.refused[COMPLETE], c.refused.malformed], [0, 3, 0]);
    await refusedAs(h, 'below-min', CURVE.want, 1_001n); // the slot is judged first, as for every refusal of the bytes
  });

  it('a finished curve that still has its reserves is read; a broken one is counted as malformed, not as curve-complete (P157)', async () => {
    const h = harness();
    put(h.chain, curveWorld({ curve: { complete: 1 } }));
    assert.equal((await answered(h, CURVE.want)).curve?.complete, true);
    for (const curve of [{ ...EMPTIED, complete: 0 }, { ...EMPTIED, virtualToken: 1n }, { ...EMPTIED, virtualQuote: 1n }, { ...EMPTIED, realToken: 1n }, { ...EMPTIED, realQuote: 1n }]) {
      put(h.chain, curveWorld({ curve }));
      await refusedAs(h, 'malformed', CURVE.want);
    }
  });

  it('a short answer is refused at rule 5, before rule 6: its context slot is not remembered', async () => {
    const h = harness();
    h.script.push(() => Promise.resolve(okAnswer(CURVE.accounts.slice(0, 2), 2_000n as Slot)));
    await refusedAs(h, 'malformed', CURVE.want);
    await answered(h, CURVE.want); // at SLOT (1,000), below the short answer's 2,000: not slot-back
  });
});

describe('rule 6: minSlot and the per-pool slot memory (C2)', () => {
  it('a context slot below minSlot is below-min; at minSlot it reads', async () => {
    const h = harness();
    await refusedAs(h, 'below-min', CURVE.want, 1_001n);
    await answered(h, CURVE.want, 1_000n);
  });

  it('a context slot below the last one accepted for the pool is slot-back; equal or higher reads', async () => {
    const h = harness();
    await answered(h, CURVE.want);
    h.slot.value = 999n as Slot;
    await refusedAs(h, 'slot-back', CURVE.want);
    h.slot.value = 1_000n as Slot;
    await answered(h, CURVE.want);
    h.slot.value = 1_200n as Slot;
    await answered(h, CURVE.want);
    h.slot.value = 1_100n as Slot;
    await refusedAs(h, 'slot-back', CURVE.want);
  });

  it('the memory is per pool: another pool at a lower slot reads', async () => {
    const h = harness();
    await answered(h, CURVE.want);
    h.slot.value = 500n as Slot;
    await answered(h, POOL.want);
  });

  it('below-min is checked before slot-back, and a below-min slot is not remembered', async () => {
    const h = harness();
    await answered(h, CURVE.want);
    h.slot.value = 900n as Slot;
    await refusedAs(h, 'below-min', CURVE.want, 950n);
    const h2 = harness();
    h2.slot.value = 1_500n as Slot;
    await refusedAs(h2, 'below-min', CURVE.want, 2_000n);
    h2.slot.value = 1_400n as Slot;
    await answered(h2, CURVE.want);
  });

  it('a slot that passed rule 6 is remembered even when poolReadOf then refuses the read', async () => {
    const h = harness();
    const curveKey = curveKeys(CURVE)[1];
    assert.ok(curveKey !== undefined);
    h.chain.set(curveKey, acct(PROGRAM.pumpFees, buildFeeConfig({ flat: [1n, 95n, 30n] })));
    await refusedAs(h, 'fee-unexpected', CURVE.want);
    const good = CURVE.accounts[1];
    assert.ok(good);
    h.chain.set(curveKey, good);
    h.slot.value = 999n as Slot;
    await refusedAs(h, 'slot-back', CURVE.want);
  });

  it('at most 4,096 pools are remembered: with 4,097 the oldest is dropped, the second oldest kept', async () => {
    const curveBytes = CURVE.accounts[0];
    assert.ok(curveBytes);
    const pools = Array.from({ length: 4_097 }, (_v, i) => {
      const mint = mintOf(i + 1);
      return { venue: 'pump-curve' as const, pool: curvePda(mint), mint };
    });
    const h = harness();
    for (const w of pools) {
      h.chain.set(w.pool, curveBytes);
    }
    for (const w of pools) {
      const r = await h.reader.read(w, 0n as Slot, 'P3');
      assert.ok(r !== null);
    }
    h.slot.value = 999n as Slot;
    // pools[1] to pools[4,096] are the 4,096 newest: the second oldest is still remembered (a cap of 4,095 would drop it)
    await refusedAs(h, 'slot-back', nth(pools, 1));
    await answered(h, nth(pools, 0), 0n, 'P3');
  });

  it('a context slot above 2^63 - 1 is malformed BEFORE the memory (R2 part 3, security 1): an honest read then answers', async () => {
    for (const wild of [1n << 63n, (1n << 64n) - 1n, 1n << 64n]) {
      const h = harness();
      h.slot.value = wild as Slot;
      await refusedAs(h, 'malformed', CURVE.want);
      h.slot.value = 1_000n as Slot;
      await answered(h, CURVE.want); // the wild slot was never remembered: not slot-back
    }
    const h = harness();
    h.slot.value = ((1n << 63n) - 1n) as Slot; // the largest slot is a slot: it reads, and is remembered
    await answered(h, CURVE.want);
    h.slot.value = 1_000n as Slot;
    await refusedAs(h, 'slot-back', CURVE.want);
  });

  /** One answer from the chain at `at`, judged or not by the client (C2: no feed slot to judge it against). */
  const scripted = (h: Harness, at: bigint, judged: boolean): void => {
    h.script.push((keys) => Promise.resolve({ ...okAnswer(keys.map((k) => h.chain.get(k) ?? null), at as Slot), judged }));
  };

  it('only a judged slot is remembered (R2 part 3, risk 1): a wild unjudged slot never locks the pool', async () => {
    const h = harness();
    scripted(h, 9_000_000_000n, false);
    await answered(h, CURVE.want); // the read itself is answered (the memory had nothing lower)
    scripted(h, 1_001n, true);
    await answered(h, CURVE.want); // not slot-back: 9e9 was not remembered
    scripted(h, 1_002n, true);
    await answered(h, CURVE.want);
    scripted(h, 1_001n, true);
    await refusedAs(h, 'slot-back', CURVE.want); // 1,002 was judged, so it was remembered
  });

  it('every answer, judged or not, is still compared with the memory: an unjudged slot below it is slot-back', async () => {
    const h = harness();
    await answered(h, CURVE.want); // judged, at 1,000
    scripted(h, 999n, false);
    await refusedAs(h, 'slot-back', CURVE.want);
    scripted(h, 1_000n, false);
    await answered(h, CURVE.want);
    scripted(h, 1_500n, false); // not remembered
    await answered(h, CURVE.want);
    scripted(h, 1_200n, true); // above the remembered 1,000
    await answered(h, CURVE.want);
  });

  it('a judged field that is not exactly true counts as unjudged (fail closed: nothing remembered)', async () => {
    for (const odd of [undefined, 1, 'true', null]) {
      const h = harness();
      h.script.push((keys) => Promise.resolve({ ...okAnswer(keys.map((k) => h.chain.get(k) ?? null), 5_000n as Slot), judged: odd } as unknown as Result));
      await answered(h, CURVE.want);
      await answered(h, CURVE.want); // at 1,000: 5,000 was not remembered
    }
  });
});

describe('rule 7: poolReadOf refusals, and newer noted at P0 and P1 only (C49)', () => {
  it('a newer curve is newer at every priority, noted (pump-curve) at P0 and P1, never at P3', async () => {
    const n = curveWorld({ curveLen: 207 });
    for (const [priority, notes] of [
      ['P0', ['pump-curve']],
      ['P1', ['pump-curve']],
      ['P3', []],
    ] as const) {
      const h = harness();
      h.chain.set(CURVE.want.pool, n.accounts[0] ?? acct(PROGRAM.pump, new Uint8Array(0)));
      await refusedAs(h, 'newer', CURVE.want, 0n, priority);
      assert.deepEqual(h.notes, notes, priority);
    }
  });

  it('a newer PumpSwap FeeConfig on the full read is noted as pumpswap at P0', async () => {
    const h = harness();
    const fc = POOL.keys[4];
    assert.ok(fc !== undefined);
    h.chain.set(fc, acct(PROGRAM.pumpFees, buildFeeConfig({}, 4_098)));
    await refusedAs(h, 'newer', POOL.want, 0n, 'P0');
    assert.deepEqual(h.notes, ['pumpswap']);
  });

  it('a VenueNotes that throws is swallowed: the read is null, counted as newer, never a rejection', async () => {
    const h = harness({
      notes: () => {
        throw new Error('notes down');
      },
    });
    h.chain.set(CURVE.want.pool, curveWorld({ curveLen: 207 }).accounts[0] ?? acct(PROGRAM.pump, new Uint8Array(0)));
    await refusedAs(h, 'newer', CURVE.want, 0n, 'P0');
    assert.deepEqual(h.notes, ['pump-curve']);
  });

  it('other refusals are counted under their code and noted nowhere', async () => {
    const h = harness();
    h.chain.set(CURVE.want.pool, acct(PROGRAM.pump, buildCurve(206, { quoteMint: keyBytes(2) })));
    await refusedAs(h, 'quote-not-sol', CURVE.want, 0n, 'P0');
    h.chain.set(CURVE.want.pool, acct(PROGRAM.pumpswap, buildCurve(206, { quoteMint: null })));
    await refusedAs(h, 'malformed', CURVE.want, 0n, 'P0');
    h.chain.delete(CURVE.want.pool);
    await refusedAs(h, 'missing', CURVE.want, 0n, 'P0');
    assert.deepEqual(h.notes, []);
  });
});

describe('C48: a P3 read that fails is just null', () => {
  it('a failed P3 read: null, counted once as read-failed, no note, no retry, no rejection', async () => {
    const h = harness();
    h.script.push(() => Promise.resolve({ ok: false, failure: { kind: 'denied', reason: 'shed', retryAtMs: 0 } } as unknown as Result));
    await refusedAs(h, 'read-failed', CURVE.want, 0n, 'P3');
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]?.opts['feature'], 'twins');
    assert.deepEqual(h.notes, []);
  });
});

describe('rule 9: success', () => {
  it('a curve read is poolReadOf\'s read: frozen, passing checkedRead; answered 1, nearMulti 1 (two near sets)', async () => {
    const h = harness();
    const r = await answered(h, CURVE.want, 0n, 'P0');
    assert.deepEqual(r, poolReadOf(CURVE.want, SLOT, CURVE.accounts, null));
    // the context slot (1,000) is at or below the curve's creation slot (layouts.ts: 478,988,515): the tax twins are in
    assert.deepEqual(setOf(r.fees.near), ['0/195/30', '0/195/77', '0/95/30', '0/95/77']);
    const c = h.reader.counts();
    assert.equal(c.answered, 1);
    assert.equal(c.nearMulti, 1);
  });

  it('one near set does not count in nearMulti', async () => {
    const h = harness();
    h.chain.set(CURVE.want.pool, acct(PROGRAM.pump, buildCurve(206, { quoteMint: null, creatorFeeBps: 0n, createdAtSlot: 0n })));
    const r = await answered(h, CURVE.want);
    assert.equal(r.fees.near.length, 1);
    assert.equal(h.reader.counts().nearMulti, 0);
    assert.equal(h.reader.counts().answered, 1);
  });

  it('a PumpSwap read is poolReadOf\'s read on the learned keys; nearMulti counts its two near sets', async () => {
    const h = harness();
    const r = await answered(h, POOL.want, 0n, 'P3');
    assert.deepEqual(r, poolReadOf(POOL.want, SLOT, POOL.accounts, POOL.learned));
    assert.equal(r.effectiveQuote, 88_000_000_000n);
    assert.equal(h.reader.counts().nearMulti, 1);
  });
});

describe('errors: a client or clock that throws is error; the reader never throws, rejects, retries or reads anything else', () => {
  it('a client call that throws, or rejects, is error; one call each', async () => {
    const h = harness();
    h.script.push(() => {
      throw new Error('sync');
    });
    await refusedAs(h, 'error', CURVE.want);
    h.script.push(() => Promise.reject(new Error('async')));
    await refusedAs(h, 'error', CURVE.want);
    h.script.push(() => Promise.reject(new Error('first call')));
    await refusedAs(h, 'error', POOL.want);
    assert.equal(h.calls.length, 3);
  });

  it('timers.after or mono.nowMs that throws is error, never a rejection', async () => {
    const h = harness({
      timers: {
        after: () => {
          throw new Error('timers');
        },
      },
    });
    await refusedAs(h, 'error', CURVE.want);
    const h2 = harness({
      mono: {
        nowMs: () => {
          throw new Error('mono');
        },
      },
    });
    await refusedAs(h2, 'error', CURVE.want);
  });

  it('a strange answer (value null, a getter that throws) is null, counted under exactly one code', async () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const strange: Answer[] = [
      () => Promise.resolve({ ok: true, value: null, contextSlot: SLOT, latencyMs: 1, judged: true } as unknown as Result),
      () => Promise.resolve(Object.defineProperty({ ok: true, contextSlot: SLOT, latencyMs: 1, judged: true }, 'value', { get: boom }) as unknown as Result),
      () => Promise.resolve(new Proxy({}, { get: boom }) as unknown as Result),
      () => Promise.resolve(null as unknown as Result),
    ];
    for (const s of strange) {
      const h = harness();
      h.script.push(s);
      const { r, d } = await run(h, CURVE.want, 0n, 'P1');
      assert.equal(r, null);
      assert.equal(d.answered, 0);
      assert.equal(
        Object.values(d.refused).reduce((a, b) => a + b, 0),
        1,
        JSON.stringify(d.refused),
      );
    }
  });

  it('only the client\'s accounts is ever touched', async () => {
    const h = harness();
    await answered(h, CURVE.want);
    await answered(h, POOL.want);
    h.script.push(() => Promise.resolve(failed));
    await refusedAs(h, 'read-failed', CURVE.want);
    assert.deepEqual([...h.touched], ['accounts']);
  });

  it('every null is counted under exactly one code across a mixed run', async () => {
    const h = harness();
    const wants: unknown[] = [CURVE.want, POOL.want, null, { ...POOL.want, venue: 'raydium-cpmm' }, { ...CURVE.want, pool: keyOf(3) }];
    let nulls = 0;
    let oks = 0;
    for (const w of wants) {
      for (const pr of ['P0', 'P1', 'P3', 'P2']) {
        const r = await h.reader.read(w as ReadTarget, 0n as Slot, pr as 'P0');
        if (r === null) {
          nulls += 1;
        } else {
          oks += 1;
        }
      }
    }
    const c = h.reader.counts();
    assert.equal(c.answered, oks);
    assert.equal(
      Object.values(c.refused).reduce((a, b) => a + b, 0),
      nulls,
    );
  });
});

describe('readWhy: the read with its reason; read is the same without it (step 3k-3, PHASE3_DESIGN s.24.20)', () => {
  interface Asked {
    readonly want: unknown;
    readonly minSlot?: unknown;
    readonly priority?: 'P0' | 'P1' | 'P3';
  }
  const first = (w: { readonly accounts: Accounts }): Account => w.accounts[0] as Account;
  const at = (h: Harness, change: () => void): void => void h.script.push((keys) => (change(), Promise.resolve(okAnswer(keys.map((k) => h.chain.get(k) ?? null), SLOT))));
  /** One world per code: what goes wrong, and the read that meets it. */
  const WORLDS: Readonly<Record<PoolReadCode | 'good curve' | 'good pool', (h: Harness) => Asked | Promise<Asked>>> = {
    'good curve': () => ({ want: CURVE.want }),
    'good pool': () => ({ want: POOL.want, priority: 'P0' }),
    'venue-unsupported': () => ({ want: { ...POOL.want, venue: 'raydium-cpmm' } }),
    missing: (h) => (h.chain.delete(CURVE.want.pool), { want: CURVE.want }),
    newer: (h) => (h.chain.set(CURVE.want.pool, first(curveWorld({ curveLen: 207 }))), { want: CURVE.want, priority: 'P0' }),
    malformed: (h) => (h.chain.set(CURVE.want.pool, acct(PROGRAM.pumpswap, buildCurve(206, { quoteMint: null }))), { want: CURVE.want }),
    'quote-not-sol': (h) => (h.chain.set(CURVE.want.pool, acct(PROGRAM.pump, buildCurve(206, { quoteMint: keyBytes(2) }))), { want: CURVE.want }),
    'fee-unexpected': (h) => (h.chain.set(CURVE.keys[1] as Address, acct(PROGRAM.pumpFees, buildFeeConfig({ flat: [1n, 95n, 30n] }))), { want: CURVE.want }),
    'not-canonical': () => ({ want: { ...POOL.want, pool: keyOf(9) } }),
    'wrong-mint': () => ({ want: { ...CURVE.want, pool: curvePda(mintOf(5)) } }),
    'venue-disabled': (h) => (h.chain.set(POOL.keys[5] as Address, acct(PROGRAM.pumpswap, buildSwapGlobalConfig({ disableFlags: 1 }))), { want: POOL.want }),
    'curve-complete': (h) => (h.chain.set(CURVE.want.pool, acct(PROGRAM.pump, buildCurve(206, { ...EMPTIED, quoteMint: null }))), { want: CURVE.want }),
    'read-failed': (h) => (h.script.push(() => Promise.resolve(failed)), { want: CURVE.want }),
    timeout: (h) => (at(h, () => void (h.mono.now += 6_001)), { want: CURVE.want }),
    'below-min': () => ({ want: CURVE.want, minSlot: SLOT + 1n }),
    'slot-back': async (h) => {
      await answered(h, CURVE.want);
      h.slot.value = (SLOT - 1n) as Slot;
      return { want: CURVE.want };
    },
    'no-context': (h) => ((h.slot.value = null), { want: CURVE.want }),
    'bad-input': () => ({ want: null }),
    error: (h) => (h.script.push(() => Promise.reject(new Error('down'))), { want: CURVE.want }),
  };
  const ask = (h: Harness, how: 'read' | 'readWhy', a: Asked): Promise<unknown> => h.reader[how](a.want as ReadTarget, (a.minSlot ?? 0n) as Slot, a.priority ?? 'P1');

  for (const [name, world] of Object.entries(WORLDS)) {
    it(`${name}: both ask the client the same, count once under the same code and leave the same memory; the reason is said`, async () => {
      const [plain, why] = [harness(), harness()];
      const [a, b] = [await world(plain), await world(why)];
      const [was, wasWhy] = [plain.reader.counts(), why.reader.counts()];
      const got = (await ask(plain, 'read', a)) as PoolRead | null;
      const told = (await ask(why, 'readWhy', b)) as PoolReadWhy;
      const good = name.startsWith('good');
      assert.ok(Object.isFrozen(told));
      assert.deepEqual({ ...told }, good ? { read: got, judged: true } : { code: name });
      assert.equal(got !== null, good);
      const moved = diff(was, plain.reader.counts());
      assert.deepEqual([moved.answered, moved.refused], good ? [1, {}] : [0, { [name]: 1 }]);
      assert.deepEqual(diff(wasWhy, why.reader.counts()), moved, 'one count each (P: read counts again)');
      assert.deepEqual([why.calls, why.log, why.notes, [...why.touched]], [plain.calls, plain.log, plain.notes, [...plain.touched]]);
      // what each remembers: the slot of the pool and its learned keys, seen by the next read, one slot earlier
      for (const h of [plain, why]) {
        h.slot.value = (SLOT - 1n) as Slot;
        h.script.length = 0;
        h.calls.length = 0;
      }
      const target = { want: b.want === null ? CURVE.want : b.want };
      assert.deepEqual(await ask(why, 'readWhy', target), await ask(plain, 'readWhy', target));
      assert.deepEqual([why.calls, why.reader.counts()], [plain.calls, plain.reader.counts()]);
    });
  }

  it('every code of the reader has its world here', () => {
    assert.deepEqual(Object.keys(WORLDS).filter((k) => !k.startsWith('good')).sort(), [...POOL_READ_CODES].sort());
  });

  it('judged says what the client said of the slot, and is true for exactly true only (P: always true)', async () => {
    for (const [said, want] of [[true, true], [false, false], ['yes', false], [undefined, false]] as const) {
      const h = harness();
      h.script.push(() => Promise.resolve({ ...okAnswer(CURVE.accounts, SLOT), judged: said } as unknown as Result));
      const got = await h.reader.readWhy(CURVE.want, 0n as Slot, 'P1');
      assert.ok('read' in got, String(said));
      assert.equal(got.judged, want, String(said));
      assert.equal(checkedRead(got.read, CURVE.want) !== 'bad-read' && Object.isFrozen(got) && Object.isFrozen(got.read), true);
    }
  });

  it('it never throws, whatever it is given; the bound that fires is a timeout', async () => {
    const h = harness();
    const hostile = new Proxy({}, { get: () => { throw new Error('hostile'); } });
    for (const a of [{ want: hostile }, { want: undefined }, { want: CURVE.want, minSlot: -1n }, { want: CURVE.want, minSlot: 'x' }, { want: CURVE.want, priority: 'P2' as 'P1' }]) {
      assert.deepEqual({ ...((await ask(h, 'readWhy', a)) as object) }, { code: 'bad-input' });
    }
    h.script.push(never);
    const waiting = h.reader.readWhy(CURVE.want, 0n as Slot, 'P0');
    await settle();
    h.fire();
    assert.deepEqual({ ...(await waiting) }, { code: 'timeout' });
  });
});
