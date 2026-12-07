// core/tags.ts (PHASE3_DESIGN s.3, s.5.9, step 3b): the types of the per-boot tags that stand in for another person's
// address or a signature (D1, D13). The one implementation is app/tags.ts (3g): base64url of the first 16 bytes of
// HMAC-SHA256(bootKey, domain || 0x00 || bytes). This file pins what the design relies on: a tag is 22 characters,
// passes T1's isIdText (the creator key of s.5.9) and never looks like an address; a plain string is no Tag.
// Written before core/tags.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fc from 'fast-check';
import { base64UrlOf } from '../../../src/core/encode.ts';
import { isIdText } from '../../../src/core/ids.ts';
import { addressLike, secretKinds } from '../../../src/core/redact.ts';
import type { Tag, TagDomain, Tagger } from '../../../src/core/tags.ts';

/** Every domain (the type check holds the list to TagDomain). */
const DOMAINS = ['user', 'sig', 'creator'] as const satisfies readonly TagDomain[];

/** The construction s.3 names, for this test only (app/tags.ts is 3g's). */
const tagOf = (bootKey: Uint8Array, domain: TagDomain, bytes: Uint8Array): string =>
  base64UrlOf(
    Uint8Array.from(
      createHmac('sha256', bootKey)
        .update(Buffer.concat([Buffer.from(domain, 'ascii'), Buffer.from([0]), bytes]))
        .digest()
        .subarray(0, 16),
    ),
  );

describe('core/tags.ts: what a tag is (s.3, s.5.9)', () => {
  it('a tag of the s.3 construction is 22 characters, passes T1\'s isIdText, and is neither address-like nor a hex run', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.constantFrom(...DOMAINS), fc.uint8Array({ minLength: 32, maxLength: 64 }), (key, domain, bytes) => {
        const t = tagOf(key, domain, bytes);
        assert.equal(t.length, 22);
        assert.ok(isIdText(t));
        assert.ok(!addressLike(t));
        assert.ok(!/[0-9a-f]{32}/.test(t));
        assert.ok(!secretKinds(t).includes('key-like-run'));
      }),
      { numRuns: 500 },
    );
  });

  it('core/tags.ts holds types only: at run time it exports nothing, so no tag maker sits in core (the one is app/tags.ts, rule A4)', async () => {
    const file: object = await import('../../../src/core/tags.ts');
    assert.deepEqual(Object.keys(file), []);
  });

  it('a plain string is no Tag, and a Tagger takes a domain and bytes only (types; the type check is the test)', () => {
    const tagger: Tagger = { tag: (domain, bytes) => tagOf(new Uint8Array(32), domain, bytes) as Tag };
    const t: Tag = tagger.tag('user', new Uint8Array(32));
    const asText: string = t; // a Tag is still text where text is read
    assert.equal(asText.length, 22);
    // @ts-expect-error a string is not a Tag
    const forged: Tag = 'AbCdEfGhIjKlMnOpQrStUv';
    // @ts-expect-error a domain outside the three
    assert.equal(tagger.tag('wallet', new Uint8Array(32)).length, 22);
    assert.equal(typeof forged, 'string');
  });
});
