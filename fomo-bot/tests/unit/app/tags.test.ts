// app/tags.ts (step 3g-2, PHASE3_DESIGN s.20.1 and s.20.12): the one Tagger. tag(d, b) is base64url of the first 16
// bytes of HMAC-SHA256(key, utf8(d) || 0x00 || b), 22 characters, no padding; d is 'user', 'sig' or 'creator' and b a
// Uint8Array of 1 to 64 bytes, anything else a TypeError; the key is 32 bytes, not all zero, and copied, anything else a
// TypeError at construction; the key is never reachable from the tagger. bootTagger is createTagger(newBootKey()).
// Written before app/tags.ts existed (D14), from s.20 only. The expected tags are computed here from the formula with
// node's createHmac. Keys, users and signatures are synthetic (tests/unit/fomo/flow-fixtures.ts synth, D13).
//
// Planted bugs (s.20.19, "P:") each test must catch: the domain not mixed in; the 0x00 separator missing; the key not
// copied (a caller's later change moves the tags); 15 or the full 32 bytes taken; a key of 31 or 33 bytes or all zeros
// accepted; a bad domain or 0 or 65 bytes accepted; the key kept on the object.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { bootTagger, createTagger } from '../../../src/app/tags.ts';
import * as tagsFile from '../../../src/app/tags.ts';
import { base58Of, base64Of, base64UrlOf, hexOf } from '../../../src/core/encode.ts';
import { isIdText } from '../../../src/core/ids.ts';
import { addressLike } from '../../../src/core/redact.ts';
import type { Tag, TagDomain, Tagger } from '../../../src/core/tags.ts';
import { concat, synth, synthOnCurve } from '../fomo/flow-fixtures.ts';

const DOMAINS = ['user', 'sig', 'creator'] as const satisfies readonly TagDomain[];
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** s.20.1's formula, here with node's HMAC: base64url of the first 16 bytes of HMAC-SHA256(key, utf8(d) || 0x00 || b). */
function formulaTag(key: Uint8Array, domain: string, bytes: Uint8Array): string {
  const mac = createHmac('sha256', key).update(concat(utf8(domain), Uint8Array.of(0), bytes)).digest();
  return Buffer.from(mac.subarray(0, 16)).toString('base64url');
}
/** The planted bug's construction: no 0x00 between the domain and the bytes. */
const noSeparatorTag = (key: Uint8Array, domain: string, bytes: Uint8Array): string =>
  Buffer.from(createHmac('sha256', key).update(concat(utf8(domain), bytes)).digest().subarray(0, 16)).toString('base64url');

const KEY_A = synth('tag-key', 1);
const KEY_B = synth('tag-key', 2);
const KEY_FF = new Uint8Array(32).fill(0xff);
const KEY_LAST_ONE = Uint8Array.from({ length: 32 }, (_v, i) => (i === 31 ? 1 : 0)); // one non-zero byte is a key
const KEY_FIRST_ONE = Uint8Array.from({ length: 32 }, (_v, i) => (i === 0 ? 1 : 0));
const USER = synthOnCurve('tag-user', 1);
const CREATOR = synthOnCurve('tag-creator', 1);
const SIG = concat(synth('tag-sig', 1), synth('tag-sig', 2)); // 64 bytes, a signature's size
const BYTES: readonly Uint8Array[] = [Uint8Array.of(0), Uint8Array.of(0xff), USER, CREATOR, SIG, new Uint8Array(64), synth('tag-odd', 1).subarray(0, 17)];

/** Every encoding of a byte string a leak could take (s.5.9's list, the ones a text can hold). */
function forms(b: Uint8Array): string[] {
  const hex = hexOf(b);
  return [hex, hex.toUpperCase(), base64Of(b), base64UrlOf(b), base58Of(b), [...b].join(','), [...b].join(', ')];
}

/** Everything reachable from a value through own properties (data only, getters never called) and prototypes, below the intrinsics. */
function reachable(root: unknown): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<unknown>();
  const stop = new Set<unknown>([Object.prototype, Function.prototype, null]);
  const walk = (v: unknown, depth: number): void => {
    out.push(v);
    if ((typeof v !== 'object' && typeof v !== 'function') || v === null || seen.has(v) || stop.has(v) || depth > 6) {
      return;
    }
    seen.add(v);
    for (const k of Reflect.ownKeys(v)) {
      out.push(k);
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (d !== undefined && 'value' in d) {
        walk(d.value, depth + 1);
      }
    }
    walk(Object.getPrototypeOf(v), depth + 1);
  };
  walk(root, 0);
  return out;
}

function assertTypeError(fn: () => unknown, what: string, secrets: readonly Uint8Array[] = []): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof TypeError, `${what}: a TypeError, got ${String(caught)}`);
  // a refusal names the rule, never the value (core/solana.ts's makers do the same): no key or byte in any encoding
  for (const s of secrets) {
    if (s.length >= 4) {
      for (const f of forms(s)) {
        assert.ok(!caught.message.includes(f), `${what}: the message holds the value (${f.slice(0, 12)}...)`);
      }
    }
  }
}

describe('app/tags.ts: the module (s.20.1)', () => {
  it('exports createTagger and bootTagger and nothing else (nothing exports the key)', () => {
    assert.deepEqual(Object.keys(tagsFile).sort(), ['bootTagger', 'createTagger']);
  });
});

describe('createTagger: the formula (s.20.1, s.20.12)', () => {
  it('known-answer vectors: five keys, the three domains, 1 to 64 bytes, each equal to the formula computed with node\'s HMAC', () => {
    for (const key of [KEY_A, KEY_B, KEY_FF, KEY_LAST_ONE, KEY_FIRST_ONE]) {
      const t = createTagger(key);
      for (const domain of DOMAINS) {
        for (const bytes of BYTES) {
          assert.equal(t.tag(domain, bytes), formulaTag(key, domain, bytes), `${domain}, ${bytes.length} bytes`);
        }
      }
    }
  });

  it('a tag is 22 characters of base64url (no padding), passes isIdText, is not address-like, and is exactly the first 16 bytes of the HMAC (P: 15 or the full 32 bytes taken)', () => {
    const t = createTagger(KEY_A);
    for (const domain of DOMAINS) {
      for (const bytes of BYTES) {
        const tag = t.tag(domain, bytes);
        assert.equal(typeof tag, 'string');
        assert.match(tag, /^[A-Za-z0-9_-]{22}$/);
        assert.ok(isIdText(tag));
        assert.ok(!addressLike(tag));
        const raw = Buffer.from(tag, 'base64url');
        assert.equal(raw.length, 16);
        const mac = createHmac('sha256', KEY_A).update(concat(utf8(domain), Uint8Array.of(0), bytes)).digest();
        assert.deepEqual([...raw], [...mac.subarray(0, 16)]);
        assert.notEqual(tag, Buffer.from(mac.subarray(0, 15)).toString('base64url'));
        assert.notEqual(tag, mac.toString('base64url'));
      }
    }
  });

  it('equal for the same key, domain and bytes: twice from one tagger, from two taggers of equal keys, and for equal bytes in different arrays', () => {
    const t1 = createTagger(KEY_A);
    const t2 = createTagger(Uint8Array.from(KEY_A));
    for (const domain of DOMAINS) {
      assert.equal(t1.tag(domain, USER), t1.tag(domain, USER));
      assert.equal(t1.tag(domain, USER), t2.tag(domain, USER));
      assert.equal(t1.tag(domain, SIG), t2.tag(domain, Uint8Array.from(SIG)));
    }
  });

  it('different across two keys, across the three domains, and when any one byte changes or one is added (P: the domain not mixed in)', () => {
    const a = createTagger(KEY_A);
    const b = createTagger(KEY_B);
    for (const bytes of BYTES) {
      for (const domain of DOMAINS) {
        assert.notEqual(a.tag(domain, bytes), b.tag(domain, bytes), 'two keys');
      }
      assert.equal(new Set(DOMAINS.map((d) => a.tag(d, bytes))).size, 3, 'the three domains');
    }
    for (const base of [USER, SIG]) {
      const tag = a.tag('user', base);
      for (let i = 0; i < base.length; i += 1) {
        const changed = Uint8Array.from(base);
        changed[i] = (changed[i] ?? 0) ^ 1;
        assert.notEqual(a.tag('user', changed), tag, `byte ${String(i)} changed`);
        assert.equal(a.tag('user', changed), formulaTag(KEY_A, 'user', changed));
      }
      assert.notEqual(a.tag('user', base.subarray(0, base.length - 1)), tag, 'one byte fewer');
    }
    assert.notEqual(a.tag('user', concat(USER, Uint8Array.of(0))), a.tag('user', USER), 'a trailing zero byte');
  });

  it('the domain boundary: utf8(domain), then exactly one 0x00, then the bytes (P: the 0x00 separator missing, so (d, 0x00 || b) answers as (d, b) should)', () => {
    const t = createTagger(KEY_A);
    for (const domain of DOMAINS) {
      for (const bytes of [USER, Uint8Array.of(0x78), SIG.subarray(0, 63)]) {
        const withZero = concat(Uint8Array.of(0), bytes);
        assert.equal(t.tag(domain, bytes), formulaTag(KEY_A, domain, bytes));
        assert.notEqual(t.tag(domain, bytes), noSeparatorTag(KEY_A, domain, bytes), 'not the construction without the separator');
        assert.equal(t.tag(domain, withZero), formulaTag(KEY_A, domain, withZero));
        assert.notEqual(t.tag(domain, withZero), formulaTag(KEY_A, domain, bytes), 'a leading 0x00 byte is a byte, not the separator');
        assert.notEqual(t.tag(domain, withZero), t.tag(domain, bytes));
      }
    }
    // the domain is the text itself: ('sig', 'user'...) is not ('user', ...), whichever way the bytes are cut
    assert.notEqual(t.tag('sig', concat(utf8('user'), Uint8Array.of(0), USER)), t.tag('user', USER));
    assert.notEqual(t.tag('creator', concat(utf8('sig'), Uint8Array.of(0), USER)), t.tag('sig', USER));
  });

  it("the key is copied: a later change to the caller's array, or to its buffer through another view, never moves the tags (P: the key not copied)", () => {
    const key = Uint8Array.from(KEY_A);
    const t = createTagger(key);
    const before = t.tag('user', USER);
    key.fill(7);
    assert.equal(t.tag('user', USER), before);
    key.fill(0); // the caller wipes its copy, as bootTagger's draw does
    assert.equal(t.tag('user', USER), before);
    assert.equal(before, formulaTag(KEY_A, 'user', USER));

    const buffer = new ArrayBuffer(48);
    const view = new Uint8Array(buffer, 8, 32);
    view.set(KEY_B);
    const v = createTagger(view);
    new Uint8Array(buffer).fill(9);
    assert.equal(v.tag('sig', SIG), formulaTag(KEY_B, 'sig', SIG), 'a change through another view of the same buffer');
  });

  it('a key that is a view into a larger buffer is its own 32 bytes, and so are the bytes (P: the whole buffer read)', () => {
    const big = concat(new Uint8Array(5).fill(3), KEY_A, new Uint8Array(11).fill(4));
    const keyView = big.subarray(5, 37);
    assert.equal(createTagger(keyView).tag('user', USER), formulaTag(KEY_A, 'user', USER));
    const bigBytes = concat(Uint8Array.of(1, 2, 3), USER, Uint8Array.of(4, 5));
    assert.equal(createTagger(KEY_A).tag('user', bigBytes.subarray(3, 35)), formulaTag(KEY_A, 'user', USER));
  });

  it('the key: 31 or 33 bytes, all zeros, empty, detached or anything but a Uint8Array is a TypeError, its message without the key (P: accepted); 32 bytes with one non-zero byte is a key', () => {
    const detached = Uint8Array.from(KEY_A);
    detached.buffer.transfer();
    const bad: readonly (readonly [string, unknown])[] = [
      ['31 bytes', KEY_A.subarray(0, 31)],
      ['33 bytes', concat(KEY_A, Uint8Array.of(1))],
      ['all zeros', new Uint8Array(32)],
      ['empty', new Uint8Array(0)],
      ['64 bytes', concat(KEY_A, KEY_B)],
      ['detached', detached],
      ['a plain array', [...KEY_A]],
      ['a string', 'k'.repeat(32)],
      ['an ArrayBuffer', Uint8Array.from(KEY_A).buffer],
      ['a Uint16Array of 32 bytes', new Uint16Array(16).fill(0x0101)],
      ['a DataView', new DataView(Uint8Array.from(KEY_A).buffer)],
      ['null', null],
      ['undefined', undefined],
    ];
    for (const [what, key] of bad) {
      assertTypeError(() => createTagger(key as Uint8Array), what, [KEY_A]);
    }
    for (const key of [KEY_LAST_ONE, KEY_FIRST_ONE, KEY_FF]) {
      assert.equal(createTagger(key).tag('user', USER), formulaTag(key, 'user', USER));
    }
  });

  it("a domain other than the three, or bytes not a Uint8Array of 1 to 64, is a TypeError without the bytes in its message (P: accepted); 1 and 64 bytes are tagged", () => {
    const t = createTagger(KEY_A);
    const domains: readonly unknown[] = [
      'wallet', 'User', 'USER', ' user', 'user ', 'user\u0000', 'sig\u0000', 'creators', 'us', '', 'toString', '__proto__',
      'constructor', 'hasOwnProperty', 'valueOf', new String('user'), undefined, null, 0, Symbol('user'), ['user'],
    ];
    for (const d of domains) {
      assertTypeError(() => t.tag(d as TagDomain, USER), `domain ${typeof d === 'symbol' ? 'symbol' : String(d)}`, [USER]);
    }
    const detached = Uint8Array.from(USER);
    detached.buffer.transfer();
    const bytes: readonly (readonly [string, unknown])[] = [
      ['0 bytes', new Uint8Array(0)],
      ['65 bytes', concat(SIG, Uint8Array.of(1))],
      ['128 bytes', concat(SIG, SIG)],
      ['detached', detached],
      ['a plain array', [...USER]],
      ['a string', 'u'.repeat(32)],
      ['an ArrayBuffer', Uint8Array.from(USER).buffer],
      ['a Uint16Array', new Uint16Array(16).fill(0x0101)],
      ['a DataView', new DataView(Uint8Array.from(USER).buffer)],
      ['null', null],
      ['undefined', undefined],
    ];
    for (const [what, b] of bytes) {
      assertTypeError(() => t.tag('user', b as Uint8Array), what, [USER, SIG]);
    }
    assert.equal(t.tag('user', Uint8Array.of(42)), formulaTag(KEY_A, 'user', Uint8Array.of(42)), '1 byte');
    assert.equal(t.tag('sig', SIG), formulaTag(KEY_A, 'sig', SIG), '64 bytes');
  });

  it('a refused call changes nothing: the next call answers as before', () => {
    const t = createTagger(KEY_A);
    const before = t.tag('user', USER);
    assertTypeError(() => t.tag('wallet' as TagDomain, USER), 'wallet');
    assertTypeError(() => t.tag('user', new Uint8Array(65)), '65 bytes');
    assert.equal(t.tag('user', USER), before);
  });

  it('the key is never reachable from the tagger: frozen, its own keys exactly [tag], a plain object\'s prototype, and nothing in reach holds the key in any form (P: the key kept on the object)', () => {
    const key = Uint8Array.from(KEY_A);
    const t = createTagger(key);
    t.tag('user', USER);
    assert.ok(Object.isFrozen(t));
    assert.deepEqual(Reflect.ownKeys(t), ['tag']);
    const proto: unknown = Object.getPrototypeOf(t);
    assert.ok(proto === Object.prototype || proto === null, 'no prototype member');
    assert.equal(typeof t.tag, 'function');
    assert.throws(() => {
      (t as { tag: unknown }).tag = (): string => 'x';
    }, TypeError);
    const keyForms = forms(KEY_A);
    for (const v of reachable(t)) {
      assert.ok(!(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v), 'no byte array in reach');
      if (typeof v === 'string') {
        assert.ok(keyForms.every((f) => !v.includes(f)), 'no key text in reach');
      }
    }
    const shown = [inspect(t, { showHidden: true, depth: Infinity, getters: true }), JSON.stringify(t) ?? '', String(t.tag)];
    for (const s of shown) {
      assert.ok(keyForms.every((f) => !s.includes(f)), `the key shows in ${s.slice(0, 40)}`);
    }
  });

  it('a Tag is text and the Tagger type fits (types; the type check is the test)', () => {
    const t: Tagger = createTagger(KEY_A);
    const tag: Tag = t.tag('creator', CREATOR);
    const text: string = tag;
    assert.equal(text.length, 22);
  });
});

// ---------------------------------------------------------------- bootTagger

const TAGS_URL = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/app/tags.ts')).href;
const SETUP_URL = pathToFileURL(path.resolve(import.meta.dirname, '../../setup/no-secrets.ts')).href;

interface ChildAnswer {
  readonly tag: string | null;
  readonly error: string | null;
  readonly code: string | null;
  readonly asked: readonly unknown[];
  readonly shown: string;
}

/**
 * bootTagger() in a fresh process, with randomBytes answering `draws` in order when given (its CommonJS export replaced,
 * then syncBuiltinESMExports), and the tag of USER in the 'user' domain. A fresh process per run, so the answer does not
 * depend on whether bootTagger keeps its first tagger (reading R16).
 */
function bootInChild(draws: readonly Uint8Array[] | null): ChildAnswer {
  const script = [
    "import crypto from 'node:crypto';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "import { inspect } from 'node:util';",
    `const draws = ${JSON.stringify(draws === null ? null : draws.map((d) => [...d]))};`,
    'const asked = [];',
    'if (draws !== null) {',
    '  crypto.randomBytes = (size) => { asked.push(size); return Buffer.from(draws[asked.length - 1] ?? []); };',
    '  syncBuiltinESMExports();',
    '}',
    `const { bootTagger } = await import(${JSON.stringify(TAGS_URL)});`,
    'const out = { tag: null, error: null, code: null, asked, shown: "" };',
    'try {',
    '  const t = bootTagger();',
    `  out.tag = t.tag('user', Uint8Array.from(${JSON.stringify([...USER])}));`,
    '  out.shown = inspect(t, { showHidden: true, depth: Infinity, getters: true }) + JSON.stringify(t);',
    '} catch (e) {',
    '  out.error = e instanceof Error ? e.name : typeof e;',
    "  out.code = typeof e === 'object' && e !== null && 'code' in e ? String(e.code) : null;",
    '}',
    'console.log(JSON.stringify(out));',
  ].join('\n');
  const r = spawnSync(
    process.execPath,
    ['--no-warnings', '--frozen-intrinsics', '--disallow-code-generation-from-strings', '--import', SETUP_URL, '--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(r.status, 0, `the child failed: ${r.stderr}`);
  const last = r.stdout.trim().split('\n').at(-1) ?? '';
  return JSON.parse(last) as ChildAnswer;
}

describe('bootTagger: createTagger(newBootKey()) (s.20.1, s.20.12)', () => {
  it('a frozen tagger of the same shape (own keys exactly [tag], a plain prototype); its tags are 22 characters, stable within it, and not those of a fixed key', () => {
    const t = bootTagger();
    assert.ok(Object.isFrozen(t));
    assert.deepEqual(Reflect.ownKeys(t), ['tag']);
    const proto: unknown = Object.getPrototypeOf(t);
    assert.ok(proto === Object.prototype || proto === null);
    for (const domain of DOMAINS) {
      const tag = t.tag(domain, USER);
      assert.match(tag, /^[A-Za-z0-9_-]{22}$/);
      assert.equal(t.tag(domain, USER), tag);
      for (const fixed of [KEY_A, KEY_FF, KEY_LAST_ONE, KEY_FIRST_ONE]) {
        assert.notEqual(tag, formulaTag(fixed, domain, USER));
      }
    }
    assertTypeError(() => t.tag('wallet' as TagDomain, USER), 'wallet');
    assertTypeError(() => t.tag('user', new Uint8Array(0)), '0 bytes');
  });

  it("its key is newBootKey()'s draw: with randomBytes scripted, the tag is the formula's under the drawn bytes, and the key shows nowhere", () => {
    const key = synth('tag-boot-key', 1);
    const r = bootInChild([key]);
    assert.equal(r.error, null);
    assert.deepEqual(r.asked, [32]);
    assert.equal(r.tag, formulaTag(key, 'user', USER));
    for (const f of forms(key)) {
      assert.ok(!r.shown.includes(f), 'the key shows in the inspected tagger');
    }
  });

  it('a zero draw is drawn once more; two unusable draws fail closed with rng-zero-key, so the boot stops (P: a zero key passes)', () => {
    const key = synth('tag-boot-key', 2);
    const again = bootInChild([new Uint8Array(32), key]);
    assert.equal(again.error, null);
    assert.deepEqual(again.asked, [32, 32]);
    assert.equal(again.tag, formulaTag(key, 'user', USER));
    const refused = bootInChild([new Uint8Array(32), new Uint8Array(32)]);
    assert.equal(refused.tag, null);
    assert.equal(refused.error, 'RngError');
    assert.equal(refused.code, 'rng-zero-key');
    assert.deepEqual(refused.asked, [32, 32]);
  });

  it('a new process, new tags: two processes tag the same bytes differently (tags differ across boot keys)', () => {
    const a = bootInChild(null);
    const b = bootInChild(null);
    assert.equal(a.error, null);
    assert.equal(b.error, null);
    assert.match(a.tag ?? '', /^[A-Za-z0-9_-]{22}$/);
    assert.match(b.tag ?? '', /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(a.tag, b.tag);
  });
});
