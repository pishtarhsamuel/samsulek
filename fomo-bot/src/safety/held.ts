// The held probe (PHASE3_DESIGN s.5.7, s.24.24, step 3k-6b): can a coin we hold still be sold? It reads the pool, the
// mint and the holders itself and has safety/probe.ts simulate one sale of exactly the tokens held, from another holder.
// - Off until C93 (P239): while COST_RULES' kept rent of the venue is null it answers `not-enabled` and asks nothing.
//   No setting opens it.
// - Every read at P1: no exit's connection is taken, and no exit waits for the answer (P237).
// - `sells` for the probe's pass alone; `honeypot` only while the venue's self-test is green (C104); all else `unclear`,
//   too many holders included (C105). `unclear` changes nothing in app/exit-loop.ts.
// - No call begins 45 s or more after the first look at the clock, or once the clock failed or went back (P240).
// - No holder, creator, account or signature leaves a call: a kind and a fixed word are all it gives (D13, C61). It logs
//   nothing, keeps nothing, never throws and never rejects.
import type { ReadClient } from '../chain/client.ts';
import type { Account, KeyedAccount } from '../chain/decode.ts';
import type { ChainResult } from '../chain/rpc.ts';
import type { MonoClock } from '../core/clock.ts';
import { base58Exact } from '../core/encode.ts';
import type { Address, Slot } from '../core/solana.ts';
import { learnPoolKeys, poolKeys, poolReadOf, type PoolKeysLearned } from '../ingest/pools.ts';
import { decodeCurve } from '../venues/pump-curve.ts';
import { decodeSwapPool } from '../venues/pumpswap.ts';
import { holderQueries, holdersOf } from './holders.ts';
import { parseMint } from './mint.ts';
import type { ProbeService, ProbeVenue } from './probe.ts';
import type { ProbeOutcome } from './vet.ts';

/** What the exit loop asks: the position's coin, its pool and every token it holds. */
export interface HeldRequest {
  readonly mint: string;
  readonly venue: 'pump-curve' | 'pumpswap';
  readonly pool: string;
  readonly tokens: bigint;
}
/** `code` is a fixed word (s.24.24's table), never an address. */
export interface HeldOutcome {
  readonly kind: 'sells' | 'honeypot' | 'unclear';
  readonly code: string;
}

/** app/exit-loop.ts drops an answer after 60,000 ms, and the longest timeout is getProgramAccounts' 15,000 (P240). */
export const HELD_RULES = Object.freeze({ lastAskMs: 45_000 });

export interface HeldDeps {
  /** Never `simulate`: the sale is the probe's (C60). */
  readonly client: Pick<ReadClient, 'accounts' | 'programAccounts'>;
  readonly probe: Pick<ProbeService, 'held' | 'selfTest'>;
  /** tunables.safety.maxProbeLossBps, read once per call. */
  maxLossBps(): number;
  /** C93's value is set for this venue; createSafety hands it in. */
  enabled(venue: ProbeVenue): boolean;
  readonly mono: MonoClock;
}

const P1 = Object.freeze({ priority: 'P1', feature: 'safety' } as const);
const U64_MAX = (1n << 64n) - 1n;
/** Where the mint stands in both batches: after a curve's three accounts, and in a pool's own list. */
const MINT_AT = 3;
const OUTCOMES: Readonly<Record<ProbeOutcome, true>> = Object.freeze({
  pass: true,
  honeypot: true,
  mismatch: true,
  'loss-high': true,
  inconclusive: true,
  'no-holder': true,
  'log-flood': true,
  'venue-disabled': true,
  'curve-complete': true,
  'build-failed': true,
  'read-failed': true,
});

const unclear = (code: string): HeldOutcome => Object.freeze({ kind: 'unclear', code });
const isAddress = (v: unknown): v is Address => typeof v === 'string' && base58Exact(v, 32) !== null;
const hasFns = (v: unknown, ...names: readonly string[]): boolean =>
  typeof v === 'object' && v !== null && names.every((n) => typeof (v as Readonly<Record<string, unknown>>)[n] === 'function');

interface Asked {
  readonly venue: ProbeVenue;
  readonly mint: Address;
  readonly pool: Address;
  readonly tokens: bigint;
}
/** Each field read once. */
function askedOf(r: unknown): Asked | null {
  if (typeof r !== 'object' || r === null) {
    return null;
  }
  const { venue, mint, pool, tokens } = r as Record<string, unknown>;
  if ((venue !== 'pump-curve' && venue !== 'pumpswap') || !isAddress(mint) || !isAddress(pool) || typeof tokens !== 'bigint' || tokens < 1n || tokens > U64_MAX) {
    return null;
  }
  return { venue, mint, pool, tokens };
}

/** An accounts answer of exactly `n` entries at a slot the feed judged, or why not. */
function batchOf(r: ChainResult<readonly (Account | null)[]>, n: number): { readonly slot: Slot; readonly list: readonly (Account | null)[] } | 'read-failed' | 'stale-read' {
  if ((r.ok as unknown) !== true) {
    return !r.ok && r.failure.kind === 'stale' ? 'stale-read' : 'read-failed';
  }
  if (!r.ok || (r.judged as unknown) !== true) {
    return 'stale-read';
  }
  const { contextSlot, value } = r;
  if (typeof contextSlot !== 'bigint' || !Array.isArray(value)) {
    return 'read-failed';
  }
  const list = (value as readonly (Account | null)[]).slice();
  return list.length === n ? { slot: contextSlot, list } : 'read-failed';
}

/** The creator the venue's own account names (U56); null for the zero key or an account that does not decode. */
function creatorOf(venue: ProbeVenue, a: Account | null): Address | null {
  if (a === null) {
    return null;
  }
  const { owner, data } = a; // each read once
  if (venue === 'pump-curve') {
    const c = decodeCurve(owner, data);
    return c === null || c === 'newer' ? null : c.creator;
  }
  const p = decodeSwapPool(owner, data);
  return p === null || p === 'newer' ? null : p.coinCreator;
}

/** A TypeError for a missing part; the function it gives never throws and never rejects. */
export function createHeldProbe(d: HeldDeps): (r: HeldRequest) => Promise<HeldOutcome> {
  if (!hasFns(d, 'maxLossBps', 'enabled') || !hasFns(d.client, 'accounts', 'programAccounts') || !hasFns(d.probe, 'held', 'selfTest') || !hasFns(d.mono, 'nowMs')) {
    throw new TypeError('the held probe needs the read client without its simulate, the probe, the loss bound, what turns it on and a monotonic clock');
  }
  const nowMs = (): number | null => {
    try {
      const t: unknown = d.mono.nowMs();
      return typeof t === 'number' && Number.isFinite(t) ? t : null;
    } catch {
      return null;
    }
  };
  const isEnabled = (venue: ProbeVenue): boolean => {
    try {
      return (d.enabled(venue) as unknown) === true;
    } catch {
      return false;
    }
  };

  const ask = async (r: HeldRequest): Promise<HeldOutcome> => {
    const q = askedOf(r);
    if (q === null) {
      return unclear('bad-request');
    }
    const { venue, mint, pool, tokens } = q;
    if (!isEnabled(venue)) {
      return unclear('not-enabled');
    }
    const began = nowMs();
    if (began === null) {
      return unclear('clock');
    }
    let last = began;
    let isLate = false;
    /** Before every call. Once no, always no: a clock that failed or went back is not believed again. */
    const mayAsk = (): boolean => {
      const now = nowMs();
      isLate ||= now === null || now < last || now - began >= HELD_RULES.lastAskMs;
      last = now ?? last;
      return !isLate;
    };

    // the pool and the mint at one slot; a PumpSwap pool's vaults from the pool itself first
    const want = Object.freeze({ venue, pool, mint });
    let learned: PoolKeysLearned | null = null;
    if (venue === 'pumpswap') {
      const keys = poolKeys(want, null);
      if (typeof keys === 'string') {
        return unclear('pool');
      }
      if (!mayAsk()) {
        return unclear('late');
      }
      const first = batchOf(await d.client.accounts(keys, P1), 1);
      if (typeof first === 'string') {
        return unclear(first);
      }
      const l = learnPoolKeys(want, first.list[0] ?? null);
      if (typeof l === 'string') {
        return unclear('pool');
      }
      learned = l;
    }
    const keys = poolKeys(want, learned);
    if (typeof keys === 'string') {
      return unclear('pool');
    }
    const batch = venue === 'pump-curve' ? [...keys, mint] : keys;
    if (!mayAsk()) {
      return unclear('late');
    }
    const got = batchOf(await d.client.accounts(Object.freeze(batch), P1), batch.length);
    if (typeof got === 'string') {
      return unclear(got);
    }
    const read = poolReadOf(want, got.slot, got.list.slice(0, keys.length), learned);
    if (typeof read === 'string') {
      return unclear(read === 'curve-complete' ? 'curve-complete' : 'pool');
    }
    if (read.curve?.complete === true) {
      return unclear('curve-complete');
    }
    const creator = creatorOf(venue, got.list[0] ?? null);
    if (creator === null) {
      return unclear('no-creator');
    }
    const mintAccount = got.list[MINT_AT] ?? null;
    const parsed = mintAccount === null ? null : parseMint(mintAccount, mint);
    if (parsed === null || !parsed.ok) {
      return unclear('mint');
    }
    const { program, supply } = parsed.facts;

    // the holders, one query after the other, up to the first failure
    const queries = holderQueries(mint, program);
    if (queries === null) {
      return unclear('holders');
    }
    const answers: ChainResult<readonly KeyedAccount[]>[] = [];
    for (const query of queries) {
      if (!mayAsk()) {
        return unclear('late');
      }
      const a = await d.client.programAccounts(query, P1);
      answers.push(a);
      if (!a.ok) {
        break;
      }
      if ((a.judged as unknown) !== true) {
        return unclear('stale-read'); // no slot of the feed to judge it by; holdersOf does not look
      }
    }
    const holders = holdersOf({ mint, program, supply, excludeOwner: pool, creator, answers });
    if (!holders.ok) {
      return unclear(holders.code === 'holders-too-many' ? 'too-many-holders' : 'holders');
    }

    // the sale
    const outcome: unknown = await d.probe.held(
      Object.freeze({ request: want, read, holders: holders.holders, creator, tokenProgram: program, maxLossBps: d.maxLossBps(), tokens, mayAsk }),
    );
    if (outcome === 'pass') {
      return Object.freeze({ kind: 'sells', code: 'sells' });
    }
    if (outcome === 'honeypot') {
      return d.probe.selfTest(venue) === 'green' ? Object.freeze({ kind: 'honeypot', code: 'honeypot' }) : unclear('honeypot-unproven');
    }
    return unclear(typeof outcome === 'string' && Object.hasOwn(OUTCOMES, outcome) ? outcome : 'internal');
  };

  return async (r: HeldRequest): Promise<HeldOutcome> => {
    try {
      return await ask(r);
    } catch {
      return unclear('internal');
    }
  };
}
