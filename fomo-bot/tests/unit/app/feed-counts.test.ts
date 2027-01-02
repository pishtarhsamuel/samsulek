// The counts of the live feed and of each provider's reads (docs/PHASE3_DESIGN.md s.24.40, step 3k-15d; C188): the meters alone,
// and the three log lines made of them. What the data plane feeds them is in data-plane-feeds.test.ts and data-plane-tip.test.ts.
//
// Planted bugs ("P:" in the titles): a bucket's edge one off; the last instead of the most; a feed ahead of the polls counted as
// late or as a negative; a look with the feed down in the buckets; the bot's own renewals told as the other side's cuts; the two
// providers' reads mixed up; a kind of failure left out of the line.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { feedLines, type FeedReport } from '../../../src/app/decisions.ts';
import { LATE_RULES, createFeedMeter, createReadMeter } from '../../../src/app/feed-counts.ts';
import type { ChainEventCode } from '../../../src/chain/events.ts';
import type { ChainFailure } from '../../../src/chain/rpc.ts';
import { slot } from '../../../src/core/solana.ts';
import { LOG_RULES } from '../../../src/ops/decision-log.ts';
import { isDeepFrozen } from '../venues/layouts.ts';

const TIP = 400_000_000n;
const NONE = { to10: 0, to50: 0, to150: 0, over: 0, most: null };
/** One of every kind there is: a new kind does not compile until it is here. */
const FAILURES: Readonly<Record<ChainFailure['kind'], ChainFailure>> = {
  unverified: { kind: 'unverified' }, 'wrong-cluster': { kind: 'wrong-cluster' }, blocked: { kind: 'blocked' }, shutdown: { kind: 'shutdown' }, timeout: { kind: 'timeout' }, transport: { kind: 'transport' },
  'too-large': { kind: 'too-large' }, denied: { kind: 'denied', reason: 'method-cap', retryAtMs: 1 }, 'rate-limited': { kind: 'rate-limited', retryAtMs: 1 }, http: { kind: 'http', status: 500 },
  'bad-response': { kind: 'bad-response', code: 'json' }, 'our-bug': { kind: 'our-bug', code: 400 }, 'node-behind': { kind: 'node-behind', code: -32016, nodeSlot: null },
  'not-readable': { kind: 'not-readable', code: -32004, permanent: false }, stale: { kind: 'stale', contextSlot: slot(1n) }, rpc: { kind: 'rpc', code: -1 },
};

describe('the meters', () => {
  it('how late, by the edges: to 10, to 50, to 150, over, and the most, not the last; ahead is not late (P)', () => {
    assert.deepEqual({ ...LATE_RULES }, { near: 10n, far: 50n, pad: 150n, cap: 1_000_000n });
    const m = createFeedMeter();
    assert.deepEqual(m.counts(), { live: 0, down: 0, unknown: 0, feed: NONE, trades: NONE });
    for (const behind of [0n, 10n, 11n, 50n, 51n, 150n, 151n, 900n, -5n]) {
      m.trade(TIP, TIP - behind);
    }
    assert.deepEqual(m.counts().trades, { to10: 3, to50: 2, to150: 2, over: 2, most: 900 });
    assert.deepEqual(m.counts().feed, NONE, 'the trades are not the feed');
    const ahead = createFeedMeter();
    ahead.trade(TIP, TIP + 7n);
    assert.deepEqual(ahead.counts().trades, { ...NONE, to10: 1, most: 0 });
  });

  it('an absurd slot of a node is told as 1,000,000 behind, a number the log takes (P: 2^62, which it refuses, and every later line with it)', () => {
    for (const [behind, told] of [[999_999n, 999_999], [1_000_000n, 1_000_000], [1_000_001n, 1_000_000], [2n ** 62n, 1_000_000]] as const) {
      const m = createFeedMeter();
      m.look(true, 2n ** 62n + 5n, 2n ** 62n + 5n - behind);
      m.trade(2n ** 62n + 5n, 2n ** 62n + 5n - behind);
      assert.deepEqual([m.counts().feed.most, m.counts().trades.most], [told, told], String(behind));
    }
  });

  it('a look: down counts nowhere else; live with a slot missing is unknown, and in no bucket (P)', () => {
    const m = createFeedMeter();
    m.look(false, TIP, TIP - 500n);
    m.look(false, null, null);
    m.look(true, null, TIP);
    m.look(true, TIP, null);
    m.look(true, TIP, TIP - 30n);
    m.look(true, TIP, TIP - 3n);
    const c = m.counts();
    assert.deepEqual(c, { live: 4, down: 2, unknown: 2, feed: { to10: 1, to50: 1, to150: 0, over: 0, most: 30 }, trades: NONE });
    assert.ok(isDeepFrozen(c));
    m.look(false, null, null);
    assert.equal(c.down, 2, 'counts given out do not change');
  });

  it('reads: the answered, and the failed by kind', () => {
    const m = createReadMeter();
    for (const f of [null, FAILURES.timeout, null, FAILURES.denied, FAILURES.timeout]) {
      m.end(f);
    }
    assert.deepEqual(m.counts(), { answered: 2, failed: { timeout: 2, denied: 1 } });
    assert.ok(isDeepFrozen(m.counts()));
  });
});

describe('the lines', () => {
  const AT = Date.UTC(2027, 0, 2, 9, 0, 0);
  const report = (events: Partial<Record<ChainEventCode, number>>, over: Partial<FeedReport> = {}): FeedReport => ({
    runMs: 600_999,
    health: { events: { 'chain-ws-down': 0, 'chain-ws-stall': 0, 'chain-ws-recycle': 0, 'chain-ws-share-recycle': 0, ...events } } as FeedReport['health'],
    feed: { live: 590, down: 10, unknown: 1, feed: { to10: 500, to50: 80, to150: 8, over: 1, most: 160 }, trades: NONE },
    reads: { answered: 300, failed: { 'rate-limited': 2, denied: 5 } },
    tip: { answered: 290, failed: {}, events: {} },
    ...over,
  });

  it('one for the feed and one for each provider: counts and fixed words, and nothing for a number that is not known', () => {
    const [feed, first, second, ...more] = feedLines(report({ 'chain-ws-down': 9, 'chain-ws-stall': 3, 'chain-ws-recycle': 2, 'chain-ws-share-recycle': 1 }), AT);
    const plain = { at: AT, kind: 'feed', mode: 'paper', ref: {} };
    assert.deepEqual(feed, {
      ...plain, codes: ['feed:stream'],
      nums: {
        runS: 600, live: 590, down: 10, unknown: 1, cut: 3, silent: 3, renewed: 2, overShare: 1, feedTo10: 500, feedTo50: 80, feedTo150: 8, feedOver: 1, feedMost: 160,
        tradesTo10: 0, tradesTo50: 0, tradesTo150: 0, tradesOver: 0,
      },
    });
    assert.deepEqual(first, { ...plain, codes: ['feed:reads', 'node:first'], nums: { answered: 300, rateLimited: 2, denied: 5 } });
    assert.deepEqual(second, { ...plain, codes: ['feed:reads', 'node:second'], nums: { answered: 290 } });
    assert.equal(more.length, 0);
  });

  it('a renewal of a connection that was not live yet is no cut, and never makes the number negative', () => {
    assert.equal(feedLines(report({ 'chain-ws-down': 1, 'chain-ws-recycle': 3 }), AT)[0]?.nums['cut'], 0);
  });

  it('every kind of failure at once still fits a line, each under a name of its own', () => {
    const m = createReadMeter();
    Object.values(FAILURES).forEach((f, i) => {
      for (let n = 0; n <= i; n += 1) {
        m.end(f);
      }
    });
    const nums = feedLines(report({}, { reads: m.counts() }), AT)[1]?.nums ?? {};
    const names = Object.keys(nums);
    assert.equal(names.length, Object.keys(FAILURES).length + 1);
    assert.ok(names.length <= LOG_RULES.maxNums && names.every((n) => /^[a-z][A-Za-z]{0,19}$/.test(n)), names.join());
    assert.deepEqual([nums['unverified'], nums['wrongCluster'], nums['badResponse'], nums['rpc']], [1, 2, 11, 16]);
  });
});
