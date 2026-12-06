// The chain's time (docs/CHAIN_DESIGN.md s.3 and s.8, step 7g; RISK_POLICY contract 8): what one reading
// of a finalized block's recorded time says, for app/time-guard.ts to compare with the bot's own clocks.
// Pure.
// - A reading is the block's time in whole seconds, from 2020-01-01 to 2200-01-01 (core/time.ts's
//   bound), with the wall and monotonic times the client read on receipt. Anything else is no reading,
//   never an estimate: null (a rooted block whose time was not recorded), a time outside that range,
//   or clocks of ours that give no usable number.
// - A wall time far from the block time is still a reading: judging it is the guard's (D16: beyond 60 s
//   a halt).
// - What the app does with no reading: only 'failed' carries a failure, which it counts by the client's
//   FAILURE_RULES; 'null-time', 'not-readable' (a skipped or missing block, review Z risk 7),
//   'implausible', 'unjudged' (the feed knew no slot to judge the answer against) and 'lagging' (the
//   finalized slot too far below the feed) and 'ahead-of-feed' (a finalized slot above the feed's: step 3a, C16)
//   are no reading and nothing else (the guard's 10 minutes of no reading turn entries off). The last three are
//   the client's (review AB).
import { MAX_TIMESTAMP_MS } from '../core/time.ts';
import { slot as asSlot, type Slot } from '../core/solana.ts';
import type { ChainFailure } from './rpc.ts';

export const CHAIN_TIME_RULES = Object.freeze({
  /** 2020-01-01T00:00:00Z: no block of this chain is older. */
  minBlockTimeMs: 1_577_836_800_000,
  /** 2200-01-01T00:00:00Z, the latest instant the bot accepts at all. */
  maxBlockTimeMs: MAX_TIMESTAMP_MS,
});

export type ChainTimeReading =
  | { readonly kind: 'time'; readonly slot: Slot; readonly blockTimeMs: number; readonly wallAtMs: number; readonly monoAtMs: number }
  | { readonly kind: 'none'; readonly why: 'null-time' | 'not-readable' | 'implausible' | 'unjudged' | 'lagging' | 'ahead-of-feed' }
  | { readonly kind: 'none'; readonly why: 'failed'; readonly failure: ChainFailure };

const MIN_SEC = BigInt(CHAIN_TIME_RULES.minBlockTimeMs / 1_000);
const MAX_SEC = BigInt(CHAIN_TIME_RULES.maxBlockTimeMs / 1_000);

/** One reading: the slot read, its block time (Unix seconds or null), and our two clocks on receipt. */
export function toChainTime(of: Slot, blockTimeSec: bigint | null, wallAtMs: number, monoAtMs: number): ChainTimeReading {
  const s = asSlot(of); // a TypeError for anything that is not a slot
  if (blockTimeSec === null) {
    return Object.freeze({ kind: 'none', why: 'null-time' });
  }
  if (typeof blockTimeSec !== 'bigint' || blockTimeSec < MIN_SEC || blockTimeSec > MAX_SEC || !Number.isSafeInteger(wallAtMs) || wallAtMs < 0 || !Number.isFinite(monoAtMs)) {
    return Object.freeze({ kind: 'none', why: 'implausible' });
  }
  return Object.freeze({ kind: 'time', slot: s, blockTimeMs: Number(blockTimeSec) * 1_000, wallAtMs, monoAtMs });
}
