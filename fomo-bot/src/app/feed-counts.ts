// How late the live feed and its trades are, and how each provider's reads end (PHASE3_DESIGN s.24.40, step 3k-15d; C188):
// totals since the start, in numbers and the client's own fixed words only, never a slot, a coin or a tag (D13). Pure: it is
// handed every number and has no clock. It decides nothing: no breaker, no read and no order looks at it.
import type { ChainFailure } from '../chain/rpc.ts';

/**
 * In slots behind the newest one known: 150 is what a gap is widened by on each side (P316). `cap` is the most ever told: a
 * node's absurd slot would else be a number the decision log refuses, and with it every later line.
 */
export const LATE_RULES = Object.freeze({ near: 10n, far: 50n, pad: 150n, cap: 1_000_000n });

export interface Lateness {
  readonly to10: number;
  readonly to50: number;
  readonly to150: number;
  readonly over: number;
  /** The most slots behind; null: none counted. */
  readonly most: number | null;
}

export interface FeedCounts {
  /** The health loop's looks, one a second: the feed live, or not. */
  readonly live: number;
  readonly down: number;
  /** Live, but with no slot to judge it by, or none told by the feed yet: in no count of `feed`. */
  readonly unknown: number;
  /** The feed's last slot at each look. */
  readonly feed: Lateness;
  /** Each trade's slot when it was read. */
  readonly trades: Lateness;
}

export interface ReadEnds {
  readonly answered: number;
  readonly failed: Readonly<Partial<Record<ChainFailure['kind'], number>>>;
}

export interface FeedMeter {
  look(live: boolean, newest: bigint | null, told: bigint | null): void;
  trade(newest: bigint, slot: bigint): void;
  counts(): FeedCounts;
}

export interface ReadMeter {
  /** null: answered. */
  end(failure: ChainFailure | null): void;
  counts(): ReadEnds;
}

function lateness(): { add(newest: bigint, slot: bigint): void; counts(): Lateness } {
  const n = { to10: 0, to50: 0, to150: 0, over: 0 };
  let most: bigint | null = null;
  return {
    add: (newest, slot): void => {
      const behind = newest > slot ? newest - slot : 0n; // ahead of what the polls say: not late
      most = most === null || behind > most ? behind : most;
      n[behind <= LATE_RULES.near ? 'to10' : behind <= LATE_RULES.far ? 'to50' : behind <= LATE_RULES.pad ? 'to150' : 'over'] += 1;
    },
    counts: () => Object.freeze({ ...n, most: most === null ? null : Number(most > LATE_RULES.cap ? LATE_RULES.cap : most) }),
  };
}

export function createFeedMeter(): FeedMeter {
  let live = 0;
  let down = 0;
  let unknown = 0;
  const feed = lateness();
  const trades = lateness();
  return Object.freeze({
    look: (isLive: boolean, newest: bigint | null, told: bigint | null): void => {
      if (!isLive) {
        down += 1;
        return;
      }
      live += 1;
      if (newest === null || told === null) {
        unknown += 1;
      } else {
        feed.add(newest, told);
      }
    },
    trade: (newest: bigint, slot: bigint): void => {
      trades.add(newest, slot);
    },
    counts: () => Object.freeze({ live, down, unknown, feed: feed.counts(), trades: trades.counts() }),
  });
}

export function createReadMeter(): ReadMeter {
  let answered = 0;
  const failed = new Map<ChainFailure['kind'], number>();
  return Object.freeze({
    end: (failure: ChainFailure | null): void => {
      if (failure === null) {
        answered += 1;
      } else {
        failed.set(failure.kind, (failed.get(failure.kind) ?? 0) + 1);
      }
    },
    counts: () => Object.freeze({ answered, failed: Object.freeze(Object.fromEntries(failed)) }),
  });
}
