// The 2x-cost shadow of each paper order (docs/ENGINE_DESIGN.md s.4 "2x shadow", s.22.2, s.28.2, s.36; step 8i).
// app/paper-step.ts starts it right after the order is marked submitted, together with the real run, and hands it the
// real fill once T3 has booked it (or null when nothing was booked); it never waits for the shadow. The shadow:
// - runs the same frozen plan with the same seed, decision time, inputs' time, overlay and rent through its own paper
//   executor (execution/paper-exec.ts), the model at costMultiplier 2: twice the latency, every fee twice, p twice (cap
//   9,500), twice the competition and the venue fee, reserves halved after the overlay (execution/paper-model.ts);
// - reads every pool at P3, shed first: a shed or failed read is a failed shadow attempt, never the real one's; every
//   read goes through the executor's own checkedRead;
// - asks the order's own buy gate before each buy attempt, as the real run does (exits never: invariant 21);
// - never builds a plan, never gets or uses a token, never writes the books: it imports only what runs and stores a
//   shadow (an architecture rule, invariant 23), and writes one shadow_fills row (storage/repo-shadow.ts), clamped to
//   the real fill field by field (portfolio/shadow.ts clampShadow, s.22.2), only once T3 booked the real fill; else
//   nothing (the 2x ledger counts a missing shadow at twice the real fees);
// - retries a busy database every 2 s, at most 5 times, as T3 does;
// - never throws and never rejects: a fault is reported at the 'shadow' site (the fault sink's rules: a bug alerts),
//   never at an exit site, so it never stops or delays a trade.
// Only the process entry (cli/) makes the runner and hands it to the paper step (RESTRICTED_FILES).
import type { Lamports } from '../core/units.ts';
import { createPaperExecutor, type BuyGate, type PaperExecutorParts, type PaperRunResult } from '../execution/paper-exec.ts';
import { PaperModelError, type Overlay, type PaperFill, type PaperModel, type PaperModelErrorCode, type PoolReader } from '../execution/paper-model.ts';
import { clampShadow } from '../portfolio/shadow.ts';
import type { OrderPlan } from '../risk/plan.ts';
import { addShadowFill, type ShadowRecord } from '../storage/repo-shadow.ts';
import type { EngineDeps } from './approve-tx.ts';
import { classify } from './faults.ts';

export interface ShadowRunnerDeps {
  /** The engine's database, guarded clock and fault sink. */
  readonly engine: Pick<EngineDeps, 'db' | 'clock' | 'faults'>;
  /** The executor's parts but the gate and the clock (the order's gate, the engine's guarded clock); reads go at P3. */
  readonly exec: Omit<PaperExecutorParts, 'gate' | 'clock'>;
}

/** One order's shadow, as the paper step starts it: what the real run got, and the real (1x) model. */
export interface ShadowStart {
  readonly plan: OrderPlan;
  readonly seed: string;
  readonly decidedAt: number;
  readonly inputsAsOf: number | null;
  readonly overlay: Overlay;
  readonly rentLocked: Lamports;
  readonly model: PaperModel;
  /** The order's own buy gate (exits: one never asked). */
  readonly gate: BuyGate;
}

export interface ShadowJob {
  /** The real fill once T3 booked it, or null when nothing was booked; the first call counts. Never throws. */
  done(real: PaperFill | null): void;
}

export interface ShadowRunner {
  /** Starts one order's shadow now; never throws, never waits. */
  start(s: ShadowStart): ShadowJob;
  /** The shadows still running or storing. */
  pending(): number;
  /** Resolves once every shadow started so far is done (shutdown and tests). */
  idle(): Promise<void>;
}

/** A busy database: every 2 s, at most 5 more tries (T3's rule). */
const STORE_RETRIES = 5;
const STORE_RETRY_MS = 2_000;

/** The pool reader at P3, whatever the executor asks (P0 for exits, P1 for buys): the shadow is shed first. */
const atP3 = (pools: PoolReader): PoolReader => Object.freeze({ read: (pool: string, venue: Parameters<PoolReader['read']>[1], minSlot: Parameters<PoolReader['read']>[2]) => pools.read(pool, venue, minSlot, 'P3') });

/** The real model at twice the costs: each value read once (paper-model checks and clamps it again in every function). */
const twice = (m: PaperModel): PaperModel => {
  const { pFailBps, extraLatencyMs, competitionBps } = m;
  return Object.freeze({ pFailBps, extraLatencyMs, competitionBps, costMultiplier: 2 });
};

export function createShadowRunner(deps: ShadowRunnerDeps): ShadowRunner {
  const { engine, exec } = deps;
  const { db, clock, faults } = engine;
  const pools = atP3(exec.pools);
  const jobs = new Set<Promise<void>>();

  const report = (e: unknown): void => {
    try {
      faults.report('shadow', classify(e));
    } catch {
      // the fault sink never throws by its contract
    }
  };
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      exec.timers.after(ms, resolve);
    });

  /** The clamped shadow, stored; a busy database is tried again (T3's rule). */
  const store = async (row: ShadowRecord): Promise<void> => {
    for (let tries = 0; ; tries += 1) {
      try {
        db.transaction((tx) => addShadowFill(tx, row));
        return;
      } catch (e) {
        const f = classify(e);
        report(e);
        if (!f.busy || tries >= STORE_RETRIES) {
          return;
        }
      }
      await sleep(STORE_RETRY_MS);
    }
  };

  /** The shadow's run and the real fill, both in: clamp and store, or report why not. */
  const record = async (result: PaperRunResult, real: PaperFill | null): Promise<void> => {
    if (real === null) {
      return; // the real fill was not booked: no shadow row (the 2x ledger counts it as missing)
    }
    if (result.fill === null) {
      // a bug of the shadow's run, named by its code (classify reads a listed one; 'unexpected' is not listed)
      report(new PaperModelError(result.fault as PaperModelErrorCode, 'the shadow run gave no fill'));
      return;
    }
    const s = result.fill;
    // a ShadowError (two kinds, two inputs, a malformed fill) is reported by the job; the stored row names the real
    // order and the shadow's seed, which repo-shadow.ts holds to the stored real fill's
    const c = clampShadow(real, s);
    await store(
      Object.freeze({
        orderId: real.orderId,
        kind: c.kind,
        status: c.status,
        inAmount: c.inAmount,
        outAmount: c.outAmount,
        venueFee: c.venueFee,
        networkFee: c.networkFee,
        tip: c.tip,
        rentPaid: c.rentPaid,
        rentRefunded: c.rentRefunded,
        fillSlot: c.fillSlot,
        latencyMs: c.latencyMs,
        seed: s.seed,
        at: s.at,
      }),
    );
  };

  return Object.freeze({
    start(st: ShadowStart): ShadowJob {
      let give: (real: PaperFill | null) => void = () => undefined;
      const real = new Promise<PaperFill | null>((resolve) => {
        give = resolve;
      });
      const job = (async (): Promise<void> => {
        try {
          const { plan, seed, decidedAt, inputsAsOf, overlay, rentLocked, model, gate } = st; // each read once
          const executor = createPaperExecutor({ ...exec, pools, gate, clock });
          // the executor never throws: a bug of the run is its result's fault
          const [result, booked] = await Promise.all([executor.run({ plan, seed, decidedAt, inputsAsOf, overlay, rentLocked, model: twice(model) }), real]);
          await record(result, booked);
        } catch (e) {
          report(e);
        }
      })();
      jobs.add(job);
      void job.finally(() => jobs.delete(job));
      return Object.freeze({
        done: (r: PaperFill | null): void => {
          give(r);
        },
      });
    },
    pending: (): number => jobs.size,
    async idle(): Promise<void> {
      while (jobs.size > 0) {
        await Promise.all([...jobs]);
      }
    },
  });
}
