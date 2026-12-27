// The data plane in random trouble (PHASE3_DESIGN s.21.2, s.21.5, s.21.6, s.21.12; C20, P74, P132): five minutes in which the
// provider times out, fails, limits, blocks, hangs or throws, the connections drop (all at once, or one after the other, each
// losing the notes of its last seconds), stall or are refused, the feed is null, the process freezes, a note is broken, and
// every 37 s one comes twice; then calm. The real parts over the fake provider of
// tests/unit/app/data-plane-world.ts. Written before createDataPlane exists (D14). What always holds:
// 1. the wire: the six reads of s.21.6 and nothing else; never two pages within 15 s; at most GROUP_RULES.feeds open connections, each
//    with one slotSubscribe and one logsSubscribe; with no 429 and no 403 the governor never has to refuse a read (P: `done` not
//    called after a throw);
// 2. entries: breakers() never throws, and names DATA_STALE open whenever the feed is null or there is no connection;
// 3. the notes: a trade counts once however often it comes; a window that says 'gap-free' lost no trade, and its legs are
//    the trades booked in it (P: a loss without its gap, notes thrown away while the feed is null);
// 4. it comes back by itself: once the trouble is over only FOMO_SIGNAL is left, every loop goes on, no read is under way
//    (P: a loop that a throw ended);
// 5. stop() at the end leaves no timer and no connection, and a plane made after it (a restart) begins at nothing.
//
// Reading R783: "no connection" in 2 is none at all: one that is down beside another opens nothing (s.24.32).
// Reading R281: a note that waited out a null feed is booked at the drain that took it (P132), so its trade can lie as much
// later as that outage was long, and no gap says so. Entries are off by DATA_STALE in that time, and for minutes after.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import * as planeFile from '../../../src/app/data-plane.ts';
import { GROUP_RULES } from '../../../src/chain/ws-group.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { addr } from '../../unit/fomo/flow-fixtures.ts';
import { isDeepFrozen } from '../../unit/venues/layouts.ts';
import { M0, MINTS, TIMEOUT, USERS, planeWorld, result, status, type Listed, type PlaneWorld, type Sent } from '../../unit/app/data-plane-world.ts';

const TROUBLE = 300_000;
const COINS = 2;
const FEEDS = GROUP_RULES.feeds;
/** 'drops-in-turn': one connection ends this often, and what the node sends on it for so long before that never arrives. */
const TURN = 7_000;
const DYING = 3_000;
const READS = ['getBlockTime', 'getGenesisHash', 'getMinimumBalanceForRentExemption', 'getMultipleAccounts', 'getSignaturesForAddress', 'getSlot'];
/** The ticks' period, and how far a booking can be from what this file computes: a tick or two. */
const TICK = 250;
const NEAR = 1_000;

/** What goes wrong, from when, for how long (a moment only for some). */
const KINDS = ['timeout', 'http-500', 'http-429', 'http-403', 'hang', 'throw', 'odd-answer', 'drop', 'drops-in-turn', 'refuse', 'no-slots', 'null-feed', 'freeze', 'broken-note'] as const;
type Kind = (typeof KINDS)[number];
interface Trouble {
  readonly kind: Kind;
  readonly at: number;
  readonly ms: number;
}
/** Some kinds, each once. */
const troubles: fc.Arbitrary<readonly Trouble[]> = fc
  .shuffledSubarray([...KINDS], { minLength: 3, maxLength: 6 })
  .chain((kinds) => fc.tuple(...kinds.map((kind) => fc.record({ kind: fc.constant(kind), at: fc.integer({ min: 0, max: TROUBLE - 1 }), ms: fc.integer({ min: 5_000, max: 40_000 }) }))));

interface Traded {
  readonly it: Listed;
  readonly at: number;
  readonly coin: number;
  /** Whether a live subscription brought it. */
  readonly received: boolean;
}
interface Scene {
  readonly w: PlaneWorld;
  readonly trades: Traded[];
  /** Whether the feed was null, every 250 ms. */
  readonly feed: { readonly at: number; readonly known: boolean }[];
}

function troubled(list: readonly Trouble[]): Scene {
  const on = (kind: Kind, now: number): boolean => list.some((t) => t.kind === kind && now >= t.at && now < t.at + t.ms);
  const w = planeWorld(planeFile, {
    answer: (s) => {
      const now = s.at - M0;
      if (on('throw', now)) {
        throw new Error('the transport broke');
      }
      for (const [kind, out] of [
        ['hang', 'hang'],
        ['timeout', TIMEOUT],
        ['http-500', status(500)],
        ['http-429', status(429)],
        ['http-403', status(403)],
      ] as const) {
        if (on(kind, now)) {
          return out;
        }
      }
      return on('odd-answer', now) && s.method !== 'getGenesisHash' ? result(s, 'what') : undefined;
    },
    hide: (m) => on('null-feed', m - M0),
  });
  const turns = list.find((t) => t.kind === 'drops-in-turn');
  /** The places that still carry a note now. */
  const carrying = (): readonly number[] => {
    const all = Array.from({ length: FEEDS }, (_v, i) => i);
    const into = turns === undefined ? -1 : w.now() - turns.at;
    const isDying = turns !== undefined && into >= 0 && into < Math.floor(turns.ms / TURN) * TURN && into % TURN >= TURN - DYING;
    return isDying ? all.filter((i) => i !== Math.floor(into / TURN) % FEEDS) : all;
  };
  const trades: Traded[] = [];
  const feed: { readonly at: number; readonly known: boolean }[] = [];
  const last = TROUBLE + 80_000;
  for (let at = 500; at < last; at += 1_000) {
    const coin = Math.floor(at / 1_000) % COINS;
    w.at(at, () => {
      const on = carrying();
      const received = w.carries({ on });
      const it = w.trade({ mint: MINTS[coin] as Uint8Array, user: USERS[Math.floor(at / 1_000) % 7] as Uint8Array, on });
      trades.push({ it, at: w.now(), coin, received });
    });
  }
  for (let at = 0; at < last; at += TICK) {
    w.at(at, () => {
      feed.push({ at: w.now(), known: w.options.slotFeed.currentSlot() !== null });
    });
  }
  for (let at = 20_100; at < last; at += 37_000) {
    w.at(at, () => {
      const old = trades.at(-1);
      if (old !== undefined) {
        w.trade({ again: old.it, mint: MINTS[old.coin] as Uint8Array, on: carrying() });
      }
    });
  }
  const drop = (): void => {
    if (w.running().length > 0) {
      w.drop();
    }
  };
  for (const t of list) {
    const end = t.at + t.ms;
    const from = (f: () => void): void => {
      w.at(t.at, f);
    };
    if (t.kind === 'drop') {
      from(drop);
    } else if (t.kind === 'drops-in-turn') {
      for (let k = 0; (k + 1) * TURN <= t.ms; k += 1) {
        w.at(t.at + (k + 1) * TURN, () => {
          if (w.running().some((s) => s.feed === k % FEEDS)) {
            w.dropOne(k % FEEDS);
          }
        });
      }
    } else if (t.kind === 'hang') {
      w.at(end, () => {
        w.release();
      });
    } else if (t.kind === 'refuse') {
      from(() => {
        w.knobs.refuseSockets = true;
        drop();
      });
      w.at(end, () => {
        w.knobs.refuseSockets = false;
      });
    } else if (t.kind === 'no-slots') {
      from(() => {
        w.knobs.slots = false;
      });
      w.at(end, () => {
        w.knobs.slots = true;
      });
    } else if (t.kind === 'broken-note') {
      from(() => {
        const s = w.running().find((x) => x.logSub !== null); // one connection's alone
        if (s !== undefined) {
          s.h.message(`{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":1}},"subscription":${String(s.logSub)}}}`);
        }
      });
    }
  }
  return { w, trades, feed };
}

function wire(w: PlaneWorld, limited: boolean): void {
  assert.deepEqual([...new Set(w.sent.map((s) => s.method))].filter((m) => !READS.includes(m)), []);
  const pages: readonly Sent[] = w.asked('getSignaturesForAddress');
  pages.slice(1).forEach((s, i) => {
    assert.ok(s.at - (pages[i]?.at ?? 0) >= 15_000, `two pages within ${String(s.at - (pages[i]?.at ?? 0))} ms`);
  });
  for (const s of w.sockets) {
    assert.ok(s.sent.filter((t) => t.includes('"logsSubscribe"')).length <= 1 && s.sent.filter((t) => t.includes('"slotSubscribe"')).length <= 1);
  }
  assert.ok(w.running().length <= FEEDS, 'the connections of one group');
  if (!limited) {
    const { denied, background } = w.report().chain;
    assert.deepEqual([denied, background.denied], [{ P0: 0, P1: 0, P2: 0 }, {}], 'a read denied with no limit and no block');
  }
}

/** A gap-free window lost nothing, and its legs are those booked in it. How many were judged. */
function windowsHold({ w, trades, feed }: Scene): number {
  const booked = (t: Traded): number => feed.find((f) => f.at >= t.at && f.known)?.at ?? Number.POSITIVE_INFINITY;
  let judged = 0;
  for (let c = 0; c < COINS; c += 1) {
    const mine = trades.filter((t) => t.coin === c);
    for (const x of w.plane.crowd(addr(MINTS[c] as Uint8Array))?.windows ?? []) {
      if (x.why !== 'gap-free') {
        continue;
      }
      judged += 1;
      const [from, to] = [x.fromMono - M0, x.toMono - M0];
      const what = `coin ${String(c)}, ${String(x.minutes)} min to ${String(to)}`;
      const lost = mine.filter((t) => !t.received && t.at >= from + NEAR && t.at < to - NEAR);
      assert.deepEqual(lost.map((t) => t.at), [], `${what}: lost, and called gap-free`);
      const times = mine.filter((t) => t.received).map(booked);
      const least = times.filter((t) => t >= from + NEAR && t < to - NEAR).length;
      const most = times.filter((t) => t >= from - NEAR && t < to + NEAR).length;
      assert.ok(x.legs >= least && x.legs <= most, `${what}: ${String(x.legs)} legs, ${String(least)} to ${String(most)} were booked`);
    }
  }
  return judged;
}

describe('app/data-plane.ts in random trouble', () => {
  it('asks for nothing it may not, refuses entries while it is blind, counts each trade once, calls no window with a loss gap-free, and comes back by itself (P: a loss without its gap, a loop that stays stuck, done not called)', async () => {
    let gapFree = 0;
    const met = new Set<Kind>();
    await fc.assert(
      fc.asyncProperty(troubles, async (list) => {
        const scene = troubled(list);
        const { w, trades } = scene;
        for (const t of list) {
          met.add(t.kind);
        }
        const has = (...kinds: readonly Kind[]): boolean => list.some((t) => kinds.includes(t.kind));
        const limited = has('http-429', 'http-403');
        const look = (): void => {
          const open = w.open(); // never throws
          if (w.options.slotFeed.currentSlot() === null || w.running().length === 0) {
            assert.ok(open.includes('DATA_STALE'), `blind at ${String(w.now())}: ${open.join(', ')}`);
          }
          gapFree += windowsHold(scene);
        };
        const freeze = list.find((t) => t.kind === 'freeze');
        w.plane.start();
        for (let at = 7_300; at <= TROUBLE + 80_000; at += 7_300) {
          if (freeze !== undefined && freeze.at <= at && freeze.at > at - 7_300) {
            await w.until(Math.max(w.now(), freeze.at));
            w.freeze(Math.min(freeze.ms, 9_000));
            look();
          }
          if (at > w.now()) {
            await w.until(at);
            look();
          }
        }
        wire(w, limited);
        // a block lasts 15 minutes, the probe comes within a minute, the good check 15 s later; then 10 minutes for RPC_ERRORS
        await w.until(TROUBLE + 40_000 + (has('http-403') ? 1_800_000 : 700_000));
        const r = w.report();
        assert.deepEqual(w.open(), ['FOMO_SIGNAL'], 'the trouble is over');
        assert.equal(w.hanging(), 0);
        wire(w, limited);
        assert.ok(r.ingest.accepted <= trades.length && r.ingest.duplicates >= 1, 'each trade once');
        assert.ok(isDeepFrozen(r));
        assertNoAddress([r, w.alerts, w.changes], [], 'what it says');
        await w.advance(10_000);
        const now = w.report().loops;
        for (const l of ['tick', 'health', 'p0', 'p3'] as const) {
          assert.ok(now[l].steps > r.loops[l].steps + 7, `${l} goes on`);
        }

        w.plane.stop();
        assert.equal(w.timers(), 0);
        assert.ok(w.sockets.every((s) => s.terminatedAt !== null));
        const next = planeFile.createDataPlane(w.options);
        const fresh = next.report();
        assert.deepEqual([fresh.runMs, fresh.firstSeen, fresh.ingest.notes, fresh.audits.done, fresh.chain.read.answered, fresh.alertsSuppressed], [0, 0, 0, 0, 0, 0]);
        const open = next.breakers.breakers().filter((b) => b.until === null).map((b) => b.name);
        assert.ok(open.includes('DATA_STALE') && open.includes('CLUSTER'), open.join(', '));
      }),
      { numRuns: 7, seed: 232, endOnFailure: true },
    );
    assert.deepEqual(KINDS.filter((k) => !met.has(k)), [], 'each kind of trouble came');
    assert.ok(gapFree > 200, `gap-free windows looked at: ${String(gapFree)}`);
  });
});
