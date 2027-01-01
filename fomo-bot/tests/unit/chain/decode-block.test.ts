// decodeBlockResult of chain/decode.ts (PHASE3_DESIGN s.24.39): a blockNotification's result as one LogsResult for each
// trade. A note that is not in the recorded shape is refused whole; a trade that is not is null in its place, so the
// caller can count it as lost, and the others of the block are kept.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseLossless } from '../../../src/core/json.ts';
import { MAX_BLOCK_TRADES, MAX_LOG_LINES, decodeBlockResult, untrustedText, type Decoded, type LogsResult } from '../../../src/chain/decode.ts';
import { address } from '../../../src/core/solana.ts';
import { blockText, itemText, keyBytes, keyText, sigText, txOld, txV1, type BlockParts } from './block-fixtures.ts';

const SLOT = 390_000_000n;
const MARKER = address(keyText(3));
type Got = Decoded<readonly (LogsResult | null)[]>;
const read = (items: readonly string[], o: BlockParts = {}): Got => decodeBlockResult(parseLossless(blockText(SLOT, items, o)), MARKER);
const valueOf = (d: Got): readonly (LogsResult | null)[] => {
  assert.ok(d.ok, 'expected a value');
  return d.value;
};
/** What one trade gives. */
const one = (o: Parameters<typeof itemText>[0]): LogsResult | null => {
  const got = valueOf(read([itemText(o)]));
  assert.equal(got.length, 1);
  return got[0] ?? null;
};
const SHAPE = { ok: false, code: 'shape' };

describe('a block note', () => {
  it('one LogsResult for each trade, in the block\'s order: its slot, its own signature, err and its lines', () => {
    const d = read([itemText(), itemText({ bytes: txV1({ sigs: [8] }), err: '{"InstructionError":[2,{"Custom":6001}]}', logs: '["x"]' })]);
    const [a, b] = valueOf(d);
    assert.ok(a && b);
    assert.deepEqual([a.slot, a.signature, a.err, a.logs.map(untrustedText)], [SLOT, sigText(1), null, ['Program log: one', 'Program log: two']]);
    assert.deepEqual([b.slot, b.signature, b.logs.map(untrustedText)], [SLOT, sigText(8), ['x']]);
    assert.deepEqual(b.err, { kind: 'instruction', index: 2, custom: 6_001, name: null });
    assert.deepEqual(Object.keys(a).sort(), ['err', 'logs', 'signature', 'slot'], 'nobody else\'s key or balance leaves the decoder (D13)');
    assert.ok(Object.isFrozen(d) && Object.isFrozen(valueOf(d)) && Object.isFrozen(a) && Object.isFrozen(a.logs));
    assert.ok(d.ok && d.context === null, 'the slot of a trade is no reading of the tip');
  });

  it('the slot is the value\'s, and no trades are no fault', () => {
    assert.equal(valueOf(read([itemText()], { context: `{"slot":${SLOT + 9n}}` }))[0]?.slot, SLOT);
    assert.deepEqual(valueOf(read([])), []);
  });

  it('refused whole: another shape, an err, no block, no slot, more trades than the bound', () => {
    const item = itemText();
    for (const o of [
      { context: '{}' }, { context: 'null' }, { context: '{"slot":"1"}' }, { context: '{"slot":1,"apiVersion":"x"}' },
      { valueSlot: 'null' }, { valueSlot: '-1' }, { valueSlot: '1.0' }, { valueSlot: '9223372036854775808' },
      { err: '"BlockStoreError"' }, { err: '{}' }, { block: 'null' }, { block: '[]' }, { block: '{}' }, { block: '{"transactions":null}' }, { block: '{"transactions":{}}' },
    ]) {
      assert.deepEqual(read([item], o), SHAPE, JSON.stringify(o));
    }
    for (const text of ['null', '[]', '{}', '{"context":{"slot":1}}', `{"context":{"slot":1},"value":{"slot":1,"block":{"transactions":[]},"err":null,"more":1}}`, `{"context":{"slot":1},"value":{"slot":1,"block":{"transactions":[]},"err":null},"more":1}`]) {
      assert.deepEqual(decodeBlockResult(parseLossless(text), MARKER), SHAPE, text);
    }
    assert.equal(MAX_BLOCK_TRADES, 256);
    assert.equal(valueOf(read(new Array<string>(MAX_BLOCK_TRADES).fill('1'))).length, MAX_BLOCK_TRADES);
    assert.deepEqual(read(new Array<string>(MAX_BLOCK_TRADES + 1).fill('1')), SHAPE);
  });

  it('a marker that is no address is a bug of ours', () => {
    assert.throws(() => decodeBlockResult(parseLossless(blockText(SLOT, [])), 'x' as never), TypeError);
  });
});

describe('one trade of a block note', () => {
  it('a bad one of three is null in its place and the others are kept (P: the whole block refused)', () => {
    const got = valueOf(read([itemText({ bytes: txV1({ sigs: [1] }) }), itemText({ err: '7' }), itemText({ bytes: txV1({ sigs: [3] }) })]));
    assert.deepEqual(got.map((t) => t?.signature ?? null), [sigText(1), null, sigText(3)]);
  });

  it('exactly its three keys; the transaction as strict base64; its version told and in the bytes', () => {
    const good = itemText();
    for (const bad of ['null', '[]', '{}', '1', good.replace('"version":1', '"versions":1'), `${good.slice(0, -1)},"more":1}`]) {
      assert.deepEqual(valueOf(read([bad])), [null], bad.slice(0, 40));
    }
    for (const transaction of ['null', '"AA=="', '[]', '["AA=="]', '["AA==","base58"]', '["AA==","base64","x"]', '[1,"base64"]', '["","base64"]', '["AB==","base64"]', '["A A=","base64"]']) {
      assert.equal(one({ transaction }), null, transaction);
    }
    for (const version of ['null', '0', '2', '"legacy"', '"1"', '1.0', 'true']) {
      assert.equal(one({ version }), null, version);
    }
  });

  it('legacy and version 0 are read as well, up to 1,232 bytes; version 1 up to 4,096', () => {
    assert.equal(one({ bytes: txOld('legacy', { sigs: [4] }), version: '"legacy"' })?.signature, sigText(4));
    assert.equal(one({ bytes: txOld(0, { sigs: [5] }), version: '0' })?.signature, sigText(5));
    const long = (n: number): Uint8Array => {
      const b = new Uint8Array(n);
      b.set(txOld(0));
      return b;
    };
    assert.ok(one({ bytes: long(1_232), version: '0' }));
    assert.equal(one({ bytes: long(1_233), version: '0' }), null);
    const base = txV1({ ix: [[0, 0]] }).length;
    assert.ok(one({ bytes: txV1({ ix: [[0, 4_096 - base]] }) }));
    assert.equal(one({ bytes: txV1({ ix: [[0, 4_097 - base]] }) }), null);
  });

  it('the marker must be a key of the transaction, its own or one it loaded; in the log text alone it is not (P: a search in the logs)', () => {
    const others = [keyBytes(1), keyBytes(2)];
    assert.equal(one({ bytes: txV1({ keys: others }), logs: `["Program log: ${MARKER}"]` }), null);
    assert.ok(one({ bytes: txV1({ keys: others }), loaded: `{"readonly":["${keyText(4)}","${MARKER}"],"writable":[]}` }));
    assert.ok(one({ bytes: txV1({ keys: others }), loaded: `{"readonly":[],"writable":["${MARKER}"]}` }));
    assert.equal(one({ bytes: txV1({ keys: others }), loaded: `{"readonly":["${keyText(4)}"],"writable":[]}` }), null);
    assert.equal(one({ loaded: '{"readonly":[]}' }), null, 'the field is read whatever the keys say');
  });

  it('meta: err null or an error that is known by shape, the logs a list of at most 2,048 texts; anything else is null (P: a default)', () => {
    for (const meta of ['null', '[]', '{}', '{"err":null,"logMessages":[]}', `{"logMessages":[],"loadedAddresses":{"readonly":[],"writable":[]}}`]) {
      assert.equal(one({ meta }), null, meta);
    }
    assert.ok(one({ meta: '{"err":null,"logMessages":[],"loadedAddresses":{"readonly":[],"writable":[]}}' }), 'the other fields are not read');
    for (const err of ['7', '[]', '{}', '{"a":1,"b":2}']) {
      assert.equal(one({ err }), null, err);
    }
    for (const logs of ['null', '{}', '"x"', '["a",1]', '[null]']) {
      assert.equal(one({ logs }), null, logs);
    }
    assert.equal(one({ logs: JSON.stringify(new Array<string>(MAX_LOG_LINES).fill('')) })?.logs.length, MAX_LOG_LINES);
    assert.equal(one({ logs: JSON.stringify(new Array<string>(MAX_LOG_LINES + 1).fill('')) }), null);
  });
});
