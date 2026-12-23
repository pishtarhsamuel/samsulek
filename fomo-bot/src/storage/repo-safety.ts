// The safety verdicts as they are written down (PHASE3_DESIGN s.22.3; step 3i-2): one row for each finished vet, kept for
// 30 days. A row is a record, never a permission: this file has no reader, and none may be added (P168, A18, C99).
// addVerdict reads each field once, then refuses, in this order and before its first statement: what is no record or a mint
// that is no address (bad-param), another address (AddressError), a text like a secret (SecretError; the coin's own mint is
// not searched, P165), and a value outside the schema's lists, ranges and rules between columns (bad-param). Only
// app/records.ts may import it (architecture rule); its tables are held by A9.
import { amountParam, intParam, mintParam, msParam, slotParam } from './codec.ts';
import { assertRecord, expectChanges, fieldsOf, oneOf, wholeParam } from './repo-util.ts';
import { SCHEMA_V4_COPIES } from './schema-v4.ts';
import { StorageError } from '../core/storage-error.ts';
import type { SqlParam, Tx } from './sqlite.ts';

const V4 = SCHEMA_V4_COPIES;
const BPS_ONE = 10_000;
const MAX_INT = Number.MAX_SAFE_INTEGER;
const RULE_VERSION = /^r1-[0-9a-f]{16}$/;

export type VerdictVenue = (typeof V4.venues)[number];
export type VerdictReason = (typeof V4.reasons)[number];
export type VerdictCheck = (typeof V4.checks)[number];
export type VerdictOutcome = (typeof V4.probeOutcomes)[number];

export interface VerdictHolders {
  readonly accounts: number;
  readonly owners: number;
  readonly top10Bps: number;
  readonly largestBps: number;
  readonly venueHeldBps: number;
  readonly creatorBps: number | null;
}

export interface VerdictProbe {
  readonly outcome: VerdictOutcome;
  readonly attempts: number;
  readonly lossBps: number | null;
}

export interface VerdictRecord {
  readonly at: number;
  readonly mint: string;
  readonly venue: VerdictVenue;
  readonly verdict: 'pass' | 'reject';
  readonly reason: VerdictReason | null;
  readonly failedCheck: VerdictCheck | null;
  readonly ruleVersion: string | null;
  readonly slot: bigint | null;
  readonly tokenProgram: (typeof V4.tokenPrograms)[number] | null;
  readonly liquidity: bigint | null;
  readonly poolMinTrade: bigint | null;
  readonly costMinBps: number | null;
  readonly costMaxBps: number | null;
  readonly holders: VerdictHolders | null;
  /** Null when no probe ran. */
  readonly probe: VerdictProbe | null;
}

export const VERDICT_KEEP_MS = 2_592_000_000; // 30 days

const FIELDS = [
  'at',
  'mint',
  'venue',
  'verdict',
  'reason',
  'failedCheck',
  'ruleVersion',
  'slot',
  'tokenProgram',
  'liquidity',
  'poolMinTrade',
  'costMinBps',
  'costMaxBps',
  'holders',
  'probe',
] as const satisfies readonly (keyof VerdictRecord)[];
const HOLDER_FIELDS = ['accounts', 'owners', 'top10Bps', 'largestBps', 'venueHeldBps', 'creatorBps'] as const satisfies readonly (keyof VerdictHolders)[];
const PROBE_FIELDS = ['outcome', 'attempts', 'lossBps'] as const satisfies readonly (keyof VerdictProbe)[];

const INSERT =
  'INSERT INTO safety_verdicts (at, mint, venue, verdict, reason, failed_check, rule_version, slot, token_program, liquidity, pool_min_trade, cost_min_bps, cost_max_bps,' +
  ' holder_accounts, holder_owners, top10_bps, largest_bps, venue_held_bps, creator_bps, probe_outcome, probe_attempts, probe_loss_bps)' +
  ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const PRUNE = 'DELETE FROM safety_verdicts WHERE at < ? AND id < (SELECT min(id) FROM safety_verdicts) + 1000';

const orNull = <T, P extends SqlParam>(v: T | null, param: (x: T) => P): P | null => (v === null ? null : param(v));
const share = (v: unknown, what: string): bigint => wholeParam(v, 0, BPS_ONE, what);
const shareOrNull = (v: unknown, what: string): bigint | null => orNull(v, (x) => share(x, what));

function ruleVersionParam(v: unknown): string {
  if (typeof v !== 'string' || !RULE_VERSION.test(v)) {
    throw new StorageError('bad-param', 'expected a rule version: r1- and 16 hex characters');
  }
  return v;
}

/** Stores one finished vet; what is not a sound record is refused before anything is written. */
export function addVerdict(tx: Tx, r: VerdictRecord): void {
  const outer = fieldsOf(r, FIELDS, 'a verdict record');
  const h = outer.holders === null ? null : fieldsOf(outer.holders, HOLDER_FIELDS, "a verdict's holders");
  const p = outer.probe === null ? null : fieldsOf(outer.probe, PROBE_FIELDS, "a verdict's probe");
  const v = { ...outer, holders: h, probe: p };
  const mint = mintParam(v.mint as string);
  assertRecord(v, mint, 'verdict-row');

  const verdict = oneOf(v.verdict, V4.verdicts, 'pass or reject');
  const reason = orNull(v.reason, (x) => oneOf(x, V4.reasons, "a known reason, 'busy' not among them"));
  const failedCheck = orNull(v.failedCheck, (x) => oneOf(x, V4.checks, 'the name of a check'));
  const outcome = p === null ? null : oneOf(p.outcome, V4.probeOutcomes, 'a probe outcome');
  const params: readonly SqlParam[] = [
    msParam(v.at as number),
    mint,
    oneOf(v.venue, V4.venues, 'a venue'),
    verdict,
    reason,
    failedCheck,
    orNull(v.ruleVersion, ruleVersionParam),
    orNull(v.slot, (x) => slotParam(x as bigint)),
    orNull(v.tokenProgram, (x) => oneOf(x, V4.tokenPrograms, 'a token program')),
    orNull(v.liquidity, (x) => amountParam(x as bigint)),
    orNull(v.poolMinTrade, (x) => amountParam(x as bigint)),
    orNull(v.costMinBps, (x) => wholeParam(x, 0, MAX_INT, 'a cost in bps')),
    orNull(v.costMaxBps, (x) => wholeParam(x, 0, MAX_INT, 'a cost in bps')),
    h === null ? null : wholeParam(h.accounts, 0, V4.maxAccounts, 'a count of holder accounts'),
    h === null ? null : wholeParam(h.owners, 0, V4.maxAccounts, 'a count of holders'),
    h === null ? null : share(h.top10Bps, 'the top ten share in bps'),
    h === null ? null : share(h.largestBps, 'the largest share in bps'),
    h === null ? null : share(h.venueHeldBps, "the venue's share in bps"),
    h === null ? null : shareOrNull(h.creatorBps, "the creator's share in bps"),
    outcome,
    p === null ? null : wholeParam(p.attempts, 0, V4.maxProbes, 'a count of probes'),
    p === null ? null : orNull(p.lossBps, (x) => wholeParam(x, -MAX_INT, MAX_INT, "a probe's loss in bps")),
  ];
  if ((verdict === 'pass') !== (reason === null)) {
    throw new StorageError('bad-param', 'expected a reason on a reject and none on a pass');
  }
  if (verdict === 'pass' && (failedCheck !== null || v.ruleVersion === null || v.poolMinTrade === null || outcome !== 'pass')) {
    throw new StorageError('bad-param', 'expected a pass with its rules, its smallest trade, a passed probe and no failed check');
  }
  if (verdict === 'reject' && failedCheck === null && reason !== 'internal') {
    throw new StorageError('bad-param', 'expected the check that failed on every reject but internal');
  }
  expectChanges(tx.run(INSERT, ...params), 1, 'a safety verdict');
}

/** Deletes verdicts older than 30 days, the oldest first and at most 1,000 in one pass; returns how many. */
export function pruneVerdicts(tx: Tx, now: number): number {
  return tx.run(PRUNE, intParam(Math.max(0, Number(msParam(now)) - VERDICT_KEEP_MS)));
}
