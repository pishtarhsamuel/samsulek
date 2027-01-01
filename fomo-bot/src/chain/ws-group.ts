// One or several feeds of the same endpoint as one StreamClient (PHASE3_DESIGN s.24.32, s.24.36, P291 to P297, P301). Since step
// 3k-15 (s.24.39, P313) it is one: PublicNode keeps a connection for half an hour and more, where the free Solana node ended
// each after 18 to 100 s and needed four. Pure; runtime import: chain/ws.ts.
// - Every feed reports its slots, charges its bytes and tells its events by itself. The group answers for all: live while
//   any is, the newest slot time of the live ones, the counters summed (but for the share recycles). It has no timer:
//   it looks at its feeds whenever it is asked (state, stats, drainLogs; the tick asks every 250 ms).
// - A feed covers while it is live with every logs subscription, on one generation and one subscribe round. The group's
//   `generation` rests on one covering feed, the anchor. When the anchor ends, a feed that covered since `coverMs` before the
//   anchor was last seen well takes over and nothing was lost, as long as no feed ends further behind than that.
//   Else, and always with one feed, it is a break: `generation` goes up, and the gap ledger opens `new-generation` as for a single connection.
// - Notes keep their order per feed and get the group's own numbers. The same transaction comes once per feed;
//   ingest/notes.ts drops the copies by tag. No signature is kept here (D13).
// - When no feed is left, the first healthy one starts again after 10 ms (P300): each feed asks the group by `alone`.
// - More than 6 breaks in 10 minutes is flapping; a single feed's reconnects are normal and its own word of it is dropped.
import type { MonoClock } from '../core/clock.ts';
import type { ChainEvent } from './events.ts';
import { STREAM_RULES, createStreamClient, type LogsNote, type StreamClient, type StreamClientOptions, type StreamState, type StreamStats } from './ws.ts';

export const GROUP_RULES = Object.freeze({
  /** One (P313): every end is a break of about 6 minutes without buying; C185 says whether that is enough. */
  feeds: 1,
  /** Solana's node allows 5 WebSockets per address (VERIFIED_FACTS s.10); PublicNode names no number. */
  maxFeeds: 4,
  /** How long a feed must have covered before the anchor was last seen well: ingest/gaps.ts GAP_RULES.preCloseMs (a test holds the two equal). */
  coverMs: 50_000,
  /** More breaks than this within the window is flapping. */
  flappingCount: 6,
  flappingWindowMs: 600_000,
});

const R = GROUP_RULES;
/** What the group shows while no feed is live, the furthest first. */
const NOT_LIVE: readonly StreamState[] = Object.freeze(['subscribing', 'connecting', 'backoff', 'idle']);
/** A feed that is neither live nor on its way. */
const AWAY: ReadonlySet<StreamState> = new Set<StreamState>(['backoff', 'idle', 'stopped']);

/** A feed live with all its logs, on one generation and one subscribe round, since the look that first saw it (Infinity: no clock then). */
interface Cover {
  readonly generation: number;
  readonly round: number;
  readonly since: number;
}
interface Feed {
  readonly client: StreamClient;
  cover: Cover | null;
  /** The feed's own number of its last note handed on. */
  seq: number;
}

const stateOf = (states: readonly StreamState[]): StreamState => (states.includes('live') ? 'live' : (NOT_LIVE.find((s) => states.includes(s)) ?? 'stopped'));

export function createStreamGroup(o: StreamClientOptions, feeds: number = R.feeds): StreamClient {
  if (!Number.isInteger(feeds) || feeds < 1 || feeds > R.maxFeeds) {
    throw new TypeError(`a stream group has 1 to ${R.maxFeeds} feeds`);
  }
  const asked = o.logs?.length ?? 0;
  const mono: MonoClock = o.mono;
  const share = (v: number | undefined, rule: number): number => Math.floor((v ?? rule) / feeds);
  const options: StreamClientOptions = Object.freeze({
    ...o,
    events: Object.freeze({
      event: (e: ChainEvent): void => {
        if (e.code !== 'chain-ws-flapping') {
          o.events.event(e);
        }
      },
    }),
    alone: (): boolean => all.every((f) => AWAY.has(f.client.state())), // no look: that is the caller's to do
    tighten: Object.freeze({
      ...o.tighten,
      logsQueueMax: share(o.tighten?.logsQueueMax, STREAM_RULES.logsQueueMax),
      logsQueueMaxBytes: share(o.tighten?.logsQueueMaxBytes, STREAM_RULES.logsQueueMaxBytes),
    }),
  });
  const all: readonly Feed[] = Array.from({ length: feeds }, () => ({ client: createStreamClient(options), cover: null, seq: 0 }));
  let anchor: Feed | null = null;
  /** The last look that saw the anchor cover. */
  let anchorSeenAt = Number.NEGATIVE_INFINITY;
  let generation = 1;
  let breaks: number[] = [];
  let flapping = false;
  let isStopped = false;
  let seq = 0;
  /** The feed the next drain begins with. */
  let turn = 0;

  /** null: no clock. */
  const now = (): number | null => {
    try {
      const at = mono.nowMs();
      return Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  };

  /** The feed that has covered longest, or null. */
  const longest = (): Feed | null => {
    let best: Feed | null = null;
    for (const f of all) {
      if (f.cover !== null && (best?.cover == null || f.cover.since < best.cover.since)) {
        best = f;
      }
    }
    return best;
  };

  const broke = (at: number | null): void => {
    generation += 1;
    if (isStopped) {
      return;
    }
    // without a clock the break counts at the last known time
    const t = at ?? breaks.at(-1) ?? 0;
    breaks = breaks.filter((b) => t - b < R.flappingWindowMs);
    breaks.push(t);
    const over = breaks.length > R.flappingCount;
    if (over && !flapping) {
      try {
        o.events.event(Object.freeze({ code: 'chain-ws-flapping', provider: o.endpoint.id }));
      } catch {
        // the sink's failure is the sink's
      }
    }
    flapping = over;
  };

  /** One look at every feed: who covers since when, and whether the anchor still does. */
  const look = (): readonly StreamStats[] => {
    const at = now();
    const was = anchor?.cover ?? null;
    const seen = all.map((f) => {
      const s = f.client.stats();
      const covers = s.state === 'live' && s.logs.live === asked;
      const same = f.cover !== null && f.cover.generation === s.generation && f.cover.round === s.logs.rounds;
      f.cover = !covers ? null : same ? f.cover : { generation: s.generation, round: s.logs.rounds, since: at ?? Number.POSITIVE_INFINITY };
      return s;
    });
    if (anchor !== null && anchor.cover !== was) {
      const next = longest();
      if (at === null || next?.cover == null || !(next.cover.since <= anchorSeenAt - R.coverMs)) {
        broke(at);
      }
      anchor = next;
    }
    anchor ??= longest();
    if (anchor !== null && at !== null) {
      anchorSeenAt = at;
    }
    return seen;
  };

  const each = (fn: (c: StreamClient) => void): void => {
    const thrown: unknown[] = [];
    for (const f of all) {
      try {
        fn(f.client);
      } catch (e) {
        thrown.push(e);
      }
    }
    if (thrown.length > 0) {
      throw thrown[0];
    }
  };

  return Object.freeze({
    start: () => {
      each((c) => {
        c.start();
      });
    },
    stop: () => {
      isStopped = true;
      each((c) => {
        c.stop();
      });
    },
    recycle: () => {
      each((c) => {
        c.recycle();
      });
    },
    state: () => stateOf(look().map((s) => s.state)),
    stats: () => {
      const seen = look();
      const live = seen.filter((s) => s.state === 'live');
      const sum = (of: (s: StreamStats) => number): number => seen.reduce((n, s) => n + of(s), 0);
      const heard = live.length > 0 ? live : seen;
      const slots = heard.flatMap((s) => (s.lastSlotAtMs === null ? [] : [s.lastSlotAtMs]));
      return Object.freeze({
        state: stateOf(seen.map((s) => s.state)),
        generation,
        reconnects: sum((s) => s.reconnects),
        lastSlotAtMs: slots.length === 0 ? null : Math.max(...slots),
        lastSlot: heard.reduce<bigint | null>((best, { lastSlot: s }) => (s !== null && (best === null || s > best) ? s : best), null),
        overShare: sum((s) => s.overShare),
        shareRecycles: Math.max(...seen.map((s) => s.shareRecycles)), // the feeds share one budget: one flood ends them all
        dropped: Object.freeze({
          oversize: sum((s) => s.dropped.oversize),
          binary: sum((s) => s.dropped.binary),
          malformed: sum((s) => s.dropped.malformed),
          unknownSub: sum((s) => s.dropped.unknownSub),
        }),
        logs: Object.freeze({
          live: Math.max(0, ...live.map((s) => s.logs.live)),
          queued: sum((s) => s.logs.queued),
          dropped: sum((s) => s.logs.dropped),
          refused: sum((s) => s.logs.refused),
          shedding: seen.some((s) => s.logs.shedding),
          rounds: sum((s) => s.logs.rounds),
          sheds: sum((s) => s.logs.sheds),
          malformed: sum((s) => s.logs.malformed),
          late: sum((s) => s.logs.late),
        }),
      });
    },
    drainLogs: (max: number) => {
      if (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 1) {
        throw new TypeError('drainLogs takes a whole number from 1');
      }
      look();
      const out: LogsNote[] = [];
      for (let i = 0; i < feeds && out.length < max; i += 1) {
        const f = all[(turn + i) % feeds];
        if (f === undefined) {
          break;
        }
        for (const n of f.client.drainLogs(max - out.length)) {
          seq += Math.max(0, n.seq - f.seq);
          f.seq = Math.max(f.seq, n.seq);
          const label = f.cover !== null && n.generation === f.cover.generation && n.round === f.cover.round ? generation : generation - 1;
          out.push(Object.freeze({ ...n, seq, generation: label, round: label }));
        }
      }
      turn = (turn + 1) % feeds;
      return Object.freeze(out);
    },
  } satisfies StreamClient);
}
