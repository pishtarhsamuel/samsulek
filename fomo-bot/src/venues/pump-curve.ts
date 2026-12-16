// The pump.fun accounts the pool reader needs (PHASE3_DESIGN s.16.2; layouts VERIFIED_FACTS s.13): the bonding curve
// and Global. Pure, never throws: each decoder takes the account's owner and bytes and returns the value, 'newer' (a
// layout we do not know, fail closed) or null (not this account, or malformed). D13: the decoded `creator` is a
// person's key; it stays inside the reader's call and never reaches a PoolRead, a log or storage.
import type { Address, Slot } from '../core/solana.ts';
import type { Bps, Lamports, TokenUnits } from '../core/units.ts';
import { accountBytes, bool, boolsOk, bpsField, discriminatorOf, key, keyOrNull, startsWith, u64, zeroFrom, type Decoded } from './bytes.ts';
import { PROGRAMS } from './programs.ts';

const CURVE = discriminatorOf('17b7f83760d8ac60');
const GLOBAL = discriminatorOf('a7e8e8b1c86c727f');

/** The curve layouts by length (s.13): 150 B ends after initial_virtual_quote_reserves, 166 B after post_complete_quote_in. */
const CURVE_LAYOUTS = [206, 166, 150] as const;
const CURVE_BOOLS = [48, 81, 82, 123, 124] as const; // complete, mayhem, cashback, can_edit_creator_fee, is_holder_reward
const I63_MAX = (1n << 63n) - 1n;

export interface CurveAccount {
  readonly virtualToken: TokenUnits;
  readonly virtualQuote: Lamports;
  readonly realToken: TokenUnits;
  readonly realQuote: Lamports;
  readonly supply: TokenUnits;
  readonly complete: boolean;
  readonly mayhem: boolean;
  readonly cashback: boolean;
  /** The coin's creator, a person's key (D13: never stored); null for the zero key. */
  readonly creator: Address | null;
  /** null: the zero key, SOL; anything else is a custom pair (the reader refuses it, 'quote-not-sol'). */
  readonly quoteMint: Address | null;
  readonly creatorFeeBps: Bps;
  /** The creation slot (206 B layout only); null when 0 or absent: no block 0 tax. */
  readonly createdAtSlot: Slot | null;
  /** The account's length, 150 to 206. */
  readonly bytes: number;
}

/**
 * A bonding curve: 150 to 206 B decode as the longest of the 150, 166 and 206 B layouts that fits, when every byte
 * past it is 0 (a non-zero byte there is data in a field we would read only in part: null). Shorter: null. Longer
 * than 206 B: 'newer'.
 */
export function decodeCurve(owner: Address, data: Uint8Array): Decoded<CurveAccount> {
  const d = accountBytes(data);
  if (d === null || owner !== PROGRAMS.pump || !startsWith(d, CURVE)) {
    return null;
  }
  if (d.length > 206) {
    return 'newer';
  }
  const layout = CURVE_LAYOUTS.find((n) => n <= d.length);
  if (layout === undefined || !zeroFrom(d, layout) || !boolsOk(d, CURVE_BOOLS)) {
    return null;
  }
  const creatorFeeBps = bpsField(d, 115);
  const slot = layout === 206 ? u64(d, 166) : 0n;
  if (creatorFeeBps === null || slot > I63_MAX) {
    return null;
  }
  return Object.freeze({
    virtualToken: u64(d, 8) as TokenUnits,
    virtualQuote: u64(d, 16) as Lamports,
    realToken: u64(d, 24) as TokenUnits,
    realQuote: u64(d, 32) as Lamports,
    supply: u64(d, 40) as TokenUnits,
    complete: bool(d, 48) === true,
    creator: keyOrNull(d, 49),
    mayhem: bool(d, 81) === true,
    cashback: bool(d, 82) === true,
    quoteMint: keyOrNull(d, 83),
    creatorFeeBps: creatorFeeBps as Bps,
    createdAtSlot: slot === 0n ? null : (slot as Slot),
    bytes: d.length,
  });
}

export interface PumpGlobal {
  /** The tax added to the protocol part in a coin's creation slot (s.13: 100 bps live). */
  readonly block0TaxBps: Bps;
  /** fee_recipient, then fee_recipients[7], zero keys dropped: protocol accounts (C76: the probe reads them). */
  readonly feeRecipients: readonly Address[];
  /** buyback_fee_recipients[8] at 741..997, zero keys dropped, in order (VERIFIED_FACTS s.18): every sell names one. */
  readonly buybackRecipients: readonly Address[];
}

const GLOBAL_BYTES = 1_104;
const GLOBAL_BOOLS = [8, 145, 450, 515, 740, 1_045, 1_086] as const;

/**
 * pump.fun Global: exactly 1,104 B (a 1,096 B Global would read the block 0 tax as 0, an optimistic fee: null).
 * Longer: 'newer'. `initialized` must be 1.
 */
export function decodePumpGlobal(owner: Address, data: Uint8Array): Decoded<PumpGlobal> {
  const d = accountBytes(data);
  if (d === null || owner !== PROGRAMS.pump || !startsWith(d, GLOBAL)) {
    return null;
  }
  if (d.length > GLOBAL_BYTES) {
    return 'newer';
  }
  if (d.length < GLOBAL_BYTES || !boolsOk(d, GLOBAL_BOOLS) || bool(d, 8) !== true) {
    return null;
  }
  const block0TaxBps = bpsField(d, 1_096);
  if (block0TaxBps === null) {
    return null;
  }
  const recipients: Address[] = [];
  for (const i of [41, 162, 194, 226, 258, 290, 322, 354]) {
    if (!zeroFrom(d, i, i + 32)) {
      recipients.push(key(d, i));
    }
  }
  const buyback: Address[] = [];
  for (let i = 741; i < 997; i += 32) {
    if (!zeroFrom(d, i, i + 32)) {
      buyback.push(key(d, i));
    }
  }
  return Object.freeze({
    block0TaxBps: block0TaxBps as Bps,
    feeRecipients: Object.freeze(recipients),
    buybackRecipients: Object.freeze(buyback),
  });
}
