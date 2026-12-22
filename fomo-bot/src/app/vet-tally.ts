// Counts of the safety vets for the report (PHASE3_DESIGN s.21.8, step 3h-3; C78, C89, C100, C103): numbers and fixed codes
// only, never a coin, a pool or a tag (D13). Each verdict object is counted once: the cache and the joiners hand out the
// same one. A check that did not pass counts under its code and those of its numbers that name a cause; any text or number
// that is not a plain code reads 'odd'. At most 300 keys, then 'other'.
import type { MonoClock } from '../core/clock.ts';
import type { Venue } from '../risk/plan.ts';
import type { SafetyService } from '../safety/cache.ts';
import type { CheckResult } from '../safety/policy.ts';
import type { VetRequest, VetVerdict } from '../safety/vet.ts';

export const TALLY_RULES = Object.freeze({ maxKeys: 300, bpsClamp: 10_000 });

export interface Extent {
  readonly count: number;
  /** null: none counted. */
  readonly highest: number | null;
}

export interface VetCounts {
  /** Verdict objects, each once, busy ones too. */
  readonly vets: number;
  readonly passed: number;
  /** One a verdict; `unfit:<why>` adds its number of holders. */
  readonly codes: Readonly<Record<string, number>>;
  /** From the probe's check, passed or not. */
  readonly lossBps: Extent;
  readonly moveBps: Extent;
}

export interface VetTally {
  wrap(s: SafetyService): SafetyService;
  /** How long the vet now running has run: since the last settle or the oldest unsettled call; null with none. */
  runningMs(): number | null;
  counts(): VetCounts;
}

/** The numbers that name a cause, in the order of the key. */
const CAUSES = Object.freeze(['program', 'source', 'read', 'why', 'refused', 'type', 'code', 'mayhem'] as const);
/** The numbers of 'probe-no-holder' that are no unfit why. */
const NOT_UNFIT: ReadonlySet<string> = new Set(['why', 'examined', 'tried', 'attempts']);
/** A code has at most 21 characters, a tag has 22: none fits (P151). */
const PLAIN = /^[a-z0-9-]{1,21}$/;
const MAX_NUMBER = 4_294_967_295;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_NUMBER;
const plain = (v: unknown): string => {
  if (typeof v === 'string') {
    return PLAIN.test(v) ? v : 'odd';
  }
  return isCount(v) ? String(v) : 'odd';
};

const isPump357 = (checks: readonly CheckResult[]): boolean => checks.some((c) => c.name === 'token-program' && c.result === 'pass' && c.numbers['bytes'] === 357);

const keyOf = (c: CheckResult, checks: readonly CheckResult[]): string => {
  const parts = [plain(c.code), ...CAUSES.filter((k) => Object.hasOwn(c.numbers, k)).map((k) => plain(c.numbers[k]))];
  const key = parts.join(':');
  return key === 'tlv-malformed:header' && isPump357(checks) ? `${key}:357` : key;
};

export function createVetTally(o: { readonly mono: MonoClock }): VetTally {
  if (typeof (o.mono as Partial<MonoClock> | undefined)?.nowMs !== 'function') {
    throw new TypeError('the vet tally needs a monotonic clock');
  }
  const counted = new WeakSet<VetVerdict>();
  const codes = new Map<string, number>();
  const running = new Map<symbol, number>();
  let settledAt = Number.NEGATIVE_INFINITY;
  /** A clock that cannot be read changes no vet: its running time is then unknown. */
  const now = (): number => {
    try {
      const at = o.mono.nowMs();
      return Number.isFinite(at) ? at : Number.NaN;
    } catch {
      return Number.NaN;
    }
  };
  let vets = 0;
  let passed = 0;
  const loss = { count: 0, highest: null as number | null };
  const move = { count: 0, highest: null as number | null };

  const add = (key: string, n: number): void => {
    const k = codes.has(key) || codes.size < TALLY_RULES.maxKeys ? key : 'other';
    codes.set(k, (codes.get(k) ?? 0) + n);
  };
  const extend = (e: { count: number; highest: number | null }, v: unknown): void => {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return;
    }
    const x = Math.max(-TALLY_RULES.bpsClamp, Math.min(TALLY_RULES.bpsClamp, v));
    e.count += 1;
    e.highest = e.highest === null ? x : Math.max(e.highest, x);
  };

  const note = (v: VetVerdict): void => {
    if (counted.has(v)) {
      return;
    }
    counted.add(v);
    vets += 1;
    passed += v.verdict === 'pass' ? 1 : 0;
    if (v.busy !== null) {
      add(`busy:${plain(v.busy)}`, 1); // it judged no coin: what its checks say is not counted
      return;
    }
    const keys = new Set<string>();
    for (const c of v.checks) {
      if (c.name === 'sell-probe') {
        extend(loss, c.numbers['lossBps']);
        extend(move, c.numbers['moveBps']);
      }
      if (c.result === 'pass') {
        continue;
      }
      keys.add(keyOf(c, v.checks));
      if (c.code === 'probe-no-holder') {
        for (const [why, n] of Object.entries(c.numbers)) {
          if (!NOT_UNFIT.has(why)) {
            add(`unfit:${plain(why)}`, isCount(n) ? n : 1);
          }
        }
      }
    }
    for (const key of keys) {
      add(key, 1);
    }
  };

  return Object.freeze({
    wrap: (s: SafetyService): SafetyService =>
      Object.freeze({
        vet: async (r: VetRequest): Promise<VetVerdict | 'bad-request'> => {
          const id = Symbol('vet');
          running.set(id, now());
          try {
            const v = await s.vet(r);
            if (v !== 'bad-request') {
              try {
                note(v);
              } catch {
                // a verdict the tally cannot read is still the vet's answer
              }
            }
            return v;
          } finally {
            running.delete(id);
            const at = now();
            settledAt = Number.isNaN(at) ? settledAt : at;
          }
        },
        voidVenue: (v: Venue): void => {
          s.voidVenue(v);
        },
        voidAll: (): void => {
          s.voidAll();
        },
      }),
    runningMs: (): number | null => {
      const ms = running.size === 0 ? Number.NaN : now() - Math.max(settledAt, Math.min(...running.values()));
      return Number.isNaN(ms) ? null : Math.max(0, ms);
    },
    counts: (): VetCounts =>
      Object.freeze({
        vets,
        passed,
        codes: Object.freeze(Object.fromEntries(codes)),
        lossBps: Object.freeze({ ...loss }),
        moveBps: Object.freeze({ ...move }),
      }),
  });
}
