// Identifiers shared by every layer (ARCHITECTURE.md s.3). These are predicates: each layer
// throws its own error, so a refusal names the operation it stopped.

/** The strategies the bot knows. Copy-trading is skipped (decision D1). */
export const STRATEGY_IDS: readonly ['crowdflow', 'momentum', 'launch'] = Object.freeze([
  'crowdflow',
  'momentum',
  'launch',
] as const);

export type StrategyId = (typeof STRATEGY_IDS)[number];

export function isStrategyId(value: unknown): value is StrategyId {
  return typeof value === 'string' && (STRATEGY_IDS as readonly string[]).includes(value);
}

// Base58 addresses (32-44 characters) and generated ids (UUIDs, ULIDs) both fit. Nothing that
// could break a log line, a path or a query: no spaces, dots, slashes, quotes or control characters.
const ID_TEXT = /^[A-Za-z0-9_-]{1,128}$/;

/** An internal id, or an address used as a key: 1-128 characters of A-Z, a-z, 0-9, _ and -. */
export function isIdText(value: unknown): value is string {
  return typeof value === 'string' && ID_TEXT.test(value);
}

/** The kinds of id the bot makes itself (core/rng.ts and app/approve-tx.ts). */
export const OWN_ID_KINDS: readonly ['token', 'position', 'order', 'seed', 'nonce', 'intent'] = Object.freeze([
  'token',
  'position',
  'order',
  'seed', // one per paper order: the landing roll's key (step 8c)
  'nonce', // one per owner confirmation (step 8g)
  'intent',
] as const);

export type OwnIdKind = (typeof OWN_ID_KINDS)[number];

// One exact grammar per kind (review AG, security 4): a random id is a prefix, an underscore and 32
// lower-case hex characters (16 random bytes); an intent id is 'en_' or 'ex_' and the first 40 hex
// characters of a sha256. The tests hold every id core/rng.ts makes to these, so the decision log,
// which takes nothing else as a ref, cannot drift from what the bot really makes.
const OWN_ID: Readonly<Record<OwnIdKind, RegExp>> = Object.freeze({
  token: /^tk_[0-9a-f]{32}$/,
  position: /^ps_[0-9a-f]{32}$/,
  order: /^or_[0-9a-f]{32}$/,
  seed: /^sd_[0-9a-f]{32}$/,
  nonce: /^cf_[0-9a-f]{32}$/,
  intent: /^e[nx]_[0-9a-f]{40}$/,
});

/** True only for an id of exactly this kind's grammar; an unknown kind is never one (fail closed). */
export function isOwnId(kind: OwnIdKind, value: unknown): value is string {
  return typeof value === 'string' && Object.hasOwn(OWN_ID, kind) && OWN_ID[kind].test(value);
}
