// The step 7h-4 decoder (docs/CHAIN_DESIGN.md s.30.5; VERIFIED_FACTS s.9): a logsNotification's result,
// exactly `{context: {slot}, value: {signature, err, logs}}` (no apiVersion in this context), the slot that
// of the transaction (never the tip), the signature 64 bytes of base58, the err a TransactionError or null,
// and each log line UntrustedText (review AD, security 5, due in 7h-4 for LogsNote.logs). Synthetic fixtures
// in the recorded shape (the fixture scan), parsed from text as the stream client does. Written before the
// decoder.
// Review AE (CHAIN_DESIGN.md s.36): a note's lines are bounded (MAX_NOTE_LOG_LINES, MAX_NOTE_LOG_CHARS), and
// an untrusted line shows its text to nothing but untrustedText: not JSON, not util.inspect even with
// showHidden, not its own keys or symbols.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { parseLossless } from '../../../src/core/json.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { decodeLogsResult, MAX_NOTE_LOG_CHARS, MAX_NOTE_LOG_LINES, untrustedText, type Decoded, type LogsValue, type UntrustedText } from '../../../src/chain/decode.ts';

const SLOT = 385_000_123n;
const I63_MAX = (1n << 63n) - 1n;
/** A synthetic transaction signature (never a real one). */
const SIG = base58Of(Uint8Array.from({ length: 64 }, (_v, i) => (i * 11 + 5) & 255));
const LINES = ['Program log: Instruction: Buy', 'Program log: a line with "quotes" and \\ a backslash', ''];

const resultText = (o: { slot?: string; signature?: string; err?: string; logs?: string; context?: string; value?: string } = {}): string => {
  const context = o.context ?? `{"slot":${o.slot ?? SLOT}}`;
  const value = o.value ?? `{"signature":${o.signature ?? JSON.stringify(SIG)},"err":${o.err ?? 'null'},"logs":${o.logs ?? JSON.stringify(LINES)}}`;
  return `{"context":${context},"value":${value}}`;
};
const decode = (text: string): Decoded<LogsValue> => decodeLogsResult(parseLossless(text));
const valueOf = (d: Decoded<LogsValue>): LogsValue => {
  assert.ok(d.ok, `expected a value, got ${d.ok ? '' : d.code}`);
  return d.value;
};
const refused = (text: string, what: string): void => {
  const d = decode(text);
  assert.deepEqual(d, { ok: false, code: 'shape' }, what);
  assert.ok(Object.isFrozen(d));
};

describe('decodeLogsResult: the recorded shape (s.30.5)', () => {
  it('decodes the slot, the signature, a null err and every log line as untrusted text; no context is returned', () => {
    const d = decode(resultText());
    assert.ok(d.ok);
    assert.equal(d.context, null, 'the context holds only the slot, which is the value\'s');
    const v = d.value;
    assert.equal(v.slot, SLOT);
    assert.equal(v.signature, SIG);
    assert.equal(v.err, null);
    assert.deepEqual(v.logs.map(untrustedText), LINES);
    for (const line of v.logs) {
      assert.equal(typeof line, 'object', 'a log line is no string');
      assert.equal(JSON.stringify(line), '{}', 'and prints as nothing');
      assert.ok(Object.isFrozen(line));
    }
    assert.ok(Object.isFrozen(v) && Object.isFrozen(v.logs));
    assert.equal(JSON.stringify({ ...v, slot: String(v.slot) }).includes('Instruction'), false, 'no line text in a printed note');
  });

  it('an empty log list is an answer; the slot may be 0 or 2^63 - 1', () => {
    assert.deepEqual(valueOf(decode(resultText({ logs: '[]' }))).logs, []);
    assert.equal(valueOf(decode(resultText({ slot: '0' }))).slot, 0n);
    assert.equal(valueOf(decode(resultText({ slot: String(I63_MAX) }))).slot, I63_MAX);
  });

  it('err is a TransactionError in each of its forms, read as getTransaction reads it', () => {
    assert.deepEqual(valueOf(decode(resultText({ err: '"InsufficientFundsForFee"' }))).err, { kind: 'unit', name: 'InsufficientFundsForFee' });
    assert.deepEqual(valueOf(decode(resultText({ err: '{"InstructionError":[2,{"Custom":6001}]}' }))).err, { kind: 'instruction', index: 2, custom: 6001, name: null });
    assert.deepEqual(valueOf(decode(resultText({ err: '{"InstructionError":[0,"InvalidAccountData"]}' }))).err, { kind: 'instruction', index: 0, custom: null, name: 'InvalidAccountData' });
    assert.deepEqual(valueOf(decode(resultText({ err: '{"InstructionError":[1,{"BorshIoError":""}]}' }))).err, { kind: 'instruction', index: 1, custom: null, name: 'BorshIoError' });
    assert.deepEqual(valueOf(decode(resultText({ err: '{"InsufficientFundsForRent":{"account_index":3}}' }))).err, { kind: 'other', name: 'InsufficientFundsForRent' });
    assert.deepEqual(valueOf(decode(resultText({ err: '"SomethingNew"' }))).err, { kind: 'other', name: 'unknown' }, 'a name off the list is unknown, never the text');
  });
});

describe('decodeLogsResult: anything else is refused as shape (P)', () => {
  it('the outer object and the context are exact: no apiVersion, nothing missing, nothing extra', () => {
    refused('null', 'null');
    refused('[]', 'a list');
    refused('"x"', 'a string');
    refused(`{"context":{"slot":${SLOT}}}`, 'no value');
    refused(`{"value":{}}`, 'no context');
    refused(`${resultText().slice(0, -1)},"extra":1}`, 'an extra key at the top');
    refused(resultText({ context: `{"slot":${SLOT},"apiVersion":"4.4.2"}` }), 'an apiVersion this context does not have');
    refused(resultText({ context: '{}' }), 'a context without its slot');
    refused(resultText({ context: 'null' }), 'a null context');
    refused(resultText({ context: `[${SLOT}]` }), 'a context that is a list');
  });

  it('the slot is a u63 integer: a float, an exponent, a string, a negative or 2^63 is refused', () => {
    for (const bad of [`${SLOT}.0`, `${SLOT}e0`, '1e3', `"${SLOT}"`, '-1', String(I63_MAX + 1n), 'null', 'true']) {
      refused(resultText({ slot: bad }), `slot ${bad}`);
    }
  });

  it('the value is exact: signature, err and logs, each required, nothing extra', () => {
    refused(resultText({ value: `{"signature":${JSON.stringify(SIG)},"err":null}` }), 'no logs');
    refused(resultText({ value: `{"signature":${JSON.stringify(SIG)},"logs":[]}` }), 'no err');
    refused(resultText({ value: '{"err":null,"logs":[]}' }), 'no signature');
    refused(resultText({ value: `{"signature":${JSON.stringify(SIG)},"err":null,"logs":[],"extra":1}` }), 'an extra key');
    refused(resultText({ value: 'null' }), 'a null value');
    refused(resultText({ value: '[]' }), 'a list value');
  });

  it('the signature is the base58 of exactly 64 bytes', () => {
    refused(resultText({ signature: JSON.stringify(base58Of(new Uint8Array(32).fill(3))) }), '32 bytes');
    refused(resultText({ signature: JSON.stringify(base58Of(new Uint8Array(65).fill(3))) }), '65 bytes');
    refused(resultText({ signature: JSON.stringify(`${SIG.slice(0, -1)}0`) }), 'a character outside base58');
    refused(resultText({ signature: JSON.stringify(`1${SIG}`) }), 'a leading 1 (non-canonical)');
    refused(resultText({ signature: '7' }), 'a number');
    refused(resultText({ signature: 'null' }), 'null');
  });

  it('err is null or a TransactionError: any other value is refused', () => {
    for (const bad of ['7', '""', '"lower"', 'true', '{}', '[]', '{"A":1,"B":2}', '{"InstructionError":[256,"InvalidArgument"]}', '{"InstructionError":[0,{"Custom":-1}]}', '{"InstructionError":[0]}']) {
      refused(resultText({ err: bad }), `err ${bad}`);
    }
  });

  it('logs is a list of strings: null, a string, an object, or any item not a string is refused', () => {
    for (const bad of ['null', '"one line"', '{}', '[null]', '["a",7]', '[["a"]]', '[{"a":"b"}]', '[true]']) {
      refused(resultText({ logs: bad }), `logs ${bad}`);
    }
  });
});

describe('decodeLogsResult: a note is bounded, so a queue of them is (review AE, security 1)', () => {
  it('at most 1,024 lines: 1,024 empty lines pass, 1,025 are refused', () => {
    assert.equal(MAX_NOTE_LOG_LINES, 1_024);
    assert.equal(valueOf(decode(resultText({ logs: JSON.stringify(new Array<string>(1_024).fill('')) }))).logs.length, 1_024);
    refused(resultText({ logs: JSON.stringify(new Array<string>(1_025).fill('')) }), '1,025 lines');
  });

  it('at most 32,768 characters of line text in all: exactly that passes, one more is refused, in one line or across lines', () => {
    assert.equal(MAX_NOTE_LOG_CHARS, 32_768);
    assert.equal(valueOf(decode(resultText({ logs: JSON.stringify(['a'.repeat(32_768)]) }))).logs.length, 1);
    refused(resultText({ logs: JSON.stringify(['a'.repeat(32_769)]) }), 'one line one character over');
    const half = 'b'.repeat(16_384);
    assert.equal(valueOf(decode(resultText({ logs: JSON.stringify([half, half]) }))).logs.length, 2);
    refused(resultText({ logs: JSON.stringify([half, half, 'c']) }), 'across lines, one character over');
  });

  it('a hostile note of 21,000 empty lines is refused fast, before any line is wrapped', () => {
    const text = resultText({ logs: JSON.stringify(new Array<string>(21_000).fill('')) });
    const v = parseLossless(text);
    const started = performance.now();
    for (let i = 0; i < 20; i += 1) {
      assert.deepEqual(decodeLogsResult(v), { ok: false, code: 'shape' });
    }
    assert.ok(performance.now() - started < 50, 'twenty refusals in under 50 ms');
  });
});

describe('an untrusted line shows its text to untrustedText only (review AE, risk 3 and security 2)', () => {
  it('not JSON, not util.inspect even with showHidden, no own keys or symbols', () => {
    const line = valueOf(decode(resultText({ logs: JSON.stringify(['Program log: secret-looking text']) }))).logs[0] as UntrustedText;
    assert.equal(JSON.stringify(line), '{}');
    for (const shown of [inspect(line), inspect(line, { showHidden: true, depth: 9 }), inspect({ logs: [line] }, { showHidden: true, depth: 9 }), String(line)]) {
      assert.ok(!shown.includes('secret-looking'), shown);
    }
    assert.deepEqual(Reflect.ownKeys(line), []);
    assert.ok(Object.isFrozen(line));
    assert.equal(untrustedText(line), 'Program log: secret-looking text');
  });

  it('untrustedText reads only a line a decoder made: anything else is a TypeError', () => {
    for (const fake of [Object.freeze({}), {}, 'Program log: x', null, 7]) {
      assert.throws(() => untrustedText(fake as unknown as UntrustedText), TypeError, String(fake));
    }
  });
});
