// Migration 4: what Phase 3 writes down (docs/PHASE3_DESIGN.md s.22; step 3i). Three new tables and one trigger each,
// never an ALTER; no index, no row; its sha256 is pinned in a test like the others'. These rows are records, never
// permissions: nothing in the bot reads a stored verdict back (C99). They hold numbers, words of the fixed lists below and
// the coin's own address: no other address, no signature, no tag (C19, C112). A tag has 22 characters and the longest word
// of the lists 21, so none fits. The notes (scripts carry no comments):
// - safety_verdicts: one finished vet, pass or reject. `at` is when it was written down. A pass names its rules, its
//   smallest trade and a passed probe; a reject has its reason and, unless it is 'internal', the check that failed.
// - flow_minutes: one window (1, 5 or 15 minutes) of one of the busiest coins in one minute sample. `at` is the true time of
//   the sample, not the rounded minute (that would look ahead, P161); `coins` says how many coins had a trade.
//   WITHOUT ROWID: the key is most of the row, and rows arrive in its order (P167).
// - flow_baselines: one whole UTC hour's normal rates; `hour` is its start.
// A row is never changed. Old rows are deleted by the two repositories, held by the architecture rule A9: the database
// cannot know the time. A9 also forbids INSERT OR REPLACE, which would get past the no-update triggers: SQLite fires no
// update trigger for it. A new code in a list needs a new migration (P171).
import { int, mint, ms, slot, u64, u64OrNull } from './codec.ts';
import type { Migration } from './migrations.ts';
import { inList } from './schema-v1.ts';

/** The values this schema copies, for the tests that tie them to their sources. */
export const SCHEMA_V4_COPIES = Object.freeze({
  /** risk/plan.ts VENUES. */
  venues: Object.freeze(['pump-curve', 'pumpswap', 'raydium-cpmm'] as const),
  /** safety/vet.ts VetVerdict. */
  verdicts: Object.freeze(['pass', 'reject'] as const),
  /** safety/policy.ts RejectCode without 'busy': a busy answer judged no coin and is not stored. */
  reasons: Object.freeze([
    'venue-unsupported',
    'venue-changed',
    'layout-newer',
    'quote-not-sol',
    'fee-unexpected',
    'curve-complete',
    'curve-progress',
    'token-program-unknown',
    'mint-malformed',
    'tlv-malformed',
    'extension-unknown',
    'extension-rejected',
    'mint-authority',
    'freeze-authority',
    'metadata-mutable',
    'metadata-unreadable',
    'mayhem',
    'too-young',
    'liquidity-low',
    'holders-sum-mismatch',
    'holders-too-many',
    'top10-high',
    'creator-high',
    'creator-unreadable',
    'cost-rule',
    'probe-honeypot',
    'probe-mismatch',
    'probe-loss-high',
    'probe-no-holder',
    'probe-inconclusive',
    'probe-log-flood',
    'probe-venue-disabled',
    'read-failed',
    'stale-read',
    'internal',
    'venue-disabled',
  ] as const),
  /** safety/vet.ts VET_CHECKS. */
  checks: Object.freeze([
    'deploy',
    'venue',
    'token-program',
    'extensions',
    'authorities',
    'metadata',
    'mayhem',
    'age',
    'liquidity',
    'cost-rule',
    'holders',
    'creator',
    'sell-probe',
  ] as const),
  /** venues/spl.ts TokenProgram. */
  tokenPrograms: Object.freeze(['spl', 'token-2022'] as const),
  /** safety/vet.ts ProbeOutcome. */
  probeOutcomes: Object.freeze([
    'pass',
    'honeypot',
    'mismatch',
    'loss-high',
    'inconclusive',
    'no-holder',
    'log-flood',
    'venue-disabled',
    'curve-complete',
    'build-failed',
    'read-failed',
  ] as const),
  /** fomo/audit.ts CompletenessWhy. */
  whys: Object.freeze(['gap-free', 'audited', 'pending', 'hard-gap', 'open-gap', 'slot-unknown', 'unaudited', 'too-few', 'coverage-low'] as const),
  /** fomo/flow.ts, the windows. */
  minutes: Object.freeze([1, 5, 15] as const),
  /** FLOW_RULES.maxMints and maxLegs. */
  maxCoins: 2_000,
  maxLegs: 20_000,
  /** HOLDER_RULES.maxAccounts. */
  maxAccounts: 20_000,
  /** ProbeSummary.attempts. */
  maxProbes: 3,
  /** fomo/anchors.ts readingOf. */
  maxMarkerPerMin: 1_000_000,
  minDecodeBps: 9_000,
  maxRatioBps: 1_000_000,
});

const V4 = SCHEMA_V4_COPIES;
const BPS_ONE = 10_000;
const HOUR_MS = 3_600_000;
const MAX_INT = Number.MAX_SAFE_INTEGER;
const oneOf = (c: string, values: readonly string[]): string => `(${c} IN ${inList(values)})`;
const orNull = (c: string, check: string): string => `(${c} IS NULL OR ${check})`;
const intOrNull = (c: string, min: number, max: number): string => orNull(c, int(c, min, max));
const share = (c: string): string => intOrNull(c, 0, BPS_ONE);
const count = (c: string): string => `  ${c} INTEGER NOT NULL CHECK ${int(c, 0, V4.maxLegs)},`;
/** app/data-plane.ts ruleVersionOf: "r1-" and 16 hex characters. */
const ruleVersion = (c: string): string =>
  `(typeof(${c}) = 'text' AND octet_length(${c}) = length(${c}) AND length(${c}) = 19 AND substr(${c}, 1, 3) = 'r1-' AND substr(${c}, 4) NOT GLOB '*[^0-9a-f]*')`;
const noUpdate = (table: string, message: string): string =>
  `CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table}\n  BEGIN SELECT RAISE(ABORT, '${message}'); END;`;
const HOLDER_COLUMNS: readonly string[] = ['holder_accounts', 'holder_owners', 'top10_bps', 'largest_bps', 'venue_held_bps'];

const SQL = [
  // ---- each finished vet
  `CREATE TABLE safety_verdicts (
  id INTEGER PRIMARY KEY CHECK (id >= 1),
  at INTEGER NOT NULL CHECK ${ms('at')},
  mint TEXT NOT NULL CHECK ${mint('mint')},
  venue TEXT NOT NULL CHECK ${oneOf('venue', V4.venues)},
  verdict TEXT NOT NULL CHECK ${oneOf('verdict', V4.verdicts)},
  reason TEXT CHECK ${orNull('reason', oneOf('reason', V4.reasons))},
  failed_check TEXT CHECK ${orNull('failed_check', oneOf('failed_check', V4.checks))},
  rule_version TEXT CHECK ${orNull('rule_version', ruleVersion('rule_version'))},
  slot INTEGER CHECK ${orNull('slot', slot('slot'))},
  token_program TEXT CHECK ${orNull('token_program', oneOf('token_program', V4.tokenPrograms))},
  liquidity TEXT CHECK ${u64OrNull('liquidity')},
  pool_min_trade TEXT CHECK ${u64OrNull('pool_min_trade')},
  cost_min_bps INTEGER CHECK ${intOrNull('cost_min_bps', 0, MAX_INT)},
  cost_max_bps INTEGER CHECK ${intOrNull('cost_max_bps', 0, MAX_INT)},
  holder_accounts INTEGER CHECK ${intOrNull('holder_accounts', 0, V4.maxAccounts)},
  holder_owners INTEGER CHECK ${intOrNull('holder_owners', 0, V4.maxAccounts)},
  top10_bps INTEGER CHECK ${share('top10_bps')},
  largest_bps INTEGER CHECK ${share('largest_bps')},
  venue_held_bps INTEGER CHECK ${share('venue_held_bps')},
  creator_bps INTEGER CHECK ${share('creator_bps')},
  probe_outcome TEXT CHECK ${orNull('probe_outcome', oneOf('probe_outcome', V4.probeOutcomes))},
  probe_attempts INTEGER CHECK ${intOrNull('probe_attempts', 0, V4.maxProbes)},
  probe_loss_bps INTEGER CHECK ${intOrNull('probe_loss_bps', -MAX_INT, MAX_INT)},
  CHECK ((verdict = 'pass') = (reason IS NULL)),
  CHECK (failed_check IS NOT NULL OR verdict = 'pass' OR reason = 'internal'),
  CHECK (verdict = 'reject' OR (failed_check IS NULL AND rule_version IS NOT NULL AND pool_min_trade IS NOT NULL AND probe_outcome IS 'pass')),
  CHECK ((${HOLDER_COLUMNS.map((c) => `${c} IS NULL`).join(' AND ')}) OR (${HOLDER_COLUMNS.map((c) => `${c} IS NOT NULL`).join(' AND ')})),
  CHECK (creator_bps IS NULL OR holder_accounts IS NOT NULL),
  CHECK ((probe_outcome IS NULL) = (probe_attempts IS NULL)),
  CHECK (probe_loss_bps IS NULL OR probe_outcome IS NOT NULL)
) STRICT;`,
  noUpdate('safety_verdicts', 'a safety verdict is never changed'),
  // ---- the busiest coins, once a minute
  `CREATE TABLE flow_minutes (
  at INTEGER NOT NULL CHECK ${ms('at')},
  mint TEXT NOT NULL CHECK ${mint('mint')},
  minutes INTEGER NOT NULL CHECK (minutes IN (${V4.minutes.join(', ')})),
  coins INTEGER NOT NULL CHECK ${int('coins', 1, V4.maxCoins)},
  why TEXT NOT NULL CHECK ${oneOf('why', V4.whys)},
${['legs', 'buys', 'no_user_legs', 'sol_legs', 'distinct_buyers', 'distinct_sellers', 'left_out_legs'].map(count).join('\n')}
  buy_lamports TEXT NOT NULL CHECK ${u64('buy_lamports')},
  sell_lamports TEXT NOT NULL CHECK ${u64('sell_lamports')},
  median_buy TEXT CHECK ${u64OrNull('median_buy')},
  top_buyer_bps INTEGER CHECK ${share('top_buyer_bps')},
  same_slot_bps INTEGER CHECK ${share('same_slot_bps')},
  same_size_bps INTEGER CHECK ${share('same_size_bps')},
  acceleration_bps INTEGER CHECK ${intOrNull('acceleration_bps', 0, MAX_INT)},
  PRIMARY KEY (at, mint, minutes),
  CHECK (buys <= legs AND no_user_legs <= legs AND sol_legs <= legs),
  CHECK (acceleration_bps IS NULL OR minutes = 1)
) STRICT, WITHOUT ROWID;`,
  noUpdate('flow_minutes', 'a flow row is never changed'),
  // ---- FOMO's normal rates, by hour
  `CREATE TABLE flow_baselines (
  hour INTEGER NOT NULL PRIMARY KEY CHECK (${ms('hour')} AND hour % ${HOUR_MS} = 0),
  marker_per_min INTEGER CHECK ${intOrNull('marker_per_min', 1, V4.maxMarkerPerMin)},
  decode_bps INTEGER CHECK ${intOrNull('decode_bps', V4.minDecodeBps, BPS_ONE)},
  signer_ratio_bps INTEGER CHECK ${intOrNull('signer_ratio_bps', 0, V4.maxRatioBps)},
  fee_ratio_bps INTEGER CHECK ${intOrNull('fee_ratio_bps', 0, V4.maxRatioBps)}
) STRICT;`,
  noUpdate('flow_baselines', 'a baseline hour is never changed'),
].join('\n');

export const SCHEMA_V4: Migration = Object.freeze({ version: 4, name: 'schema-v4', sql: `${SQL}\n` });
