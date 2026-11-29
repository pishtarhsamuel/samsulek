// Provable expiry (docs/CHAIN_DESIGN.md s.3 and s.8, step 7g; VERIFIED_FACTS s.4): a blockhash lives 150
// blocks, and expiry goes by block height. Once the finalized height is above a transaction's last valid
// height, no block that could still include it can become final, so only then may it be signed again
// (never on a timer, never on a confirmed height, which can still be rolled back). Pure.
import { blockHeight, type BlockHeight } from '../core/solana.ts';

/** finalized > lastValid; anything that is not a block height is a TypeError, never "expired". */
export function provablyExpired(lastValid: BlockHeight, finalized: BlockHeight): boolean {
  return blockHeight(finalized) > blockHeight(lastValid);
}
