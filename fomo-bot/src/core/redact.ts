// The secret filter (STORAGE_DESIGN.md s.6 "Never in the database"; THREAT_MODEL.md "Redaction").
// Text bound for the database (and later a log line, a Telegram message or an AI prompt) is
// scanned for anything that looks like a key, a seed phrase, a bot token, an API credential or a
// URL (which can carry a key). assertNoSecrets refuses: the write or the message is not made (fail
// closed). It never masks, and an error never repeats any part of the text it refused.
// Limits, written down (review P, security 5): a 32-byte seed written as 44 characters of base58 or
// base64 looks exactly like an address, and an API key shaped like a UUID looks like a random id, so
// no pattern can tell them apart (the exact-value list of the bot's own secrets in step 6d covers
// those); split or escaped secrets are not reassembled, and list words run together with no capital
// between them ("abandonability") are not split. Pure, apart from that list (registered at each start,
// only ever growing: registering can only make the filter stricter).
// Step 8b (ENGINE_DESIGN.md s.6; C30), before the filter guards a decision line or a Telegram message:
// - the input cap: text of more than 65,536 characters (UTF-16 code units) is refused as 'too-long'
//   without being read, so every check is bounded work;
// - the BIP39 word check: twelve words of the official English list in a row, in any case and with any
//   separator (a word is a run of letters, also split at a capital: camel case), is a 'seed-phrase';
// - addressLike, the address scan (D13): a run of 32 or more base58 characters, or text over the cap.
// Words of one or two letters (list labels) neither count nor break a run (review AG, security 12).
import { BIP39_ENGLISH } from './bip39-english.ts';
import { base58Exact, base58Of, base64Of, base64UrlOf, hexOf } from './encode.ts';
import { isOwnId } from './ids.ts';

export type SecretKind =
  | 'key-like-run'
  | 'byte-array'
  | 'pem'
  | 'credential-word'
  | 'bot-token'
  | 'anthropic-key'
  | 'url'
  | 'seed-phrase'
  | 'own-secret'
  | 'too-long';

/** Longer text is refused as 'too-long', unread (C30). */
export const MAX_SCAN_CHARS = 65_536;

/** In this order; each pattern is linear or close to it on any input (tested on long hostile text). */
const PATTERNS: readonly (readonly [SecretKind, RegExp])[] = Object.freeze([
  // 64+ characters of base58, base64, base64url or hex: 48-byte and longer keys, 32-byte values in hex,
  // signatures; an address is at most 44 characters, and hashes belong in typed hex64 columns
  ['key-like-run', /[A-Za-z0-9+/_-]{64,}/],
  // 32 or more bytes: a JSON array of numbers of up to three digits, quoted or not (a seed, a keypair
  // file, or bigints after jsonParam), or hex pairs split by spaces or colons (a Buffer as printed)
  ['byte-array', /\[(?:\s*"?\d{1,3}"?\s*,){31,}\s*"?\d{1,3}"?\s*\]|(?:[0-9A-Fa-f]{2}[ :]){31,}[0-9A-Fa-f]{2}/],
  ['pem', /-----BEGIN /],
  [
    'credential-word',
    /api[-_ ]?key|secret|passw(?:or)?d|passphrase|private[-_ ]?key|mnemonic|seed[-_ ]?phrase|authorization|bearer\s|token=|access[-_ ]?token|refresh[-_ ]?token/i,
  ],
  // Telegram: the bot id (6-12 digits), a colon, 30+ token characters
  ['bot-token', /\d{6,12}:[A-Za-z0-9_-]{30,}/],
  ['anthropic-key', /sk-ant-/i],
  // a scheme of at most 32 characters (an unbounded one backtracks over every long word: quadratic),
  // the slashes as written in JSON too ("https:\/\/..."), and "://" percent-encoded
  ['url', /[A-Za-z][A-Za-z0-9+.-]{0,31}:(?:\\?\/){2}|%3a%2f%2f/i],
  // twelve or more short lower-case words in a row: a recovery phrase (stored text is codes, not prose)
  ['seed-phrase', /\b(?:[a-z]{3,8}\s+){11,}[a-z]{3,8}\b/],
] as const);

const BIP39 = new Set(BIP39_ENGLISH);
const SEED_WORDS = 12;
/** A word: lower-case letters after at most one capital, or capitals not followed by a lower-case letter. */
const WORD = /[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g;

/** Twelve words of the BIP39 English list in a row, whatever their case and whatever stands between them. */
function bip39Run(text: string): boolean {
  let run = 0;
  for (const m of text.matchAll(WORD)) {
    if (m[0].length <= 2) {
      continue; // list words have 3 to 8 letters: a list label ("a)", "No") neither counts nor breaks a run (review AG, security 12)
    }
    run = BIP39.has(m[0].toLowerCase()) ? run + 1 : 0;
    if (run >= SEED_WORDS) {
      return true;
    }
  }
  return false;
}

/**
 * The exact-value list (STORAGE_DESIGN.md s.16.7.2; review P, security 5): the forms of the bot's own
 * secrets, in lower case. A pattern cannot tell a 32-byte key in base58 from an address, so the bot
 * names its own secrets instead. Nothing removes a form; at most MAX_OWN_FORMS, so each check is
 * bounded work. Module state: each process (and each test file) has its own.
 */
const OWN_FORMS: string[] = [];
export const MAX_OWN_FORMS = 32;
const MIN_OWN_SECRET = 16;
const MAX_OWN_SECRET = 1_024;

/**
 * Registers one of the bot's own secrets (at least 16 bytes or characters, at most 1,024): from then
 * on any text that contains it in hex, base64, base64url or base58 (of its UTF-8 bytes, for a text,
 * and the text itself), in any letter case, is refused as 'own-secret'. The unpadded base64 form
 * also finds the padded one. Registering the same secret again adds nothing. When the new forms
 * would pass the limit, none of them is registered (RangeError).
 */
export function registerOwnSecret(value: Uint8Array | string): void {
  const forms: string[] = [];
  let bytes: Uint8Array;
  if (typeof value === 'string') {
    if (value.length < MIN_OWN_SECRET || value.length > MAX_OWN_SECRET) {
      throw new TypeError(`an own secret of ${MIN_OWN_SECRET} to ${MAX_OWN_SECRET} characters`);
    }
    forms.push(value);
    bytes = new TextEncoder().encode(value);
  } else if (value instanceof Uint8Array) {
    if (value.length < MIN_OWN_SECRET || value.length > MAX_OWN_SECRET) {
      throw new TypeError(`an own secret of ${MIN_OWN_SECRET} to ${MAX_OWN_SECRET} bytes`);
    }
    bytes = value;
  } else {
    throw new TypeError('an own secret is bytes or text');
  }
  forms.push(hexOf(bytes), base64Of(bytes).replace(/=+$/, ''), base64UrlOf(bytes), base58Of(bytes));
  const fresh = [...new Set(forms.map((f) => f.toLowerCase()))].filter((f) => !OWN_FORMS.includes(f));
  if (OWN_FORMS.length + fresh.length > MAX_OWN_FORMS) {
    throw new RangeError(`at most ${MAX_OWN_FORMS} registered forms of the bot's own secrets`);
  }
  OWN_FORMS.push(...fresh);
}

/**
 * The kinds of secret the text seems to hold, each once, in a fixed order ('own-secret' last); [] when
 * clean; only 'too-long' when the text is longer than MAX_SCAN_CHARS (then nothing else is looked at).
 */
export function secretKinds(text: string): readonly SecretKind[] {
  if (typeof text !== 'string') {
    throw new TypeError('the secret filter reads text only');
  }
  if (text.length > MAX_SCAN_CHARS) {
    return Object.freeze(['too-long'] as const);
  }
  const kinds: SecretKind[] = PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);
  // 'seed-phrase' is the last pattern, so the word check keeps the order
  if (!kinds.includes('seed-phrase') && bip39Run(text)) {
    kinds.push('seed-phrase');
  }
  if (OWN_FORMS.length > 0) {
    const lower = text.toLowerCase();
    if (OWN_FORMS.some((form) => lower.includes(form))) {
      kinds.push('own-secret');
    }
  }
  return Object.freeze(kinds);
}

export class SecretError extends Error {
  readonly kinds: readonly SecretKind[];

  constructor(what: string, kinds: readonly SecretKind[]) {
    super(`${what} looks like it holds a secret (${kinds.join(', ')}): refused`);
    this.name = 'SecretError';
    this.kinds = kinds;
  }
}

/** Throws a SecretError naming `what` (a fixed label of the caller) and the kinds, never the text. */
export function assertNoSecrets(text: string, what: string): void {
  const kinds = secretKinds(text);
  if (kinds.length > 0) {
    throw new SecretError(what, kinds);
  }
}

const BASE58_RUN = /[1-9A-HJ-NP-Za-km-z]{32}/;

/**
 * The address scan (D13; ENGINE_DESIGN.md s.6): true when the text holds a run of 32 or more base58
 * characters, which is what a Solana address (32 to 44 of them) looks like; longer runs count too (fail
 * closed). The caller decides what may pass: a record's own mint or pool in its typed field, never text.
 */
export function addressLike(text: string): boolean {
  if (typeof text !== 'string') {
    throw new TypeError('the address scan reads text only');
  }
  // longer than the secret filter reads: address-like, unread (fail closed; review AG, security 11)
  return text.length > MAX_SCAN_CHARS || BASE58_RUN.test(text);
}

// ---------------------------------------------------------------- the address scan of plain data (step 3b)

/** The scan's bounds (PHASE3_DESIGN s.5.9; C22): containers deep, values and keys in all, and the record's own addresses. */
export const ADDRESS_SCAN_RULES = Object.freeze({ maxDepth: 16, maxValues: 8_192, maxAllow: 4 });

/** 'address': a string looks like one; 'not-plain': something the scan cannot see into; 'too-large': too deep or too many values. */
export type AddressProblem = 'address' | 'not-plain' | 'too-large';

export class AddressError extends Error {
  readonly problem: AddressProblem;

  constructor(what: string, problem: AddressProblem) {
    super(`${what}: refused by the address scan (${problem})`);
    this.name = 'AddressError';
    this.problem = problem;
  }
}

/** An array index in canonical form: an array's only names are these, below its length, and `length`. */
const ARRAY_INDEX = /^(?:0|[1-9][0-9]{0,15})$/;

/** A caller's label: a fixed code-like text, never data (the error repeats it). */
const SCAN_LABEL = /^[a-z][a-z0-9:._ -]{0,63}$/;

/** Walks plain data; the first problem, or null. `seen` counts every container, key and value against maxValues. */
function addressProblem(v: unknown, allow: ReadonlySet<string>, depth: number, seen: { n: number }): AddressProblem | null {
  seen.n += 1;
  if (seen.n > ADDRESS_SCAN_RULES.maxValues) {
    return 'too-large';
  }
  if (typeof v === 'string') {
    return allow.has(v) || !addressLike(v) ? null : 'address';
  }
  if (typeof v === 'bigint') {
    return addressLike(v.toString()) ? 'address' : null; // its decimal digits, as any writer prints them
  }
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
    return null;
  }
  if (typeof v !== 'object') {
    return 'not-plain'; // undefined, a symbol, a function
  }
  if (depth >= ADDRESS_SCAN_RULES.maxDepth) {
    return 'too-large'; // a cycle ends here too
  }
  if (Object.getOwnPropertySymbols(v).length > 0) {
    return 'not-plain';
  }
  const proto: unknown = Object.getPrototypeOf(v);
  const isArray = Array.isArray(v);
  if (isArray ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
    return 'not-plain'; // bytes, a map, a set, a date, a class instance, a log line (UntrustedText)
  }
  const length = isArray ? (v as readonly unknown[]).length : 0;
  if (isArray && seen.n + length > ADDRESS_SCAN_RULES.maxValues) {
    return 'too-large'; // before listing a long array's names
  }
  const names = Object.getOwnPropertyNames(v); // the hidden ones too
  if (isArray && names.length !== length + 1) {
    return 'not-plain'; // a hole, or a property beside the elements
  }
  for (const name of names) {
    if (isArray) {
      if (name === 'length') {
        continue;
      }
      // (a name equal to the length cannot be an array's own: defining it raises the length; a proxy's value is scanned)
      if (!ARRAY_INDEX.test(name) || Number(name) >= length) {
        return 'not-plain'; // a property beside the elements that a hole kept the count for (R1 security 1)
      }
    } else {
      // a key counts like a value, and the record's own addresses are never a key
      seen.n += 1;
      if (seen.n > ADDRESS_SCAN_RULES.maxValues) {
        return 'too-large';
      }
      if (addressLike(name)) {
        return 'address';
      }
    }
    // a getter or setter has no value: it reads as undefined, never plain (a getter could answer differently each time)
    const problem = addressProblem(Object.getOwnPropertyDescriptor(v, name)?.value, allow, depth + 1, seen);
    if (problem !== null) {
      return problem;
    }
  }
  return null;
}

/**
 * The address scan of plain data (PHASE3_DESIGN s.5.9, step 3b; C22, D13), run before every Phase 3 write, log line
 * and alert: every string in `value`, a key included, and every bigint's digits go through addressLike, except a
 * string that is exactly one of `allow` (the record's own mint or pool, at most 4 canonical addresses; never a key).
 * Only plain data passes: numbers, booleans, null, strings, bigints, and arrays and objects of them (Array's or
 * Object's prototype or none, own data properties only, hidden ones scanned too, no symbol keys, no holes; an array's
 * only names are its canonical indexes below its length and `length`). Anything
 * else is 'not-plain', a log line (UntrustedText) among them; deeper than 16 containers or more than 8,192 values and
 * keys in all (each counted every time it is reached) is 'too-large'. Throws an AddressError naming `what` (a fixed
 * label of the caller) and the problem, never the text; a bad `allow` or label is a TypeError that repeats neither.
 * Limit, written down: a Proxy passes for the object it wraps (pure code cannot tell one); the storage codec, which
 * refuses proxies, is the lock at the write.
 */
export function assertNoAddress(value: unknown, allow: readonly string[], what: string): void {
  if (typeof what !== 'string' || !SCAN_LABEL.test(what) || addressLike(what)) {
    throw new TypeError("the address scan's label is a fixed code-like text (lower case, at most 64 characters)");
  }
  if (!Array.isArray(allow) || allow.length > ADDRESS_SCAN_RULES.maxAllow) {
    throw new TypeError(`the address scan allows a list of at most ${ADDRESS_SCAN_RULES.maxAllow} addresses`);
  }
  const own = new Set<string>();
  for (const a of allow as readonly unknown[]) {
    if (typeof a !== 'string' || base58Exact(a, 32) === null) {
      throw new TypeError('the address scan allows canonical 32-byte addresses only');
    }
    own.add(a);
  }
  const problem = addressProblem(value, own, 0, { n: 0 });
  if (problem !== null) {
    throw new AddressError(what, problem);
  }
}

// ---------------------------------------------------------------- the text of a Telegram message

/** A message's text is at most this many characters (ENGINE_DESIGN s.7; migration 3 holds the same number). */
export const MESSAGE_MAX_CHARS = 1_000;

const MESSAGE_TEXT = /^[\x20-\x7e\n]+$/;
const HEX_RUN = /[0-9a-f]{32,}/g;
const ID_CHAR = /[A-Za-z0-9_-]/;

/**
 * A run of 32 or more lower-case hex characters (digits included) that is not exactly the body of a whole order or
 * position id (`or_` or `ps_` and 32 hex, nothing of an id around it), which /trades and /why show (s.17 8h): a seed's
 * or a nonce's body, bare or under any other prefix, never passes (s.22.4, s.28.2).
 */
function foreignHexRun(text: string): boolean {
  for (const m of text.matchAll(HEX_RUN)) {
    const start = m.index;
    const end = start + m[0].length;
    const id = text.slice(Math.max(0, start - 3), end);
    const shownId = isOwnId('order', id) || isOwnId('position', id); // exactly 32 hex after the prefix
    if (!shownId || ID_CHAR.test(text.charAt(start - 4)) || ID_CHAR.test(text.charAt(end))) {
      return true;
    }
  }
  return false;
}

export type MessageTextProblem = 'shape' | 'secret' | 'address' | 'hex-run';

/**
 * The rule every Telegram text meets before it is queued (ENGINE_DESIGN s.7, s.28.2, s.31 item 7), shared by the
 * formatter, the outbox mover and the outbox itself: 1 to 1,000 characters of printable ASCII and line feeds; no
 * secret (the filter with its input cap); no address (the scan); no 32-hex run but the body of a whole order or
 * position id. Own ids never look like an address (core/rng.ts draws them so), so nothing is stripped before the scan.
 * Null when the text passes; the problem's name otherwise, never the text.
 */
export function messageTextProblem(text: string): MessageTextProblem | null {
  if (typeof text !== 'string' || text.length > MESSAGE_MAX_CHARS || !MESSAGE_TEXT.test(text)) {
    return 'shape';
  }
  if (secretKinds(text).length > 0) {
    return 'secret';
  }
  if (addressLike(text)) {
    return 'address';
  }
  return foreignHexRun(text) ? 'hex-run' : null;
}
