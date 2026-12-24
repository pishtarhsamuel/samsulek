// What the read client's outcomes say about the provider (PHASE3_DESIGN s.21.4, step 3h-2): the evidence for RPC_ERRORS and
// DATA_STALE, and the counts of the report. Numbers, methods and fixed codes only.
// - Only P0 to P2 outcomes are evidence (C49): a P3 or P4 one goes to its own tally and changes nothing else, but our own
//   bug, which counts at any priority.
// - An answer and a 'DATA_STALE' failure are results; an 'RPC_ERRORS' failure is a result and a failure; a P1 or P2 denial
//   (our own budget said no) is tallied and is neither (P123); a P0 denial is bad on its own. 'TOKEN' and the classes with
//   a breaker of their own are neither.
// - No minimum sample: one failure alone is over the share.
// - The slot polls (feature 'slot', about 65 in two minutes) would water the share down, so it is judged with them and
//   without them, and either is enough (P243): never less strict than without polls.
// - Nothing here throws into a read. An outcome no read client makes is our own bug; a counted failure that no clock can
//   place in the window is bad on its own, and an answer like it is not counted (it would water the share down).
import { classifyFailure, type FailureClass, type OutcomeSink, type ReadOutcome } from '../chain/client.ts';
import type { DenyReason } from '../chain/budget.ts';
import type { ReadMethod } from '../chain/limits.ts';
import type { MonoClock } from '../core/clock.ts';

export const CHAIN_HEALTH_RULES = Object.freeze({
  windowMs: 120_000,
  shareOneIn: 5,
  tokenWindowMs: 1_800_000,
  tokenMin: 5,
  tokenShareBps: 5_000,
});

/** What came in since the last `take`, and the two shares at this moment. */
export interface ChainEvidence {
  /** Over a fifth of the last two minutes' results failed, or a P0 read was denied. */
  readonly rpcBad: boolean;
  readonly rpcFailed: boolean;
  /** The node was behind, or its answer stale. */
  readonly behind: boolean;
  readonly bug: boolean;
  /** Methods refused for the token itself in at least half of their results (C55). */
  readonly tokenHigh: readonly ReadMethod[];
}

export interface ChainCounts {
  /** P0 to P2; a denial is in neither. */
  readonly read: { readonly answered: number; readonly failed: number };
  readonly denied: { readonly P0: number; readonly P1: number; readonly P2: number };
  /** P0 to P2, class 'TOKEN'. */
  readonly token: Readonly<Partial<Record<ReadMethod, number>>>;
  /** P3 and P4. */
  readonly background: { readonly answered: number; readonly failed: number; readonly denied: Readonly<Partial<Record<DenyReason, number>>> };
  readonly httpBytes: number;
  /** simulateTransaction at any priority, refused ones too: 0 until C93 (P74). */
  readonly simulations: number;
}

export interface ChainHealth extends OutcomeSink {
  take(): ChainEvidence;
  counts(): ChainCounts;
}

interface Sample {
  readonly at: number;
  readonly failed: boolean;
  readonly poll: boolean;
}
interface TokenSample {
  readonly at: number;
  readonly method: ReadMethod;
  readonly token: boolean;
}

const R = CHAIN_HEALTH_RULES;

const isPoll = (x: ReadOutcome): boolean => x.method === 'getSlot' && x.feature === 'slot';
const isOver = (list: readonly Sample[]): boolean => list.filter((s) => s.failed).length * R.shareOneIn > list.length;

/** null: answered; 'odd': no read client makes such an outcome. */
const classOf = (x: ReadOutcome): FailureClass | 'odd' | null => {
  try {
    return x.failure === null ? null : classifyFailure(x.failure, x);
  } catch {
    return 'odd';
  }
};

/** Our own bug, at any priority (C6): app/health.ts sets the latch before the read's caller goes on. */
export function isOurBug(x: ReadOutcome): boolean {
  const c = classOf(x);
  return c === 'BUG' || c === 'odd';
}

/** A TypeError without a monotonic clock. */
export function createChainHealth(o: { readonly mono: MonoClock }): ChainHealth {
  if (typeof (o.mono as Partial<MonoClock> | undefined)?.nowMs !== 'function') {
    throw new TypeError('the read counts need a monotonic clock');
  }
  let samples: Sample[] = [];
  let tokens: TokenSample[] = [];
  let rpcFailed = false;
  let behind = false;
  let bug = false;
  /** A P0 read denied, or a failure no clock could place. */
  let badAlone = false;
  const read = { answered: 0, failed: 0 };
  const denied = { P0: 0, P1: 0, P2: 0 };
  const token: Partial<Record<ReadMethod, number>> = {};
  const background = { answered: 0, failed: 0 };
  const backgroundDenied: Partial<Record<DenyReason, number>> = {};
  let httpBytes = 0;
  let simulations = 0;

  /** The clock, or null when it cannot say; what left the windows is dropped. */
  const pruned = (): number | null => {
    let now: number;
    try {
      now = o.mono.nowMs();
    } catch {
      return null;
    }
    if (!Number.isFinite(now)) {
      return null;
    }
    samples = samples.filter((s) => now - s.at < R.windowMs);
    tokens = tokens.filter((s) => now - s.at < R.tokenWindowMs);
    return now;
  };
  const add = (x: ReadOutcome, kind: 'result' | 'failure' | 'token'): void => {
    const now = pruned();
    if (now === null) {
      badAlone ||= kind === 'failure';
      return;
    }
    if (kind !== 'token') {
      samples.push({ at: now, failed: kind === 'failure', poll: isPoll(x) });
    }
    tokens.push({ at: now, method: x.method, token: kind === 'token' });
  };

  const outOfBand = (x: ReadOutcome): void => {
    const f = x.failure;
    if (f === null) {
      background.answered += 1;
    } else if (f.kind === 'denied') {
      backgroundDenied[f.reason] = (backgroundDenied[f.reason] ?? 0) + 1;
    } else {
      background.failed += 1;
    }
  };

  const inBand = (x: ReadOutcome, priority: 'P0' | 'P1' | 'P2', c: FailureClass | null): void => {
    const f = x.failure;
    if (f === null) {
      read.answered += 1;
      add(x, 'result');
      return;
    }
    if (f.kind === 'denied') {
      denied[priority] += 1;
      if (priority === 'P0') {
        badAlone = true;
        rpcFailed = true;
        add(x, 'failure');
      }
      return;
    }
    read.failed += 1;
    switch (c) {
      case 'RPC_ERRORS':
        rpcFailed = true;
        add(x, 'failure');
        return;
      case 'DATA_STALE':
        behind = true;
        add(x, 'result');
        return;
      case 'TOKEN':
        token[x.method] = (token[x.method] ?? 0) + 1;
        add(x, 'token');
        return;
      default: // BUG is taken before; the others have a breaker of their own
    }
  };

  return Object.freeze({
    outcome: (x: ReadOutcome): void => {
      const c = classOf(x);
      bug ||= c === 'BUG' || c === 'odd';
      if (c === 'odd') {
        return; // in no tally
      }
      httpBytes += x.bytes;
      simulations += x.method === 'simulateTransaction' ? 1 : 0;
      if (x.priority === 'P3' || x.priority === 'P4') {
        outOfBand(x);
      } else {
        inBand(x, x.priority, c);
      }
    },
    take: (): ChainEvidence => {
      pruned();
      const byMethod = new Map<ReadMethod, { all: number; token: number }>();
      for (const s of tokens) {
        const m = byMethod.get(s.method) ?? { all: 0, token: 0 };
        m.all += 1;
        m.token += s.token ? 1 : 0;
        byMethod.set(s.method, m);
      }
      const e: ChainEvidence = Object.freeze({
        rpcBad: badAlone || isOver(samples) || isOver(samples.filter((s) => !s.poll)),
        rpcFailed,
        behind,
        bug,
        tokenHigh: Object.freeze([...byMethod].filter(([, m]) => m.token >= R.tokenMin && m.token * 10_000 >= m.all * R.tokenShareBps).map(([method]) => method)),
      });
      rpcFailed = false;
      behind = false;
      bug = false;
      badAlone = false;
      return e;
    },
    counts: (): ChainCounts =>
      Object.freeze({
        read: Object.freeze({ ...read }),
        denied: Object.freeze({ ...denied }),
        token: Object.freeze({ ...token }),
        background: Object.freeze({ ...background, denied: Object.freeze({ ...backgroundDenied }) }),
        httpBytes,
        simulations,
      }),
  });
}
