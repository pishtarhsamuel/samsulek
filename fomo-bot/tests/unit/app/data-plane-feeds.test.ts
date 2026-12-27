// The data plane over its group of connections (PHASE3_DESIGN s.24.32, step 3k-10; C178): what the plane says and does while one
// feed goes and the others stay, and that it says what it always said once none is left. The group alone is in
// tests/unit/chain; the slot feed, the ticks and the report over the whole stream are in the other data-plane files, where
// `drop()` ends every connection. The real parts over the fake provider of data-plane-world.ts: a hand clock, no network, no
// key. Written from the design's text before the code (D14).
//
// Planted bugs ("P:" in the titles): the state of one feed taken for the group's; a new generation at every drop; a feed taken
// over that had not covered for 15 s; a copy counted again; the last reading taken for the stream's slot, whichever feed gave
// it; one feed renewed, not all; one feed stopped, not all.
//
// Readings:
// - R784: "one at a time" for no gap at all is a drop every 16 s, each feed's life 48 s (the 47 s measured): the feed that takes
//   over has then covered for 32 s. Below 15 s of cover a break is right, and DATA_STALE still stays closed: both are pinned.
// - R785: "opens at the first look" is a call of breakers() with no time passed since the last connection went, and also the one
//   tick that falls into a whole stream's 275 ms without a connection.
// - R786: the best word stands for LAG_RULES.freshMs (2 s) after it was given, so a stream whose good feed went is renewed that
//   much later than one that lags as a whole: within 15 s all the same.
// - R787: a live feed whose logs were refused speaks for the slot (DATA_STALE stays closed) and for no note: `logs-missing` opens
//   only once no feed has the logs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as planeFile from '../../../src/app/data-plane.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { GROUP_RULES } from '../../../src/chain/ws-group.ts';
import { FOMO } from '../../../src/fomo/addresses.ts';
import { addr } from '../fomo/flow-fixtures.ts';
import { M0, MINTS, MINUTE, USERS, isPoll, planeWorld, slotAt, type Knobs, type PlaneWorld } from './data-plane-world.ts';

const FEEDS = GROUP_RULES.feeds;
const PLACES: readonly number[] = Array.from({ length: FEEDS }, (_v, i) => i);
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
/** DATA_STALE as the engine sees it: null, open, or in its quiet minutes until then. */
const stale = (w: PlaneWorld): 'closed' | 'open' | number => {
  const b = w.plane.breakers.breakers().find((x) => x.name === 'DATA_STALE');
  return b === undefined ? 'closed' : (b.until ?? 'open');
};
const slotOf = (w: PlaneWorld): bigint | null => w.options.slotFeed.currentSlot();
/** The feed's slot is known, and the chain's own of the last 2 s and the way there. */
const isFresh = (w: PlaneWorld): void => {
  const s = slotOf(w);
  const behind = s === null ? null : slotAt(w.clock.mono) - s;
  assert.ok(behind !== null && behind >= 0n && behind <= 6n, `${String(w.now())}: ${String(behind)} slots behind the chain`);
};

interface Turns {
  readonly fromMs: number;
  readonly toMs: number;
  /** A connection ends this often, the places in turn. */
  readonly everyMs: number;
}
/** The connections end one after the other; what each did not deliver in its last seconds is `carrying`'s to say. */
function inTurn(w: PlaneWorld, { fromMs, toMs, everyMs }: Turns): { readonly drops: number; carrying(): readonly number[] } {
  const ends: { readonly at: number; readonly feed: number }[] = [];
  for (let k = 0; fromMs + k * everyMs <= toMs; k += 1) {
    const [at, feed] = [fromMs + k * everyMs, k % FEEDS];
    ends.push({ at, feed });
    w.at(at, () => {
      w.dropOne(feed);
    });
  }
  return { drops: ends.length, carrying: () => PLACES.filter((p) => !ends.some((e) => e.feed === p && w.now() < e.at && w.now() >= e.at - DYING)) };
}
/** One trade every `everyMs`, each on the places `on` names then. */
function trades(w: PlaneWorld, fromMs: number, toMs: number, everyMs: number, on: (i: number) => readonly number[]): void {
  for (let i = 0; fromMs + i * everyMs <= toMs; i += 1) {
    w.at(fromMs + i * everyMs, () => {
      const places = on(i);
      assert.ok(w.carries({ on: places }), `some feed brings the note of ${String(w.now())}`);
      w.trade({ mint: MINTS[i % 3] as Uint8Array, user: USERS[i % USERS.length] as Uint8Array, on: places });
    });
  }
}

describe('the connections of one plane (s.24.32, P291)', () => {
  it('start() opens three, all to the one endpoint, each with the slots and the marker alone; stop() ends every one, whatever each was doing, and none comes back (P: one of them stopped)', async () => {
    const w = planeWorld(planeFile, { latency: LATENCY });
    w.plane.start();
    assert.equal(w.sockets.length, 3);
    await w.until(20_000);
    assert.deepEqual([w.sockets.length, w.running().length, FEEDS], [3, 3, 3]);
    for (const s of w.sockets) {
      assert.equal(s.url, PUBLIC_MAINNET.wsUrl);
      assert.deepEqual(s.sent, ['{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}', `{"jsonrpc":"2.0","id":2,"method":"logsSubscribe","params":[{"mentions":["${FOMO.marker}"]},{"commitment":"confirmed"}]}`]);
    }
    // stopped at each 5 ms of a drop's way back: in the backoff, connecting, subscribing, asking for the logs, live
    const seen = new Set<string>();
    for (let after = 0; after <= 300; after += 5) {
      const x = await started(20_000);
      x.dropOne(1);
      await x.advance(after);
      const newest = x.sockets[FEEDS];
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
    assert.equal(w.sockets.length, 3);
  });
});

describe('one feed at a time goes (C178)', () => {
  it('ten minutes, a drop every 16 s, each losing its last 5 s of notes: DATA_STALE stays closed at every look, every note is counted once, no gap opens and nobody is told (P: one feed taken for the group; a new generation at each drop; a copy counted again)', async () => {
    const w = await started(CALM);
    assert.equal(stale(w), 'closed');
    const [from, to] = [CALM + 16_000, CALM + 10 * MINUTE];
    const { drops, carrying } = inTurn(w, { fromMs: from, toMs: to, everyMs: 16_000 });
    assert.equal(drops, 37);
    trades(w, CALM + 300, to, 700, carrying);
    const before = w.report();
    while (w.now() < to + 1_000) {
      await w.advance(50);
      assert.equal(stale(w), 'closed', `at ${String(w.now())}`);
      isFresh(w);
    }
    const r = w.report();
    assert.deepEqual(r.gaps, before.gaps, 'no gap of any kind');
    assert.deepEqual([r.gaps['stream-down'], r.gaps['new-generation']], [1, 0], 'the start alone');
    assert.ok(w.listed.length > 850);
    assert.deepEqual([r.ingest.accepted, r.ingest.markerNotes, r.ingest.decode.legs], [w.listed.length, w.listed.length, w.listed.length], 'each trade once');
    assert.ok(r.ingest.duplicates > w.listed.length, `the copies were seen as such: ${String(r.ingest.duplicates)}`);
    assert.equal(r.ingest.notes, r.ingest.accepted + r.ingest.duplicates);
    assert.equal(r.stream.reconnects, drops);
    assert.deepEqual([r.health.events['chain-ws-down'], r.health.events['chain-ws-flapping']], [drops, 0], 'single drops are counted, and are no flapping (P296)');
    assert.deepEqual(w.alerts.filter((a) => a.at > CALM && /data-stale|stream|flapping|logs/.test(a.code)), []);
    // and the windows are whole: nothing but gap-free ones, 11 s later (the flow book's 10 s to settle)
    await w.advance(11_000);
    for (const m of [0, 1, 2]) {
      const windows = w.plane.crowd(addr(MINTS[m] as Uint8Array))?.windows ?? [];
      assert.deepEqual(windows.map((x) => [x.minutes, x.gapFree, [...x.gaps]]).slice(0, 2), [[1, true, []], [5, true, []]]);
      const booked = (min: number): number => w.listed.filter((_l, i) => i % 3 === m && CALM + 300 + i * 700 >= w.now() - 10_000 - min * MINUTE && CALM + 300 + i * 700 < w.now() - 10_000).length;
      for (const x of windows.slice(0, 2)) {
        assert.ok(Math.abs(x.legs - booked(x.minutes)) <= 1, `coin ${String(m)}, ${String(x.minutes)} min: ${String(x.legs)} legs of ${String(booked(x.minutes))}`);
      }
    }
  });

  it('lives of 6 s, a drop every 2 s: DATA_STALE still stays closed and every note is counted once; that no feed covered for 15 s is said as a gap, and the breaks as flapping (P: a feed taken over that had not covered)', async () => {
    const w = await started(CALM);
    const to = CALM + 2 * MINUTE;
    // the notes come on every feed that has its logs: here the lives are the point, not their last seconds
    inTurn(w, { fromMs: CALM + 2_000, toMs: to, everyMs: 2_000 });
    trades(w, CALM + 300, to, 700, () => PLACES);
    const before = w.report().gaps;
    while (w.now() < to + 5_000) {
      await w.advance(50);
      assert.equal(stale(w), 'closed', `at ${String(w.now())}`);
    }
    const r = w.report();
    assert.equal(r.ingest.accepted, w.listed.length);
    assert.equal(r.gaps['stream-down'], before['stream-down']);
    assert.ok(r.gaps['new-generation'] > before['new-generation'], 'the feed that went was not covered for');
    assert.equal(r.health.events['chain-ws-flapping'], 1);
  });

  it('a feed that says nothing is ended and tried again, alone; the slot and DATA_STALE never notice', async () => {
    for (const place of PLACES) {
      const w = await started(CALM);
      w.knobs.silent = (feed) => feed === place;
      while (w.now() < CALM + MINUTE) {
        await w.advance(50);
        assert.equal(stale(w), 'closed', `place ${String(place)} at ${String(w.now())}`);
        isFresh(w);
      }
      assert.ok(w.report().health.events['chain-ws-stall'] >= 5, 'every 5 s of silence');
      assert.ok(w.sockets.every((s) => s.terminatedAt === null || s.feed === place), 'the others were left alone');
      assert.equal(w.running().length >= FEEDS - 1, true);
    }
  });

  it('a feed without its logs carries the slot alone: no gap and no word while another has them, `logs-missing` as soon as none does, and DATA_STALE closed all the while (R787)', async () => {
    const w = await started(CALM);
    w.knobs.refuseLogs = true;
    w.dropOne(1);
    await w.advance(1_000);
    w.knobs.refuseLogs = false;
    assert.deepEqual(w.running().map((s) => [s.feed, s.logSub !== null]).sort(), PLACES.map((p) => [p, p !== 1]));
    const before = w.report().gaps;
    trades(w, w.now() + 500, w.now() + 40_000, 1_000, () => PLACES);
    await w.advance(41_000);
    assert.deepEqual(w.report().gaps, before);
    assert.equal(w.report().ingest.accepted, w.listed.length);
    assert.deepEqual(w.alertsOf('logs-missing'), []);
    w.knobs.refuseSockets = true;
    for (const p of PLACES.filter((x) => x !== 1)) {
      w.dropOne(p);
    }
    for (const end = w.now() + 35_000; w.now() < end; ) {
      await w.advance(250);
      assert.equal(stale(w), 'closed');
    }
    const { 'logs-missing': missing, 'new-generation': broken, 'stream-down': down } = w.report().gaps;
    assert.deepEqual([missing, broken, down], [before['logs-missing'] + 1, before['new-generation'] + 1, before['stream-down']]);
    assert.deepEqual(w.alertsOf('logs-missing').map((a) => a.severity), ['warn']);
  });

  it('the same note again by the slower feeds, seconds later, is one trade', async () => {
    const w = await started(20_000);
    const it = w.trade({ on: [0] });
    for (const [i, p] of PLACES.slice(1).entries()) {
      w.at(25_000 + i * 5_000, () => {
        w.trade({ again: it, on: [p] });
      });
    }
    await w.until(45_000);
    const { notes, accepted, duplicates, legs } = w.report().ingest;
    assert.deepEqual([notes, accepted, duplicates, legs.total], [FEEDS, 1, FEEDS - 1, 1]);
    assert.equal(w.plane.crowd(addr(MINTS[0] as Uint8Array))?.windows[0]?.legs, 1);
  });
});

describe('no feed is left (s.21.5, as before)', () => {
  it('DATA_STALE opens at the first look after the last one goes, not before; from the first look with one live it stays open 60 s and buys wait 5 minutes more (R785; P: the state of the last feed that spoke)', async () => {
    const w = await started(CALM);
    w.knobs.refuseSockets = true;
    for (const p of PLACES.slice(1)) {
      w.dropOne(p);
      assert.equal(stale(w), 'closed');
      await w.advance(3_000);
      assert.equal(stale(w), 'closed', `${String(FEEDS - p)} left`);
    }
    w.dropOne(0);
    assert.equal(stale(w), 'open', 'no time has passed');
    assert.equal(w.plane.breakers.breakers().find((b) => b.name === 'DATA_STALE')?.until, null);
    await w.advance(20_000);
    assert.equal(stale(w), 'open');
    w.knobs.refuseSockets = false;
    while (w.running().every((s) => s.slotSub === null)) {
      assert.equal(stale(w), 'open');
      await w.advance(5);
      assert.ok(w.now() < CALM + 120_000, 'a connection comes back');
    }
    const back = w.now(); // one feed is enough, however long the others stay away
    let quiet: number | null = null;
    while (stale(w) !== 'closed') {
      const s = stale(w);
      if (typeof s === 'number' && quiet === null) {
        quiet = w.now();
      }
      assert.ok(quiet === null ? s === 'open' : typeof s === 'number', `once quiet it stays so: ${String(s)}`);
      await w.advance(250);
      assert.ok(w.now() < back + 400_000, 'it closes');
    }
    // a stream's good looks begin with its first slot, 200 ms after the ack, and are taken once a second
    assert.ok(quiet !== null && quiet - back >= 60_000 && quiet - back <= 62_250, `open for ${String((quiet ?? 0) - back)} ms`);
    assert.ok(w.now() - quiet >= 299_000 && w.now() - quiet <= 301_250, `quiet for ${String(w.now() - quiet)} ms`);
    assert.deepEqual([w.report().gaps['stream-down'], w.report().gaps['new-generation']], [2, 1]);
  });

  it('all at once, and the first one back after 35 ms (P300): a tick that falls between opens it for the 60 s due (R785), else it stays closed; the ledger hears of the drop either way (P: a drop too short to be seen; a drop nobody is told of)', async () => {
    const seen: ('closed' | 'open')[] = [];
    for (let phase = 0; phase < 250; phase += 25) {
      const w = await started(CALM + phase);
      const gaps = (): number => w.report().gaps['stream-down'] + w.report().gaps['new-generation'];
      const before = gaps();
      w.drop();
      await w.advance(35); // no look of ours in between: 10 ms, 20 ms to open, 5 ms to the ack
      assert.equal(w.running().filter((s) => s.slotSub !== null).length, 1, 'one is back, at once; the others keep their wait');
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
});

describe('a feed that lags (the lag watch keeps the best word)', () => {
  const FROM = 100_000;
  const lagging = (places: readonly number[]): Partial<Knobs> => ({ streamSlot: (m, feed) => (m >= M0 + FROM && places.includes(feed) ? slotAt(m) - 200n : slotAt(m)) });

  it('200 slots behind beside good ones, in any place, alone or two of them: nothing is renewed for three minutes and the slot stays known (P: the last reading, whichever feed gave it)', async () => {
    for (const places of [...PLACES.map((p) => [p]), PLACES.slice(1), PLACES.slice(0, -1)]) {
      const w = await started(FROM, lagging(places));
      while (w.now() < FROM + 3 * MINUTE) {
        await w.advance(50);
        isFresh(w);
      }
      assert.ok(w.sent.filter((s) => isPoll(s) && s.at > M0 + FROM).length > 90, 'the polls went on');
      assert.deepEqual([w.sockets.length, w.running().length], [FEEDS, FEEDS], `places ${places.join(', ')}`);
    }
  });

  it('all of them: every one is ended at the same moment, the answer of a poll, and the slot is known again within 15 s (P297; P: one renewed, the others left behind)', async () => {
    const w: PlaneWorld = planeWorld(planeFile, { latency: LATENCY, streamSlot: (m) => (m >= M0 + FROM && w.sockets.length <= FEEDS ? slotAt(m) - 200n : slotAt(m)) });
    w.plane.start();
    await w.until(FROM + 20_000);
    const ends = w.sockets.slice(0, FEEDS).map((s) => (s.terminatedAt ?? 0) - M0);
    assert.equal(new Set(ends).size, 1, ends.join(', '));
    assert.ok(w.sent.some((s) => isPoll(s) && s.at - M0 === (ends[0] ?? 0) - LATENCY));
    assert.ok((ends[0] ?? 0) <= FROM + 12_000);
    assert.deepEqual([w.sockets.length, w.running().length], [2 * FEEDS, FEEDS]);
    while (w.now() < FROM + MINUTE) {
      await w.advance(50);
      isFresh(w);
    }
  });

  it('the good one goes and only those behind are left: they are renewed, no later than 15 s on (R786; P: a dead feed\'s word that stands for good)', async () => {
    const w = await started(FROM + 30_000, lagging(PLACES.slice(1)));
    const old = [...w.sockets];
    assert.equal(w.sockets.length, FEEDS);
    w.knobs.refuseSockets = true;
    w.dropOne(0);
    await w.advance(15_000);
    assert.ok(old.every((s) => s.terminatedAt !== null), 'every one');
    const ends = old.slice(1).map((s) => (s.terminatedAt ?? 0) - M0 - FROM - 30_000);
    assert.equal(new Set(ends).size, 1);
    assert.ok((ends[0] ?? 0) >= 2_000 + LATENCY, `not on the word of one poll: ${ends.join(', ')}`);
  });
});

describe('the audit over several feeds (s.20.9)', () => {
  it('each note came by one feed only, a different one each time, while they drop in turn: full coverage in every audit, and no trade twice (P: the notes of one feed)', async () => {
    const w = await started(10_000);
    const { carrying } = inTurn(w, { fromMs: 40_000, toMs: 600_000, everyMs: 16_000 });
    trades(w, 11_000, 600_000, 900, (i) => {
      const able = carrying().filter((p) => w.carries({ on: [p] }));
      return [able[i % able.length] ?? assert.fail('a feed that brings it')];
    });
    await w.until(610_000);
    const r = w.report();
    assert.ok(r.audits.done >= 4, `${String(r.audits.done)} audits`);
    assert.deepEqual([r.audits.lowestBps, r.audits.medianBps, r.audits.skipped['stream-down']], [10_000, 10_000, 0]);
    assert.deepEqual([r.ingest.notes, r.ingest.accepted, r.ingest.duplicates], [w.listed.length, w.listed.length, 0]);
    assert.equal(r.signal['coverage-low'].opened, 0);
  });

  it('a note that no feed brought is still missed: the audit names the share, and the group hides nothing (P: a coverage that counts the feeds)', async () => {
    const w = await started(10_000);
    trades(w, 11_000, 300_000, 900, (i) => [i % FEEDS]);
    for (let at = 130_450; at < 260_000; at += 1_800) {
      w.at(at, () => {
        w.trade({ lost: true });
      });
    }
    await w.until(310_000);
    const { done, lowestBps } = w.report().audits;
    assert.ok(done >= 2 && lowestBps !== null && lowestBps >= 6_000 && lowestBps <= 7_500, `one in three was lost: ${String(lowestBps)}`);
  });
});
