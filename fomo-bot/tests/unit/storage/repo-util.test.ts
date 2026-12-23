// The checks every repository shares (STORAGE_DESIGN.md s.1.4): the rows a write changed, a required
// row, and a value from a fixed list on the way in and on the way out; and the two scans of a Phase 3 record before it is
// stored (docs/PHASE3_DESIGN.md s.22.3; C22, C61).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_AUDIT_ID, assertRecord, cellOneOf, expectChanges, oneOf, required } from '../../../src/storage/repo-util.ts';
import { storageError } from './helpers.ts';
import { PLANTS, foreign, mintOf, refusal, wordMint, type Refusal } from './record-fixtures.ts';

describe('repository checks', () => {
  it('expectChanges passes the exact count only, and names the write, never a value', () => {
    expectChanges(1, 1, 'the write');
    expectChanges(0, 0, 'the write');
    for (const [changes, want] of [[0, 1], [2, 1], [1, 0], [3, 2]] as const) {
      const e = storageError(() => expectChanges(changes, want, 'setting KILL'), 'row-count');
      assert.equal(e.detail, `setting KILL: ${changes} rows changed, ${want} expected`);
    }
  });

  it('required returns the row and throws row-missing for none (a default is never made up)', () => {
    const row = Object.freeze({ a: 1n });
    assert.equal(required(row, 'the flags row'), row);
    assert.equal(storageError(() => required(undefined, 'the flags row'), 'row-missing').detail, 'the flags row is missing');
  });

  it('oneOf takes a listed value only (bad-param); cellOneOf a stored one only (bad-cell)', () => {
    const LIST = ['cli', 'telegram'] as const;
    assert.equal(oneOf('cli', LIST, 'a source'), 'cli');
    for (const value of ['CLI', '', 'email', 1, null, undefined, ['cli']]) {
      storageError(() => oneOf(value, LIST, 'a source'), 'bad-param');
    }
    assert.equal(cellOneOf(Object.freeze({ s: 'telegram' }), 's', LIST), 'telegram');
    for (const cell of ['email', 5n, null]) {
      storageError(() => cellOneOf(Object.freeze({ s: cell }), 's', LIST), 'bad-cell');
    }
    storageError(() => cellOneOf(Object.freeze({}), 's', LIST), 'bad-cell');
    assert.equal(MAX_AUDIT_ID, Number.MAX_SAFE_INTEGER);
  });
});

describe('assertRecord: the two scans before a Phase 3 write (PHASE3_DESIGN s.22.3)', () => {
  const mint = mintOf(1);
  const refused = (record: object, of: string | null, want: Refusal, texts: readonly string[] = []): void => refusal(() => assertRecord(record, of, 'verdict-row'), want, texts);

  it('a plain record of numbers, amounts, known words and its own mint passes, with a mint and without one', () => {
    const inner = { word: 'gap-free', list: ['pass', 1, 2n, null, true] };
    assert.equal(assertRecord({ at: 5, mint, amount: 2n ** 64n - 1n, none: null, inner }, mint, 'verdict-row'), undefined);
    assertRecord({ hourUtcMs: 0, inner }, null, 'hour-row');
    assertRecord({}, null, 'hour-row');
  });

  it('first the mint: anything but the canonical text of 32 bytes is bad-param, whatever the record holds', () => {
    for (const bad of ['', 'x', mint.slice(0, 31), `${mint}11`, `${mint} `, PLANTS[1]?.[1], 'sk-ant-made-up', 5, undefined]) {
      refused({ mint: bad, reason: foreign(), venue: 'sk-ant-made-up' }, bad as string, 'param', [foreign(), 'sk-ant']);
    }
  });

  it('then the addresses: a foreign one in any text, at any depth, as a key or in a list, before any secret; the mint is allowed as a value', () => {
    const other = foreign();
    for (const record of [{ a: other }, { inner: { b: [1, { c: other }] } }, { [other]: 1 }, { [mint]: 1 }, { a: `x ${other} y` }, { a: 'my secret', b: other }, { a: `${mint} ` }]) {
      refused(record, mint, 'address', [other]);
    }
    refused({ mint }, null, 'address', [mint]); // an hour names no coin
    refused({ mint: other }, mint, 'address', [other]);
    refused({ when: new Date(0) }, mint, 'address'); // what the scan cannot see into
    assertRecord({ mint, also: mint }, mint, 'flow-row');
  });

  it('then the secrets: every text alone, inner ones too, but the value of the field "mint" of the record itself (P165)', () => {
    const secret = 'sk-ant-made-up';
    for (const record of [{ mint, a: secret }, { mint, inner: { a: [{ b: secret }] } }, { mint, inner: { mint: secret } }, { mint, list: ['a', 'my-apiKey', secret] }]) {
      refused(record, mint, 'secret', [secret]);
    }
    refused({ a: secret }, null, 'secret', [secret]);
    refused({ mint: secret }, null, 'secret', [secret]); // no own mint: that name frees nothing
    for (const word of ['secret', 'apikey', 'mnemonic', 'SECRET']) {
      const coin = wordMint(word);
      assertRecord({ at: 1, mint: coin, reason: 'internal' }, coin, 'verdict-row');
      refused({ mint: coin, reason: coin }, coin, 'secret', [coin]); // that word in any other field is searched
      refused({ mint: coin, inner: { mint: coin } }, coin, 'secret', [coin]);
    }
    assertRecord({ a: 'api', b: 'key', c: 'sec', d: 'ret', e: 'bearer', f: 'x' }, null, 'hour-row'); // each text alone, never joined
  });

  it('each error names the label it was given; a tag is no fault here (the lists refuse it)', () => {
    for (const what of ['verdict-row', 'flow-row', 'hour-row']) {
      assert.throws(() => assertRecord({ a: foreign() }, null, what), new RegExp(`^AddressError: ${what}`));
      assert.throws(() => assertRecord({ a: 'my secret' }, null, what), new RegExp(`^SecretError: ${what}`));
    }
    assertRecord({ a: PLANTS[5]?.[1] }, null, 'flow-row');
  });
});
