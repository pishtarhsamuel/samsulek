// Step 8b (docs/ENGINE_DESIGN.md s.6 and s.10 row 8b; C30; D13): before the secret filter guards a decision
// line or a Telegram message it gains an input cap (longer text is refused unread) and the BIP39 word check
// (a seed phrase in any case, with any separator), and core/ gains the address scan. Written before the code.
// Every canary below is fake: list words in list order, never a seed of anyone.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BIP39_ENGLISH } from '../../../src/core/bip39-english.ts';
import { MAX_SCAN_CHARS, SecretError, addressLike, assertNoSecrets, secretKinds } from '../../../src/core/redact.ts';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Base58 text of a given length that looks random enough (fake). */
const base58 = (n: number): string => Array.from({ length: n }, (_v, i) => B58[(i * 7 + 3) % 58]).join('');
const cap = (w: string): string => `${w.charAt(0).toUpperCase()}${w.slice(1)}`;
const words = (from: number, n: number): string[] => BIP39_ENGLISH.slice(from, from + n);
const seed = (kinds: readonly string[]): boolean => kinds.includes('seed-phrase');

describe('the BIP39 English list (official bitcoin/bips file, VERIFIED_FACTS)', () => {
  it('has the 2,048 words of the official file, in order: its sha256 pinned', () => {
    assert.equal(BIP39_ENGLISH.length, 2_048);
    const file = `${BIP39_ENGLISH.join('\n')}\n`;
    assert.equal(createHash('sha256').update(file, 'utf8').digest('hex'), '2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda');
    assert.deepEqual([BIP39_ENGLISH[0], BIP39_ENGLISH[2_047]], ['abandon', 'zoo']);
    assert.ok(Object.isFrozen(BIP39_ENGLISH));
    assert.equal(new Set(BIP39_ENGLISH).size, 2_048);
  });
});

describe('the input cap: text longer than 65,536 characters is refused unread', () => {
  it('65,536 characters are scanned, 65,537 are refused as too-long alone, whatever they hold', () => {
    assert.equal(MAX_SCAN_CHARS, 65_536);
    assert.deepEqual(secretKinds('a '.repeat(32_768)), []);
    assert.deepEqual(secretKinds(`${'a '.repeat(32_768)}a`), ['too-long']);
    // unread: what the text holds is not looked at, only its length
    assert.deepEqual(secretKinds(`secret https://x ${'a'.repeat(65_537)}`), ['too-long']);
    const phrase = `${words(0, 12).join(' ')} `;
    const atCap = `${phrase}${'.'.repeat(65_536 - phrase.length)}`;
    assert.equal(atCap.length, 65_536);
    assert.ok(seed(secretKinds(atCap)), 'a seed at the cap is still found');
    assert.throws(
      () => assertNoSecrets('b'.repeat(65_537), 'a decision line'),
      (e: unknown) => e instanceof SecretError && e.kinds.join() === 'too-long' && !e.message.includes('bbbb') && e.message.includes('a decision line'),
    );
  });

  it('counts characters (UTF-16 code units), so the work is bounded whatever the bytes', () => {
    assert.deepEqual(secretKinds('é'.repeat(65_536)), []);
    assert.deepEqual(secretKinds('\u{1F600}'.repeat(32_769)), ['too-long']); // two code units each
  });
});

describe('the BIP39 check: twelve list words in a row, in any case and with any separator', () => {
  const twelve = words(700, 12);
  const forms: readonly (readonly [string, string])[] = [
    ['capitals', twelve.join(' ').toUpperCase()],
    ['title case', twelve.map(cap).join(' ')],
    ['commas', twelve.join(',')],
    ['comma and space', twelve.join(', ')],
    ['numbered', twelve.map((w, i) => `${i + 1}. ${w}`).join(' ')],
    ['numbered, no spaces', twelve.map((w, i) => `${i + 1}.${w}`).join('')],
    ['digits between', twelve.join('7')],
    ['newlines', twelve.join('\n')],
    ['tabs and CRLF', twelve.join('\t\r\n')],
    ['dashes', twelve.join('-')],
    ['underscores', twelve.join('_')],
    ['colons, as a code', twelve.join(':')],
    ['camel case', twelve.map(cap).join('')],
    ['capitals and title case run together', twelve.map((w, i) => (i % 2 === 0 ? w.toUpperCase() : cap(w))).join('')],
    ['capitals with dots', twelve.map((w) => w.toUpperCase()).join('.')],
    ['a JSON array', JSON.stringify(twelve)],
    ['inside other text', `note: ${twelve.join(' ')} end`],
    ['24 words', words(1_000, 24).join(' ')],
    ['letter labels', twelve.map((w, i) => `${String.fromCharCode(97 + i)}) ${w}`).join(' ')],
    ['two-letter labels', twelve.map((w, i) => `No${i + 1} ${w}`).join(' ')],
    ['mixed case and separators', twelve.map((w, i) => (i % 2 === 0 ? w.toUpperCase() : cap(w))).join(' ; ')],
  ];
  for (const [name, text] of forms) {
    it(`finds ${name}`, () => {
      assert.ok(seed(secretKinds(text)), name);
      assert.throws(() => assertNoSecrets(text, 'a line'), (e: unknown) => e instanceof SecretError && e.kinds.includes('seed-phrase') && !e.message.includes(twelve[0] ?? '?'));
    });
  }

  it('names the kind once when both the old pattern and the word check find it', () => {
    assert.deepEqual(secretKinds(words(0, 12).join(' ')), ['seed-phrase']);
    assert.deepEqual(secretKinds(`${words(0, 12).join(' ')} https://x`), ['url', 'seed-phrase']);
  });

  it('eleven list words pass, and so do twelve broken by a word not in the list', () => {
    assert.ok(!seed(secretKinds(words(700, 11).join(','))));
    assert.ok(!seed(secretKinds(words(700, 11).map((w) => w.toUpperCase()).join(' '))));
    const broken = [...words(700, 6), 'zzz', ...words(706, 6)];
    assert.ok(!seed(secretKinds(broken.join(','))));
    assert.ok(!seed(secretKinds([...words(700, 6), 'Qwerty', ...words(706, 6)].join(' ').toUpperCase())));
    // a run of letters only counts whole: "abandonx" is not "abandon"
    assert.ok(!seed(secretKinds(words(0, 12).map((w, i) => (i === 5 ? `${w}x` : w)).join(','))));
  });

  it('the codes and texts the bot writes pass', () => {
    for (const text of [
      'entry:approved',
      'paper-ledger:paper',
      'alert decision-log (text withheld)',
      'Paper buy: 0.0500 SOL of Ab12..Cd34, 3 attempts, landed at slot 1005; fees 0.000065 SOL.',
      'risk:limit:max-position-bps,sizing:capped,plan:fee-config-stale,window:passed,exit:protective',
    ]) {
      assert.deepEqual(secretKinds(text), [], text);
    }
  });

  it('stays linear on long hostile text', () => {
    const t0 = performance.now();
    secretKinds('abandon '.repeat(8_000));
    secretKinds('Ab'.repeat(32_768));
    secretKinds(`${'a1'.repeat(32_000)}`);
    assert.ok(performance.now() - t0 < 2_000);
  });
});

describe('addressLike: a base58 run of at least 32 characters (D13)', () => {
  it('32 and 44 characters are address-like, 31 are not; longer runs are too (fail closed)', () => {
    assert.equal(addressLike(base58(31)), false);
    assert.equal(addressLike(base58(32)), true);
    assert.equal(addressLike(base58(44)), true);
    assert.equal(addressLike(base58(45)), true);
    assert.equal(addressLike(base58(63)), true);
  });

  it('finds a run inside other text; characters outside base58 end a run', () => {
    assert.equal(addressLike(`mint=${base58(44)};`), true);
    assert.equal(addressLike(`creator ${base58(32)}`), true);
    for (const stop of ['0', 'O', 'I', 'l', ' ', ':', '-', '_', '.', '/', '+', 'é']) {
      assert.equal(addressLike(`${base58(31)}${stop}${base58(31)}`), false, JSON.stringify(stop));
    }
    assert.equal(addressLike(''), false);
    assert.equal(addressLike('entry:approved'), false);
  });

  it('text over the cap is address-like, unread (fail closed)', () => {
    assert.equal(addressLike('a '.repeat(32_768)), false);
    assert.equal(addressLike(`${'a '.repeat(32_768)}a`), true);
  });

  it('reads text only', () => {
    for (const v of [null, undefined, 1, 1n, {}, [], new String('x')]) {
      assert.throws(() => addressLike(v as unknown as string), TypeError);
    }
  });

  it('stays linear on long hostile text', () => {
    const t0 = performance.now();
    addressLike(`${base58(31)}0`.repeat(2_000));
    addressLike('1'.repeat(65_536));
    assert.ok(performance.now() - t0 < 1_000);
  });
});
