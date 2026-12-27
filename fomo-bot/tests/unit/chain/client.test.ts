// The read client (docs/CHAIN_DESIGN.md s.3, s.4, s.5, s.8 and s.13, step 7e): the genesis lock, the
// commitment and encoding fixed on the wire, the minContextSlot mark that rises only with slots the feed
// accepts (review X, risk 1), went-back and staleness at 150 slots, slot reports to 'http' only, the
// request-size check before the budget, the settle in `finally` (a body 429 settled as 429), the events,
// the failure rules (review Y, risk 8) and the type that has no way to send. A fake transport answers
// from synthetic fixtures; the real budget governor runs on a hand clock. Written before src/chain/client.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBudgetGovernor, type BudgetGovernor, type Ticket } from '../../../src/chain/budget.ts';
import {
  AHEAD_SLOTS,
  createReadClient,
  FAILURE_RULES,
  STALE_SLOTS,
  type CallOpts,
  type ReadClient,
  AHEAD_RULES,
  CLOCK_LAG_SLOTS,
  type SlotReporter,
  type SlotView,
  type StreamRecycler,
} from '../../../src/chain/client.ts';
import { createSlotFeed, SLOT_FEED_DEFAULTS } from '../../../src/app/slots.ts';
import { rentFormula } from '../../../src/chain/decode.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import type { HttpOutcome, HttpRequest, HttpTransport } from '../../../src/chain/http.ts';
import { METHOD_TABLE, type ReadMethod } from '../../../src/chain/limits.ts';
import { MAINNET_GENESIS_HASH, PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import type { ChainFailure, ChainResult } from '../../../src/chain/rpc.ts';
import { base58Of, base64Of } from '../../../src/core/encode.ts';
import { parseLossless, stringifyLossless, type Json } from '../../../src/core/json.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import { guarded } from '../app/guarded.ts';

const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const FEED = 385_000_000n;
const NO_RATE = Object.freeze({ methodLimit: null, methodRemaining: null, retryAfterSec: null });
const P0: CallOpts = Object.freeze({ priority: 'P0', feature: 'exit-marks' });
const CLOCK: CallOpts = Object.freeze({ priority: 'P0', feature: 'clock' });
const WALL = 1_795_513_830_000;
const BLOCK_TIME = 1_795_513_826n;

// synthetic keys from bytes (the fixture scan allows no literal addresses)
const key = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n;
  return address(base58Of(b));
};

interface Sent {
  readonly id: bigint;
  readonly method: ReadMethod;
  readonly params: readonly Json[];
  readonly text: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

const ok200 = (bodyText: string, retryAfterSec: number | null = null): HttpOutcome => ({ kind: 'response', status: 200, rate: { ...NO_RATE, retryAfterSec }, bodyText, bytes: bodyText.length });
const result = (s: Sent, r: Json): HttpOutcome => ok200(`{"jsonrpc":"2.0","result":${stringifyLossless(r)},"id":${s.id}}`);
const nodeError = (s: Sent, code: number, data = ''): HttpOutcome => ok200(`{"jsonrpc":"2.0","error":{"code":${code},"message":"m"${data}},"id":${s.id}}`);

const ACCOUNT_DATA = Uint8Array.from({ length: 82 }, (_v, i) => i);
const accountJson = (): Json => ({ data: [base64Of(ACCOUNT_DATA), 'base64'], executable: false, lamports: 1_461_600n, owner: TOKEN_PROGRAM, rentEpoch: (1n << 64n) - 1n, space: 82n });

type Answer = (s: Sent, w: World) => HttpOutcome | Promise<HttpOutcome>;

interface World {
  client: ReadClient;
  sent: Sent[];
  events: ChainEvent[];
  reports: [string, unknown][];
  feed: bigint | null;
  contextSlot: bigint;
  apiVersion: string;
  mono: number;
  wall: number;
  wallThrows: boolean;
  blockTime: bigint | null;
  recycles: number;
  answer: Answer;
  codes(): string[];
  usage(bucket: string): number | undefined;
  cap(bucket: string): number | undefined;
}

/** The fixture answers, method by method, at the world's context slot. */
const fixtures: Answer = (s, w) => {
  switch (s.method) {
    case 'getGenesisHash':
      return result(s, MAINNET_GENESIS_HASH);
    case 'getSlot':
      return result(s, w.contextSlot);
    case 'getBlockHeight':
      return result(s, 350_000_000n);
    case 'getMultipleAccounts': {
      const keys = s.params[0] as readonly Json[];
      return result(s, { context: { apiVersion: w.apiVersion, slot: w.contextSlot }, value: keys.map((_k, i) => (i === 1 ? null : accountJson())) });
    }
    case 'getRecentPrioritizationFees':
      return result(s, [{ slot: w.contextSlot - 1n, prioritizationFee: 26_041n }, { slot: w.contextSlot - 2n, prioritizationFee: 0n }]);
    case 'getMinimumBalanceForRentExemption':
      return result(s, rentFormula(Number(s.params[0] as bigint)));
    case 'getBlockTime':
      return result(s, w.blockTime);
    default:
      throw new Error(`no fixture for ${s.method}`);
  }
};

function world(
  o: { tighten?: { maxRequestBytes?: number }; throwingSink?: boolean; budget?: BudgetGovernor; slots?: SlotReporter & SlotView; stream?: StreamRecycler } = {},
): World {
  const w = {
    sent: [] as Sent[],
    events: [] as ChainEvent[],
    reports: [] as [string, unknown][],
    feed: FEED as bigint | null,
    contextSlot: FEED,
    apiVersion: '4.4.0',
    mono: 1_000_000,
    wall: WALL,
    wallThrows: false,
    blockTime: BLOCK_TIME as bigint | null,
    recycles: 0,
    answer: fixtures,
  } as World;
  const sink = {
    event: (e: ChainEvent): void => {
      w.events.push(e);
      if (o.throwingSink === true) {
        throw new Error('the sink failed');
      }
    },
  };
  const mono = { nowMs: (): number => w.mono };
  const budget = o.budget ?? createBudgetGovernor({ provider: 'public-mainnet', mono, events: sink });
  const transport: HttpTransport = {
    post: (r: HttpRequest) => {
      const body = parseLossless(r.bodyText) as { readonly id: bigint; readonly method: ReadMethod; readonly params: readonly Json[] };
      const s: Sent = { id: body.id, method: body.method, params: body.params, text: r.bodyText, timeoutMs: r.timeoutMs, maxBytes: r.maxBytes };
      w.sent.push(s);
      return Promise.resolve(w.answer(s, w));
    },
  };
  w.client = createReadClient({
    endpoint: PUBLIC_MAINNET,
    transport,
    budget,
    mono,
    slots: o.slots ?? { report: (channel, s) => w.reports.push([channel, s]), currentSlot: () => w.feed },
    wall: {
      now: () => {
        if (w.wallThrows) {
          throw new Error('the clock failed');
        }
        return w.wall;
      },
    },
    stream: o.stream ?? {
      recycle: () => {
        w.recycles += 1;
      },
    },
    events: sink,
    ...(o.tighten === undefined ? {} : { tighten: o.tighten }),
  });
  w.codes = () => w.events.map((e) => e.code);
  w.usage = (bucket) => budget.usage().find((u) => u.bucket === bucket)?.used;
  w.cap = (bucket) => budget.usage().find((u) => u.bucket === bucket)?.cap;
  return w;
}

async function verified(o: Parameters<typeof world>[0] = {}): Promise<World> {
  const w = world(o);
  assert.deepEqual(await w.client.verifyCluster(), { ok: true, value: 'mainnet-beta', contextSlot: null, latencyMs: 0, judged: false });
  w.sent.length = 0;
  return w;
}

function failed<T>(r: ChainResult<T>): ChainFailure {
  assert.ok(!r.ok, `expected a failure, got ${JSON.stringify(r, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))}`);
  return r.failure;
}

function value<T>(r: ChainResult<T>): T {
  assert.ok(r.ok, `expected a value, got ${r.ok ? '' : JSON.stringify(r.failure)}`);
  return r.value;
}

describe('the genesis lock (s.8)', () => {
  it('every call is unverified, and sends nothing, until the genesis hash is mainnet-beta', async () => {
    const w = world();
    assert.equal(w.client.needsClusterCheck(), true);
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'unverified' });
    assert.deepEqual(failed(await w.client.accounts([key(1)], P0)), { kind: 'unverified' });
    assert.deepEqual(failed(await w.client.rentExemptMinimum(165, P0)), { kind: 'unverified' });
    assert.equal(w.sent.length, 0);
    assert.equal(w.usage('total'), 0, 'not even the budget was asked');
    assert.equal(value(await w.client.verifyCluster()), 'mainnet-beta');
    assert.deepEqual(w.sent.map((s) => [s.method, s.params]), [['getGenesisHash', []]]);
    assert.equal(w.client.needsClusterCheck(), false);
    assert.equal(value(await w.client.slot(P0)), FEED);
  });

  it('a failed check leaves it unverified; another hash latches wrong-cluster until a restart, with one event and no more requests', async () => {
    const w = world();
    w.answer = () => ({ kind: 'timeout', bytes: 0 });
    assert.deepEqual(failed(await w.client.verifyCluster()), { kind: 'timeout' });
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'unverified' });
    w.mono += 10_000; // getGenesisHash: one per 10 s
    w.answer = (s) => result(s, DEVNET);
    assert.deepEqual(failed(await w.client.verifyCluster()), { kind: 'wrong-cluster' });
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'wrong-cluster' });
    w.mono += 10_000;
    w.answer = fixtures; // even a right answer later changes nothing
    const before = w.sent.length;
    assert.deepEqual(failed(await w.client.verifyCluster()), { kind: 'wrong-cluster' });
    assert.equal(w.sent.length, before, 'latched: no request');
    assert.equal(w.client.needsClusterCheck(), false);
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-wrong-cluster'), [{ code: 'chain-wrong-cluster', provider: 'public-mainnet', method: 'getGenesisHash' }]);
    const v = world();
    v.answer = (s) => result(s, 5n);
    assert.deepEqual(failed(await v.client.verifyCluster()), { kind: 'bad-response', code: 'shape' }, 'not a hash at all: no latch');
    v.mono += 10_000;
    v.answer = fixtures;
    assert.equal(value(await v.client.verifyCluster()), 'mainnet-beta');
  });

  it('a check that lands after the latch cannot undo it (review Z, security 1)', async () => {
    // a budget that always grants, so two checks can be in flight at once (the real one allows 1 per 10 s)
    const always: BudgetGovernor = {
      acquire: () => Object.freeze({ ok: true, ticket: Object.freeze({ __ticket: 'budget-ticket' }) as Ticket }),
      settle: () => undefined,
      chargeStream: () => false,
      shedLevel: () => 0,
      usage: () => [],
    };
    const w = world({ budget: always });
    const waiting: ((o: HttpOutcome) => void)[] = [];
    w.answer = () => new Promise<HttpOutcome>((resolve) => waiting.push(resolve));
    const first = w.client.verifyCluster();
    const second = w.client.verifyCluster();
    await new Promise((r) => setImmediate(r));
    assert.equal(waiting.length, 2);
    const [a, b] = w.sent;
    (waiting[0] as (o: HttpOutcome) => void)(result(a as Sent, DEVNET)); // the wrong hash lands first
    assert.deepEqual(failed(await first), { kind: 'wrong-cluster' });
    (waiting[1] as (o: HttpOutcome) => void)(result(b as Sent, MAINNET_GENESIS_HASH)); // then the right one
    assert.deepEqual(failed(await second), { kind: 'wrong-cluster' }, 'still latched');
    w.answer = fixtures;
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'wrong-cluster' });
    assert.equal(w.sent.length, 2, 'no read was sent');
    assert.equal(w.events.filter((e) => e.code === 'chain-wrong-cluster').length, 1);
  });

  it('the check is due again after an hour; a wrong hash then latches too, while a failed re-check keeps the calls open', async () => {
    const w = await verified();
    w.mono += 3_599_999;
    assert.equal(w.client.needsClusterCheck(), false);
    w.mono += 1;
    assert.equal(w.client.needsClusterCheck(), true);
    w.answer = () => ({ kind: 'transport', bytes: 0 });
    assert.deepEqual(failed(await w.client.verifyCluster()), { kind: 'transport' });
    w.answer = fixtures;
    assert.equal(value(await w.client.slot(P0)), FEED, 'a re-check that could not run does not stop reads (exits)');
    assert.equal(w.client.needsClusterCheck(), true);
    w.mono += 10_000;
    w.answer = (s) => (s.method === 'getGenesisHash' ? result(s, DEVNET) : fixtures(s, w));
    assert.deepEqual(failed(await w.client.verifyCluster()), { kind: 'wrong-cluster' });
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'wrong-cluster' });
  });
});

describe('the wire: fixed commitment, encoding and limits (R6)', () => {
  it('every request says confirmed and base64 where it applies, minContextSlot always, and uses its method\'s timeout and byte cap', async () => {
    const w = await verified();
    await w.client.slot(P0);
    await w.client.blockHeight(P0);
    await w.client.accounts([key(1), key(2)], { ...P0, slice: { offset: 0, length: 82 } });
    await w.client.priorityFees(key(3), { priority: 'P2', feature: 'fees' });
    await w.client.rentExemptMinimum(165, { priority: 'P0', feature: 'rent' }); // its one per 10 s is P0's (s.5)
    const m = FEED; // the mark after the first read
    assert.deepEqual(
      w.sent.map((s) => s.text.replace(/"id":[0-9]+/, '"id":N')),
      [
        '{"jsonrpc":"2.0","id":N,"method":"getSlot","params":[{"commitment":"confirmed","minContextSlot":0}]}',
        `{"jsonrpc":"2.0","id":N,"method":"getBlockHeight","params":[{"commitment":"confirmed","minContextSlot":${m}}]}`,
        `{"jsonrpc":"2.0","id":N,"method":"getMultipleAccounts","params":[["${key(1)}","${key(2)}"],{"commitment":"confirmed","encoding":"base64","dataSlice":{"offset":0,"length":82},"minContextSlot":${m}}]}`,
        `{"jsonrpc":"2.0","id":N,"method":"getRecentPrioritizationFees","params":[["${key(3)}"]]}`,
        '{"jsonrpc":"2.0","id":N,"method":"getMinimumBalanceForRentExemption","params":[165,{"commitment":"confirmed"}]}',
      ],
    );
    for (const s of w.sent) {
      assert.equal(s.timeoutMs, METHOD_TABLE[s.method].timeoutMs);
      assert.equal(s.maxBytes, METHOD_TABLE[s.method].maxResponseBytes);
    }
    const ids = w.sent.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length, 'a fresh id for every request');
  });

  it('call options are checked: a priority P0 to P4 and a known feature', async () => {
    const w = await verified();
    for (const bad of [{ priority: 'P5', feature: 'exit-marks' }, { priority: 'P0', feature: 'nope' }, {}, null] as unknown[]) {
      await assert.rejects(w.client.slot(bad as CallOpts), TypeError);
    }
    assert.equal(w.sent.length, 0);
  });
});

describe('reads never go backwards (s.5; review X, risk 1)', () => {
  it('the mark rises only with slots the feed accepts: one wild answer cannot make every honest node look behind', async () => {
    const w = await verified();
    w.contextSlot = FEED + 100n; // a node ahead of the feed, within reach
    assert.ok(value(await w.client.accounts([key(1)], P0)));
    w.contextSlot = FEED; // honest nodes, at the feed's slot
    assert.ok(value(await w.client.accounts([key(1)], P0)), 'an honest read still succeeds');
    assert.ok(w.sent[1]?.text.includes(`"minContextSlot":${FEED}}`), 'the mark stopped at the feed');
    w.feed = FEED + 60n; // the feed moved on: the next context slot raises the mark, up to it
    w.contextSlot = FEED + 55n;
    await w.client.slot(P0);
    await w.client.blockHeight(P0);
    assert.ok(w.sent[3]?.text.includes(`"minContextSlot":${FEED + 55n}}`));
  });

  it('the mark is never above the feed: it follows the feed down, and is 0 while the feed has no slot (review Z, risk 3)', async () => {
    const w = await verified();
    await w.client.slot(P0); // mark: FEED
    w.feed = FEED - 40n; // the feed was corrected downward
    w.contextSlot = FEED - 40n;
    assert.ok((await w.client.blockHeight(P0)).ok);
    assert.ok(w.sent[1]?.text.includes(`"minContextSlot":${FEED - 40n}}`), 'sent at the feed, not above it');
    assert.ok((await w.client.slot(P0)).ok, 'an honest node at the feed is not behind and not went-back');
    w.feed = FEED - 45n; // down once more: account reads follow it too
    w.contextSlot = FEED - 45n;
    assert.ok((await w.client.accounts([key(1)], P0)).ok);
    assert.ok(w.sent.at(-1)?.text.includes(`"minContextSlot":${FEED - 45n}}`), 'accounts sent at the feed');
    w.sent.splice(3); // keep the indexes below as they were
    w.feed = null; // the feed lost the slot (an outage, or back to its cold start)
    w.contextSlot = FEED + 50n;
    assert.ok((await w.client.slot(P0)).ok, 'nothing to judge against: the answer is used');
    assert.ok(w.sent[3]?.text.includes('"minContextSlot":0}'), 'no mark without a feed slot');
    await w.client.blockHeight(P0);
    assert.ok(w.sent[4]?.text.includes('"minContextSlot":0}'), 'and it does not rise while the feed has none');
  });

  it(`an answer more than ${AHEAD_SLOTS} slots ahead of a known feed is refused, never used or reported (review Z, risk 4)`, async () => {
    assert.equal(AHEAD_SLOTS, 150n);
    const w = await verified();
    w.contextSlot = FEED + 151n;
    assert.deepEqual(failed(await w.client.accounts([key(1)], P0)), { kind: 'bad-response', code: 'ahead' });
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'bad-response', code: 'ahead' });
    // reported, so the feed's agreement rule sees it (review AA, risk 1), but never used, and the mark stays
    assert.deepEqual(w.reports, [['http', FEED + 151n], ['http', FEED + 151n]]);
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-stale').map((e) => e.method), ['getMultipleAccounts', 'getSlot']);
    assert.ok(w.sent[1]?.text.includes('"minContextSlot":0}'), 'and the mark did not move');
    w.contextSlot = FEED + 150n; // exactly 150 ahead: still within reach
    assert.ok((await w.client.slot(P0)).ok);
    w.feed = null;
    w.contextSlot = FEED + 1_000_000n; // no feed slot: nothing to judge against
    assert.ok((await w.client.slot(P0)).ok);
  });

  it('with the real slot feed: one wild node at a cold start anchors the feed, and honest reads recover without a restart (review Z, risk 3)', async () => {
    const alerts: string[] = [];
    let wall = 1_700_000_000_000;
    const feed = createSlotFeed({ clock: guarded({ now: () => wall }), ...SLOT_FEED_DEFAULTS, alerts: { alert: (a) => alerts.push(a.code) } });
    const w = world({ slots: feed });
    let chain = 400_000_000n; // the honest nodes' confirmed slot
    let wild: bigint | null = null;
    let behind = 0;
    w.answer = (s) => {
      if (s.method === 'getGenesisHash') {
        return result(s, MAINNET_GENESIS_HASH);
      }
      const min = (s.params[0] as { readonly minContextSlot: bigint }).minContextSlot;
      if (wild !== null) {
        return result(s, wild);
      }
      if (min > chain) {
        behind += 1;
        return nodeError(s, -32016, `,"data":{"contextSlot":${chain}}`);
      }
      return result(s, chain);
    };
    assert.ok((await w.client.verifyCluster()).ok);
    const step = async (ms: number) => {
      w.mono += ms;
      wall += ms;
      chain += BigInt(Math.round(ms / 400));
      return w.client.slot(P0);
    };
    // a cold start with HTTP only: the same wild node answers twice, consistently (the feed's one-channel limit)
    wild = chain + 1_000_000n;
    await step(0);
    wild += 3n;
    await step(1_000);
    wild += 3n;
    await step(1_000);
    assert.equal(feed.currentSlot(), wild, 'the feed anchored on the wild node');
    wild = null; // from now on only honest nodes answer
    const results: boolean[] = [];
    for (let i = 0; i < 14; i += 1) {
      results.push((await step(2_000)).ok);
    }
    assert.ok(results.slice(0, 2).includes(true), 'an honest read succeeds within two steps, as soon as the wild slot is not fresh');
    assert.ok(results.slice(-4).every(Boolean), 'and honest reads keep succeeding');
    const now = feed.currentSlot();
    assert.ok(now !== null && now <= chain && now >= chain - 150n, `the feed recovered the honest slot (${now} against ${chain})`);
    assert.ok(behind <= 1, `at most one honest node was asked for the wild slot (${behind})`);
  });

  it('an answer below the minContextSlot sent is went-back, for a context and for getSlot itself (review Y, risk 8d); it is not used or reported', async () => {
    const w = await verified();
    await w.client.slot(P0); // mark: FEED
    w.reports.length = 0;
    w.contextSlot = FEED - 1n;
    assert.deepEqual(failed(await w.client.accounts([key(1)], P0)), { kind: 'bad-response', code: 'went-back' });
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'bad-response', code: 'went-back' });
    assert.deepEqual(w.reports, []);
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-stale').map((e) => e.method), ['getMultipleAccounts', 'getSlot']);
    w.contextSlot = FEED; // equal to the mark: fine
    assert.ok(value(await w.client.accounts([key(1)], P0)));
  });

  it(`a context more than ${STALE_SLOTS} slots behind the feed is stale, never used or reported; exactly ${STALE_SLOTS} is fresh`, async () => {
    assert.equal(STALE_SLOTS, 150n);
    const w = await verified();
    w.feed = FEED + 151n;
    assert.deepEqual(failed(await w.client.accounts([key(1)], P0)), { kind: 'stale', contextSlot: FEED });
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'stale', contextSlot: FEED });
    assert.deepEqual(w.reports, []);
    assert.ok(w.codes().includes('chain-stale'));
    w.feed = FEED + 150n;
    const r = await w.client.accounts([key(1)], P0);
    assert.ok(r.ok && r.contextSlot === FEED);
    w.feed = null; // no feed slot: staleness cannot be judged here (DATA_STALE is the app's)
    assert.ok((await w.client.slot(P0)).ok);
  });

  it("reports go to 'http' only, never 'http-2' (R4): every slot() result and every read's context slot, and nothing else", async () => {
    const w = await verified();
    await w.client.slot(P0);
    await w.client.accounts([key(1)], P0);
    await w.client.blockHeight(P0);
    await w.client.priorityFees(key(2), P0);
    await w.client.rentExemptMinimum(0, P0);
    await w.client.verifyCluster();
    assert.deepEqual(w.reports, [['http', FEED], ['http', FEED]]);
  });
});

describe('the budget: asked first, always settled', () => {
  it('a request over the size cap is our bug, refused before the budget is asked (s.4)', async () => {
    const w = await verified({ tighten: { maxRequestBytes: 120 } });
    assert.deepEqual(failed(await w.client.accounts([key(1), key(2)], P0)), { kind: 'our-bug', code: 413 });
    assert.equal(w.sent.length, 0);
    assert.equal(w.usage('getMultipleAccounts'), 0);
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-our-bug'), [{ code: 'chain-our-bug', provider: 'public-mainnet', method: 'getMultipleAccounts' }]);
    assert.ok((await w.client.slot(P0)).ok, 'a small request still goes');
    for (const bad of [0, 49_153, 1.5]) {
      assert.throws(() => world({ tighten: { maxRequestBytes: bad } }), TypeError, 'only tightened, to a whole number');
    }
  });

  it('a denial is returned as denied, with its reason and time, and nothing is sent', async () => {
    const w = await verified();
    w.answer = () => ({ kind: 'response', status: 403, rate: NO_RATE, bodyText: null, bytes: 0 });
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'blocked' });
    const before = w.sent.length;
    const f = failed(await w.client.accounts([key(1)], P0));
    assert.equal(f.kind, 'denied');
    assert.ok(f.kind === 'denied' && f.reason === 'blocked' && f.retryAtMs === w.mono + 900_000);
    assert.equal(w.sent.length, before);
  });

  it('a body 429 closes the method like a status 429 (s.20): settled as 429', async () => {
    const w = await verified();
    w.answer = (s) => (s.method === 'getMultipleAccounts' ? nodeError(s, 429) : fixtures(s, w));
    assert.deepEqual(failed(await w.client.accounts([key(1)], P0)), { kind: 'rate-limited', retryAtMs: w.mono + 60_000 });
    const f = failed(await w.client.accounts([key(1)], P0));
    assert.ok(f.kind === 'denied' && f.reason === 'retry-after', 'the governor closed the method');
    assert.ok(w.codes().includes('chain-429'));
    assert.ok((await w.client.slot(P0)).ok, 'other methods stay open');
  });

  it('the ticket is settled even when the transport throws or rejects (a bug): the connection slot comes back', async () => {
    const w = await verified();
    w.answer = () => {
      throw new Error('transport bug');
    };
    await assert.rejects(w.client.slot(P0), /transport bug/);
    w.answer = () => Promise.reject(new Error('transport bug 2'));
    await assert.rejects(w.client.accounts([key(1)], P0), /transport bug 2/);
    assert.equal(w.usage('connections'), 0);
    w.answer = fixtures;
    assert.ok((await w.client.slot(P0)).ok);
  });

  it("the caller's priority reaches the governor: P2 cannot take P0's or P1's reserve, and a shed level refuses P4 (review Z, risk 1; step 3a)", async () => {
    const w = await verified();
    const p2: CallOpts = { priority: 'P2', feature: 'crowdflow' };
    for (let i = 0; i < 6; i += 1) {
      assert.ok((await w.client.accounts([key(1)], p2)).ok, `P2 read ${i + 1} of the 6 that are neither P0's nor P1's`);
    }
    const f = failed(await w.client.accounts([key(1)], p2));
    assert.ok(f.kind === 'denied' && f.reason === 'method-cap', 'the 7th P2 read is refused');
    assert.ok((await w.client.accounts([key(1)], { priority: 'P1', feature: 'safety' })).ok, "P1's reserve is still there for a vet");
    assert.ok((await w.client.accounts([key(1)], P0)).ok, "P0's reserve is still there for exits");
    // a 429 on another method raises the shed level to 1, which refuses P4
    w.answer = (s) => (s.method === 'getRecentPrioritizationFees' ? { kind: 'response', status: 429, rate: { ...NO_RATE, retryAfterSec: 30 }, bodyText: null, bytes: 0 } : fixtures(s, w));
    assert.equal(failed(await w.client.priorityFees(key(2), p2)).kind, 'rate-limited');
    w.mono += 10_000;
    const shed = failed(await w.client.accounts([key(1)], { priority: 'P4', feature: 'momentum' }));
    assert.ok(shed.kind === 'denied' && shed.reason === 'shed');
    assert.ok((await w.client.accounts([key(1)], p2)).ok, 'P2 is not shed at level 1');
  });

  it("the provider's rate headers and the bytes of every answer reach the governor, failed answers included (review Z, risk 2)", async () => {
    const w = await verified();
    const withRate = (s: Sent, rate: { methodLimit?: number; methodRemaining?: number }): HttpOutcome => {
      const o = fixtures(s, w) as HttpOutcome & { kind: 'response' };
      return { ...o, rate: { ...NO_RATE, ...rate } };
    };
    const d0 = w.usage('data') as number;
    let bytes = 0;
    w.answer = (s) => {
      const o = fixtures(s, w) as HttpOutcome & { kind: 'response' };
      bytes = o.bytes;
      return o;
    };
    assert.ok((await w.client.accounts([key(1)], P0)).ok);
    assert.ok(bytes > 0);
    assert.equal((w.usage('data') as number) - d0, bytes, 'a good answer is charged its bytes');
    assert.equal(w.cap('getMultipleAccounts'), 20);
    w.answer = (s) => withRate(s, { methodLimit: 12 });
    assert.ok((await w.client.accounts([key(1)], P0)).ok);
    assert.equal(w.cap('getMultipleAccounts'), 6, 'the header limit was learned: half of 12');
    w.answer = (s) => withRate(s, { methodRemaining: 0 });
    assert.ok((await w.client.accounts([key(1)], P0)).ok);
    const closed = failed(await w.client.accounts([key(1)], P0));
    assert.ok(closed.kind === 'denied' && closed.reason === 'retry-after', 'remaining 0 closed the method');
    const before = w.usage('data') as number;
    w.answer = () => ({ kind: 'too-large', bytes: 2_000_000 });
    assert.deepEqual(failed(await w.client.blockHeight(P0)), { kind: 'too-large' });
    assert.ok((w.usage('data') as number) >= before + 2_000_000, 'a stopped gzip bomb is charged what was read');
    w.answer = () => ({ kind: 'timeout', bytes: 300_000 });
    assert.deepEqual(failed(await w.client.blockHeight(P0)), { kind: 'timeout' });
    assert.ok((w.usage('data') as number) >= before + 2_300_000, 'a timeout is charged what it had read');
  });

  it('latency is the monotonic time the request took', async () => {
    const w = await verified();
    w.answer = (s) => {
      w.mono += 37;
      return fixtures(s, w);
    };
    const r = await w.client.slot(P0);
    assert.ok(r.ok && r.latencyMs === 37);
  });
});

describe('answers: values exactly, failures with their events', () => {
  it('accounts come back in key order, null for a missing one (never a zero account; review Y, risk 8a), with the context slot', async () => {
    const w = await verified();
    const r = await w.client.accounts([key(1), key(2), key(3)], P0);
    assert.ok(r.ok);
    assert.equal(r.contextSlot, FEED);
    assert.equal(r.value.length, 3);
    assert.equal(r.value[1], null);
    assert.equal(r.value[0]?.lamports, 1_461_600n);
    assert.deepEqual([...(r.value[2]?.data ?? [])], [...ACCOUNT_DATA]);
  });

  it('a sliced read end to end: the slice is sent, its bytes come back, and space stays the full length (review Z, risk 6)', async () => {
    const w = await verified();
    w.answer = (s) => {
      const config = s.params[1] as { readonly dataSlice?: { readonly offset: bigint; readonly length: bigint } };
      const slice = config.dataSlice;
      assert.ok(slice !== undefined, 'the slice was sent');
      const bytes = ACCOUNT_DATA.slice(Number(slice.offset), Number(slice.offset + slice.length));
      return result(s, { context: { apiVersion: '4.4.0', slot: FEED }, value: [{ ...(accountJson() as Record<string, Json>), data: [base64Of(bytes), 'base64'] }] });
    };
    const r = await w.client.accounts([key(1)], { ...P0, slice: { offset: 40, length: 8 } });
    assert.ok(r.ok);
    assert.equal(r.value[0]?.space, 82);
    assert.deepEqual([...(r.value[0]?.data ?? [])], [...ACCOUNT_DATA.slice(40, 48)]);
    w.answer = (s) => result(s, { context: { apiVersion: '4.4.0', slot: FEED }, value: [accountJson()] }); // the whole account, where a slice was asked
    assert.deepEqual(failed(await w.client.accounts([key(1)], { ...P0, slice: { offset: 40, length: 8 } })), { kind: 'bad-response', code: 'shape' });
  });

  it('an empty fee list comes back empty, never as a fee of 0 (review Y, risk 8a); fees come back sorted', async () => {
    const w = await verified();
    assert.deepEqual(value(await w.client.priorityFees(key(1), P0)), [{ slot: FEED - 2n, fee: 0n }, { slot: FEED - 1n, fee: 26_041n }]);
    w.answer = (s) => result(s, []);
    assert.deepEqual(value(await w.client.priorityFees(key(1), P0)), []);
  });

  it("rent: the chain's value always wins; a value off the formula fires chain-rent-formula", async () => {
    const w = await verified();
    assert.equal(value(await w.client.rentExemptMinimum(165, P0)), 754_475n); // the fake answers the formula: VERIFIED_FACTS s.17
    assert.ok(!w.codes().includes('chain-rent-formula'));
    w.mono += 10_000; // one per 10 s
    w.answer = (s) => result(s, 2_039_280n); // the old rate
    assert.equal(value(await w.client.rentExemptMinimum(165, P0)), 2_039_280n);
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-rent-formula'), [{ code: 'chain-rent-formula', provider: 'public-mainnet', method: 'getMinimumBalanceForRentExemption' }]);
  });

  it('a shape refused is chain-shape; our bug is chain-our-bug; a node behind and a missing block are plain failures', async () => {
    const w = await verified();
    w.answer = (s) => result(s, { context: { apiVersion: '4.4.0', slot: FEED }, value: [] });
    assert.deepEqual(failed(await w.client.accounts([key(1)], P0)), { kind: 'bad-response', code: 'count' });
    w.answer = (s) => result(s, 1.5 as unknown as Json);
    assert.deepEqual(failed(await w.client.blockHeight(P0)), { kind: 'bad-response', code: 'shape' });
    w.answer = (s) => ok200(`{"jsonrpc":"2.0","result":1,"id":${s.id + 1n}}`);
    assert.deepEqual(failed(await w.client.blockHeight(P0)), { kind: 'bad-response', code: 'id' });
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-shape').map((e) => e.method), ['getMultipleAccounts', 'getBlockHeight', 'getBlockHeight']);
    w.answer = (s) => nodeError(s, -32602);
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'our-bug', code: -32602 });
    assert.ok(w.codes().includes('chain-our-bug'));
    w.answer = (s) => result(s, -5n);
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'bad-response', code: 'shape' }, 'a slot that is no slot');
    assert.equal(w.events.at(-1)?.code, 'chain-shape');
    assert.deepEqual(w.reports, [], 'and nothing reported');
    const before = w.events.length;
    w.answer = (s) => nodeError(s, -32016, ',"data":{"contextSlot":384999999}');
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'node-behind', code: -32016, nodeSlot: 384_999_999n });
    w.answer = () => ({ kind: 'timeout', bytes: 0 });
    assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'timeout' });
    assert.equal(w.events.length, before, 'no event: the app counts these toward its breakers');
  });

  it('apiVersion: the first one is kept, each change fires one event, the version only in its plain form (review Y, security 8)', async () => {
    const w = await verified();
    await w.client.accounts([key(1)], P0);
    await w.client.accounts([key(1)], P0);
    assert.ok(!w.codes().includes('chain-api-version'));
    w.apiVersion = '4.5.0';
    await w.client.accounts([key(1)], P0);
    await w.client.accounts([key(1)], P0);
    w.apiVersion = '4.5.0-beta <script>';
    await w.client.accounts([key(1)], P0);
    assert.deepEqual(w.events.filter((e) => e.code === 'chain-api-version'), [
      { code: 'chain-api-version', provider: 'public-mainnet', method: 'getMultipleAccounts', apiVersion: '4.5.0' },
      { code: 'chain-api-version', provider: 'public-mainnet', method: 'getMultipleAccounts' },
    ]);
  });

  it('a sink that throws never stops a read', async () => {
    const w = await verified({ throwingSink: true });
    w.answer = (s) => result(s, 2_039_280n);
    assert.equal(value(await w.client.rentExemptMinimum(165, P0)), 2_039_280n);
    assert.ok(w.events.length > 0);
  });

  it('every result is frozen', async () => {
    const w = await verified();
    const r = await w.client.accounts([key(1)], P0);
    assert.ok(Object.isFrozen(r) && r.ok && Object.isFrozen(r.value));
    assert.ok(Object.isFrozen(await w.client.verifyCluster()));
    assert.ok(Object.isFrozen(w.client));
  });
});

/** Answers as the fixtures, but the finalized getSlot gives `finalized` (32 slots behind the tip by default). */
const withFinalized =
  (finalized: bigint = FEED - 32n): Answer =>
  (s, w) => {
    const c = s.params[0] as { readonly commitment?: string } | undefined;
    if (s.method === 'getSlot' && c?.commitment === 'finalized') {
      return result(s, finalized);
    }
    if (s.method === 'getBlockHeight' && c?.commitment === 'finalized') {
      return result(s, 349_999_990n);
    }
    return fixtures(s, w);
  };

describe('chainTime and finalizedBlockHeight (s.8, step 7g)', () => {
  it('chainTime reads the finalized slot, then that slot\'s block time, both at the priority given; wall and monotonic are read on receipt', async () => {
    const w = await verified();
    const inner = withFinalized();
    w.answer = (s, x) => {
      if (s.method === 'getBlockTime') {
        x.mono += 7; // the answer takes a while: the times are read when it is in
        x.wall += 7;
      }
      return inner(s, x);
    };
    const r = await w.client.chainTime(CLOCK);
    assert.deepEqual(r, { kind: 'time', slot: FEED - 32n, blockTimeMs: 1_795_513_826_000, wallAtMs: WALL + 7, monoAtMs: 1_000_007 });
    assert.ok(Object.isFrozen(r));
    assert.deepEqual(
      w.sent.map((s) => s.text.replace(/"id":[0-9]+/, '"id":N')),
      ['{"jsonrpc":"2.0","id":N,"method":"getSlot","params":[{"commitment":"finalized"}]}', `{"jsonrpc":"2.0","id":N,"method":"getBlockTime","params":[${FEED - 32n}]}`],
    );
  });

  it('the finalized slot is judged against the feed, then reported, and the mark follows it, as for every read (P299: finalized is as fresh as confirmed)', async () => {
    const w = await verified();
    w.answer = withFinalized();
    assert.equal((await w.client.chainTime(CLOCK)).kind, 'time');
    assert.deepEqual(w.reports, [['http', FEED - 32n]]);
    await w.client.blockHeight(P0);
    assert.ok(w.sent.at(-1)?.text.includes(`"minContextSlot":${FEED - 32n}}`), 'the mark rose to it');
    w.mono += 10_000;
    w.answer = withFinalized(FEED - 151n); // a node whose finalized slot is far behind the feed
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: { kind: 'stale', contextSlot: FEED - 151n } });
    w.mono += 10_000;
    w.answer = withFinalized(FEED + 151n); // or far ahead of it
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: { kind: 'bad-response', code: 'ahead' } });
    assert.deepEqual(w.reports, [['http', FEED - 32n], ['http', FEED + 151n]], 'a stale one is not; an ahead one is, as for every read (review AA, risk 1)');
    assert.equal(w.sent.filter((s) => s.method === 'getBlockTime').length, 1, 'no block time asked for a slot that was refused');
  });

  it(`only next to a feed that knows the slot, and only a finalized slot at most ${CLOCK_LAG_SLOTS} behind it: a lagging node gives no reading, never a false skew (review AB, risk 1 and security 1)`, async () => {
    assert.equal(CLOCK_LAG_SLOTS, 75n);
    const w = await verified();
    w.answer = withFinalized();
    w.feed = null; // a cold start, an outage, a slow slot, the moments after a recycle
    const before = w.events.length;
    const used = w.usage('total');
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'unjudged' });
    assert.equal(w.sent.length, 0, 'nothing asked: there is nothing to judge the answer against');
    assert.equal(w.usage('total'), used, 'nor the budget');
    assert.deepEqual(w.events.slice(before), [{ code: 'chain-time-none', provider: 'public-mainnet', method: 'getBlockTime' }]);
    w.feed = FEED;
    w.answer = withFinalized(FEED - 76n);
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'lagging' });
    assert.deepEqual(w.sent.map((s) => s.method), ['getSlot'], 'no block time asked for a slot too far behind');
    assert.equal(w.events.at(-1)?.code, 'chain-time-none');
    w.mono += 10_000;
    w.answer = withFinalized(FEED - 75n); // exactly 75 behind: about 30 s, still a reading
    assert.equal((await w.client.chainTime(CLOCK)).kind, 'time');
    w.mono += 10_000;
    const inner = withFinalized();
    w.answer = (s, x) => {
      x.feed = null; // the feed lost the slot while the finalized slot was read
      return inner(s, x);
    };
    const sent = w.sent.length;
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'unjudged' });
    assert.equal(w.sent.length, sent + 1, 'no block time asked once the feed has no slot');
  });

  it('no reading: null, a skipped or missing block (not-readable: no failure for RPC_ERRORS, review Z risk 7), an implausible time; each fires chain-time-none (P)', async () => {
    const w = await verified();
    const answers: [Answer, string][] = [
      [(s, x) => (s.method === 'getBlockTime' ? result(s, null) : withFinalized()(s, x)), 'null-time'],
      [(s, x) => (s.method === 'getBlockTime' ? result(s, 1_000n) : withFinalized()(s, x)), 'implausible'],
      [(s, x) => (s.method === 'getBlockTime' ? result(s, 7_258_118_401n) : withFinalized()(s, x)), 'implausible'],
    ];
    for (const code of [-32001, -32004, -32007, -32009, -32011, -32014, -32019]) {
      answers.push([(s, x) => (s.method === 'getBlockTime' ? nodeError(s, code) : withFinalized()(s, x)), 'not-readable']);
    }
    for (const [answer, why] of answers) {
      w.mono += 10_000; // getBlockTime: one per 10 s
      w.answer = answer;
      const before = w.events.length;
      assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why }, why);
      assert.deepEqual(w.events.slice(before), [{ code: 'chain-time-none', provider: 'public-mainnet', method: 'getBlockTime' }]);
    }
  });

  it('a failure is `failed` with its failure, which the app counts by FAILURE_RULES; nothing is sent before the genesis lock (P)', async () => {
    const u = world();
    assert.deepEqual(await u.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: { kind: 'unverified' } });
    assert.deepEqual(failed(await u.client.finalizedBlockHeight({ priority: 'P0', feature: 'expiry' })), { kind: 'unverified' });
    assert.equal(u.sent.length, 0, 'nothing is sent before the lock opens');
    const w = await verified();
    w.answer = (s, x) => (s.method === 'getBlockTime' ? { kind: 'timeout', bytes: 0 } : withFinalized()(s, x));
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: { kind: 'timeout' } });
    w.mono += 10_000;
    w.answer = () => ({ kind: 'transport', bytes: 0 }); // the finalized getSlot fails: no block time asked
    const sent = w.sent.length;
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: { kind: 'transport' } });
    assert.equal(w.sent.length, sent + 1);
    w.mono += 10_000;
    w.answer = withFinalized();
    assert.equal((await w.client.chainTime(CLOCK)).kind, 'time');
    const denied = await w.client.chainTime(CLOCK); // a second within 10 s: getBlockTime's one is spent
    assert.equal(denied.kind, 'none');
    assert.ok(denied.kind === 'none' && denied.why === 'failed' && denied.failure.kind === 'denied');
    w.mono += 10_000;
    w.answer = (s, x) => (s.method === 'getBlockTime' ? result(s, '1795513826') : withFinalized()(s, x));
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: { kind: 'bad-response', code: 'shape' } });
    w.mono += 10_000;
    w.answer = (s, x) => (s.method === 'getSlot' ? result(s, -5n) : withFinalized()(s, x)); // a finalized slot that is no slot
    const asked = w.sent.length;
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'failed', failure: { kind: 'bad-response', code: 'shape' } });
    assert.equal(w.sent.length, asked + 1, 'no block time asked');
    for (const [kind, rule] of [['timeout', 'RPC_ERRORS'], ['stale', 'DATA_STALE'], ['unverified', 'CLUSTER']] as const) {
      assert.equal(FAILURE_RULES[kind], rule);
    }
    assert.ok(!w.codes().includes('chain-time-none') && !u.codes().includes('chain-time-none'), 'a failure carries its own rule: no chain-time-none');
  });

  it('a wall clock that throws or gives no whole number gives no reading, never a guess', async () => {
    for (const bad of [Number.NaN, 1.5, 'x']) {
      const w = await verified();
      w.answer = withFinalized();
      w.wall = bad as number;
      assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'implausible' }, String(bad));
    }
    const t = await verified();
    t.answer = withFinalized();
    t.wallThrows = true;
    assert.deepEqual(await t.client.chainTime(CLOCK), { kind: 'none', why: 'implausible' }, 'a clock that throws');
  });

  it('finalizedBlockHeight says finalized, sends no minContextSlot, and is never reported (only provablyExpired uses it)', async () => {
    const w = await verified();
    w.answer = withFinalized();
    const r = await w.client.finalizedBlockHeight({ priority: 'P0', feature: 'expiry' });
    assert.equal(value(r), 349_999_990n);
    assert.equal(r.ok && r.contextSlot, null);
    assert.deepEqual(w.sent.map((s) => s.text.replace(/"id":[0-9]+/, '"id":N')), ['{"jsonrpc":"2.0","id":N,"method":"getBlockHeight","params":[{"commitment":"finalized"}]}']);
    assert.deepEqual(w.reports, []);
    await assert.rejects(w.client.finalizedBlockHeight({ priority: 'P9', feature: 'expiry' } as unknown as CallOpts), TypeError);
    await assert.rejects(w.client.chainTime({ priority: 'P0', feature: 'nope' } as unknown as CallOpts), TypeError);
  });

  it('finalized appears on the wire only in the two finalized reads', async () => {
    const w = await verified();
    w.answer = withFinalized();
    await w.client.slot(P0);
    await w.client.blockHeight(P0);
    await w.client.accounts([key(1)], P0);
    await w.client.priorityFees(key(3), P0);
    await w.client.rentExemptMinimum(165, P0);
    assert.ok(w.sent.every((s) => !s.text.includes('finalized')));
    await w.client.chainTime(CLOCK);
    await w.client.finalizedBlockHeight({ priority: 'P0', feature: 'expiry' });
    assert.deepEqual(
      w.sent.filter((s) => s.text.includes('finalized')).map((s) => s.method),
      ['getSlot', 'getBlockHeight'],
    );
  });
});

describe('a feed anchored behind the chain recovers (review AA, risk 1)', () => {
  it(`${AHEAD_RULES.count} answers ahead of the feed within ${AHEAD_RULES.windowMs / 1_000} s recycle the stream once; at most once per ${AHEAD_RULES.everyMs / 1_000} s`, async () => {
    assert.deepEqual(AHEAD_RULES, { count: 3, windowMs: 30_000, everyMs: 60_000 });
    assert.ok(AHEAD_RULES.everyMs >= AHEAD_RULES.windowMs, 'the answers before a recycle have aged out by the next');
    assert.ok(Object.isFrozen(AHEAD_RULES));
    const w = await verified();
    w.contextSlot = FEED + 151n;
    for (let i = 0; i < 2; i += 1) {
      assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'bad-response', code: 'ahead' });
      w.mono += 2_000;
    }
    assert.equal(w.recycles, 0, 'two are not enough');
    await w.client.slot(P0);
    assert.equal(w.recycles, 1, 'the third within 30 s');
    for (let i = 0; i < 3; i += 1) {
      w.mono += 2_000;
      await w.client.slot(P0);
    }
    assert.equal(w.recycles, 1, 'the count starts again after a recycle');
    w.mono += 60_000;
    for (let i = 0; i < 3; i += 1) {
      w.mono += 2_000;
      await w.client.slot(P0);
    }
    assert.equal(w.recycles, 2, 'a minute after the first, three more recycle again');
    const v = await verified();
    v.contextSlot = FEED + 151n;
    for (let i = 0; i < 4; i += 1) {
      await v.client.slot(P0);
      v.mono += 15_000; // 0, 15, 30 and 45 s: never three within 30 s
    }
    assert.equal(v.recycles, 0);
    const a = await verified();
    a.contextSlot = FEED + 151n;
    for (let i = 0; i < 3; i += 1) {
      await a.client.accounts([key(1)], P0); // any read that comes back ahead counts
      a.mono += 1_000;
    }
    assert.equal(a.recycles, 1);
  });

  it('a recycler that throws never stops a read', async () => {
    const w = await verified({
      stream: {
        recycle: () => {
          throw new Error('the stream failed');
        },
      },
    });
    w.contextSlot = FEED + 151n;
    for (let i = 0; i < 4; i += 1) {
      assert.deepEqual(failed(await w.client.slot(P0)), { kind: 'bad-response', code: 'ahead' });
      w.mono += 1_000;
    }
  });

  it('with the real slot feed: a stream on a node 500 slots behind anchors the feed; honest reads are ahead, the stream is recycled onto an honest node, and the feed and the reads recover', async () => {
    const alerts: string[] = [];
    let wall = 1_700_000_000_000;
    const feed = createSlotFeed({ clock: guarded({ now: () => wall }), ...SLOT_FEED_DEFAULTS, alerts: { alert: (a) => alerts.push(a.code) } });
    let lagging = true;
    let quietUntil = 0; // the reconnect: no stream reports for a moment
    let recycled = 0;
    const w = world({
      slots: feed,
      stream: {
        recycle: () => {
          recycled += 1;
          lagging = false;
          quietUntil = wall + 1_000;
        },
      },
    });
    let chain = 400_000_000n;
    w.answer = (s) => (s.method === 'getGenesisHash' ? result(s, MAINNET_GENESIS_HASH) : result(s, chain));
    assert.ok((await w.client.verifyCluster()).ok);
    const results: boolean[] = [];
    for (let tick = 0; tick < 75; tick += 1) {
      wall += 400;
      w.mono += 400;
      chain += 1n;
      if (wall >= quietUntil) {
        feed.report('stream', lagging ? chain - 500n : chain);
      }
      if (tick % 5 === 4) {
        results.push((await w.client.slot(P0)).ok); // every 2 s, as the exit loop polls
      }
    }
    assert.equal(recycled, 1, 'recycled once');
    assert.ok(!results.slice(0, 3).some(Boolean), 'while the feed lags, honest reads are refused ahead');
    assert.ok(results.slice(-5).every(Boolean), `and after the recycle they succeed (${results.join(',')})`);
    const now = feed.currentSlot();
    assert.ok(now !== null && now <= chain && now >= chain - 10n, `the feed holds the honest slot (${now} against ${chain})`);
  });
});

describe('what each failure means to the app (review Y, risk 8b)', () => {
  it('every failure kind has its rule: a breaker of RISK_POLICY s.8 or a named latch', () => {
    assert.deepEqual(FAILURE_RULES, {
      unverified: 'CLUSTER',
      'wrong-cluster': 'CLUSTER',
      blocked: 'PROVIDER_BLOCKED',
      shutdown: 'STOPPING',
      timeout: 'RPC_ERRORS',
      transport: 'RPC_ERRORS',
      'too-large': 'RPC_ERRORS',
      denied: 'RPC_ERRORS',
      'rate-limited': 'RPC_ERRORS',
      http: 'RPC_ERRORS',
      'bad-response': 'RPC_ERRORS',
      'our-bug': 'BUG',
      'node-behind': 'DATA_STALE',
      'not-readable': 'RPC_ERRORS',
      stale: 'DATA_STALE',
      rpc: 'RPC_ERRORS',
    });
    assert.ok(Object.isFrozen(FAILURE_RULES));
  });
});

describe('the type has no way to send (s.3)', () => {
  it('no send, sign or generic rpc member; ReadMethod has no sending method', () => {
    type NoSendMember = Extract<keyof ReadClient, `send${string}` | `sign${string}` | 'rpc' | 'request'>;
    type NoSendMethod = Extract<ReadMethod, `send${string}` | 'requestAirdrop'>;
    const members: [NoSendMember] extends [never] ? true : false = true;
    const methods: [NoSendMethod] extends [never] ? true : false = true;
    assert.ok(members && methods);
    const w = world();
    // @ts-expect-error: the read client cannot send
    assert.equal(w.client.sendTransaction, undefined);
    // @ts-expect-error: and has no generic door a send could pass through
    assert.equal(w.client.rpc, undefined);
    assert.deepEqual(Object.keys(w.client).sort(), [
      'accounts',
      'blockHeight',
      'chainTime',
      'finalizedBlockHeight',
      'needsClusterCheck',
      'priorityFees',
      'programAccounts',
      'provider',
      'recentSignatures',
      'rentExemptMinimum',
      'simulate',
      'slot',
      'transaction',
      'verifyCluster',
    ]);
    assert.equal(w.client.provider, 'public-mainnet');
  });
});

describe('step 3a: judged and ahead-of-feed (PHASE3_DESIGN s.3, C2, C16)', () => {
  it('a result is judged only when it had a context slot and the feed knew a slot to judge it against (P)', async () => {
    const w = await verified();
    const known = await w.client.accounts([key(1)], P0);
    assert.ok(known.ok && known.judged === true && known.contextSlot === FEED);
    w.mono += 1_000;
    w.feed = null; // a cold start, an outage: the answer's age is unknown
    const blind = await w.client.accounts([key(1)], P0);
    assert.ok(blind.ok && blind.judged === false && blind.contextSlot === FEED, 'still an answer, but no reading of its age');
    w.mono += 1_000;
    w.feed = FEED;
    const fees = await w.client.priorityFees(key(2), P0);
    assert.ok(fees.ok && fees.judged === false && fees.contextSlot === null, 'fees come by slot, with no context slot: never judged');
    const again = await w.client.accounts([key(1)], P0);
    assert.ok(again.ok && again.judged === true, 'judged again once the feed knows a slot');
    // a value with no context slot is never judged: the cluster check, a bare slot of the finalized reads
    const w2 = world();
    const v = await w2.client.verifyCluster();
    assert.ok(v.ok && v.judged === false);
    w2.answer = withFinalized();
    const h = await w2.client.finalizedBlockHeight(P0);
    assert.ok(h.ok && h.judged === false, 'no context slot');
    const s = await w2.client.slot(P0);
    assert.ok(s.ok && s.judged === true, 'a confirmed slot is its own context');
  });

  it('chainTime: the feed hears the finalized slot first, so one the chain has reached since the last word is a reading (P299) (P)', async () => {
    let feed = FEED;
    const heard: bigint[] = [];
    const slots = {
      report: (_c: unknown, s: unknown) => {
        heard.push(s as bigint);
        feed = (s as bigint) > feed ? (s as bigint) : feed;
      },
      currentSlot: () => feed,
    };
    const w = await verified({ slots: slots as never });
    heard.length = 0;
    w.answer = withFinalized(FEED + 8n);
    const r = await w.client.chainTime(CLOCK);
    assert.ok(r.kind === 'time' && r.slot === FEED + 8n);
    assert.deepEqual([heard, feed], [[FEED + 8n], FEED + 8n]);
  });

  it(`chainTime: a finalized slot above the feed's, when the feed does not take it, is no reading ('ahead-of-feed'); at the feed's slot it is one (P)`, async () => {
    const w = await verified();
    w.answer = withFinalized(FEED + 1n);
    const before = w.events.length;
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'ahead-of-feed' });
    assert.deepEqual(w.sent.map((x) => x.method), ['getSlot'], 'no block time asked for it');
    assert.deepEqual(w.events.slice(before), [{ code: 'chain-time-none', provider: 'public-mainnet', method: 'getBlockTime' }]);
    w.mono += 10_000;
    w.answer = withFinalized(FEED);
    assert.equal((await w.client.chainTime(CLOCK)).kind, 'time');
    w.mono += 10_000;
    w.answer = withFinalized(FEED + 150n); // within the client's ahead margin: once a reading, now refused
    assert.deepEqual(await w.client.chainTime(CLOCK), { kind: 'none', why: 'ahead-of-feed' });
    await w.client.blockHeight(P0);
    assert.ok(w.sent.at(-1)?.text.includes(`"minContextSlot":${FEED}}`), 'the mark never passes what the feed took');
  });
});
