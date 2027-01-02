// The two providers of one plane (PHASE3_DESIGN s.24.39, step 3k-15: P305, P306, P314, P315): Solana's own node for every read,
// PublicNode for the live feed and a second word on the newest slot. What one of them refuses, limits, answers late or answers
// wrong is its own, and never the other's. What the slot itself does with the two is in data-plane-slot.test.ts, the live feed
// in data-plane-feeds.test.ts. The real parts over the fake providers of data-plane-world.ts: a hand clock, no network, no key.
//
// Planted bugs ("P:" in the titles): one budget, one event sink or one loop for both; a refusal there that stops the reads here;
// the feed's bytes charged to the reads; a read client that renews the feed (the recycler of before); another chain there that
// closes nothing, or that stops the reads of the good one; its failures told as the reads'.
//
// Readings:
// - R790: "its failures open nothing" is asked of the breakers by name, at each second of 20 minutes, from the calm on.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as planeFile from '../../../src/app/data-plane.ts';
import { FOMO } from '../../../src/fomo/addresses.ts';
import { M0, MINUTE, TIMEOUT, heard, isPage, isPoll, planeWorld, result, slotAt, spiedPlane, status, traffic, type Knobs, type PlaneWorld, type Sent } from './data-plane-world.ts';

const LATENCY = 50;
/** By then every breaker of the start but FOMO_SIGNAL is over (s.21.5). */
const CALM = 610_000;
const OTHER_CHAIN = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

async function started(ms: number, over: Partial<Knobs> = {}): Promise<PlaneWorld> {
  const w = planeWorld(planeFile, { latency: LATENCY, ...over });
  w.plane.start();
  await w.until(ms);
  return w;
}
const near = (got: number | null | undefined, from: number, to: number, what: string): void => {
  assert.ok(typeof got === 'number' && got >= from && got <= to, `${what}: ${String(got)} is not from ${String(from)} to ${String(to)}`);
};
/** When the two providers were asked for their slot since `from`, in ms after the start. */
const pollsOf = (list: readonly Sent[], from = 0): readonly number[] => list.filter((s) => isPoll(s) && s.at >= M0 + from).map((s) => s.at - M0);
/** The first provider's polls since `from` keep their pace: 1,700 to 1,800 ms, or 1,950 around a read of another kind. */
const onPace = (w: PlaneWorld, from: number): void => {
  const at = w.sent.filter((s) => s.method === 'getSlot' && s.at >= M0 + from).map((s) => s.at - M0);
  near(at.length, Math.floor((w.now() - from) / 1_850), Math.ceil((w.now() - from) / 1_700) + 1, 'its polls');
  at.slice(1).forEach((x, i) => {
    near(x - (at[i] ?? 0), 1_700, 1_950, `the poll at ${String(x)}`);
  });
};
const isFresh = (w: PlaneWorld): void => {
  const s = w.options.slotFeed.currentSlot();
  const behind = s === null ? null : slotAt(w.clock.mono) - s;
  assert.ok(behind !== null && behind >= 0n && behind <= 6n, `${String(w.now())}: ${String(behind)} slots behind the chain`);
};
/** On to `toMs`, with a look every second. */
async function looking(w: PlaneWorld, toMs: number, look: () => void): Promise<void> {
  while (w.now() < toMs) {
    await w.advance(1_000);
    look();
  }
}

describe("the second provider's reads (P314)", () => {
  it('its cluster first, then its slot every 1.7 s from the start of the last, slow as it may be; nothing before start() and nothing after stop() (P: paced from the end)', async () => {
    const SLOW = 900;
    const w = planeWorld(planeFile, { latency: LATENCY, tipLatency: SLOW });
    await w.until(10_000);
    assert.equal(w.tipSent.length, 0);
    w.plane.start();
    await w.until(40_000);
    assert.deepEqual(w.tipSent.slice(0, 3).map((s) => s.method), ['getGenesisHash', 'getSlot', 'getSlot']);
    const polls = pollsOf(w.tipSent);
    near(polls[0], 10_000 + SLOW, 10_200 + SLOW, 'the first poll, right after the cluster');
    const waits = polls.slice(1).map((x, i) => x - (polls[i] ?? 0));
    assert.ok(Math.min(...waits) >= 1_700 && Math.max(...waits) <= 2_800, String(waits));
    assert.ok(waits.filter((ms) => ms > 1_800).length <= 1, `once it waits for its place in the first one's beat (P319): ${String(waits)}`);
    for (const s of w.tipSent.filter(isPoll)) {
      const { minContextSlot, ...rest } = s.params[0] as { readonly minContextSlot: bigint };
      assert.deepEqual([s.params.length, rest], [1, { commitment: 'confirmed' }]);
      assert.ok(minContextSlot <= slotAt(s.at));
    }
    const { answered } = w.report().tip;
    w.at(w.now() + 1, () => {
      w.plane.stop();
    });
    const n = w.tipSent.length;
    await w.advance(5 * MINUTE);
    assert.equal(w.tipSent.length, n);
    assert.ok(w.report().tip.answered <= answered + 1, 'an answer that came after the stop is not counted');
  });

  it('the report counts its answers, its failures by kind and its events by code, and none of them among the first one\'s (C188)', async () => {
    const w = await started(CALM);
    const before = w.report();
    assert.deepEqual([before.tip.failed, before.tip.events, before.tip.answered], [{}, {}, w.tipSent.length - (w.tipSent.some((s) => s.at > w.clock.mono - LATENCY) ? 1 : 0)]);
    const script = [TIMEOUT, TIMEOUT, status(500), status(429)];
    w.knobs.tipAnswer = () => script.shift();
    await w.advance(2 * MINUTE);
    const { tip, health, chain } = w.report();
    assert.deepEqual(tip.failed, { timeout: 2, http: 1, 'rate-limited': 1, denied: 1 }); // the last by our own budget: asked once more, it says when
    assert.deepEqual(tip.events, { 'chain-429': 1, 'chain-shed-up': 1, 'chain-p0-denied': 1 });
    assert.ok(tip.answered > before.tip.answered);
    assert.deepEqual([health.events['chain-429'], health.events['chain-shed-up'], chain.read.failed], [before.health.events['chain-429'], before.health.events['chain-shed-up'], before.chain.read.failed]);
  });
});

describe('what goes wrong there stays there', () => {
  it('a 403: the reads of the first go on at their pace, no breaker opens and `why` is null; its own slot is not asked for a quarter of an hour, then its chain and its slot again (P: one event sink: every read stopped; a plan that never hears of the block)', async () => {
    const w = await started(CALM);
    w.knobs.tipAnswer = () => status(403);
    await w.advance(2_000);
    w.knobs.tipAnswer = () => undefined;
    const from = w.now();
    const asked = w.tipSent.length;
    const pages = w.asked('getSignaturesForAddress').length;
    await looking(w, from + 14 * MINUTE, () => {
      assert.deepEqual([w.open(), w.plane.why()], [['FOMO_SIGNAL'], null], `at ${String(w.now())}`);
      isFresh(w);
    });
    onPace(w, from);
    assert.equal(w.tipSent.length, asked, 'nothing of it is asked while it is closed');
    assert.ok(w.asked('getSignaturesForAddress').length >= pages + 18, 'the pages too');
    assert.equal(w.report().tip.events['chain-blocked'], 1);
    await w.advance(4 * MINUTE);
    assert.deepEqual(w.tipSent.slice(asked, asked + 3).map((s) => s.method), ['getGenesisHash', 'getSlot', 'getSlot'], 'its chain before its slot');
    assert.deepEqual([w.report().tip.events['chain-unblocked'], w.open()], [1, ['FOMO_SIGNAL']]);
    near(pollsOf(w.tipSent, w.now() - MINUTE).length, 33, 36, 'its polls of the last minute');
    assert.equal(w.report().chain.denied.P0, 0);
  });

  it('its 429 and a feed of 40 MB in 30 s change nothing in the budget of the first: no read is denied, the pages go on (P: one budget, or the feed\'s bytes charged to the reads\')', async () => {
    const w = await started(CALM);
    traffic(w, { fromMs: CALM + 100, toMs: CALM + 10 * MINUTE, everyMs: 1_000 });
    const from = w.now();
    const pages = w.sent.filter((s) => isPage(s, FOMO.marker)).length;
    const junk = 'x'.repeat(1_000_000); // no JSON: dropped, and paid for
    for (let i = 0; i < 400; i += 1) {
      w.at(from + 750 * i + 10, () => {
        w.running()[0]?.h.message(junk);
      });
    }
    let n = 0;
    w.knobs.tipAnswer = (s) => {
      n += isPoll(s) ? 1 : 0;
      return isPoll(s) && n % 5 === 1 ? status(429) : undefined;
    };
    await w.advance(8 * MINUTE);
    onPace(w, from);
    const r = w.report();
    assert.ok(r.stream.bytes > 300_000_000 && (r.tip.events['chain-429'] ?? 0) >= 3 && (r.health.events['chain-ws-logs-shed'] ?? 0) >= 1, 'it was as bad as that');
    assert.deepEqual([r.chain.denied, r.chain.background.denied, r.health.events['chain-429'], r.health.events['chain-shed-up']], [{ P0: 0, P1: 0, P2: 0 }, {}, 0, 0]);
    assert.ok(w.sent.filter((s) => isPage(s, FOMO.marker)).length >= pages + 3);
  });

  it('no answer from it for 20 minutes, and an answer that never ends: RPC_ERRORS, DATA_STALE and PROVIDER_BLOCKED stay closed, the slot is known and the polls of the first keep their pace (R790; P: its read in the loop of the first; its failures told as the reads\')', async () => {
    for (const how of ['timeout', 'hang'] as const) {
      const w = await started(CALM);
      w.knobs.tipAnswer = () => (how === 'hang' ? 'hang' : TIMEOUT);
      const from = w.now();
      await looking(w, from + 20 * MINUTE, () => {
        assert.deepEqual(w.open(), ['FOMO_SIGNAL'], `${how} at ${String(w.now())}`);
        isFresh(w);
      });
      onPace(w, from);
      if (how === 'timeout') {
        near(pollsOf(w.tipSent, from).length, 640, 710, 'asked again and again');
        assert.deepEqual(w.alertsOf('loop-stuck:tip'), []);
      } else {
        assert.equal(w.hanging(), 1);
        const told = w.alertsOf('loop-stuck:tip');
        assert.ok(told.length >= 1 && told.every((a) => a.severity === 'warn'));
        near(told[0]?.at, from + 60_000, from + 63_000, 'told after a minute');
        w.knobs.tipAnswer = () => undefined;
        w.release(TIMEOUT);
        await w.advance(10_000);
        near(pollsOf(w.tipSent, from + 20 * MINUTE).length, 5, 6, 'and it goes on');
      }
    }
  });

  it('no slot from it for an hour: told once, and not again in the next hours; an answer in between starts the hour anew, its cluster\'s does not (C194; P: told at each look; counted from the start)', async () => {
    const w = await started(CALM);
    const told = (): readonly number[] => w.alertsOf('second-node-quiet').map((a) => a.at);
    w.knobs.tipAnswer = () => TIMEOUT;
    await w.advance(50 * MINUTE);
    w.knobs.tipAnswer = () => undefined;
    await w.advance(5_000);
    const from = w.now();
    w.knobs.tipAnswer = (s) => (isPoll(s) ? TIMEOUT : undefined);
    await w.advance(59 * MINUTE);
    assert.deepEqual(told(), []);
    await w.advance(2 * MINUTE);
    assert.equal(told().length, 1);
    near(told()[0], from + 3_595_000, from + 3_605_000, 'after an hour');
    assert.equal(w.alertsOf('second-node-quiet')[0]?.severity, 'warn');
    await w.advance(130 * MINUTE);
    assert.equal(told().length, 1);
    assert.deepEqual(w.open(), ['FOMO_SIGNAL'], 'it closes nothing');
  });

  it('answers of the first 200 slots ahead of the slot for ten minutes: never used, and the feed is not renewed for them (P315; P: the recycler of before, a renewal a minute)', async () => {
    const w = await started(CALM);
    const n = w.sockets.length;
    w.knobs.httpSlot = (m) => slotAt(m) + 200n;
    await looking(w, CALM + 10 * MINUTE, () => {
      isFresh(w);
    });
    assert.ok((w.report().chain.read.failed ?? 0) > 300, 'each was refused');
    assert.deepEqual([w.sockets.length, w.running().length], [n, 1]);
    const { reads, tip } = w.report();
    assert.deepEqual([Object.keys(reads.failed), (reads.failed['bad-response'] ?? 0) > 300, tip.failed], [['bad-response'], true, {}], 'by kind, and each under its own provider (C188)');
    // and neither client was given the real thing
    let renewed = 0;
    const recyclers: { recycle(): void }[] = [];
    const copy = await spiedPlane((maker, real, args) => {
      if (maker === 'createReadClient') {
        recyclers.push((args[0] as { readonly stream: { recycle(): void } }).stream);
      }
      const out = real(...args) as object;
      return maker === 'createStreamGroup' ? heard(out as { recycle(): void }, { recycle: () => void (renewed += 1) }) : out;
    });
    planeWorld(copy, { latency: LATENCY }).plane.start();
    assert.equal(recyclers.length, 2);
    for (const r of recyclers) {
      r.recycle();
    }
    assert.equal(renewed, 0);
  });
});

describe('another chain there', () => {
  const wrong = (s: Sent) => (s.method === 'getGenesisHash' ? result(s, OTHER_CHAIN) : undefined);

  it('from the start: no buy until a restart, the owner hears of it, its slot is never asked; the reads of the first go on, so a position can be sold (P: nothing closed; the pages of the good one stopped)', async () => {
    const w = await started(2_000, { tipAnswer: wrong });
    assert.deepEqual(w.tipSent.map((s) => s.method), ['getGenesisHash']);
    assert.deepEqual(w.alertsOf('chain-wrong-cluster').map((a) => a.severity), ['fatal']);
    await looking(w, 65 * MINUTE, () => {
      assert.ok(w.open().includes('CLUSTER'), `at ${String(w.now())}`);
    });
    assert.equal(w.tipSent.length, 1, 'latched: it is asked nothing again');
    assert.equal(w.plane.why(), null, 'the good one is read as ever');
    isFresh(w);
    onPace(w, 30 * MINUTE);
    assert.ok(w.asked('getSignaturesForAddress').length > 80);
    assert.equal(w.asked('getGenesisHash').length, 2, 'its own hourly check came, was good, and opened nothing');
    assert.ok(w.open().includes('CLUSTER'));
  });

  it('found by its hourly check: closed from there on', async () => {
    const w = await started(59 * MINUTE);
    assert.deepEqual(w.open(), ['FOMO_SIGNAL']);
    w.knobs.tipAnswer = wrong;
    await w.until(61 * MINUTE);
    assert.ok(w.open().includes('CLUSTER'));
    const n = w.tipSent.length;
    await w.advance(5 * MINUTE);
    assert.deepEqual([w.tipSent.length, w.plane.why()], [n, null]);
    isFresh(w);
  });
});
