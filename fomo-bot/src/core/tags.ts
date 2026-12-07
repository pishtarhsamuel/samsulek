// The per-boot tags (PHASE3_DESIGN s.3, s.5.9, step 3b; D1, D13): types only. A tag stands in for another person's
// address or a signature wherever the bot keeps one for a while (the crowd-flow windows, the creator of a verdict):
// base64url of the first 16 bytes of HMAC-SHA256(bootKey, domain || 0x00 || bytes), 22 characters, which pass T1's
// isIdText and never look like an address. The boot key is 32 bytes from core/rng.ts, made at each boot, never
// stored or logged, so a tag means nothing after a restart and is never stored, logged or sent. The one
// implementation is app/tags.ts (3g), which only app/engine.ts and cli/ import (rule A4).

declare const TAG: unique symbol;

/** A per-boot tag: text, but no plain string is one (only the Tagger makes it). */
export type Tag = string & { readonly [TAG]: 'tag' };

/** What a tag stands for: a trader, a signature, a token's creator. Each domain is keyed apart. */
export type TagDomain = 'user' | 'sig' | 'creator';

export interface Tagger {
  tag(domain: TagDomain, bytes: Uint8Array): Tag;
}
