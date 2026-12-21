// Property tests of app/tags.ts's createTagger (step 3g-2, PHASE3_DESIGN s.20.1, s.20.12, s.20.19). Written before the
// code (D14). Properties, over random keys, domains and bytes:
// - every tag is the formula's: base64url of the first 16 bytes of HMAC-SHA256(key, utf8(d) || 0x00 || b), computed
//   here with node's createHmac; 22 characters of base64url, isIdText, never address-like;
// - equal under one key for the same domain and bytes; different under two keys, across the three domains, and when
//   any one byte changes (P: the domain not mixed in; 15 or 32 bytes taken);
// - the key: a Uint8Array of exactly 32 bytes not all zero is a key, anything else a TypeError (P: 31, 33 or all zeros
//   accepted); the bytes: a Uint8Array of 1 to 64 bytes is tagged, anything else a TypeError (P: 0 or 65 accepted); a
//   domain: the three, anything else a TypeError;
// - the key is copied (P: the key not copied): changing the caller's array at random places never moves a tag.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fc from 'fast-check';
import { createTagger } from '../../../src/app/tags.ts';
import { isIdText } from '../../../src/core/ids.ts';
import { addressLike } from '../../../src/core/redact.ts';
import type { TagDomain } from '../../../src/core/tags.ts';
import { concat } from '../../unit/fomo/flow-fixtures.ts';

const DOMAINS = ['user', 'sig', 'creator'] as const satisfies readonly TagDomain[];
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const formulaTag = (key: Uint8Array, domain: string, bytes: Uint8Array): string =>
  Buffer.from(createHmac('sha256', key).update(concat(utf8(domain), Uint8Array.of(0), bytes)).digest().subarray(0, 16)).toString('base64url');

const key32 = fc.uint8Array({ minLength: 32, maxLength: 32 }).filter((k) => k.some((b) => b !== 0));
const domain = fc.constantFrom(...DOMAINS);
const bytes = fc.uint8Array({ minLength: 1, maxLength: 64 });

function typeErrorOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

describe('createTagger: properties (s.20.1, s.20.12)', () => {
  it('every tag is the formula\'s, 22 characters of base64url, isIdText and never address-like', () => {
    fc.assert(
      fc.property(key32, domain, bytes, (key, d, b) => {
        const tag = createTagger(key).tag(d, b);
        assert.equal(tag, formulaTag(key, d, b));
        assert.match(tag, /^[A-Za-z0-9_-]{22}$/);
        assert.ok(isIdText(tag));
        assert.ok(!addressLike(tag));
      }),
      { numRuns: 400 },
    );
  });

  it('equal under one key; different under two keys, across the three domains, and when one byte changes', () => {
    fc.assert(
      fc.property(key32, key32, bytes, fc.nat(), fc.integer({ min: 1, max: 255 }), (k1, k2, b, at, flip) => {
        fc.pre(k1.some((x, i) => x !== k2[i]));
        const t1 = createTagger(k1);
        const t2 = createTagger(k2);
        for (const d of DOMAINS) {
          assert.equal(t1.tag(d, b), createTagger(Uint8Array.from(k1)).tag(d, Uint8Array.from(b)));
          assert.notEqual(t1.tag(d, b), t2.tag(d, b));
        }
        assert.equal(new Set(DOMAINS.map((d) => t1.tag(d, b))).size, 3);
        const changed = Uint8Array.from(b);
        const i = at % b.length;
        changed[i] = (changed[i] ?? 0) ^ flip;
        assert.notEqual(t1.tag('user', changed), t1.tag('user', b));
      }),
      { numRuns: 300 },
    );
  });

  it('the key: exactly 32 bytes not all zero is a key, any other length or all zeros a TypeError', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 70 }), fc.boolean(), (raw, zero) => {
        const key = zero ? new Uint8Array(raw.length) : raw;
        const good = key.length === 32 && key.some((x) => x !== 0);
        const e = typeErrorOf(() => createTagger(key));
        if (good) {
          assert.equal(e, null);
          assert.equal(createTagger(key).tag('user', Uint8Array.of(1)), formulaTag(key, 'user', Uint8Array.of(1)));
        } else {
          assert.ok(e instanceof TypeError, `${String(key.length)} bytes${zero ? ', all zero' : ''}: a TypeError`);
        }
      }),
      { numRuns: 400 },
    );
  });

  it('the bytes: a Uint8Array of 1 to 64 bytes is tagged, 0 or more than 64 a TypeError; any other value a TypeError', () => {
    const t = createTagger(Uint8Array.from({ length: 32 }, (_v, i) => i + 1));
    const key = Uint8Array.from({ length: 32 }, (_v, i) => i + 1);
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 100 }), domain, (b, d) => {
        const e = typeErrorOf(() => t.tag(d, b));
        if (b.length >= 1 && b.length <= 64) {
          assert.equal(e, null);
          assert.equal(t.tag(d, b), formulaTag(key, d, b));
        } else {
          assert.ok(e instanceof TypeError, `${String(b.length)} bytes: a TypeError`);
        }
      }),
      { numRuns: 400 },
    );
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.integer(), fc.array(fc.nat({ max: 255 }), { minLength: 1, maxLength: 64 }), fc.constant(null), fc.constant(undefined), fc.object()), (v) => {
        assert.ok(typeErrorOf(() => t.tag('user', v as unknown as Uint8Array)) instanceof TypeError);
      }),
      { numRuns: 200 },
    );
  });

  it('a domain: the three only; any other text a TypeError', () => {
    const t = createTagger(Uint8Array.from({ length: 32 }, (_v, i) => 255 - i));
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.constantFrom('user ', 'User', 'sig\u0000', 'creator\u0000x', 'toString', '__proto__')), (d) => {
        fc.pre(!(DOMAINS as readonly string[]).includes(d));
        assert.ok(typeErrorOf(() => t.tag(d as TagDomain, Uint8Array.of(1, 2, 3))) instanceof TypeError);
      }),
      { numRuns: 300 },
    );
  });

  it("the key is copied: changing the caller's array at random places after construction never moves a tag", () => {
    fc.assert(
      fc.property(key32, bytes, fc.array(fc.tuple(fc.nat({ max: 31 }), fc.nat({ max: 255 })), { minLength: 1, maxLength: 32 }), (key, b, edits) => {
        const original = Uint8Array.from(key);
        const t = createTagger(key);
        for (const [i, v] of edits) {
          key[i] = v;
        }
        for (const d of DOMAINS) {
          assert.equal(t.tag(d, b), formulaTag(original, d, b));
        }
      }),
      { numRuns: 200 },
    );
  });
});
