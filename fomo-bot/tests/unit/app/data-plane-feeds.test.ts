// The data plane over its live feed (PHASE3_DESIGN s.24.32, and s.24.39 since step 3k-15: one connection, to a provider of its
// own; C178, C185): what the plane says and does while the connection goes and comes back, falls silent, has no blocks or is
// late, and what the audit makes of notes that came late or never. A group of more connections is held to its rules in
// tests/unit/chain; the second provider's own reads are in data-plane-tip.test.ts. The real parts over the fake providers of
// data-plane-world.ts: a hand clock, no network, no key. Written from the design's text (D14).
//
// Planted bugs ("P:" in the titles): the feed asked of the first provider; a drop too short to be seen, or one nobody is told
// of; a connection left behind by stop(); a copy counted again; the feed's slots taken for the chain's; an audit that judges
// the last 10 slots, where notes are still on their way.
//
// Readings:
// - R785: "opens at the first look" is a call of breakers() with no time passed since the connection went, and also the one
//   tick that falls into the 35 ms without one.
// - R787: a live feed whose blocks were refused speaks for the slots (DATA_STALE stays closed) and for no note: `logs-missing`.
// - R788: one connection that ends loses what was on its way: here the last 5 s of notes, as measured at most before a cut. Every
//   such end is one break (`new-generation`), however fast the next one is there.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as planeFile from '../../../src/app/data-plane.ts';
import { PUBLICNODE } from '../../../src/chain/providers.ts';
import { GROUP_RULES } from '../../../src/chain/ws-group.ts';
import { FOMO } from '../../../src/fomo/addresses.ts';
import { addr } from '../fomo/flow-fixtures.ts';
import { M0, MINTS, MINUTE, USERS, isPoll, planeWorld, slotAt, type Knobs, type Listed, type PlaneWorld } from './data-plane-world.ts';

const LATENCY = 50;
/** By then every breaker of the start but FOMO_SIGNAL and RPC_ERRORS is over (s.21.5). */
const CALM = 370_000;
/** What the node sends on a connection in its last seconds never arrives (VERIFIED_FACTS s.19: at most 5 s seen). */
const DYING = 5_000;

async function started(ms: number, over: Partial<Knobs> = {}): Promise<PlaneWorld> {
  const w = planeWorld(planeFile, { latency: LATENCY, ...over });
  w.plane.start();
  await w.until(ms);
  return w;
}
/** DATA_STALE as the engine sees it: closed, open, or in its quiet minutes until then. */
const stale = (w: PlaneWorld): 'closed' | 'open' | number => {
  const b = w.plane.breakers.breakers().find((x) => x.name === 'DATA_STALE');
  return b === undefined ? 'closed' : (b.until ?? 'open');
};
/** The slot is known, and the chain's own of the last 2 s and the way there. */
const isFresh = (w: PlaneWorld): void => {
  const s = w.options.slotFeed.currentSlot();
  const behind = s === null ? null : slotAt(w.clock.mono) - s;
  assert.ok(behind !== null && behind >= 0n && behind <= 6n, `${String(w.now())}: ${String(behind)} slots behind the chain`);
};
/** One trade every `everyMs`, coin after coin; `heard` says whether the feed brings it. */
function trades(w: PlaneWorld, fromMs: number, toMs: number, everyMs: number, heard: () => boolean = () => true, then: (t: Listed) => void = () => undefined): void {
  for (let i = 0; fromMs + i * everyMs <= toMs; i += 1) {
    w.at(fromMs + i * everyMs, () => {
      then(w.trade({ mint: MINTS[i % 3] as Uint8Array, user: USERS[i % USERS.length] as Uint8Array, on: heard() ? [0] : [] }));
    });
  }
}

describe('the connection of one plane (s.24.39, P305, P313)', () => {
  it("start() opens one, at the feed's provider, with its slots and the blocks of the marker alone; stop() ends it, whatever it was doing, and none comes back (P: the first provider's stream; one left behind)", async () => {
    assert.equal(GROUP_RULES.feeds, 1);
    const w = planeWorld(planeFile, { latency: LATENCY });
    w.plane.start();
    assert.equal(w.sockets.length, 1);
    await w.until(20_000);
    assert.deepEqual([w.sockets.length, w.running().length], [1, 1]);
    assert.equal(w.sockets[0]?.url, PUBLICNODE.wsUrl);
    assert.deepEqual(w.sockets[0]?.sent, [
      '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}',
      `{"jsonrpc":"2.0","id":2,"method":"blockSubscribe","params":[{"mentionsAccountOrProgram":"${FOMO.marker}"},{"commitment":"confirmed","encoding":"base64","transactionDetails":"full","maxSupportedTransactionVersion":1,"showRewards":false}]}`,
    ]);
    // stopped at each 5 ms of a drop's way back: in the backoff, connecting, subscribing, asking for the blocks, live
    const seen = new Set<string>();
    for (let after = 0; after <= 100; after += 5) {
      const x = await started(20_000);
      x.drop();
      await x.advance(after);
      const newest = x.sockets[1];
      seen.add(newest === undefined ? 'backoff' : `${String(newest.sent.length)} sent`);
      x.plane.stop();
      assert.deepEqual([x.timers(), x.running().length], [0, 0], `${String(after)} ms after the drop`);
      const n = x.sockets.length;
      await x.advance(1_500);
      assert.equal(x.sockets.length, n, 'no connection after stop()');
    }
    assert.deepEqual([...seen].sort(), ['0 sent', '1 sent', '2 sent', 'backoff']);
    w.plane.stop();
    assert.deepEqual([w.timers(), w.running().length], [0, 0]);
    await w.advance(2 * MINUTE);
    assert.equal(w.sockets.length, 1);
  });
});

describe('the connection goes (s.21.5, s.24.39 section 5)', () => {
  it('DATA_STALE opens at the first look after it went; from the first look with one live it stays open 60 s and buys wait 5 minutes more (R785); the slot is known all the while (P306)', async () => {
    const w = await started(CALM);
    w.knobs.refuseSockets = true;
    w.drop();
    assert.equal(stale(w), 'open', 'no time has passed');
    await w.advance(20_000);
    assert.equal(stale(w), 'open');
    w.knobs.refuseSockets = false;
    while (w.running().every((s) => s.slotSub === null)) {
      assert.equal(stale(w), 'open');
      await w.advance(5);
      assert.ok(w.now() < CALM + 120_000, 'a connection comes back');
    }
    const back = w.now();
    let quiet: number | null = null;
    while (stale(w) !== 'closed') {
      const s = stale(w);
      if (typeof s === 'number' && quiet === null) {
        quiet = w.now();
      }
      assert.ok(quiet === null ? s === 'open' : typeof s === 'number', `once quiet it stays so: ${String(s)}`);
      isFresh(w);
      await w.advance(250);
      assert.ok(w.now() < back + 400_000, 'it closes');
    }
    // a stream's good looks begin with its first slot, 200 ms after the ack, and are taken once a second
    assert.ok(quiet !== null && quiet - back >= 60_000 && quiet - back <= 62_250, `open for ${String((quiet ?? 0) - back)} ms`);
    assert.ok(w.now() - quiet >= 299_000 && w.now() - quiet <= 301_250, `quiet for ${String(w.now() - quiet)} ms`);
    assert.deepEqual([w.report().gaps['stream-down'], w.report().gaps['new-generation']], [2, 1]);
  });

  it('back after 35 ms (P300): a tick that falls between opens it for the 60 s due (R785), else it stays closed; the ledger hears of the drop either way (P: a drop too short to be seen; a drop nobody is told of)', async () => {
    const seen: ('closed' | 'open')[] = [];
    for (let phase = 0; phase < 250; phase += 25) {
      const w = await started(CALM + phase);
      const gaps = (): number => w.report().gaps['stream-down'] + w.report().gaps['new-generation'];
      const before = gaps();
      w.drop();
      await w.advance(35); // no look of ours in between: 10 ms, 20 ms to open, 5 ms to the ack
      assert.equal(w.running().filter((s) => s.slotSub !== null).length, 1, 'it is back at once');
      await w.advance(265);
      const s = stale(w);
      assert.ok(s === 'open' || s === 'closed');
      seen.push(s);
      assert.ok(gaps() > before, `the ledger heard of it, ${s}`);
      if (s === 'open') {
        await w.advance(59_000);
        assert.equal(stale(w), 'open');
        await w.advance(3_000);
        assert.equal(typeof stale(w), 'number');
      }
    }
    // the drops cover every place in the 250 ms between two ticks: one or two of the ten hold a tick
    const hits = seen.filter((s) => s === 'open').length;
    assert.ok(hits >= 1 && hits <= 2, `${String(hits)} of ${String(seen.length)} seen`);
  });

  it('a drop every 130 s for 20 minutes, each losing the last 5 s of notes: each is one break, what came is counted once, and no window over a drop is called whole (R788; P: a copy counted again; a generation that stays)', async () => {
    const w = await started(CALM);
    const ends = Array.from({ length: 9 }, (_v, i) => CALM + 20_000 + i * 130_000);
    for (const at of ends) {
      w.at(at, () => {
        w.drop();
      });
    }
    const to = CALM + 20 * MINUTE;
    let lost = 0;
    const heard = (): boolean => {
      const comes = w.carries() && !ends.some((e) => w.now() >= e - DYING && w.now() < e);
      lost += comes ? 0 : 1;
      return comes;
    };
    trades(w, CALM + 300, to, 700, heard, (t) => {
      // the node tells a trade again on the next connection, now and then
      if (ends.some((e) => w.now() - e > 100 && w.now() - e < 1_500)) {
        w.trade({ again: t, on: [0] });
      }
    });
    const before = w.report();
    await w.until(to + 1_000);
    const r = w.report();
    assert.ok(lost > 50);
    assert.deepEqual([r.ingest.accepted, r.ingest.markerNotes, r.ingest.decode.legs], [w.listed.length - lost, w.listed.length - lost, w.listed.length - lost], 'each that came, once');
    assert.ok(r.ingest.duplicates >= ends.length, `the copies were seen as such: ${String(r.ingest.duplicates)}`);
    assert.equal(r.gaps['new-generation'] - before.gaps['new-generation'], ends.length);
    assert.ok(r.feed.down >= 1 && r.feed.down <= 3 * ends.length + 3, `${String(r.feed.down)} looks without it (C188)`);
    assert.deepEqual([r.stream.reconnects, r.health.events['chain-ws-down'], r.health.events['chain-ws-flapping']], [ends.length, ends.length, 0], 'so far apart they are no flapping (P296)');
    const windows = w.plane.crowd(addr(MINTS[0] as Uint8Array))?.windows ?? [];
    assert.deepEqual(windows.map((x) => [x.minutes, x.gapFree]), [[1, true], [5, false], [15, false]], 'the last drop was 140 s ago');
    assert.ok(windows.slice(1).every((x) => x.gaps.includes('new-generation')));
  });

  it('the same trade again, seconds later and on the next connection, is one trade', async () => {
    const w = await started(20_000);
    const it = w.trade();
    w.at(25_000, () => void w.trade({ again: it }));
    w.at(30_000, () => {
      w.drop();
    });
    w.at(35_000, () => void w.trade({ again: it }));
    await w.until(45_000);
    const { notes, accepted, duplicates, legs } = w.report().ingest;
    assert.deepEqual([notes, accepted, duplicates, legs.total], [3, 1, 2, 1]);
    assert.equal(w.plane.crowd(addr(MINTS[0] as Uint8Array))?.windows[0]?.legs, 1);
  });
});

describe('a connection that lives and does not do its work', () => {
  it('one that says nothing is ended and tried again every 5 s; no buy meanwhile, and the slot never notices (P306)', async () => {
    const w = await started(CALM);
    w.knobs.silent = () => true;
    await w.advance(6_000);
    while (w.now() < CALM + MINUTE) {
      await w.advance(50);
      assert.equal(stale(w), 'open', `at ${String(w.now())}`);
      isFresh(w);
    }
    assert.ok(w.report().health.events['chain-ws-stall'] >= 5, 'every 5 s of silence');
    assert.ok(w.running().length <= 1);
  });

  it('one without its blocks carries the slots alone: a gap, told after 30 s, DATA_STALE closed all the while (R787); asked for again on a new connection, they come back and the gap ends', async () => {
    const w = await started(CALM);
    const before = w.report().gaps;
    w.knobs.refuseLogs = true;
    await w.advance(1_010 - (w.now() % 250)); // off the ticks: this drop is seen by the ledger alone
    w.drop();
    for (const end = w.now() + 35_000; w.now() < end; ) {
      await w.advance(250);
      assert.equal(stale(w), 'closed');
    }
    const { 'logs-missing': missing, 'new-generation': broken, 'stream-down': down } = w.report().gaps;
    assert.deepEqual([missing, broken, down], [before['logs-missing'] + 1, before['new-generation'] + 1, before['stream-down']]);
    assert.deepEqual(w.alertsOf('logs-missing').map((a) => a.severity), ['warn']);
    w.knobs.refuseLogs = false;
    const n = w.sockets.length;
    await w.advance(2 * MINUTE);
    assert.ok(w.sockets.length > n && w.running().every((s) => s.logSub !== null), 'a new connection, with its blocks');
    const { accepted } = w.report().ingest;
    w.trade();
    await w.advance(500);
    assert.equal(w.report().ingest.accepted, accepted + 1);
  });

  it('one that is 200 slots behind: no buy from the first look on (P307), it is ended at the answer of a poll, and the slot is the chain\'s all the while (P306; P: its slots told to the slot feed)', async () => {
    const FROM = CALM;
    const w: PlaneWorld = planeWorld(planeFile, { latency: LATENCY, streamSlot: (m) => (m >= M0 + FROM && w.sockets.length === 1 ? slotAt(m) - 200n : slotAt(m)) });
    w.plane.start();
    await w.until(FROM + 1_500);
    assert.equal(stale(w), 'open');
    while (w.now() < FROM + MINUTE) {
      await w.advance(50);
      isFresh(w);
    }
    const end = (w.sockets[0]?.terminatedAt ?? 0) - M0;
    assert.ok(w.sent.some((s) => isPoll(s) && s.at - M0 === end - LATENCY) && end <= FROM + 12_000, String(end));
    assert.deepEqual([w.sockets.length, w.running().length], [2, 1]);
    const { feed } = w.report().feed;
    assert.ok(feed.over >= 1 && feed.over <= 12 && feed.most !== null && feed.most >= 200 && feed.most <= 203, `the count says it (C188): ${JSON.stringify(feed)}`);
  });
});

describe('the audit over the live feed (s.20.9, P316)', () => {
  it('a trade that the feed never brought is missed: the audit names the share, and nothing hides it', async () => {
    const w = await started(10_000);
    trades(w, 11_000, 300_000, 900);
    for (let at = 130_450; at < 200_000; at += 1_800) {
      w.at(at, () => {
        w.trade({ lost: true });
      });
    }
    await w.until(310_000);
    const { done, lowestBps } = w.report().audits;
    assert.ok(done >= 2 && lowestBps !== null && lowestBps >= 6_000 && lowestBps <= 9_000, `one in three was lost for a while: ${String(lowestBps)}`);
  });

  it('every trade comes 118 slots late, as measured at most: none is judged before it can have come, so every audit is whole (P: the last 10 slots left out, not 160)', async () => {
    const w = await started(10_000);
    trades(w, 11_000, 600_000, 900, () => false, (t) => {
      w.at(w.now() + 118 * 400, () => {
        w.trade({ again: t });
      });
    });
    await w.until(650_000);
    const r = w.report();
    assert.ok(r.audits.done >= 4, `${String(r.audits.done)} audits`);
    assert.deepEqual([r.audits.lowestBps, r.audits.medianBps], [10_000, 10_000]);
    assert.deepEqual([r.ingest.accepted, r.gaps['stale-note']], [w.listed.length, 0]);
    const { trades: late, feed } = r.feed;
    assert.deepEqual([late.to10, late.to50, late.to150, late.over], [0, 0, r.ingest.notes, 0], 'each trade is counted, by its own slot (C188)');
    assert.ok(late.most !== null && late.most >= 118 && late.most <= 120, String(late.most));
    assert.equal(feed.to10, r.feed.live - r.feed.unknown, 'the feed itself was on time');
  });
});
