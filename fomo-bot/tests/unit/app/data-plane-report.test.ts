// The data plane's two hours and its report (PHASE3_DESIGN s.21.2's DataPlaneReport, s.21.6, s.21.12's 3h-5 list; C20, P74,
// D13): what goes over the wire in two hours, what the numbers count, and that they are numbers and fixed codes only. The
// loops at work are in data-plane-loops.test.ts, whose header has the readings R270 to R276. The real parts over the fake
// provider of data-plane-world.ts: a hand clock, no network, no key. Written before createDataPlane exists (D14).
//
// Planted bugs (s.21.12's P marks, and more of the kind) and the tests that catch them:
// - a getTransaction, a simulation or a block height on the wire, a second logsSubscribe, FOMO's signer subscribed (P): 'two
//   hours';
// - a gap that was open counted again when it closes (P), or gaps counted by the event: 'gaps';
// - bytes of one connection, or of the notes alone: 'stream.bytes';
// - the upper of the middle two, every audit kept, a skipped audit counted as done: 'audits';
// - the minute left out, dated by its end, or taken as 60 s: 'the wall minutes';
// - a sample every 10 s, or of the whole coins alone: 'windows';
// - runMs from the construction, or running on after stop(): 'runMs';
// - a coin's address as a key (P), a tag, a signature: 'no address, no tag and no secret'.
//
// Readings:
// - R277: in the first cycle the marker's page can end before the feed knows a slot: that audit is 'feed-unknown'. The design
//   says nothing of it; the count is pinned only as one of the four.
// - R278: `minute(utcMs)` is any moment of the wall minute it counts (the book reads the hour only); its liveMs is what the
//   ticks saw, with 1 s of slack at each end (R270).
// - R279: a coin the flow book holds is in each sample once for each of the three windows, whatever its answer.
// - R781: s.24.32 lists `reconnects` among the sums, so a drop of the whole group counts once per connection, while its gaps
//   (new-generation, stream-down) count once: `drop()` here is the whole stream's.
// - R280: after stop() `health.breakers` may count on (openMs is "up to the moment of the call", s.21.2); all else stands.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as planeFile from '../../../src/app/data-plane.ts';
import type { DataPlaneReport } from '../../../src/app/data-plane.ts';
import { rentFormula } from '../../../src/chain/decode.ts';
import { GROUP_RULES } from '../../../src/chain/ws-group.ts';
import { assertNoAddress, assertNoSecrets } from '../../../src/core/redact.ts';
import { slot } from '../../../src/core/solana.ts';
import { FOMO } from '../../../src/fomo/addresses.ts';
import type { Baselines, MinuteCounts } from '../../../src/fomo/anchors.ts';
import type { SnapshotContext } from '../../../src/fomo/flow.ts';
import { addr } from '../fomo/flow-fixtures.ts';
import { leaksIn } from '../ingest/leak-scan.ts';
import { poolAnswer, poolOf } from '../ingest/notes-fixtures.ts';
import { acct } from '../ingest/pool-fixtures.ts';
import { bytesOf, world as vetWorld } from '../safety/vet-fixtures.ts';
import { isDeepFrozen } from '../venues/layouts.ts';
import { HOUR_UTC, M0, MINTS, MINUTE, TIMEOUT, USERS, heard, isClock, isPage, isPoll, nodeError, planeWorld, slotAt, spiedPlane, tagLike, traffic, type Knobs, type PlaneWorld } from './data-plane-world.ts';

const HOUR = 3_600_000;
const FEEDS = GROUP_RULES.feeds;
const mintAt = (i: number) => addr(MINTS[i] as Uint8Array);
const near = (got: number | null | undefined, from: number, to: number, what: string): void => {
  assert.ok(typeof got === 'number' && got >= from && got <= to, `${what}: ${String(got)} is not from ${String(from)} to ${String(to)}`);
};
async function started(ms: number, over: Partial<Knobs> & { readonly wall?: number } = {}): Promise<PlaneWorld> {
  const w = planeWorld(planeFile, over);
  w.plane.start();
  await w.until(ms);
  return w;
}
const servePool = (w: PlaneWorld, i: number): void => {
  w.chain.set(poolOf(i), acct(poolAnswer(i).owner as never, poolAnswer(i).data as Uint8Array));
};
const sum = (r: Readonly<Record<string, number>>): number => Object.values(r).reduce((a, b) => a + b, 0);

describe('two hours (s.21.12)', () => {
  it('only the reads of s.21.6 on the wire, each at its rate, and at the feed\'s provider two (s.24.39); one blockSubscribe per connection, for the marker alone; no P0 denial; after 10 minutes only FOMO_SIGNAL is open; two UTC hours make a baseline (C20, P74, C35)', async () => {
    const w = planeWorld(planeFile, { pageMax: 90, latency: 50 });
    const v = vetWorld({ index: 0 });
    for (const [k, a] of v.chain) {
      w.chain.set(k, a);
    }
    servePool(w, 5);
    w.plane.start();
    traffic(w, { fromMs: 1_000, toMs: 2 * HOUR, everyMs: 2_200, users: 12 }); // an audit needs 50 trades a cycle
    for (let at = 25_000; at < 2 * HOUR; at += 5 * MINUTE) {
      w.at(at, () => {
        w.trade({ pool: 5, user: USERS[20] as Uint8Array });
      });
      w.at(at + 100, () => {
        w.trade({ mint: bytesOf(v.mint), user: USERS[21] as Uint8Array });
      });
    }
    await w.until(599_000);
    assert.ok(w.plane.breakers.breakers().some((b) => b.name === 'RPC_ERRORS'), 'not before ten minutes');
    await w.until(601_100);
    assert.deepEqual(w.plane.breakers.breakers().map((b) => [b.name, b.until]), [['FOMO_SIGNAL', null]], 's.21.5: the first moment any entry could pass');
    assert.equal(w.plane.crowd(mintAt(0))?.evidence.baselineReady, false);
    await w.until(30 * MINUTE + 240); // 10 ms before a tick: the first feed is back 35 ms on (P300), so that tick sees none
    w.drop();
    await w.until(HOUR);
    const p = w.plane.safety.vet(v.request);
    await w.advance(1_000);
    const verdict = await p;
    assert.ok(typeof verdict === 'object' && verdict.reason === 'cost-rule', 'past the age, before the probe');
    await w.until(2 * HOUR);

    const methods = [...new Set(w.sent.map((s) => s.method))].sort();
    assert.deepEqual(methods, ['getBlockTime', 'getGenesisHash', 'getMinimumBalanceForRentExemption', 'getMultipleAccounts', 'getSignaturesForAddress', 'getSlot']);
    const n = (m: string): number => w.asked(m).length;
    near(n('getGenesisHash'), 2, 3, 'an hour apart');
    near(n('getBlockTime'), 23, 25, 'every 5 minutes');
    assert.equal(n('getBlockTime'), w.sent.filter(isClock).length);
    // P241, P242: each getSlot 1,700 to 1,800 ms after the one before it; a rent or a cluster check between them takes its own 150 ms
    const slots = w.asked('getSlot');
    near(slots.length, 4_000, 4_236, 'a poll or a clock try every 1.7 to 1.8 s');
    slots.slice(1).forEach((s, i) => {
      const before = slots[i]?.at ?? 0;
      const between = w.sent.some((x) => x.at > before && x.at < s.at && (x.method === 'getGenesisHash' || x.method === 'getMinimumBalanceForRentExemption'));
      near(s.at - before, 1_700, between ? 1_950 : 1_800, `getSlot at ${String(s.at - M0)}`);
    });
    // never above the slot the chain had; none is asked for only while the feed knows none
    for (const s of w.sent.filter(isPoll)) {
      const { minContextSlot, ...rest } = s.params[0] as { readonly minContextSlot: bigint };
      assert.deepEqual([s.params.length, rest], [1, { commitment: 'confirmed' }]);
      assert.ok(minContextSlot <= slotAt(s.at) && (minContextSlot > slotAt(s.at) - 15n || s.at < M0 + 10_000), String(minContextSlot));
    }
    assert.equal(n('getMinimumBalanceForRentExemption'), 3);
    near(n('getSignaturesForAddress'), 174, 180, 'three every 2 minutes');
    near(n('getMultipleAccounts'), 3, 4, 'the pool once (then it is known), and the vet: the programs and its batch');
    const pages = w.asked('getSignaturesForAddress');
    pages.slice(1).forEach((s, i) => {
      assert.ok(s.at - (pages[i]?.at ?? 0) >= 15_000, 'never two pages within 15 s');
    });

    assert.equal(w.sockets.length, 2 * FEEDS, 'the start and the drop');
    for (const s of w.sockets) {
      assert.deepEqual(s.sent, ['{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}', `{"jsonrpc":"2.0","id":2,"method":"blockSubscribe","params":[{"mentionsAccountOrProgram":"${FOMO.marker}"},{"commitment":"confirmed","encoding":"base64","transactionDetails":"full","maxSupportedTransactionVersion":1,"showRewards":false}]}`]);
    }
    // the feed's provider: is it our chain, and its slot, as often as the other's (P314)
    const tipSlots = w.tipSent.filter((s) => s.method === 'getSlot');
    near(w.tipSent.length - tipSlots.length, 2, 3, 'the cluster, an hour apart');
    assert.ok(w.tipSent.every((s) => (s.method === 'getSlot' ? isPoll(s) : s.method === 'getGenesisHash')));
    near(tipSlots.length, 3_950, 4_236, 'a poll every 1.7 to 1.9 s');
    const waits = tipSlots.slice(1).map((s, i) => s.at - (tipSlots[i]?.at ?? 0));
    assert.ok(Math.min(...waits) >= 1_700 && waits.filter((ms) => ms > 1_950).length <= 2 && Math.max(...waits) <= 3_100, `it waits for its place in the beat, once (P319): ${String(Math.max(...waits))}`);
    const both = [...w.sent.filter((s) => s.method === 'getSlot'), ...tipSlots].map((s) => s.at).sort((a, b) => a - b).filter((at) => at > M0 + 10_000);
    assert.ok(both.slice(1).every((at, i) => at - (both[i] ?? 0) <= 1_100), 'from then on a slot is asked for every 0.6 to 1.1 s (P319; P: in step)');

    const r = w.report();
    assert.equal(r.runMs, 2 * HOUR);
    assert.deepEqual(r.chain.denied, { P0: 0, P1: 0, P2: 0 });
    assert.deepEqual(r.chain.background.denied, {});
    assert.deepEqual([r.chain.read.failed, r.chain.background.failed, r.chain.simulations], [0, 0, 0]);
    assert.equal(r.chain.read.answered + r.chain.background.answered, w.sent.length, 'the reads of the first provider alone');
    assert.deepEqual(r.tip, { answered: w.tipSent.length, failed: {}, events: {} });
    assert.deepEqual(r.reads, { answered: w.sent.length, failed: {} });
    assert.equal(r.feed.live + r.feed.down, r.loops.health.steps, 'one look a second');
    near(r.feed.down, 1, 4, 'the start and the drop');
    assert.deepEqual([r.feed.feed.to10, r.feed.trades.to10], [r.feed.live - r.feed.unknown, r.ingest.notes], 'this feed is never late');
    assert.deepEqual(w.open(), ['FOMO_SIGNAL']);
    assert.deepEqual([r.stream.reconnects, r.gaps['new-generation'], r.gaps['stream-down']], [FEEDS, 1, 2], 'the start and the drop');
    near(w.listed.length - r.ingest.accepted, 0, 3, 'the trades of the moments with no connection');
    assert.deepEqual([r.ingest.legs.resolved, r.ingest.legs.unresolved, r.firstSeen], [1, 0, 5]);
    near(r.audits.done, 57, 60, 'an audit every 2 minutes');
    near(r.audits.lowestBps, 9_500, 10_000, 'the notes lost with the connection');
    assert.equal(r.audits.medianBps, 10_000);
    assert.ok(r.windows[15].audited > 0, "the audits excuse the drop's gap");
    assert.equal(r.windows[1]['gap-free'] > 300, true);
    assert.deepEqual([r.loops.tick.steps, r.loops.health.steps, r.loops.tick.throws + r.loops.health.throws + r.loops.p0.throws + r.loops.p3.throws + r.loops.tip.throws], [4 * 7_200 + 1, 7_201, 0]);
    assert.equal(w.plane.crowd(mintAt(0))?.evidence.baselineReady, true, 'two full UTC hours');
    near(w.plane.crowd(mintAt(0))?.evidence.auditAgeMs, 0, 121_000, 'the last audit');
    assert.equal(w.plane.rent.wsolHelperRent(), rentFormula(165));
    assert.deepEqual([w.latched, w.alerts.filter((a) => a.severity === 'bug' || a.severity === 'fatal')], [[], []]);
    assert.ok(r.stream.bytes === w.streamBytes() && isDeepFrozen(r));
  });
});

describe('the report (s.21.2)', () => {
  const GAPS = [
    'seq-jump', 'new-round', 'new-generation', 'shed', 'malformed', 'late-id', 'queue-dropped', 'oversize', 'logs-missing', 'stream-down', 'note-unreadable', 'stale-note', 'ahead-note', 'note-broken',
    'note-truncated', 'note-undecoded', 'over-limit', 'dedupe-overflow', 'pool-unresolved',
  ];
  const WHYS = ['gap-free', 'audited', 'pending', 'hard-gap', 'open-gap', 'slot-unknown', 'unaudited', 'too-few', 'coverage-low'];
  /** Every key of the parts this file makes, and the first level of those the others make; every leaf a number or null. */
  const shaped = (r: DataPlaneReport): void => {
    const keys = (o: object): readonly string[] => Object.keys(o).sort();
    const same = (o: object, want: readonly string[], what: string): void => {
      assert.deepEqual(keys(o), [...want].sort(), what);
    };
    same(r, ['runMs', 'chain', 'health', 'vets', 'pools', 'ingest', 'gaps', 'stream', 'feed', 'reads', 'tip', 'audits', 'windows', 'signal', 'sharedSuspectsHighest', 'firstSeen', 'clockAheadOfFeed', 'loops', 'alertsSuppressed'], 'the report');
    same(r.chain, ['read', 'denied', 'token', 'background', 'httpBytes', 'simulations'], 'chain');
    same(r.health, ['events', 'breakers'], 'health');
    same(r.vets, ['vets', 'passed', 'codes', 'lossBps', 'moveBps'], 'vets');
    same(r.pools, ['answered', 'nearMulti', 'refused'], 'pools');
    same(r.gaps, GAPS, 'gaps: every code but mint-evicted');
    same(r.stream, ['bytes', 'reconnects', 'shareRecycles'], 'stream');
    same(r.feed, ['live', 'down', 'unknown', 'feed', 'trades'], 'feed');
    for (const l of [r.feed.feed, r.feed.trades]) {
      same(l, ['to10', 'to50', 'to150', 'over', 'most'], 'lateness');
    }
    same(r.reads, ['answered', 'failed'], 'reads');
    same(r.tip, ['answered', 'failed', 'events'], 'tip');
    same(r.audits, ['done', 'skipped', 'lowestBps', 'medianBps', 'markerLimit'], 'audits');
    same(r.audits.skipped, ['feed-unknown', 'page-short', 'stream-down', 'unread'], 'skipped');
    same(r.windows, ['1', '5', '15'], 'windows');
    for (const w of [1, 5, 15] as const) {
      same(r.windows[w], WHYS, `windows ${String(w)}`);
    }
    same(r.signal, ['marker-silent', 'rate-low', 'ratio-moved', 'coverage-low', 'logs-missing', 'rate-unproven', 'drops-unmeasured'], 'signal');
    for (const s of Object.values(r.signal)) {
      same(s, ['opened', 'openMs'], 'a reason');
    }
    same(r.loops, ['tick', 'health', 'p0', 'p3', 'tip'], 'loops');
    for (const l of Object.values(r.loops)) {
      same(l, ['steps', 'throws', 'latestMs'], 'a loop');
    }
    const leaves = (v: unknown, at: string): void => {
      if (typeof v === 'object' && v !== null) {
        for (const [k, x] of Object.entries(v)) {
          leaves(x, `${at}.${k}`);
        }
        return;
      }
      assert.ok((v === null && /\.(?:lowestBps|medianBps|highest|most)$/.test(at)) || (typeof v === 'number' && Number.isFinite(v)), `${at}: ${String(v)}`);
    };
    leaves(r, 'report');
    assert.ok(isDeepFrozen(r), 'frozen in depth');
  };

  it("has exactly s.21.2's fields, from the start at 0 and after an hour's worth of trouble, frozen in depth; a report given is not changed by what comes after", async () => {
    const w = planeWorld(planeFile);
    const first = w.report();
    shaped(first);
    const zero = (v: unknown): number => (typeof v === 'object' && v !== null ? Object.values(v).reduce((a: number, x) => a + zero(x), 0) : Number(v));
    const { health, audits, ...rest } = first;
    assert.deepEqual([zero(rest), zero(health.events), zero({ ...audits, markerLimit: 0 }), audits.markerLimit, audits.lowestBps, audits.medianBps], [0, 0, 0, 1_000, null, null]);
    const text = JSON.stringify(first);
    w.plane.start();
    traffic(w, { fromMs: 1_000, toMs: 60_000, everyMs: 500 });
    w.at(40_000, () => {
      w.drop();
    });
    await w.until(150_000);
    shaped(w.report());
    assert.equal(JSON.stringify(first), text);
    assert.equal(w.report().ingest.notes + 4 >= w.listed.length, true);
  });

  it('runMs: 0 before start(), the time since it while running, and it stands still after stop() (P: from the construction)', async () => {
    const w = planeWorld(planeFile);
    await w.until(5_000);
    assert.equal(w.report().runMs, 0);
    w.plane.start();
    assert.equal(w.report().runMs, 0);
    await w.advance(12_345);
    assert.equal(w.report().runMs, 12_345);
    w.plane.stop();
    await w.advance(50_000);
    assert.equal(w.report().runMs, 12_345);
  });

  it('gaps: the sum of the counts; one that opened counts then, and not again when it closes (P: twice; a gap of three as one)', async () => {
    const w = await started(30_000);
    w.trade();
    await w.advance(740);
    const quiet = w.report().gaps;
    assert.deepEqual([quiet['stream-down'], quiet['new-generation'], sum(quiet)], [1, 0, 1], 'the start, closed since');
    w.drop(); // 10 ms before a tick: the first feed is back 35 ms on (P300), so that tick sees none
    await w.advance(300);
    const down = w.report().gaps;
    assert.deepEqual([down['stream-down'], down['new-generation']], [2, 1], 'both are open');
    await w.advance(5_000);
    w.trade();
    await w.advance(500);
    assert.deepEqual(w.report().gaps, down, 'and closed');
    assert.ok(w.plane.crowd(mintAt(0)) !== null);
    // three notes that cannot be read, before one tick, then a good one: one gap of 3 and one of 3 numbers
    const s = w.sockets.at(-1);
    assert.ok(s !== undefined);
    for (let i = 0; i < 3; i += 1) {
      s.h.message(`{"jsonrpc":"2.0","method":"blockNotification","params":{"result":{"context":{"slot":1}},"subscription":${String(s.logSub)}}}`);
    }
    w.trade();
    await w.advance(500);
    const { malformed, 'seq-jump': jump } = w.report().gaps;
    assert.deepEqual([malformed, jump], [3, 3]);
  });

  it('stream.bytes: the UTF-8 bytes of every message of every connection; reconnects beside it (P: one connection, one feed, or the notes alone)', async () => {
    const w = await started(10_000);
    traffic(w, { fromMs: 10_000, toMs: 40_000, everyMs: 700 });
    await w.until(20_100);
    assert.equal(w.report().stream.bytes, w.streamBytes());
    const before = w.streamBytes();
    w.drop();
    await w.until(45_100);
    assert.ok(w.streamBytes() > before + 10_000);
    assert.deepEqual({ ...w.report().stream }, { bytes: w.streamBytes(), reconnects: FEEDS, shareRecycles: 0 });
  });

  it('audits: done, lowest and median over the last 720 coverages, the lower of the middle two; a skipped one is none; a segment is held for 20 minutes (P: the upper one; every one kept, coverages or segments)', async () => {
    // the coverages come by hand, one a second, with a skipped one after every tenth
    const coverages = [1, 9_000, 7_000, 8_000, ...Array.from({ length: 717 }, (_v, i) => 5_000 + ((i * 37) % 717))];
    let k = 0;
    let calls = 0;
    let context: SnapshotContext | null = null;
    const copy = await spiedPlane((maker, real, args) => {
      if (maker === 'createFlowBook') {
        return heard(real(...args) as { snapshot(...a: unknown[]): unknown }, { snapshot: (_mint, _now, c) => void (context = c as SnapshotContext) });
      }
      if (maker === 'createP3Plan') {
        return Object.freeze({ next: (_now: number, s: { readonly ready: boolean }) => (s.ready ? Object.freeze({ kind: 'marker', limit: 1_000 }) : null), done: () => undefined, markerLimit: () => 1_000 });
      }
      if (maker === 'auditOf') {
        const { monoMs } = args[0] as { readonly monoMs: number };
        calls += 1;
        const skip = calls % 11 === 0 || k >= coverages.length;
        const c = skip ? null : (coverages[k] as number);
        k += skip ? 0 : 1;
        return Object.freeze({ audit: Object.freeze({ monoMs, fromSlot: null, toSlot: null, expected: 100, seen: 1, coverageBps: c, skipped: skip ? 'page-short' : null }), segment: Object.freeze({ monoMs, lowerSlot: slot(1n), upperSlot: slot(2n), holeBefore: true, entries: Object.freeze([]) }) });
      }
      return real(...args);
    });
    const w = planeWorld(copy);
    w.plane.start();
    const lowerMiddle = (l: readonly number[]): number | undefined => [...l].sort((a, b) => a - b)[Math.floor((l.length - 1) / 2)];
    for (let i = 0; i < 1_000 && k < coverages.length; i += 1) {
      const before = k;
      await w.advance(1_000);
      if (k > before && (k <= 6 || k >= 719 || k % 100 === 0)) {
        const { done, lowestBps, medianBps } = w.report().audits;
        const last = coverages.slice(Math.max(0, k - 720), k);
        assert.deepEqual([done, lowestBps, medianBps], [k, Math.min(...last), lowerMiddle(last)], `after ${String(k)}`);
      }
    }
    assert.equal(k, 721);
    const { audits } = w.report();
    assert.deepEqual([audits.done, audits.lowestBps], [721, 5_000], 'the first, of 1, is gone');
    assert.equal(audits.skipped['page-short'], calls - 721);
    await w.until(1_300_000);
    w.trade();
    await w.advance(300);
    assert.ok(w.plane.crowd(mintAt(0)) !== null);
    const segments = (context as SnapshotContext | null)?.segments ?? [];
    near(segments.length, 1_195, 1_201, 'the segments of the last 20 minutes (one a second here)');
    near(w.clock.mono - (segments[0]?.monoMs ?? 0), 1_195_000, 1_201_000, 'the oldest');
  });

  it('audits.skipped: each by its reason; none of them is done (R277)', async () => {
    const w = planeWorld(planeFile);
    w.plane.start();
    let pages = 0;
    w.knobs.answer = (s) => {
      if (!isPage(s, FOMO.marker)) {
        return undefined;
      }
      pages += 1;
      if (pages === 4) {
        w.at(s.at - M0 + 20, () => {
          w.drop(); // half-way through the read: the slot is still fresh, the stream is not live
        });
      }
      return pages === 3 ? TIMEOUT : undefined;
    };
    w.at(60_000, () => {
      w.trade();
    });
    await w.until(400_000);
    assert.equal(pages, 4);
    const { audits } = w.report();
    assert.equal(audits.done, 0);
    assert.equal(sum(audits.skipped), 4);
    assert.deepEqual([audits.skipped.unread, audits.skipped['stream-down']], [1, 1]);
    assert.ok(audits.skipped['page-short'] >= 1 && audits.skipped['page-short'] + audits.skipped['feed-unknown'] === 2);
    assert.deepEqual([audits.lowestBps, audits.medianBps], [null, null]);
  });

  it("windows: once a minute, every coin's three answers, each under its why (R279; P: a sample every 10 s)", async () => {
    const w = await started(20_000);
    w.trade({ mint: MINTS[0] as Uint8Array });
    w.trade({ mint: MINTS[1] as Uint8Array });
    await w.until(58_000);
    assert.equal(sum(w.report().windows[15]), 0);
    await w.until(62_000);
    for (const m of [1, 5, 15] as const) {
      assert.equal(sum(w.report().windows[m]), 2, 'two coins, one sample');
    }
    w.knobs.answer = (s) => (s.method === 'getMultipleAccounts' ? TIMEOUT : undefined);
    await w.until(100_000);
    w.trade({ pool: 5 }); // its coin stays unknown: no window that ends after it is complete
    await w.until(122_000);
    const two = w.report().windows;
    assert.deepEqual([sum(two[1]), two[1].pending, two[5].pending, two[15].pending], [4, 2, 2, 2]);
    await w.until(242_000);
    const four = w.report().windows;
    assert.deepEqual([sum(four[1]), sum(four[5]), sum(four[15])], [8, 8, 8]);
  });

  it("the wall minutes: the baselines get each when the next one begins, the first and partial one too, with the time the stream was really live (R278; P: the first left out; dated by its end; always 60 s)", async () => {
    const got: { readonly at: number; readonly utc: number; readonly m: MinuteCounts }[] = [];
    let now = (): number => 0;
    const copy = await spiedPlane((maker, real, args) => {
      const out = real(...args) as object;
      return maker === 'createBaselines' ? heard(out as { minute(...a: unknown[]): void }, { minute: (utc, m) => void got.push({ at: now(), utc: utc as number, m: m as MinuteCounts }) }) : out;
    });
    const w = planeWorld(copy, { wall: HOUR_UTC + 40_000 });
    now = w.now;
    w.plane.start();
    traffic(w, { fromMs: 1_000, toMs: 200_000, everyMs: 900 });
    await w.until(90_000);
    w.knobs.refuseSockets = true;
    w.drop();
    await w.until(110_000);
    w.knobs.refuseSockets = false;
    await w.until(202_000);
    assert.deepEqual(got.map((g) => Math.floor((g.utc - HOUR_UTC) / MINUTE)), [0, 1, 2, 3]);
    got.forEach((g, i) => {
      near(g.at, 20_000 + i * MINUTE, 21_000 + i * MINUTE, 'when the next minute began');
    });
    near(got[0]?.m.liveMs, 18_500, 21_000, 'the partial one');
    near(got[1]?.m.liveMs, 59_000, 61_000, 'a whole one');
    near(got[2]?.m.liveMs, 25_000, 41_000, 'the one with 20 s and a backoff without a connection');
    near(got[3]?.m.liveMs, 59_000, 61_000, 'a whole one again');
    const notes = got.reduce((a, g) => a + g.m.markerNotes, 0);
    near(w.report().ingest.markerNotes - notes, 0, 4, 'every note is in one minute');
    near(got[0]?.m.markerNotes, 20, 23, 'those of the first 20 s');
    assert.deepEqual(got.map((g) => ({ ...g.m.decode })), got.map((g) => ({ legs: g.m.markerNotes, decoded: g.m.markerNotes })));
  });

  it("the baseline of the book reaches DECODE every 10 s, and crowd()'s evidence", async () => {
    const heardOf: { readonly at: number; readonly b: unknown }[] = [];
    let now = (): number => 0;
    const baseline: Baselines = Object.freeze({ hoursOfReadings: 2, ready: true, markerPerMin: 60, decodeShareBps: 9_876, signerRatioBps: 8_800, feeRatioBps: 10_000 }) as unknown as Baselines;
    const copy = await spiedPlane((maker, real, args) => {
      const out = real(...args) as object;
      if (maker === 'createBaselines') {
        return Object.freeze({ ...out, current: () => baseline });
      }
      return maker === 'createHealth' ? heard(out as { decodeBaseline(b: unknown): void }, { decodeBaseline: (b) => void heardOf.push({ at: now(), b }) }) : out;
    });
    const w = planeWorld(copy);
    now = w.now;
    w.plane.start();
    await w.until(20_500);
    w.trade();
    await w.until(35_000);
    near(heardOf.length, 3, 4, 'every 10 s');
    assert.ok(heardOf.every((h) => h.b === 9_876));
    assert.equal(w.plane.crowd(mintAt(0))?.evidence.baselineReady, true);
  });

  it('no address, no tag and no secret in the report, the alerts or the change log, whatever was traded, read and vetted (D13; P: a coin as a key)', async () => {
    const w = planeWorld(planeFile, { openPositions: 1 });
    const vets = [vetWorld({ index: 0 }), vetWorld({ index: 1, venue: 'pumpswap' }), vetWorld({ index: 2, curveLen: 207 })];
    for (const v of vets) {
      for (const [k, a] of v.chain) {
        w.chain.set(k, a);
      }
      w.secrets.push({ what: 'mint', bytes: bytesOf(v.mint) }, { what: 'pool', bytes: bytesOf(v.pool) });
    }
    servePool(w, 5);
    w.plane.start();
    traffic(w, { fromMs: 1_000, toMs: 200_000, everyMs: 800, coins: 9 });
    w.at(15_000, () => {
      w.trade({ pool: 5 });
      w.trade({ pool: 6 });
      for (const v of vets) {
        w.trade({ mint: bytesOf(v.mint) });
      }
    });
    w.at(100_000, () => {
      w.drop();
    });
    await w.until(210_000);
    for (const v of vets) {
      const p = w.plane.safety.vet(v.request);
      const q = w.plane.pools.read({ venue: v.venue, pool: v.pool, mint: v.mint }, slot(0n), 'P1');
      await w.advance(2_000);
      await Promise.all([p, q]);
    }
    let bad = 0;
    w.knobs.answer = (s) => {
      bad += 1;
      if (bad === 2) {
        throw new Error(`a message that names ${String(vets[0]?.mint)}`);
      }
      return bad % 2 === 0 ? TIMEOUT : nodeError(s, -32_602);
    };
    for (const v of vets) {
      const p = w.plane.pools.read({ venue: v.venue, pool: v.pool, mint: v.mint }, slot(0n), 'P1');
      await w.advance(2_000);
      await p;
    }
    await w.until(400_000);
    const r = w.report();
    assert.ok(r.vets.vets === 3 && r.pools.answered >= 1 && r.pools.refused.newer === 1 && r.firstSeen >= 12, 'something of each was seen');
    for (const [what, x] of [['report', r], ['alerts', w.alerts], ['changes', w.changes]] as const) {
      const text = JSON.stringify(x);
      assertNoAddress(x, [], what);
      for (const one of Array.isArray(x) ? x : [x]) {
        assertNoSecrets(JSON.stringify(one), what); // line by line: a hundred short words in a row look like a seed phrase
      }
      assert.deepEqual(leaksIn(x, w.secrets, w.tags), [], what);
      assert.deepEqual(tagLike(text).filter((t) => !/^get[A-Z][A-Za-z]+$/.test(t)), [], what);
    }
  });
});
