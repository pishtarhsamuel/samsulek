// The pump fees program's FeeConfig, one for the curve and one for PumpSwap (PHASE3_DESIGN s.16.2; layout
// VERIFIED_FACTS s.13). Pure, never throws. The content is variable (two Vecs), so the rule is about the bytes after
// it: all 0, else 'newer'. The account is allocated 4,097 B: shorter is null, longer 'newer'. Ordering and totals
// are fees.ts's rules ('fee-unexpected', 3c-3), not the decoder's.
import type { Address } from '../core/solana.ts';
import { U64_MAX, type Bps, type Lamports } from '../core/units.ts';
import { accountBytes, bpsField, discriminatorOf, startsWith, u128, u32, zeroFrom, type Decoded } from './bytes.ts';
import type { FeeParts, FeeTier } from './math.ts';
import { PROGRAMS } from './programs.ts';

const FEE_CONFIG = discriminatorOf('8f3492bbdb7b4c9b');
const FEE_CONFIG_BYTES = 4_097;
/** More tiers than any table seen (25) by a wide margin; a count above it is malformed, not a table to read. */
const MAX_TIERS = 64;
const FEES_BYTES = 24; // lp, protocol, creator: u64 each
const TIER_BYTES = 40; // threshold u128, then Fees

export interface FeeConfigAccount {
  readonly flat: FeeParts;
  readonly tiers: readonly FeeTier[];
  readonly stableTiers: readonly FeeTier[];
  readonly exotic: FeeParts;
}

/** Fees at `i`: each part at most 10,000 bps, else null. */
function feesAt(d: Uint8Array, i: number): FeeParts | null {
  const lp = bpsField(d, i);
  const protocol = bpsField(d, i + 8);
  const creator = bpsField(d, i + 16);
  if (lp === null || protocol === null || creator === null) {
    return null;
  }
  return Object.freeze({ lpBps: lp as Bps, protocolBps: protocol as Bps, creatorBps: creator as Bps });
}

/** A Vec<FeeTier> at `i`: its tiers and where it ends, or null (a count above 64, past the end, a threshold above a u64). */
function tiersAt(d: Uint8Array, i: number): { readonly tiers: readonly FeeTier[]; readonly end: number } | null {
  if (i + 4 > d.length) {
    return null;
  }
  const count = u32(d, i);
  const end = i + 4 + count * TIER_BYTES;
  if (count > MAX_TIERS || end > d.length) {
    return null;
  }
  const tiers: FeeTier[] = [];
  for (let at = i + 4; at < end; at += TIER_BYTES) {
    const threshold = u128(d, at);
    const fees = feesAt(d, at + 16);
    if (threshold > U64_MAX || fees === null) {
      return null;
    }
    tiers.push(Object.freeze({ thresholdLamports: threshold as Lamports, ...fees }));
  }
  return { tiers: Object.freeze(tiers), end };
}

/**
 * A FeeConfig: bump 8, admin 9..41, flat Fees 41..65, fee_tiers from 65, stable_fee_tiers next, exotic Fees last.
 * Wrong owner or discriminator, shorter than 4,097 B, a part above 10,000, a count above 64, content past the end or a
 * threshold above 2^64 - 1: null. Longer than 4,097 B, or a non-zero byte after the content: 'newer'.
 */
export function decodeFeeConfig(owner: Address, data: Uint8Array): Decoded<FeeConfigAccount> {
  const d = accountBytes(data);
  if (d === null || owner !== PROGRAMS['pump-fees'] || !startsWith(d, FEE_CONFIG)) {
    return null;
  }
  if (d.length > FEE_CONFIG_BYTES) {
    return 'newer';
  }
  if (d.length < FEE_CONFIG_BYTES) {
    return null;
  }
  const flat = feesAt(d, 41);
  const tiers = tiersAt(d, 65);
  const stable = tiers === null ? null : tiersAt(d, tiers.end);
  if (flat === null || tiers === null || stable === null || stable.end + FEES_BYTES > d.length) {
    return null;
  }
  const exotic = feesAt(d, stable.end);
  if (exotic === null) {
    return null;
  }
  if (!zeroFrom(d, stable.end + FEES_BYTES)) {
    return 'newer';
  }
  return Object.freeze({ flat, tiers: tiers.tiers, stableTiers: stable.tiers, exotic });
}
