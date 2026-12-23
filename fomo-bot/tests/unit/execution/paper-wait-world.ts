// The world of P156's tests (PHASE3_DESIGN s.21.21): a paper order on a hand clock, where the slot feed, the buy gate, the
// node's answers, the length of a read and the lateness of a timer are functions of time. Every time is in ms from the run's
// start. Everything the executor asks is written down with its time.
// `expected` is a test-only statement of P156's eight items and of ENGINE_DESIGN s.4's order around them, written from the text.
// It imports nothing from src/, nor does `rollOf` (s.4's landing roll, by node:crypto): the executor is checked against an
// independent reading of the design, not against itself. The price is not part of it (paper-fill-oracle.ts has that): an
// attempt that reaches the roll here is 'landed' or 'rolled-fail'.
import { createHmac } from 'node:crypto';
import { base58Of } from '../../../src/core/encode.ts';
import { slot } from '../../../src/core/solana.ts';
import { lamports, microLamportsPerCu, tokenUnits, type Bps } from '../../../src/core/units.ts';
import { createPaperExecutor, type PaperRun, type PaperRunResult } from '../../../src/execution/paper-exec.ts';
import { NO_OVERLAY, paperModel, type PaperModel, type PoolRead } from '../../../src/execution/paper-model.ts';
import type { OrderPlan } from '../../../src/risk/plan.ts';

export const T0 = Date.UTC(2026, 11, 22, 12, 0, 0);
const MINT = base58Of(new Uint8Array(32).fill(7));
const POOL = base58Of(new Uint8Array(32).fill(9));
const SOL = 1_000_000_000n;
/** The monotonic clock when the run starts: any number that is not 0. */
const START = 7_000_100;

const PLAN: OrderPlan = Object.freeze({
  orderId: `or_${'2'.repeat(32)}`,
  intentId: `en_${'a'.repeat(40)}`,
  positionId: `ps_${'1'.repeat(32)}`,
  mode: 'paper',
  kind: 'buy',
  urgency: 'normal',
  venue: 'pumpswap',
  route: 'direct',
  mint: MINT,
  pool: POOL,
  tokenAccount: base58Of(new Uint8Array(32).fill(3)),
  wallet: base58Of(new Uint8Array(32).fill(4)),
  inAmount: 50_000_000n,
  expectedOut: 1n,
  minOut: 1n,
  slippageBps: 300 as Bps,
  feeBps: 25 as Bps,
  feeConfigSlot: 1_000n,
  cuLimit: 300_000,
  cuPrice: microLamportsPerCu(200_000n),
  tip: Object.freeze({ path: 'none' as const, lamports: lamports(0n) }),
  rentLamports: lamports(2_039_280n),
  attempts: 3,
  closeAccountAfter: false,
  quoteSlot: 1_000n,
  lastValidBlockHeight: null,
});
const P30 = Object.freeze({ lpBps: 20 as Bps, protocolBps: 5 as Bps, creatorBps: 5 as Bps });
const READ: PoolRead = Object.freeze({
  venue: 'pumpswap',
  pool: POOL,
  mint: MINT,
  contextSlot: slot(1_000n),
  quoteReserve: lamports(100n * SOL),
  effectiveQuote: lamports(100n * SOL),
  tokenReserve: tokenUnits(10n ** 15n),
  fees: Object.freeze({ near: [P30], all: [P30] }),
  feeConfigSlot: slot(1_000n),
  curve: null,
});

/** 5,000 base and ceil(200,000 x 300,000 / 10^6) = 60,000 priority a sent attempt; twice that in the shadow. */
export const FEE_1X = 65_000n;

// ---------------------------------------------------------------- the seeds

/** s.4's landing roll, by hand: the first 8 bytes of HMAC-SHA256(seed, 'land:n') as a share of 10,000. */
export const rollOf = (seed: string, n: number): number =>
  Number((createHmac('sha256', seed).update(`land:${String(n)}`).digest().readBigUInt64BE(0) * 10_000n) >> 64n);
const seedWhere = (ok: (roll: number) => boolean): string => {
  for (let i = 1; ; i += 1) {
    const s = `sd_${i.toString(16).padStart(32, '0')}`;
    if ([1, 2, 3].every((n) => ok(rollOf(s, n)))) {
      return s;
    }
  }
};
/** Every attempt that is priced lands, at 1x (p = 2,000) and in the shadow (p = 4,000)... */
export const LANDS = seedWhere((r) => r >= 4_000);
/** ...and none does, at either: all three attempts are made. */
export const FAILS = seedWhere((r) => r < 2_000);

// ---------------------------------------------------------------- the order

export interface Order {
  readonly kind: 'buy' | 'sell' | 'close-account';
  /** 1: the real run; 2: the shadow. */
  readonly k: 1 | 2;
  /** extraLatencyMs, at or above its floor of 2,000. */
  readonly x: number;
  /** D: the age of the decision's inputs; null: unknown. */
  readonly age: number | null;
  readonly quoteSlot: bigint;
  readonly seed: string;
  readonly attempts: number;
}
export const ORDER: Order = Object.freeze({ kind: 'buy', k: 1, x: 2_000, age: 1_000, quoteSlot: 1_000n, seed: LANDS, attempts: 3 });

const modelOf = (o: Order): PaperModel => paperModel({ pFailBps: 2_000, extraLatencyMs: o.x, competitionBpsPerLeg: 50 }, o.k).model;
const RENT = lamports(2_074_080n);
export function runOf(o: Order): PaperRun {
  const amounts = o.kind === 'buy' ? {} : o.kind === 'sell' ? { inAmount: 10n ** 12n } : { inAmount: 0n, expectedOut: 0n, minOut: 0n };
  const plan: OrderPlan = Object.freeze({ ...PLAN, kind: o.kind, quoteSlot: o.quoteSlot, attempts: o.attempts, ...amounts });
  return Object.freeze({ plan, seed: o.seed, decidedAt: T0, inputsAsOf: o.age === null ? null : T0 - o.age, overlay: NO_OVERLAY, rentLocked: o.kind === 'buy' ? lamports(0n) : RENT, model: modelOf(o) });
}

// ---------------------------------------------------------------- the world

export interface Parts {
  /** What currentSlot() says at a time; 'throw': it throws. */
  readonly feed: (at: number) => unknown;
  /** Whether the buy gate is open at a time. */
  readonly gate: (at: number) => boolean;
  /** The slot of the state a read brings that ends at this time; null: a failed read. */
  readonly node: (at: number) => bigint | null;
  /** How long a read takes that is sent at this time. */
  readonly readMs: (at: number) => number;
  /** How late a timer that is set at this time fires. */
  readonly late: (at: number) => number;
  /** What the monotonic clock says, when that is not the time since the run's start (a clock that broke). */
  readonly mono?: (at: number) => number;
}
/** A chain with a slot every `slotMs`, one of which begins with the run: `first`. */
export const chain =
  (slotMs: number, first: bigint) =>
  (at: number): bigint =>
    first + BigInt(Math.floor(at / slotMs));
/** A feed that tells every slot, a node `behind` it, reads that take no time, timers in time, an open gate. */
export function partsOf(feed: (at: number) => bigint | null, behind = 0n, over: Partial<Parts> = {}): Parts {
  return {
    feed,
    gate: () => true,
    node: (at) => {
      const top = feed(at);
      return top === null ? null : top - behind;
    },
    readMs: () => 0,
    late: () => 0,
    ...over,
  };
}

export interface Asked {
  readonly waits: { readonly at: number; readonly ms: number }[];
  readonly feeds: number[];
  readonly gates: number[];
  readonly reads: { readonly at: number; readonly minSlot: bigint; readonly priority: string }[];
}

export async function runOn(o: Order, p: Parts): Promise<{ readonly result: PaperRunResult; readonly asked: Asked }> {
  let t = 0;
  const asked: Asked = { waits: [], feeds: [], gates: [], reads: [] };
  const ex = createPaperExecutor({
    pools: {
      read: (_want, minSlot, priority) => {
        asked.reads.push({ at: t, minSlot, priority });
        t += p.readMs(t);
        const s = p.node(t);
        return Promise.resolve(s === null ? null : { ...READ, contextSlot: slot(s) });
      },
    },
    fees: { p75: () => microLamportsPerCu(150_000n) }, // our bid is above it: p is not raised
    gate: {
      open: () => {
        asked.gates.push(t);
        return p.gate(t);
      },
    },
    timers: {
      after: (ms, fn) => {
        asked.waits.push({ at: t, ms });
        t += ms + (ms > 0 ? p.late(t) : 0);
        queueMicrotask(fn);
        return () => undefined;
      },
      timeoutSignal: () => new AbortController().signal,
    },
    mono: { nowMs: () => START + (p.mono?.(t) ?? t) },
    clock: { now: () => T0 + t },
    slots: {
      currentSlot: () => {
        asked.feeds.push(t);
        const s = p.feed(t);
        if (s === 'throw') {
          throw new Error('the feed broke');
        }
        return s as bigint | null;
      },
    },
  });
  return { result: await ex.run(runOf(o)), asked };
}

/** An attempt as the tests compare it: number, outcome, the state's slot, its fees. */
export type Row = readonly [number, string, bigint | null, bigint];
export const rowsOf = (r: PaperRunResult): readonly Row[] => (r.fill === null ? [] : r.fill.attempts.map((a) => [a.n, a.outcome, a.readSlot, a.baseFee + a.priorityFee] as const));

// ---------------------------------------------------------------- the text, stated once more

export interface Expected {
  readonly rows: readonly Row[];
  readonly status: 'landed' | 'failed' | 'expired';
  readonly fillSlot: bigint | null;
  /** The reads sent: when, and at which minimum slot. */
  readonly reads: readonly { readonly at: number; readonly minSlot: bigint }[];
  /** The timers set, and when the gate is asked. */
  readonly waits: Asked['waits'];
  readonly gates: Asked['gates'];
}

const ceilSlots = (ms: number): bigint => (BigInt(ms) + 399n) / 400n;
const highest = (...slots: readonly bigint[]): bigint => slots.reduce((a, b) => (a > b ? a : b));

/** P156 item 5's four terms; null: no floor. `w` is the formula's wait, `passed` and `settle` the ms that really passed. */
export function floorOf(q: bigint, w: number, a: bigint | null, s0: bigint | null, s1: bigint | null, passed: number, settle: number): bigint | null {
  if (a === null || s0 === null || s1 === null || s1 <= s0) {
    return null;
  }
  return highest(q + ceilSlots(w), a + BigInt(Math.max(passed, w)) / 250n, s0, s1 - (BigInt(settle) + 199n) / 200n);
}

/** A swap or an account close by P156's items 1 to 8. */
export function expected(o: Order, p: Parts): Expected {
  const rows: Row[] = [];
  const reads: { readonly at: number; readonly minSlot: bigint }[] = [];
  const waits: { readonly at: number; readonly ms: number }[] = [];
  const gates: number[] = [];
  const age = o.age ?? o.x;
  const fee = BigInt(o.k) * FEE_1X;
  const end = o.quoteSlot + 150n;
  const slotOf = (at: number): bigint | null => p.feed(at) as bigint | null;
  const out = (status: Expected['status'], fillSlot: bigint | null = null): Expected => ({ rows, status, fillSlot, reads, waits, gates });
  let t = 0;
  /** A buy asks its gate, once an attempt. */
  const shut = (): boolean => {
    if (o.kind !== 'buy') {
      return false;
    }
    gates.push(t);
    return !p.gate(t);
  };
  const a = slotOf(0); // item 2: once, for every attempt
  for (let n = 1; n <= Math.min(o.attempts, 3); n += 1) {
    const w = (o.k - 1) * age + o.k * n * o.x; // item 1
    if (o.quoteSlot + ceilSlots(w) > end) {
      if (shut()) {
        rows.push([n, 'gate-closed', null, 0n]);
        return out('failed');
      }
      rows.push([n, 'read-failed', null, fee]); // item 8: sent at once, for nothing
      return out('expired');
    }
    if (t < w) {
      waits.push({ at: t, ms: w - t });
      t = w + p.late(t);
    }
    const passed = t;
    const s0 = slotOf(t);
    waits.push({ at: t, ms: 1_000 });
    const settle = 1_000 + p.late(t); // item 3
    t += settle;
    const s1 = slotOf(t);
    if (shut()) {
      rows.push([n, 'gate-closed', null, 0n]); // item 4: the gate first
      return out('failed');
    }
    if (n >= 2 && (s1 === null || s1 > end - ceilSlots(o.k * (age + n * o.x)))) {
      rows.push([n, 'window-passed', null, 0n]);
      return out('expired');
    }
    let floor: bigint | null = null;
    let got: bigint | null = s1; // item 6: what a close takes
    if (o.kind !== 'close-account') {
      floor = floorOf(o.quoteSlot, w, a, s0, s1, passed, settle);
      if (floor === null) {
        rows.push([n, 'read-failed', null, fee]); // item 5: sent, and no read made
        if (a === null) {
          return out('failed'); // item 7
        }
        continue;
      }
      if (floor > end) {
        rows.push([n, 'read-failed', null, fee]);
        return out('expired');
      }
      reads.push({ at: t, minSlot: floor });
      t += p.readMs(t);
      got = p.node(t);
    }
    if (got === null) {
      rows.push([n, 'read-failed', null, fee]);
    } else if (floor !== null && got < floor) {
      rows.push([n, 'read-early', got, fee]);
    } else if (got > end) {
      rows.push([n, 'read-failed', got, fee]);
      return out('expired');
    } else if (rollOf(o.seed, n) < o.k * 2_000) {
      rows.push([n, 'rolled-fail', got, fee]);
    } else {
      rows.push([n, 'landed', got, fee]);
      return out('landed', got);
    }
  }
  return out('failed');
}
