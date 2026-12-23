// Where a position may be sold (PHASE3_DESIGN s.24.8 and s.24.20; step 3k-3; C40, C41, C73): in the pool of its own newest
// landed order, read from the stored plan, and nowhere else but for one move the chain itself makes: a coin bought on the
// pump.fun curve is sold, once its curve is complete, in the canonical PumpSwap pool of its mint, which is computed here each
// time and never stored or taken from anyone. The exit step asks before it reads a pool, and T1 asks again inside its own
// transaction, so no loop, signal or read can name another pool. Only app/approve-tx.ts, app/exit-step.ts and
// app/exit-loop.ts may import this file (architecture rule).
import { base58Exact } from '../core/encode.ts';
import type { Address } from '../core/solana.ts';
import type { Venue } from '../risk/plan.ts';
import type { ApprovedPool } from '../risk/recheck.ts';
import { readPosition } from '../storage/repo-book.ts';
import { newestLandedOf } from '../storage/repo-orders.ts';
import type { Reader } from '../storage/sqlite.ts';
import { canonicalPoolPda } from '../venues/pda.ts';
import { WSOL } from '../venues/programs.ts';

export interface ExitPoolRecord {
  readonly venue: Venue;
  readonly pool: string;
  readonly mint: string;
}

/** The pool of the position's newest landed order, with the position's own mint; null when no order of it landed. */
export function exitPoolRecord(r: Reader, positionId: string): ExitPoolRecord | null {
  const { id, mint } = readPosition(r, positionId);
  const newest = newestLandedOf(r, id);
  return newest === null ? null : Object.freeze({ venue: newest.venue, pool: newest.pool, mint });
}

/** True for exactly the record's pool, and for a curve record also for its mint's canonical PumpSwap pool. Never throws for plain values. */
export function exitPoolAllowed(rec: ExitPoolRecord | null, pool: ApprovedPool): boolean {
  if (rec === null || typeof pool !== 'object' || (pool as unknown) === null) {
    return false;
  }
  const { id, venue, quoteMint } = pool; // each read once
  if (quoteMint !== WSOL) {
    return false;
  }
  if (venue === rec.venue) {
    return id === rec.pool;
  }
  if (rec.venue !== 'pump-curve' || venue !== 'pumpswap' || base58Exact(rec.mint, 32) === null) {
    return false; // of a mint that is no address no other pool follows
  }
  return id === canonicalPoolPda(rec.mint as Address, WSOL);
}
