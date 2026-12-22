// The safety checks' verdicts (PHASE3_DESIGN s.3, s.5.5, s.17.3, s.17.4): facts and numbers in, CheckResults out,
// numbers and short fixed words only (every result passes core/redact.ts's assertNoAddress). Pure; no read, no clock.
// Step 3d-2 builds the holder checks; 3d-3 adds the mint, metadata and mayhem checks. This file is the one place the
// s.3 types SafetyCheck, RejectCode and CheckResult are defined (3e's vet imports them).
import type { ChainFailure } from '../chain/rpc.ts';
import type { Tunables } from '../config/tunables.ts';
import type { HoldersOutcome } from './holders.ts';
import type { MetaplexRead } from '../venues/metaplex.ts';
import type { ExtensionEntry, MintFacts, MintParse, MintWhy } from './mint.ts';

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

// ---------------------------------------------------------------- the mint checks (3d-3; s.17.3)

/** The extensions policy by type 0 to 28 (s.17.3's table): only 18 and 19 pass; 29 and above are unknown. */
export const EXTENSION_POLICY: readonly ('allow' | 'reject')[] = Object.freeze(
  Array.from({ length: 29 }, (_v, type): 'allow' | 'reject' => (type === 18 || type === 19 ? 'allow' : 'reject')),
);

/** VERIFIED_FACTS s.11: Global.token_total_supply, 1e15 base units (6 decimals); only a mayhem coin is above it. */
export const PUMP_SUPPLY = 1_000_000_000_000_000n;

const U64_MAX = (1n << 64n) - 1n;
const FIRST_UNKNOWN = 29;
const METADATA_POINTER = 18;
const TOKEN_METADATA = 19;
/** The `why` a parse may give with each refusal code (s.17.2): anything else breaks the contract (`internal`). */
const MALFORMED_WHY: ReadonlySet<MintWhy> = new Set<MintWhy>(['length', 'base']);
const TLV_WHY: ReadonlySet<MintWhy> = new Set<MintWhy>(['padding', 'empty', 'header', 'overrun', 'type-zero', 'duplicate', 'size', 'metadata-layout', 'too-many']);

const isOffset = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const presenceOk = (v: unknown): boolean => v === 'none' || v === 'set';
const bit = (set: boolean): number => (set ? 1 : 0);

/** A parse that breaks its contract: one 'token-program' internal error (s.17.3's table). */
const MINT_INTERNAL: readonly CheckResult[] = Object.freeze([check('token-program', 'error', 'internal', { why: 'input' })]);

interface CheckedFacts {
  readonly program: 'spl' | 'token-2022';
  readonly bytes: number;
  readonly supply: bigint;
  readonly mint: boolean;
  readonly freeze: boolean;
  readonly entries: readonly { readonly type: number; readonly value: ExtensionEntry['value'] }[];
}

/** The facts' fields, each read once and checked against MintFacts' contract; null: not MintFacts. */
function factsOf(f: MintFacts): CheckedFacts | null {
  const { program, bytes, supply, mintAuthority, freezeAuthority, extensions } = f;
  if ((program !== 'spl' && program !== 'token-2022') || !isOffset(bytes) || typeof supply !== 'bigint' || supply < 1n || supply > U64_MAX) {
    return null;
  }
  if (!presenceOk(mintAuthority) || !presenceOk(freezeAuthority) || !Array.isArray(extensions)) {
    return null;
  }
  const entries: { readonly type: number; readonly value: ExtensionEntry['value'] }[] = [];
  for (const e of [...(extensions as readonly ExtensionEntry[])]) {
    const { type, value } = e; // each read once
    if (typeof type !== 'number' || !Number.isSafeInteger(type) || type < 1 || type > 0xffff) {
      return null;
    }
    entries.push({ type, value });
  }
  if (program === 'spl' && entries.length > 0) {
    return null; // an SPL mint has no extension area
  }
  return { program, bytes, supply, mint: mintAuthority === 'set', freeze: freezeAuthority === 'set', entries };
}

/**
 * 'token-program', then 'extensions', then 'authorities' (s.17.3), stopping after the first result that is not a
 * pass. Never throws: a parse that breaks its contract (or throws) is one 'token-program' internal error.
 */
export function mintChecks(p: MintParse): readonly CheckResult[] {
  try {
    if (p.ok !== true) {
      return notParsed(p);
    }
    const facts = factsOf(p.facts);
    if (facts === null) {
      return MINT_INTERNAL;
    }
    const { program, bytes, mint, freeze, entries } = facts;
    const out: CheckResult[] = [check('token-program', 'pass', null, { program, bytes })];
    const refused = entries.find((e) => e.type >= FIRST_UNKNOWN || EXTENSION_POLICY[e.type] !== 'allow');
    if (refused !== undefined) {
      const code: RejectCode = refused.type >= FIRST_UNKNOWN ? 'extension-unknown' : 'extension-rejected';
      out.push(check('extensions', 'reject', code, { entries: entries.length, type: refused.type }));
      return Object.freeze(out);
    }
    out.push(check('extensions', 'pass', null, { entries: entries.length }));
    const numbers = { mint: bit(mint), freeze: bit(freeze) };
    out.push(
      mint
        ? check('authorities', 'reject', 'mint-authority', numbers)
        : freeze
          ? check('authorities', 'reject', 'freeze-authority', numbers)
          : check('authorities', 'pass', null, numbers),
    );
    return Object.freeze(out);
  } catch {
    return MINT_INTERNAL;
  }
}

/** A refused parse: its results by s.17.3's table, or one internal error when it does not fit the table. */
function notParsed(p: Extract<MintParse, { ok: false }>): readonly CheckResult[] {
  const { code, why, at, bytes } = p; // each read once
  if (!isOffset(bytes)) {
    return MINT_INTERNAL;
  }
  switch (code) {
    case 'token-program-unknown':
      return Object.freeze([check('token-program', 'reject', code, { bytes })]);
    case 'mint-malformed':
      if (why === null || !MALFORMED_WHY.has(why)) {
        break;
      }
      return Object.freeze([check('token-program', 'reject', code, { bytes, why })]);
    case 'tlv-malformed':
      if (why === null || !TLV_WHY.has(why) || (at !== null && !isOffset(at))) {
        break;
      }
      // only a Token-2022 mint has a TLV area, and its base was read: the program passes, the area is the extensions'
      return Object.freeze([
        check('token-program', 'pass', null, { program: 'token-2022', bytes }),
        check('extensions', 'reject', code, at === null ? { why } : { why, at }),
      ]);
    default:
      break;
  }
  return MINT_INTERNAL;
}

/**
 * The in-mint 'metadata' check of a Token-2022 mint (s.17.3 steps 1 to 6); null for SPL Token (its metadata is 3e's
 * Metaplex read). Never throws: facts that break their contract give a 'metadata' internal error.
 */
export function inMintMetadataCheck(f: MintFacts): CheckResult | null {
  try {
    const facts = factsOf(f);
    if (facts === null) {
      return check('metadata', 'error', 'internal');
    }
    return facts.program === 'spl' ? null : inMintOf(facts);
  } catch {
    return check('metadata', 'error', 'internal');
  }
}

/** inMintMetadataCheck's steps on facts already read and checked (metadataCheck reads its facts once too). */
function inMintOf(facts: CheckedFacts): CheckResult {
  // no try here: both callers catch, and a throw (a hostile extension value) is their 'metadata' internal error
  const pointer = facts.entries.find((e) => e.type === METADATA_POINTER);
  if (pointer === undefined) {
    return check('metadata', 'reject', 'metadata-unreadable', { why: 'no-pointer' });
  }
  const metadata = facts.entries.find((e) => e.type === TOKEN_METADATA);
  if (metadata === undefined) {
    return check('metadata', 'reject', 'metadata-unreadable', { why: 'no-metadata' });
  }
  const p = pointer.value;
  const m = metadata.value;
  if (p === null || p.kind !== 'metadata-pointer' || m === null || m.kind !== 'token-metadata') {
    return check('metadata', 'error', 'internal');
  }
  const { authority, target } = p; // each read once
  const { updateAuthority, mint } = m;
  if (!presenceOk(authority) || !presenceOk(updateAuthority) || (target !== 'none' && target !== 'self' && target !== 'other') || (mint !== 'self' && mint !== 'other')) {
    return check('metadata', 'error', 'internal');
  }
  if (target !== 'self') {
    return check('metadata', 'reject', 'metadata-unreadable', { why: 'pointer-elsewhere' });
  }
  if (mint !== 'self') {
    return check('metadata', 'reject', 'metadata-unreadable', { why: 'mint-differs' });
  }
  if (authority === 'set' || updateAuthority === 'set') {
    return check('metadata', 'reject', 'metadata-mutable', { pointer: bit(authority === 'set'), update: bit(updateAuthority === 'set') });
  }
  return check('metadata', 'pass', null, { source: 'token-2022' });
}

/**
 * The 'mayhem' check (s.17.3): a reject when the venue's mayhem flag is set or the supply is above PUMP_SUPPLY. Never
 * throws: facts or a flag that break their contract give a 'mayhem' internal error.
 */
export function mayhemCheck(f: MintFacts, venueMayhem: boolean): CheckResult {
  try {
    const facts = factsOf(f);
    if (facts === null || typeof venueMayhem !== 'boolean') {
      return check('mayhem', 'error', 'internal');
    }
    const numbers = { flag: bit(venueMayhem), supply: facts.supply.toString() };
    return venueMayhem || facts.supply > PUMP_SUPPLY ? check('mayhem', 'reject', 'mayhem', numbers) : check('mayhem', 'pass', null, numbers);
  } catch {
    return check('mayhem', 'error', 'internal');
  }
}

/**
 * C39: the size of a holder's token account for this mint: SPL Token 165; Token-2022 whose every extension is 18 or
 * 19, 170 (165 + 1 + 4 for ImmutableOwner; 18 and 19 force no account extension); anything else null (no size for a
 * mint the policy rejects). Never throws.
 */
export function accountBytesFor(f: MintFacts): 165 | 170 | null {
  try {
    const facts = factsOf(f);
    if (facts === null) {
      return null;
    }
    if (facts.program === 'spl') {
      return 165;
    }
    return facts.entries.every((e) => e.type === METADATA_POINTER || e.type === TOKEN_METADATA) ? 170 : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- checkResult and the one 'metadata' result (3e-2)

const SAFETY_CHECKS: ReadonlySet<unknown> = new Set<SafetyCheck>([
  'deploy',
  'venue',
  'token-program',
  'extensions',
  'authorities',
  'metadata',
  'mayhem',
  'age',
  'liquidity',
  'holders',
  'creator',
  'cost-rule',
  'sell-probe',
]);

/** Every RejectCode once: a missing or an extra one fails the typecheck below. */
const REJECT_CODE_LIST = [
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
  'busy',
  'internal',
  'venue-disabled',
] as const satisfies readonly RejectCode[];
type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const EVERY_CODE: Exactly<(typeof REJECT_CODE_LIST)[number], RejectCode> = true;
const REJECT_CODES: ReadonlySet<unknown> = new Set<RejectCode>(EVERY_CODE ? REJECT_CODE_LIST : []);

/**
 * A CheckResult's numbers (s.18.5, 3e-2): at most 16 entries, each key and each string at most 31 characters. The
 * address scan (core/redact.ts, D13) looks for a run of 32 base58 characters, so no text this short can hold an
 * address: stricter than the scan, and A11 keeps policy.ts's imports as they are (the vet's own last act is the scan).
 */
export const CHECK_RESULT_RULES = Object.freeze({ maxNumbers: 16, maxTextChars: 31 });

/** The name an 'internal' error takes when the name given is no SafetyCheck (R1 of the 3e-2 tests: never the bad one). */
const UNKNOWN_NAME: SafetyCheck = 'deploy';

const isShortText = (v: unknown): v is string => typeof v === 'string' && v.length <= CHECK_RESULT_RULES.maxTextChars;

/** numbers as plain data, copied: a plain object of own enumerable data properties, short keys, finite numbers and short strings. */
function numbersOf(n: unknown): Record<string, number | string> | null {
  if (typeof n !== 'object' || n === null || Object.getPrototypeOf(n) !== Object.prototype || Object.getOwnPropertySymbols(n).length > 0) {
    return null; // an array, a Map, a class instance, a symbol key
  }
  const names = Object.getOwnPropertyNames(n); // the hidden ones too
  if (names.length > CHECK_RESULT_RULES.maxNumbers) {
    return null;
  }
  const copy: Record<string, number | string> = {};
  for (const name of names) {
    const d = Object.getOwnPropertyDescriptor(n, name);
    if (d === undefined || !('value' in d) || d.enumerable !== true || !isShortText(name)) {
      return null; // a getter (never called), a hidden property, a long key
    }
    const v: unknown = d.value;
    if (!isShortText(v) && !(typeof v === 'number' && Number.isFinite(v))) {
      return null;
    }
    copy[name] = v;
  }
  return copy;
}

/**
 * A CheckResult, checked (s.18.1): a known name and result, `code` null exactly on a pass and a RejectCode on anything
 * else, numbers plain data as numbersOf reads them (so every result passes assertNoAddress). Frozen; its numbers a
 * frozen copy, the caller's object untouched. Any other input gives the 'internal' error {} of that name, or of
 * 'deploy' when the name is no SafetyCheck. Never throws.
 */
export function checkResult(name: SafetyCheck, result: CheckResult['result'], code: RejectCode | null, numbers: Readonly<Record<string, number | string>>): CheckResult {
  if (!SAFETY_CHECKS.has(name)) {
    return check(UNKNOWN_NAME, 'error', 'internal');
  }
  try {
    if (result !== 'pass' && result !== 'reject' && result !== 'error') {
      return check(name, 'error', 'internal');
    }
    if (result === 'pass' ? code !== null : !REJECT_CODES.has(code)) {
      return check(name, 'error', 'internal');
    }
    const copy = numbersOf(numbers);
    return copy === null ? check(name, 'error', 'internal') : check(name, result, code, copy);
  } catch {
    return check(name, 'error', 'internal'); // a proxy that throws
  }
}

/** The client's failure kinds, complete by type: a kind added to ChainFailure does not compile until it stands here. */
const FAILURE_WORDS: ReadonlySet<unknown> = new Set(
  Object.keys({
    unverified: 1,
    'wrong-cluster': 1,
    blocked: 1,
    shutdown: 1,
    timeout: 1,
    transport: 1,
    'too-large': 1,
    denied: 1,
    'rate-limited': 1,
    http: 1,
    'bad-response': 1,
    'our-bug': 1,
    'node-behind': 1,
    'not-readable': 1,
    stale: 1,
    rpc: 1,
  } satisfies Record<ChainFailure['kind'], 1>),
);

/** A failed read's `why`: its kind when it is one of the client's own, else 'unknown'. No other text is handed on (C87). */
export function failureWord(kind: unknown): string {
  return typeof kind === 'string' && FAILURE_WORDS.has(kind) ? kind : 'unknown';
}

const METAPLEX_WHY: ReadonlySet<unknown> = new Set(['owner', 'layout', 'mint-differs']);

type MetaplexFacts = 'absent' | { readonly ok: true; readonly isMutable: boolean } | { readonly ok: false; readonly why: 'owner' | 'layout' | 'mint-differs' };

/** A Metaplex read's fields, each read once and checked against MetaplexRead's contract; null: not a MetaplexRead. */
function metaplexOf(m: MetaplexRead): MetaplexFacts | null {
  if (m === 'absent') {
    return 'absent';
  }
  if (typeof m !== 'object' || m === null) {
    return null;
  }
  const { ok } = m;
  if (ok === true) {
    const { isMutable, creators, isMutableAt } = m as Extract<MetaplexRead, { ok: true }>;
    if (typeof isMutable !== 'boolean' || !isOffset(creators) || creators > 5 || !isOffset(isMutableAt)) {
      return null;
    }
    return { ok: true, isMutable };
  }
  if (ok === false) {
    const { why, at } = m as Extract<MetaplexRead, { ok: false }>;
    if (!METAPLEX_WHY.has(why) || (at !== null && !isOffset(at))) {
      return null;
    }
    return { ok: false, why };
  }
  return null;
}

/**
 * The one 'metadata' result (s.18.5). Token-2022: the mint's own metadata (inMintMetadataCheck's steps), and a pass is
 * refused when any account exists at its Metaplex PDA, whatever its owner (`metadata-unreadable` {why:
 * 'second-metadata', source: 'token-2022'}). SPL Token: its Metaplex account; absent or unreadable is
 * `metadata-unreadable` {why, source: 'metaplex'}, mutable is `metadata-mutable` {source: 'metaplex', mutable: 1},
 * else a pass {source: 'metaplex'}. Never throws: facts or a read that break their contract give error `internal` {}.
 */
export function metadataCheck(f: MintFacts, metaplex: MetaplexRead): CheckResult {
  try {
    const facts = factsOf(f);
    const m = metaplexOf(metaplex);
    if (facts === null || m === null) {
      return check('metadata', 'error', 'internal');
    }
    if (facts.program === 'token-2022') {
      const own = inMintOf(facts);
      return own.result === 'pass' && m !== 'absent' ? check('metadata', 'reject', 'metadata-unreadable', { why: 'second-metadata', source: 'token-2022' }) : own;
    }
    if (m === 'absent') {
      return check('metadata', 'reject', 'metadata-unreadable', { why: 'absent', source: 'metaplex' });
    }
    if (!m.ok) {
      return check('metadata', 'reject', 'metadata-unreadable', { why: m.why, source: 'metaplex' });
    }
    return m.isMutable ? check('metadata', 'reject', 'metadata-mutable', { source: 'metaplex', mutable: 1 }) : check('metadata', 'pass', null, { source: 'metaplex' });
  } catch {
    return check('metadata', 'error', 'internal');
  }
}
