// The per-boot tags (PHASE3_DESIGN s.5.9, s.20.12; D13): the one implementation of core/tags.ts's Tagger.
// RESTRICTED (A4): app/engine.ts and cli/ only. Runtime imports: node:crypto (createHmac, nothing else) and core/rng.ts.
//
// tag(domain, bytes) = base64url of the first 16 bytes of HMAC-SHA256(key, utf8(domain) || 0x00 || bytes): 22
// characters, no padding, which pass T1's isIdText and never look like an address (under the scan's 32 characters).
// The 0x00 byte keeps the domains apart ('user' + 'x' never equals 'userx' + ''). The key is copied at construction
// and lives only in this module's closure: no property, prototype member or export reaches it, so it is never
// stored, logged, returned or sent. A new process draws a new key, so a tag means nothing after a restart.
import { createHmac } from 'node:crypto';
import { newBootKey } from '../core/rng.ts';
import type { Tag, TagDomain, Tagger } from '../core/tags.ts';

const TAG_RULES = Object.freeze({
  keyBytes: 32,
  tagBytes: 16,
  /** The most bytes one tag covers: a 64-byte signature. */
  maxInputBytes: 64,
  domains: Object.freeze(['user', 'sig', 'creator'] as const),
});

const DOMAINS: ReadonlySet<string> = new Set<string>(TAG_RULES.domains);
const SEPARATOR = Uint8Array.of(0);

/** A Tagger under this 32-byte key (copied; TypeError unless 32 bytes and not all zero). */
export function createTagger(key: Uint8Array): Tagger {
  if (!(key instanceof Uint8Array) || key.length !== TAG_RULES.keyBytes) {
    throw new TypeError(`a tag key is ${TAG_RULES.keyBytes} bytes`);
  }
  const own = Uint8Array.from(key);
  if (own.every((b) => b === 0)) {
    throw new TypeError('a tag key is not all zero');
  }
  const tag = (domain: TagDomain, bytes: Uint8Array): Tag => {
    if (typeof domain !== 'string' || !DOMAINS.has(domain)) {
      throw new TypeError('a tag domain is user, sig or creator');
    }
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > TAG_RULES.maxInputBytes) {
      throw new TypeError(`a tag covers 1 to ${TAG_RULES.maxInputBytes} bytes`);
    }
    const mac = createHmac('sha256', own).update(domain, 'utf8').update(SEPARATOR).update(Uint8Array.from(bytes)).digest();
    return mac.subarray(0, TAG_RULES.tagBytes).toString('base64url') as Tag;
  };
  return Object.freeze({ tag });
}

/** The process's Tagger: a fresh key from core/rng.ts each call (the engine calls it once per boot). */
export function bootTagger(): Tagger {
  const key = newBootKey();
  try {
    return createTagger(key);
  } finally {
    key.fill(0); // createTagger keeps its own copy
  }
}
