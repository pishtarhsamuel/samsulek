// The real PoolReader of step 8 (PHASE3_DESIGN s.16.3 and s.5.10; ENGINE_DESIGN s.4): one getMultipleAccounts per
// read (two for a PumpSwap pool's first read: the pool alone first, to learn its vaults), at the priority asked (P0
// exits, P1 entries and buy attempts, P3 the 2x shadow), ended after 6 s on the monotonic timers whatever the client
// does (C45). It never throws: every failure is null (readWhy: its code), counted under one code (C68), and every answer is a frozen read
// that passes checkedRead (C46: ingest/pools.ts's property test; the callers check it again). State (the learned vault
// keys, the last slot per pool) changes only when a read ends inside its bound, so a late answer changes nothing. A
// 'newer' layout seen at P0 or P1 is noted for VENUE_CHANGED; a P3 read never feeds a venue note (C49). Restricted
// (A4): app/engine.ts and cli/ only, one reader per process.
import type { ReadClient } from '../chain/client.ts';
import type { Account } from '../chain/decode.ts';
import type { MonoClock, Timers } from '../core/clock.ts';
import type { Address, Slot } from '../core/solana.ts';
import type { PoolRead, PoolReader, ReadTarget } from '../execution/paper-model.ts';
import { POOL_READ_RULES, learnPoolKeys, poolKeys, poolReadOf, type PoolKeysLearned, type PoolRefusal } from '../ingest/pools.ts';
import type { Venue } from '../risk/plan.ts';

/** VENUE_CHANGED's input (s.5.4): a layout newer than the decoders know, seen at P0 or P1. */
export interface VenueNotes {
  layoutNewer(venue: Venue): void;
}

/** Why a read is null: a refusal of what was read, or what kept it from being read (C68: each counted). */
export type PoolReadCode = PoolRefusal | 'read-failed' | 'timeout' | 'below-min' | 'slot-back' | 'no-context' | 'bad-input' | 'error';

/** Every code exactly once (a Record of the union: a code added to either type without one here does not compile). */
const CODE_SET: Readonly<Record<PoolReadCode, true>> = {
  'venue-unsupported': true,
  missing: true,
  newer: true,
  malformed: true,
  'quote-not-sol': true,
  'fee-unexpected': true,
  'not-canonical': true,
  'wrong-mint': true,
  'curve-complete': true,
  'venue-disabled': true,
  'read-failed': true,
  timeout: true,
  'below-min': true,
  'slot-back': true,
  'no-context': true,
  'bad-input': true,
  error: true,
};
export const POOL_READ_CODES: readonly PoolReadCode[] = Object.freeze(Object.keys(CODE_SET) as PoolReadCode[]);

export interface PoolReadCounts {
  readonly answered: number;
  /** Answers whose `near` held 2 or more sets (C68: how often the band straddles a tier edge). */
  readonly nearMulti: number;
  readonly refused: Readonly<Record<PoolReadCode, number>>;
}

/** A read with whether the client judged its slot against the feed's (C2, C81), or why there is none (C122). */
export type PoolReadWhy = { readonly read: PoolRead; readonly judged: boolean } | { readonly code: PoolReadCode };

/** `read`, with the reason: the same call, bound, counts and memory. */
export interface ReasonedPoolReader extends PoolReader {
  readWhy(want: ReadTarget, minSlot: Slot, priority: 'P0' | 'P1' | 'P3'): Promise<PoolReadWhy>;
}

export interface CountingPoolReader extends ReasonedPoolReader {
  counts(): PoolReadCounts;
}

const FEATURES = Object.freeze({ P0: 'exit-marks', P1: 'plan-reread', P3: 'twins' } as const);
/** The largest slot (core/solana.ts's u63), as poolReadOf takes it. */
const U63_MAX = (1n << 63n) - 1n;
type ReadPriority = keyof typeof FEATURES;

/** What the client calls brought back, before any state changes: a code, or the full read's answer. */
type Fetched =
  | { readonly code: PoolReadCode }
  | {
      readonly value: readonly (Account | null)[];
      /** A u63 slot: checked here, before anything remembers it (review R2 part 3, security 1). */
      readonly contextSlot: Slot;
      readonly learned: PoolKeysLearned | null;
      /** The client judged the slot against the feed's (C2): only a judged slot is remembered (R2 part 3, risk 1). */
      readonly judged: boolean;
    };

/** The target read once, as a plain copy: the getters of what a caller hands in are never read twice. */
function targetOf(want: unknown): ReadTarget | null {
  try {
    if (typeof want !== 'object' || want === null) {
      return null;
    }
    const { venue, pool, mint } = want as Record<string, unknown>; // each read once
    return typeof venue === 'string' && typeof pool === 'string' && typeof mint === 'string' ? Object.freeze({ venue: venue as Venue, pool, mint }) : null;
  } catch {
    return null; // a getter that throws: bad input
  }
}

export function createPoolReader(o: {
  readonly client: Pick<ReadClient, 'accounts'>;
  readonly timers: Timers;
  readonly mono: MonoClock;
  readonly venues: VenueNotes;
}): CountingPoolReader {
  const { client, timers, mono, venues } = o;
  /** The learned keys per pool, least recently used first. */
  const keyCache = new Map<string, PoolKeysLearned>();
  /** The last accepted context slot per pool, least recently updated first. */
  const lastSlot = new Map<string, Slot>();
  const refused = Object.fromEntries(POOL_READ_CODES.map((c) => [c, 0])) as Record<PoolReadCode, number>;
  let answered = 0;
  let nearMulti = 0;

  const miss = (code: PoolReadCode): PoolReadWhy => {
    refused[code] += 1;
    return Object.freeze({ code });
  };

  const remember = <V>(map: Map<string, V>, key: string, value: V, max: number): void => {
    map.delete(key);
    map.set(key, value);
    if (map.size > max) {
      const oldest = map.keys().next();
      if (oldest.done !== true) {
        map.delete(oldest.value);
      }
    }
  };

  /** The client calls only; never rejects. A second call is never made once the bound has ended the read. */
  const fetchAccounts = async (
    want: ReadTarget,
    keys: readonly Address[],
    cached: PoolKeysLearned | null,
    opts: { readonly priority: ReadPriority; readonly feature: (typeof FEATURES)[ReadPriority] },
    over: () => boolean,
  ): Promise<Fetched> => {
    try {
      let learned = cached;
      let list = keys;
      if (want.venue === 'pumpswap' && learned === null) {
        const first = await client.accounts(list, opts);
        if (over()) {
          return { code: 'timeout' };
        }
        if (!first.ok) {
          return { code: 'read-failed' };
        }
        const value = first.value; // read once
        const k = Array.isArray(value) && value.length === 1 ? learnPoolKeys(want, value[0] ?? null) : 'malformed';
        if (typeof k === 'string') {
          return { code: k };
        }
        const full = poolKeys(want, k);
        if (typeof full === 'string') {
          // not reached: learnPoolKeys has checked what poolKeys checks (the pool and mint); this narrows the type
          return { code: full };
        }
        learned = k;
        list = full;
      }
      const r = await client.accounts(list, opts);
      if (!r.ok) {
        return { code: 'read-failed' };
      }
      const { value, contextSlot, judged } = r; // each read once
      if (contextSlot === null) {
        return { code: 'no-context' };
      }
      if (typeof contextSlot !== 'bigint' || contextSlot < 0n || contextSlot > U63_MAX) {
        return { code: 'malformed' }; // never remembered: a wild slot cannot lock the pool
      }
      if (!Array.isArray(value) || value.length !== list.length) {
        return { code: 'malformed' };
      }
      return { value, contextSlot, learned, judged: judged === true };
    } catch {
      return { code: 'error' };
    }
  };

  const readWhy = async (wantIn: ReadTarget, minSlot: Slot, priority: 'P0' | 'P1' | 'P3'): Promise<PoolReadWhy> => {
    try {
      const want = targetOf(wantIn);
      if (want === null || (priority !== 'P0' && priority !== 'P1' && priority !== 'P3') || typeof minSlot !== 'bigint' || minSlot < 0n) {
        return miss('bad-input');
      }
      const cached = want.venue === 'pumpswap' ? (keyCache.get(want.pool) ?? null) : null;
      const keys = poolKeys(want, cached);
      if (typeof keys === 'string') {
        return miss(keys);
      }
      const start = mono.nowMs();
      let ended = false;
      let cancel = (): void => {};
      const bound = new Promise<'timeout'>((resolve) => {
        cancel = timers.after(POOL_READ_RULES.boundMs, () => {
          ended = true;
          resolve('timeout');
        });
      });
      const got = await Promise.race([fetchAccounts(want, keys, cached, { priority, feature: FEATURES[priority] }, () => ended), bound]);
      cancel();
      if (got === 'timeout' || mono.nowMs() - start > POOL_READ_RULES.boundMs) {
        return miss('timeout'); // a late answer changes nothing
      }
      const newer = (code: PoolReadCode): void => {
        if (code === 'newer' && priority !== 'P3') {
          try {
            venues.layoutNewer(want.venue);
          } catch {
            // the note's failure is the note's: a read is never stopped by it
          }
        }
      };
      if ('code' in got) {
        newer(got.code);
        return miss(got.code);
      }
      const { value, contextSlot, learned, judged } = got;
      if (contextSlot < minSlot) {
        return miss('below-min');
      }
      const last = lastSlot.get(want.pool);
      if (last !== undefined && contextSlot < last) {
        return miss('slot-back'); // every answer is compared with the memory, judged or not
      }
      if (judged) {
        remember(lastSlot, want.pool, contextSlot, POOL_READ_RULES.slotMemory); // only a slot the client judged
      }
      // a frozen read that passes checkedRead (its property test, C46); every caller runs checkedRead on it again
      const parsed = poolReadOf(want, contextSlot, value, learned);
      if (typeof parsed === 'string') {
        keyCache.delete(want.pool); // learned again at the next read
        newer(parsed);
        return miss(parsed);
      }
      if (learned !== null) {
        remember(keyCache, want.pool, learned, POOL_READ_RULES.keyCache);
      }
      answered += 1;
      if (parsed.fees.near.length >= 2) {
        nearMulti += 1;
      }
      return Object.freeze({ read: parsed, judged });
    } catch {
      return miss('error');
    }
  };

  const read = async (want: ReadTarget, minSlot: Slot, priority: 'P0' | 'P1' | 'P3'): Promise<PoolRead | null> => {
    const r = await readWhy(want, minSlot, priority);
    return 'read' in r ? r.read : null;
  };

  return Object.freeze({
    read,
    readWhy,
    counts: (): PoolReadCounts => Object.freeze({ answered, nearMulti, refused: Object.freeze({ ...refused }) }),
  });
}
