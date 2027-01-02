// The slot polls and `why` through the whole data plane (PHASE3_DESIGN s.24.24, step 3k-6a: P241 to P244; since step 3k-15 the
// slot is what the two providers' polls say, and the live feed has no word in it: s.24.39, P306, P314), over the fake providers
// of data-plane-world.ts whose answers take 50 ms: a hand clock, no network, no key. The plan alone is in data-jobs.test.ts, the
// polls' rate over two hours in data-plane-report.test.ts. Written from the design's text before the code (D14).
//
// Planted bugs ("P:" in the titles): a P0 loop of 1,000 ms, a spacing from a poll's end or a poll put before a due clock (the slot
// is lost between two polls, or for longer than one place left out); a poll reported under the other's name, or one that ends DATA_STALE; a slot of the live feed
// taken for the chain's; lost reads watered down by the polls; `why` in another order, or blind to a wrong cluster found by the hourly check.
//
// Readings:
// - R635: "a start without the second provider: known at the second poll". The clock's first try, which asks nothing, takes the first place
//   (P241), so that poll begins about 3.5 s after the first good check, not 2 s: pinned by the poll, not by the time.
// - R636: the slot may be unknown at a clock try from its start on, for at most 2,000 ms in all; at no other moment of a cut.
// - R637: `why` never throws: a slot feed that throws knows no slot, so 'slot'. Before start() no check was good: 'cluster'.
// - R664: the plane's minute between two renewals (P280) is the only one left: the read clients' own rule for a stream behind
//   (AHEAD_RULES) has no stream to renew any more (P315; data-plane-tip.test.ts).
// - R782: `cut` ends every connection of the feed, and a renewal ends every one at the same moment (P297). The lag watch keeps the
//   best word for its 2,000 ms, so the polls of the first seconds of a lag do not count yet: which poll is the third in a row is
//   asked of a run, not counted from the lag's start.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as planeFile from '../../../src/app/data-plane.ts';
import { GROUP_RULES } from '../../../src/chain/ws-group.ts';
import { slot, type Slot } from '../../../src/core/solana.ts';
import { world as vetWorld } from '../safety/vet-fixtures.ts';
import { M0, MINUTE, TIMEOUT, heard, isClock, isPoll, nodeError, planeWorld, result, slotAt, spiedPlane, status, type Knobs, type PlaneWorld, type Sent } from './data-plane-world.ts';

const LATENCY = 50;
const FEEDS = GROUP_RULES.feeds;
/** By then every breaker of the start but FOMO_SIGNAL and RPC_ERRORS is over (s.21.5), and the next clock try is far. */
const CALM = 370_000;
const OTHER_CHAIN = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

async function started(ms: number, over: Partial<Knobs> = {}): Promise<PlaneWorld> {
  const w = planeWorld(planeFile, { latency: LATENCY, ...over });
  w.plane.start();
  await w.until(ms);
  return w;
}
/** Every connection breaks off, and no new one is taken. */
const cut = (w: PlaneWorld): void => {
  w.knobs.refuseSockets = true;
  w.drop();
};
/** The second provider answers nothing any more; what was on its way is in. */
const mute = async (w: PlaneWorld): Promise<void> => {
  w.knobs.tipAnswer = () => TIMEOUT;
  await w.advance(LATENCY);
};
const slotOf = (w: PlaneWorld): bigint | null => w.options.slotFeed.currentSlot();
/** DATA_STALE keeps entries off: open, or in its quiet minutes. */
const isStale = (w: PlaneWorld): boolean => w.plane.breakers.breakers().some((b) => b.name === 'DATA_STALE');

interface Look {
  readonly at: number;
  readonly slot: bigint | null;
}
/** The feed's slot every 50 ms up to `toMs`; `also` runs at each look. */
async function watch(w: PlaneWorld, toMs: number, also: () => void = () => undefined): Promise<readonly Look[]> {
  const looks: Look[] = [];
  while (w.now() < toMs) {
    await w.advance(50);
    looks.push({ at: w.now(), slot: slotOf(w) });
    also();
  }
  return looks;
}
/** Each time without a slot: from its first look to the first look with one again. */
function holes(looks: readonly Look[]): readonly { readonly from: number; readonly to: number }[] {
  const out: { from: number; to: number }[] = [];
  looks.forEach((l, i) => {
    if (l.slot === null) {
      if (i === 0 || looks[i - 1]?.slot !== null) {
        out.push({ from: l.at, to: Number.POSITIVE_INFINITY });
      }
    } else if (i > 0 && looks[i - 1]?.slot === null) {
      (out.at(-1) as { to: number }).to = l.at;
    }
  });
  return out;
}
/** Every known slot is the chain's own of the last 2,000 ms and the way there: 6 slots at most. */
const isFresh = (looks: readonly Look[]): void => {
  for (const l of looks) {
    const behind = l.slot === null ? 0n : slotAt(M0 + l.at) - l.slot;
    assert.ok(behind >= 0n && behind <= 6n, `${String(l.at)}: ${String(behind)} slots behind the chain`);
  }
};
/** No connection was ended or made since the start. */
const notRenewed = (w: PlaneWorld): void => {
  assert.deepEqual([w.sockets.length, w.running().length], [FEEDS, FEEDS]);
};
const startsOf = (w: PlaneWorld, is: (s: Sent) => boolean): readonly number[] => w.sent.filter(is).map((s) => s.at - M0);

describe('what the slot feed says with the polls (s.24.24, the table)', () => {
  it('both work, the second provider 5 slots ahead: each poll is reported under its provider\'s name with the confirmed slot, the feed reports none, and the lower polls change neither the slot nor its age (P306; P: the feed\'s slots told)', async () => {
    const reports: { readonly channel: string; readonly slot: unknown; readonly at: number; readonly moved: boolean }[] = [];
    const w = planeWorld(planeFile, { latency: LATENCY, tipSlot: (m) => slotAt(m) + 5n }, (o) => ({
      ...o,
      slotFeed: {
        ...o.slotFeed,
        report: (channel, s) => {
          const before = o.slotFeed.currentSlot();
          o.slotFeed.report(channel, s);
          reports.push({ channel, slot: s, at: w.clock.mono, moved: o.slotFeed.currentSlot() !== before });
        },
      },
    }));
    w.plane.start();
    await w.until(MINUTE);
    assert.deepEqual([...new Set(reports.map((r) => r.channel))].sort(), ['http', 'http-2']);
    const polls = reports.filter((r) => r.channel === 'http');
    assert.equal(polls.length, startsOf(w, (s) => isPoll(s) || isClock(s)).filter((at) => at <= MINUTE - LATENCY).length, 'each poll and each clock try (P299)');
    assert.ok(polls.length >= 30, String(polls.length));
    const others = reports.filter((r) => r.channel === 'http-2');
    assert.deepEqual(polls.filter((r) => (r.moved && r.at > (others[0]?.at ?? 0)) || r.slot !== slotAt(r.at)), []);
    assert.equal(others.length, w.tipSent.filter((s) => isPoll(s) && s.at <= M0 + MINUTE - LATENCY).length, 'each of its polls');
    assert.deepEqual(others.filter((r) => r.slot !== (slotAt(r.at) as bigint) + 5n), []);
    // it says nothing more: 2,000 ms after its last word the slot is unknown, whatever the lower polls said meanwhile
    await mute(w);
    const last = reports.filter((r) => r.channel === 'http-2').at(-1);
    assert.ok(last !== undefined);
    w.knobs.httpSlot = () => (last.slot as bigint) - 2n;
    await w.until(last.at - M0 + 2_000);
    assert.equal(slotOf(w), last.slot);
    await w.advance(1);
    assert.equal(slotOf(w), null);
  });

  it('answers of both that come 700 ms late at the same moment, again and again for 20 minutes: the slot is known at every look and DATA_STALE stays closed (P319; P: the two asked in step, where 200 ms were too much)', async () => {
    const w = planeWorld(planeFile, { latency: LATENCY });
    w.plane.start();
    await w.until(CALM);
    const end = CALM + 20 * MINUTE;
    for (let at = CALM + 3_000; at < end; at += 7_300) {
      w.at(at, () => {
        w.knobs.latency = LATENCY + 700; // a hiccup of the way: every request of this second is slow
      });
      w.at(at + 1_000, () => {
        w.knobs.latency = LATENCY;
      });
    }
    while (w.now() < end) {
      await w.advance(50);
      assert.ok(slotOf(w) !== null, `at ${String(w.now())}`);
    }
    assert.deepEqual(w.open(), ['FOMO_SIGNAL']);
    const began = [...w.sent, ...w.tipSent].filter((s) => isPoll(s) && s.at > M0 + CALM).map((s) => s.at).sort((a, b) => a - b);
    assert.ok(began.length > 1_300 && began.slice(1).every((t, i) => t - (began[i] ?? 0) <= 1_750), String(began.length));
  });

  it('the stream cut for 20 s: the slot is known at every look, and entries stay off by DATA_STALE until the stream has been good for 6 minutes (P: a slot lost between two polls; a poll that opens entries)', async () => {
    const w = await started(CALM);
    assert.ok(!isStale(w));
    cut(w);
    const looks = await watch(w, CALM + 20_000, () => {
      assert.ok(isStale(w), `entries at ${String(w.now())}`);
    });
    assert.deepEqual(holes(looks), []);
    isFresh(looks);
    w.knobs.refuseSockets = false;
    await w.until(CALM + 370_000);
    assert.ok(isStale(w));
    await w.until(CALM + 390_000);
    assert.ok(!isStale(w));
  });

  it('the second provider, 3 slots ahead, falls silent: known again from the first poll of the other above its last slot on', async () => {
    const w = await started(CALM, { tipSlot: (m) => slotAt(m) + 3n });
    await mute(w);
    const last = slotOf(w);
    assert.ok(last !== null);
    const looks = await watch(w, CALM + 20_000);
    const above = startsOf(w, isPoll).find((at) => at > CALM - LATENCY && slotAt(M0 + at + LATENCY) > last) ?? assert.fail('a poll above it');
    assert.ok(above <= CALM + 4_200, `6 slots are 2,400 ms, and a poll comes within 1,800: ${String(above)}`);
    const after = looks.filter((l) => l.at >= above + LATENCY);
    assert.deepEqual(holes(after), []);
    isFresh(after);
    assert.ok(looks.every((l) => l.at >= above + LATENCY || l.slot === null || l.slot === last), 'before it: its last word, or nothing');
  });

  for (const left of ['http', 'http-2'] as const) {
    it(`ten minutes with both and a position held say nothing; then only ${left} answers for 16 minutes: the slot is known at every look, the clock tries too (P299), DATA_STALE stays closed, and slot-one-channel comes after 30 s and again after 10 minutes (P: no polls; the spacing from the end of a poll; a poll before a due clock; a second provider asked less often)`, async () => {
      const w = await started(600_000, { openPositions: 1 });
      assert.deepEqual(w.alertsOf('slot-one-channel'), []);
      if (left === 'http') {
        w.knobs.tipAnswer = () => TIMEOUT;
      } else {
        w.knobs.answer = (s) => (s.method === 'getSlot' ? TIMEOUT : undefined);
      }
      const looks = await watch(w, 1_560_000, () => {
        assert.ok(w.now() % 1_000 !== 0 || !isStale(w), `no entries at ${String(w.now())}`);
      });
      isFresh(looks);
      const clocks = startsOf(w, isClock).filter((at) => at > 600_000);
      assert.ok(left === 'http' ? clocks.length >= 3 && clocks.length <= 4 : clocks.length > 4, `a try every 5 minutes, sooner after one that failed: ${clocks.join(', ')}`);
      assert.deepEqual(holes(looks), [], `the clock at ${clocks.join(', ')}`); // R636 is gone with P299
      const told = w.alertsOf('slot-one-channel');
      assert.deepEqual(told.map((a) => [a.severity, a.codes]), [['warn', [left]], ['warn', [left]]]);
      const [first = 0, second = 0] = told.map((a) => a.at);
      assert.ok(first >= 628_000 && first <= 631_000 && second - first >= 600_000 && second - first <= 601_000, `${String(first)}, ${String(second)}`);
      assert.deepEqual(w.alertsOf('slot-unknown-positions'), []);
    });
  }

  it('a start without the second provider: unknown until the answer of the second poll, known from it on (R635)', async () => {
    const w = await started(0, { tipAnswer: () => TIMEOUT });
    const looks = await watch(w, 12_000);
    const [first = 0, second = 0] = startsOf(w, isPoll);
    assert.ok(first > LATENCY && second - first >= 1_700 && second < 4_000, `${String(first)}, ${String(second)}`);
    assert.deepEqual(holes(looks), [{ from: 50, to: looks.find((l) => l.at >= second + LATENCY)?.at }]);
    isFresh(looks);
  });

  it('every feed 14 slots behind the answers, as measured: eleven minutes with a clock try every 5: the slot is known at every look, each try is a reading, and DATA_STALE stays closed (P299) (P: the clock try takes a poll and tells nobody)', async () => {
    const w = await started(CALM, { streamSlot: (m) => slotAt(m) - 14n });
    assert.ok(!isStale(w));
    const looks = await watch(w, CALM + 11 * MINUTE, () => {
      assert.ok(!isStale(w), `entries off at ${String(w.now())}`);
    });
    assert.deepEqual(holes(looks), []);
    isFresh(looks);
    const tries = startsOf(w, isClock).filter((at) => at > CALM);
    assert.ok(tries.length >= 2, tries.join(', '));
    assert.equal(w.asked('getBlockTime').length, startsOf(w, isClock).length, 'each try reached its block time');
    assert.equal(w.report().clockAheadOfFeed, 0);
    notRenewed(w);
  });

  it('a feed 100 slots behind: nobody hears of it, and it is not renewed (P280; P: at any lag); the second provider 100 slots behind: the other carries the slot, and slot-behind says so', async () => {
    for (const who of ['streamSlot', 'tipSlot'] as const) {
      const w = await started(20_000, { [who]: (m: number) => slotAt(m) - 100n });
      const looks = await watch(w, 2 * MINUTE);
      assert.deepEqual(holes(looks), []);
      isFresh(looks);
      assert.equal(w.alertsOf('slot-behind').length >= 1, who === 'tipSlot');
      notRenewed(w);
    }
  });

  it('a feed 1,000 slots ahead moves the slot by nothing, from the start on and after an hour of both (P306; P: its slots told to the slot feed)', async () => {
    const w = await started(5_000, { streamSlot: (m) => slotAt(m) + 1_000n });
    isFresh(await watch(w, MINUTE));
    assert.ok(slotOf(w) !== null);
    assert.ok(w.open().includes('DATA_STALE'), 'neither side is believed for a buy (P307)');
  });

  it('a feed 200 slots behind from the start: the slot is the polls\' all the same, and the third poll in a row renews the feed', async () => {
    const w: PlaneWorld = planeWorld(planeFile, { latency: LATENCY, streamSlot: (m) => (w.sockets.length <= FEEDS ? slotAt(m) - 200n : slotAt(m)) });
    w.plane.start();
    const looks = await watch(w, 30_000);
    const [hole, ...more] = holes(looks);
    assert.ok(hole !== undefined && more.length === 0 && hole.from === 50 && hole.to <= 5_000, JSON.stringify([hole, ...more]));
    isFresh(looks);
    const third = startsOf(w, isPoll)[2] ?? assert.fail('a third poll');
    assert.deepEqual(w.sockets.slice(0, FEEDS).map((s) => (s.terminatedAt ?? 0) - M0), Array.from({ length: FEEDS }, () => third + LATENCY));
    assert.equal(w.sockets.length, 2 * FEEDS);
    isFresh(await watch(w, 40_000));
    assert.ok(slotOf(w) !== null);
  });

  for (const who of ['httpSlot', 'tipSlot'] as const) it(`one of the two nodes (${who}) hangs on one slot: once it is 150 slots behind neither side is believed, the owner hears of it, and the feed is not renewed (P280; Q3; P: when the feed is the higher one); known again as soon as it moves`, async () => {
    let hung: Slot | null = null;
    const w = await started(100_000, { openPositions: 1, [who]: (m: number) => hung ?? slotAt(m) });
    hung = slotAt(w.clock.mono);
    const looks = await watch(w, 155_000);
    assert.deepEqual(holes(looks), [], 'the other carries it: 137 slots');
    isFresh(looks);
    await w.until(165_000);
    assert.ok((await watch(w, 300_000)).every((l) => l.slot === null));
    assert.equal(w.alertsOf('slot-unknown-positions').length, 1);
    notRenewed(w);
    hung = null;
    await w.advance(2_000);
    const back = await watch(w, 315_000);
    assert.deepEqual(holes(back), []);
    isFresh(back);
  });

  it('HTTP blocked (403): no poll for a quarter of an hour, the slot from the second provider', async () => {
    const w = await started(100_000, { openPositions: 1 });
    w.knobs.answer = (s) => (isPoll(s) ? status(403) : undefined);
    await w.advance(2_000);
    const polls = startsOf(w, isPoll).length;
    w.knobs.answer = () => undefined;
    const looks = await watch(w, 400_000);
    assert.deepEqual([startsOf(w, isPoll).length, holes(looks)], [polls, []]);
    isFresh(looks);
    assert.equal(w.plane.why(), 'provider-blocked');
    await w.until(990_000);
    assert.equal(startsOf(w, isPoll).length, polls);
  });

  it('a 429 for a poll: one denied try, then none until the minute is over (P: the retry time not handed to the plan, so a denial every 1.7 s)', async () => {
    const w = await started(100_000);
    let left = 1;
    w.knobs.answer = (s) => {
      left -= isPoll(s) ? 1 : 0;
      return isPoll(s) && left === 0 ? status(429) : undefined;
    };
    await w.advance(2_000);
    const refused = startsOf(w, isPoll).at(-1) ?? 0;
    assert.ok(refused >= 100_000);
    await w.until(refused + 60_000);
    assert.deepEqual([startsOf(w, isPoll).at(-1), w.report().chain.denied.P0], [refused, 1]);
    await w.advance(5_000);
    assert.ok(startsOf(w, isPoll).filter((at) => at > refused).length >= 2);
    assert.equal(w.report().chain.denied.P0, 1);
  });

  it('both gone: unknown after 2 s, told after 30 s while a position is held; the first alone brings it back, by its second poll', async () => {
    const w = await started(100_000, { openPositions: 1 });
    w.knobs.tipAnswer = () => TIMEOUT;
    w.knobs.answer = () => TIMEOUT;
    await w.advance(2_050);
    assert.equal(slotOf(w), null);
    await w.until(131_000);
    assert.deepEqual(w.alertsOf('slot-unknown-positions'), []);
    await w.until(135_000);
    assert.deepEqual(w.alertsOf('slot-unknown-positions').map((a) => a.severity), ['warn']);
    w.knobs.answer = () => undefined;
    const looks = await watch(w, 145_000);
    const second = startsOf(w, isPoll).filter((at) => at >= 135_000)[1] ?? assert.fail('a second poll');
    assert.deepEqual(holes(looks), [{ from: 135_050, to: looks.find((l) => l.at >= second + LATENCY)?.at }]);
    isFresh(looks);
  });

  it('every poll of the first provider fails slowly, after 2.3, 3 or 5 s: the second, now the only one that answers, is held back by nothing, and the slot is known at every look (P319; P: a place in the beat of one that does not answer)', async () => {
    for (const slowMs of [2_300, 3_000, 5_000]) {
      const w = await started(CALM);
      w.knobs.answer = (s) => (isPoll(s) || isClock(s) ? 'hang' : undefined);
      let since: number | null = null;
      const looks = await watch(w, CALM + 4 * MINUTE, () => {
        since = w.hanging() === 0 ? null : (since ?? w.now());
        if (since !== null && w.now() - since >= slowMs) {
          w.release(TIMEOUT);
          since = null;
        }
      });
      isFresh(looks);
      assert.deepEqual(holes(looks), [], String(slowMs));
      const its = w.tipSent.filter((s) => isPoll(s) && s.at > M0 + CALM + 10_000).map((s) => s.at);
      assert.ok(its.length > 100 && its.slice(1).every((at, i) => at - (its[i] ?? 0) <= 1_750), `${String(slowMs)}: ${String(its.length)}`);
    }
  });

  it('a poll that hangs for its 5 s: with the second provider nothing is lost; without it the slot is unknown until the poll that follows at once', async () => {
    for (const both of [true, false]) {
      const w = await started(CALM);
      if (!both) {
        await mute(w);
      }
      w.knobs.answer = (s) => (isPoll(s) ? 'hang' : undefined);
      while (w.hanging() === 0) {
        assert.ok(w.now() < CALM + 5_000, 'a poll comes');
        await w.advance(50);
      }
      const since = w.now();
      w.at(since + 5_000, () => {
        w.knobs.answer = () => undefined;
        w.release(TIMEOUT);
      });
      const looks = await watch(w, since + 15_000);
      isFresh(looks);
      const [hole, ...more] = holes(looks);
      assert.deepEqual(more, []);
      if (both) {
        assert.equal(hole, undefined);
      } else {
        assert.ok(hole !== undefined && hole.from <= since + 2_100 && hole.to >= since + 5_000 && hole.to <= since + 5_250, JSON.stringify(hole));
      }
    }
  });
});

describe('a stream that was good and falls more than 150 slots behind (P280)', () => {
  const FROM = 100_000;
  /** Good until FROM; from then on the first `bad` groups of sockets speak 200 slots behind, or always of the slot of FROM. */
  const falls = async (how: 'lags' | 'hangs', bad: number, plane: Parameters<typeof planeWorld>[0] = planeFile): Promise<PlaneWorld> => {
    const w: PlaneWorld = planeWorld(plane, {
      latency: LATENCY,
      streamSlot: (m) => (m < M0 + FROM || w.sockets.length > bad * FEEDS ? slotAt(m) : how === 'lags' ? slotAt(m) - 200n : slotAt(M0 + FROM)),
    });
    w.plane.start();
    await w.until(FROM);
    return w;
  };
  /** The renewals: each time every connection of the group ended together (P297). */
  const endsOf = (w: PlaneWorld): readonly number[] => {
    const ends = w.sockets.flatMap((s) => (s.terminatedAt === null ? [] : [s.terminatedAt - M0]));
    const times = [...new Set(ends)];
    assert.deepEqual(times.map((at) => ends.filter((x) => x === at).length), times.map(() => FEEDS), `all of them at once: ${ends.join(', ')}`);
    return times;
  };

  // `far`: from when on a poll is more than 150 slots above the stream's last word
  for (const [how, next, far] of [
    ['lags', 'good', FROM],
    ['lags', 'silent', FROM],
    ['hangs', 'good', FROM + 151 * 400],
  ] as const) {
    it(`it ${how}: the third poll in a row renews it, and beside a ${next} new one too the slot is the chain's at every look (P306; P: the feed's word on it)`, async () => {
      const w = await falls(how, 1);
      const looks = await watch(w, far + 30_000, () => {
        w.knobs.slots = next === 'good' || w.sockets.length === FEEDS;
      });
      isFresh(looks);
      assert.deepEqual(holes(looks), []);
      const renewed = endsOf(w)[0] ?? assert.fail('a renewal');
      assert.ok(renewed >= far + 2 * 1_700 && renewed <= far + 4 * 1_800 + LATENCY, String(renewed));
      assert.ok(startsOf(w, isPoll).includes(renewed - LATENCY), 'at the answer of a poll');
    });
  }

  it('a poll without an answer starts the count again (P: passed over)', async () => {
    const w = await falls('lags', 1);
    await w.until(FROM + 1_000); // the stream has said a slot far behind
    let left = 2;
    let failed = 0;
    w.knobs.answer = (s) => {
      left -= isPoll(s) ? 1 : 0;
      failed = isPoll(s) && left === 0 ? s.at - M0 : failed;
      return isPoll(s) && left === 0 ? TIMEOUT : undefined;
    };
    await w.until(FROM + 15_000);
    const after = startsOf(w, isPoll).filter((at) => at > failed);
    assert.ok(failed > 0);
    assert.deepEqual(endsOf(w), [(after[2] ?? 0) + LATENCY]);
  });

  it('every new stream lags too: a renewal a minute after the last, none sooner, and no slot of a lagging stream is given out (P: no minute; R664)', async () => {
    const w = await falls('lags', Number.POSITIVE_INFINITY);
    isFresh(await watch(w, FROM + 135_000));
    const ends = endsOf(w);
    assert.equal(ends.length, 3, ends.join(', '));
    ends.slice(1).forEach((at, i) => {
      const gap = at - (ends[i] ?? 0);
      assert.ok(gap >= 60_000 && gap <= 61_850, ends.join(', '));
    });
  });

  it('stop() while the third poll is on its way: the stream is not asked to renew (P)', async () => {
    let asked = 0;
    const copy = await spiedPlane((maker, real, args) => {
      const out = real(...args) as object;
      return maker === 'createStreamGroup' ? heard(out as { recycle(): void }, { recycle: () => void (asked += 1) }) : out;
    });
    // the run that goes on tells which poll it is; the same run again, stopped while that one is on the wire
    const w = await falls('lags', 1, copy);
    while (asked === 0) {
      assert.ok(w.now() < FROM + 10_000, 'three polls come');
      await w.advance(10);
    }
    const third = startsOf(w, isPoll).at(-1) ?? 0;
    assert.equal(third, w.now() - LATENCY, 'at its answer');
    assert.ok(startsOf(w, isPoll).filter((at) => at >= FROM).length >= 3);
    await w.advance(1_000);
    assert.equal(asked, 1);

    asked = 0;
    const same = await falls('lags', 1, copy);
    await same.until(third + 10);
    assert.deepEqual([startsOf(same, isPoll).at(-1), asked], [third, 0]);
    same.plane.stop();
    await same.advance(1_000);
    assert.equal(asked, 0);
  });
});

describe('RPC_ERRORS beside the polls (P243)', () => {
  it('one lost pool read of an exit opens it, though more than 60 polls of the last 2 minutes were good (P: judged over all results)', async () => {
    const w = await started(610_000);
    assert.ok(!w.open().includes('RPC_ERRORS'));
    const v = vetWorld({ index: 0 });
    w.knobs.answer = (s) => (s.method === 'getMultipleAccounts' ? TIMEOUT : undefined);
    const p = w.plane.pools.read({ venue: v.venue, pool: v.pool, mint: v.mint }, slot(0n), 'P0');
    await w.advance(1_000);
    assert.equal(await p, null);
    assert.ok(startsOf(w, isPoll).filter((at) => at > 490_000).length > 60);
    assert.ok(w.open().includes('RPC_ERRORS'));
  });
});

describe('why (P244)', () => {
  const wrong = (s: Sent) => (s.method === 'getGenesisHash' ? result(s, OTHER_CHAIN) : undefined);
  const refused = (s: Sent) => (s.method === 'getGenesisHash' ? status(403) : undefined);

  it("before the first good check 'cluster', then 'slot' until the feed knows one, then null; a feed that throws knows none (R637)", async () => {
    const w = planeWorld(planeFile, { latency: LATENCY });
    assert.equal(w.plane.why(), 'cluster');
    w.plane.start();
    await w.until(LATENCY - 1);
    assert.equal(w.plane.why(), 'cluster', 'asked, not answered');
    await w.until(LATENCY);
    assert.equal(w.plane.why(), 'slot');
    await w.until(3_000);
    assert.equal(w.plane.why(), null);
    for (const hide of [true, 'throw'] as const) {
      w.knobs.hide = () => hide;
      assert.equal(w.plane.why(), 'slot', String(hide));
    }
    w.knobs.hide = () => false;
    assert.equal(w.plane.why(), null);
  });

  it('the block goes before the cluster and the slot, the cluster before the slot (P: another order)', async () => {
    const [no, never] = [(): boolean => false, (): boolean => true];
    // [the check's answer, the slot feed's, why]; the clock and the slot of a plane 5 s old
    for (const [answer, hide, why] of [
      [refused, no, 'provider-blocked'], // no good check either
      [refused, never, 'provider-blocked'], // all three
      [wrong, no, 'cluster'],
      [wrong, never, 'cluster'],
    ] as const) {
      const w = await started(5_000, { answer, hide });
      assert.equal(slotOf(w) === null, hide === never, 'the stream lives');
      assert.equal(w.plane.why(), why);
    }
    // a good check and a known slot, then a block: alone, and with the slot gone
    const w = await started(20_000);
    w.knobs.answer = (s) => (isPoll(s) ? status(403) : undefined);
    await w.advance(2_000);
    assert.ok(slotOf(w) !== null);
    assert.equal(w.plane.why(), 'provider-blocked');
    w.knobs.hide = never;
    assert.equal(w.plane.why(), 'provider-blocked');
    w.plane.stop();
    assert.equal(w.plane.why(), null, 'after stop()');
  });

  it("a block that lifted: 'cluster' until a check is good again", async () => {
    const w = await started(20_000);
    w.knobs.answer = (s) => (isPoll(s) ? status(403) : undefined);
    await w.advance(2_000);
    let probes = 0;
    w.knobs.answer = (s) => {
      probes += s.method === 'getGenesisHash' ? 1 : 0;
      return s.method === 'getGenesisHash' && probes === 1 ? nodeError(s, -32_005) : undefined; // opens the provider, but is no good check
    };
    while (probes === 0) {
      assert.equal(w.plane.why(), 'provider-blocked');
      await w.advance(1_000);
      assert.ok(w.now() < 1_000_000, 'the probe comes');
    }
    await w.advance(1_000);
    assert.equal(w.plane.why(), 'cluster');
    await w.advance(17_000);
    assert.deepEqual([probes, w.plane.why()], [2, null]);
  });

  it("the hourly check: without an answer it changes nothing; one that finds another chain is 'cluster', and no page is asked after it (P: null, and pages the client refuses)", async () => {
    const w = await started(3_590_000);
    w.knobs.answer = (s) => (s.method === 'getGenesisHash' ? TIMEOUT : undefined);
    const checks = startsOf(w, (s) => s.method === 'getGenesisHash').length;
    await w.until(3_640_000);
    assert.ok(startsOf(w, (s) => s.method === 'getGenesisHash').length > checks);
    assert.equal(w.plane.why(), null);
    w.knobs.answer = wrong;
    await w.advance(17_000);
    assert.equal(w.report().health.events['chain-wrong-cluster'], 1);
    assert.ok(slotOf(w) !== null, 'the stream goes on');
    assert.equal(w.plane.why(), 'cluster');
    const { background } = w.report().chain;
    await w.advance(5 * MINUTE);
    assert.deepEqual(w.report().chain.background, background, 'a refused page would count as failed');
    assert.equal(w.plane.why(), 'cluster');
  });
});
