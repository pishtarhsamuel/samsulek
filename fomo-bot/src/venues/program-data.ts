// A program's ProgramData account under the upgradeable BPF loader (PHASE3_DESIGN s.18.1, s.18.3; VERIFIED_FACTS
// s.14, s.17): the slot the program was last deployed at, for the deploy-slot check. Pure. Read with a slice of 45
// bytes (the full account is up to 10 MB). The upgrade authority's key is never read: only the Option tag says whether
// one is set (s.17: a ProgramData may keep a non-zero body under tag 0).
import type { Account } from '../chain/decode.ts';
import type { Slot } from '../core/solana.ts';
import { accountBytes, u32, u64, u8 } from './bytes.ts';
import { UPGRADEABLE_LOADER } from './pda.ts';

/** The layout (VERIFIED_FACTS s.14): u32 LE tag 3 at 0, the deploy slot u64 LE at 4..12, the Option tag at 12, 45 bytes. */
export const PROGRAM_DATA_RULES = Object.freeze({ tag: 3, slotAt: 4, optionAt: 12, bytes: 45 });

export type ProgramDataParse =
  | { readonly ok: true; readonly slot: Slot; readonly authority: 'none' | 'set' }
  | { readonly ok: false; readonly why: 'owner' | 'layout' };

const I63_MAX = (1n << 63n) - 1n;
const OWNER: ProgramDataParse = Object.freeze({ ok: false, why: 'owner' });
const LAYOUT: ProgramDataParse = Object.freeze({ ok: false, why: 'layout' });

/**
 * s.18.3, in this order, the first that fails decides: an owner other than the loader is 'owner'; data not exactly 45
 * bytes, `space` not a whole number of at least 45, the u32 at 0 not 3, or the Option tag at 12 not 0 or 1, is
 * 'layout'; else the u64 at 4 as the slot (above 2^63 - 1, which no slot reaches, also 'layout'). Each field is read
 * once; never throws (an account that cannot be read is 'layout').
 */
export function decodeProgramData(account: Account): ProgramDataParse {
  try {
    const { owner, space, data } = account as unknown as Record<string, unknown>; // each read once
    if (owner !== UPGRADEABLE_LOADER) {
      return OWNER;
    }
    const d = accountBytes(data);
    if (d === null || d.length !== PROGRAM_DATA_RULES.bytes || typeof space !== 'number' || !Number.isSafeInteger(space) || space < PROGRAM_DATA_RULES.bytes) {
      return LAYOUT;
    }
    const tag = u8(d, PROGRAM_DATA_RULES.optionAt);
    if (u32(d, 0) !== PROGRAM_DATA_RULES.tag || (tag !== 0 && tag !== 1)) {
      return LAYOUT;
    }
    const slot = u64(d, PROGRAM_DATA_RULES.slotAt);
    if (slot > I63_MAX) {
      return LAYOUT;
    }
    return Object.freeze({ ok: true, slot: slot as Slot, authority: tag === 1 ? 'set' : 'none' });
  } catch {
    return LAYOUT;
  }
}
