// The safety checks' verdicts (PHASE3_DESIGN s.3, s.5.5, s.17.3, s.17.4): facts and numbers in, CheckResults out,
// numbers and short fixed words only (every result passes core/redact.ts's assertNoAddress). Pure; no read, no clock.
// Step 3d-2 builds the holder checks; 3d-3 adds the mint, metadata and mayhem checks. This file is the one place the
// s.3 types SafetyCheck, RejectCode and CheckResult are defined (3e's vet imports them).
import type { Tunables } from '../config/tunables.ts';
import type { HoldersOutcome } from './holders.ts';

export type SafetyCheck =
  | 'deploy'
  | 'venue'
  | 'token-program'
  | 'extensions'
  | 'authorities'
  | 'metadata'
  | 'mayhem'
  | 'age'
  | 'liquidity'
  | 'holders'
  | 'creator'
  | 'cost-rule'
  | 'sell-probe';

export type RejectCode =
  | 'venue-unsupported'
  | 'venue-changed'
  | 'layout-newer'
  | 'quote-not-sol'
  | 'fee-unexpected'
  | 'curve-complete'
  | 'curve-progress'
  | 'token-program-unknown'
  | 'mint-malformed'
  | 'tlv-malformed'
  | 'extension-unknown'
  | 'extension-rejected'
  | 'mint-authority'
  | 'freeze-authority'
  | 'metadata-mutable'
  | 'metadata-unreadable'
  | 'mayhem'
  | 'too-young'
  | 'liquidity-low'
  | 'holders-sum-mismatch'
  | 'holders-too-many'
  | 'top10-high'
  | 'creator-high'
  | 'creator-unreadable'
  | 'cost-rule'
  | 'probe-honeypot'
  | 'probe-mismatch'
  | 'probe-loss-high'
  | 'probe-no-holder'
  | 'probe-inconclusive'
  | 'probe-log-flood'
  | 'probe-venue-disabled'
  | 'read-failed'
  | 'stale-read'
  | 'busy'
  | 'internal'
  | 'venue-disabled';

/** One check's verdict: `code` null exactly on a pass; numbers only (a bigint as its decimal digits). */
export interface CheckResult {
  readonly name: SafetyCheck;
  readonly result: 'pass' | 'reject' | 'error';
  readonly code: RejectCode | null;
  readonly numbers: Readonly<Record<string, number | string>>;
}

export type SafetyLimits = Tunables['safety'];

const check = (name: SafetyCheck, result: CheckResult['result'], code: RejectCode | null, numbers: Readonly<Record<string, number | string>> = {}): CheckResult =>
  Object.freeze({ name, result, code, numbers: Object.freeze({ ...numbers }) });

/** A share limit: a whole number of bps from 0 to 10,000. */
const limitOk = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 10_000;

/** A count or a bps share: a whole number from 0. */
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * The 'holders' result and, only when it passed, the 'creator' result (s.17.1, s.17.4). A share passes only when it is
 * under its limit (ceil(share) < limit: a share at the limit rejects, P32). Limits that are not bps: `internal` for
 * both. Never throws: a hostile outcome is a holders `internal` error.
 */
export function holderChecks(o: HoldersOutcome, limits: Pick<SafetyLimits, 'maxTop10ShareBps' | 'maxCreatorShareBps'>): readonly CheckResult[] {
  try {
    const { maxTop10ShareBps: top10Limit, maxCreatorShareBps: creatorLimit } = limits; // each read once
    if (!limitOk(top10Limit) || !limitOk(creatorLimit)) {
      return Object.freeze([check('holders', 'error', 'internal'), check('creator', 'error', 'internal')]);
    }
    if (o.ok !== true) {
      return Object.freeze([notRead(o)]);
    }
    const { stats } = o;
    const { accounts, queries, owners, top10Bps, largestBps, excludedBps, creatorBps } = stats; // each read once
    const counts: readonly unknown[] = [accounts, queries, owners, top10Bps, largestBps, excludedBps];
    if (!counts.every(isCount) || (creatorBps !== null && !isCount(creatorBps))) {
      return Object.freeze([check('holders', 'error', 'internal')]); // not HolderStats (creatorBps: null or a count only)
    }
    if (!(top10Bps < top10Limit)) {
      return Object.freeze([check('holders', 'reject', 'top10-high', { accounts, top10Bps, limit: top10Limit })]); // no 'creator' (s.17.1)
    }
    const holders = check('holders', 'pass', null, { accounts, queries, owners, top10Bps, largestBps, excludedBps, limit: top10Limit });
    const creator =
      creatorBps === null
        ? check('creator', 'reject', 'creator-unreadable') // C31: both pump layouts have the field, so a zero key rejects
        : creatorBps < creatorLimit
          ? check('creator', 'pass', null, { creatorBps, limit: creatorLimit })
          : check('creator', 'reject', 'creator-high', { creatorBps, limit: creatorLimit });
    return Object.freeze([holders, creator]);
  } catch {
    return Object.freeze([check('holders', 'error', 'internal')]);
  }
}

/** A holder read that gave no stats: one 'holders' result, its numbers by s.17.3's table. */
function notRead(o: Extract<HoldersOutcome, { ok: false }>): CheckResult {
  const { result, code, query, over, accounts, queries } = o; // each read once
  switch (code) {
    case 'holders-sum-mismatch':
      if (result !== 'reject' || typeof accounts !== 'number' || !Number.isSafeInteger(accounts) || accounts < 0 || (queries !== 1 && queries !== 2) || (over !== null && typeof over !== 'boolean')) {
        break;
      }
      return check('holders', 'reject', code, over === null ? { accounts, queries } : { accounts, queries, over: over ? 1 : 0 });
    case 'holders-too-many':
      if (result !== 'reject' || (query !== 1 && query !== 2)) {
        break;
      }
      return check('holders', 'reject', code, { query });
    case 'stale-read':
    case 'read-failed':
      if (result !== 'error' || (query !== 1 && query !== 2)) {
        break;
      }
      return check('holders', 'error', code, { query });
    default:
      break;
  }
  return check('holders', 'error', 'internal');
}
