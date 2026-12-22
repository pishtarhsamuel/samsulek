// The log parser (PHASE3_DESIGN s.3, s.5.2, step 3b; C26, C28): one strict reader of a transaction's log lines for
// stream notes and simulations alike. It returns frames (program, depth, top-level index, the decoded `Program data:`
// payloads), the FIRST `failed` line's program, whether it failed inside a Token-2022 frame, and its Custom code; it
// marks truncated logs, a broken stack, and counts unknown lines. Program ids are compared against venues/programs.ts;
// any other program is 'other' and its id is not kept. No text leaves it. Lines are read only through untrustedText,
// so two lines that are deep-equal objects (every line is) are still told apart. Synthetic ids built from bytes; the
// known program ids come from venues/programs.ts (the fixture scan). Written before src/ingest/logs.ts.
// logChars (P147, "Added while building"): the lines' characters together. Planted bugs: bytes for characters, a line end
// counted for each line, what comes after `Log truncated` left out, a line of another maker read as nothing or as NaN.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Of, base64Of } from '../../../src/core/encode.ts';
import { parseLossless } from '../../../src/core/json.ts';
import { decodeLogsResult, MAX_LOG_LINES, type UntrustedText } from '../../../src/chain/decode.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { logChars, parseLogs, type ParsedLogs } from '../../../src/ingest/logs.ts';

const SIG = base58Of(new Uint8Array(64).fill(9));
/** Lines as chain/decode.ts makes them from a logsNotification (the only way to get one). */
function linesOf(texts: readonly string[]): readonly UntrustedText[] {
  const d = decodeLogsResult(parseLossless(`{"context":{"slot":5},"value":{"signature":"${SIG}","err":null,"logs":${JSON.stringify(texts)}}}`));
  assert.ok(d.ok, 'the test lines decode');
  return d.value.logs;
}
const parse = (texts: readonly string[]): ParsedLogs => parseLogs(linesOf(texts));

const other = (n: number): string => base58Of(Uint8Array.from({ length: 32 }, (_v, i) => (i * 5 + n) & 255));
const X = other(1);
const Y = other(2);
const PUMP = PROGRAMS.pump;
const SWAP = PROGRAMS.pumpswap;
const T22 = PROGRAMS['token-2022'];
const TOKEN = PROGRAMS['spl-token'];

const invoke = (id: string, n: number): string => `Program ${id} invoke [${n}]`;
const ok = (id: string): string => `Program ${id} success`;
const failed = (id: string, err: string): string => `Program ${id} failed: ${err}`;
const consumed = (id: string, n = 1_234, of = 200_000): string => `Program ${id} consumed ${n} of ${of} compute units`;
const log = (text: string): string => `Program log: ${text}`;
const data = (...parts: readonly Uint8Array[]): string => `Program data: ${parts.map((p) => base64Of(p)).join(' ')}`;
const bytes = (...b: readonly number[]): Uint8Array => Uint8Array.from(b);

/** A frame without its byte arrays, for deepEqual. */
const shape = (p: ParsedLogs): readonly unknown[] =>
  p.frames.map((f) => ({ program: f.program, depth: f.depth, topIndex: f.topIndex, data: f.data.map((d) => [...d]), oddData: f.oddData }));

describe('parseLogs: the grammar', () => {
  it('nested invokes: frames in invoke order with program, depth, top-level index and their own data payloads (P)', () => {
    const p = parse([
      invoke(X, 1),
      log('Instruction: route'),
      invoke(PUMP, 2),
      log('Instruction: Buy'),
      invoke(TOKEN, 3),
      log('Instruction: Transfer'),
      consumed(TOKEN),
      ok(TOKEN),
      data(bytes(0xbd, 0xdb, 1, 2)),
      consumed(PUMP),
      ok(PUMP),
      consumed(X),
      ok(X),
      invoke(SWAP, 1),
      data(bytes(0x67, 0xf4)),
      data(bytes(9)),
      ok(SWAP),
    ]);
    assert.deepEqual(shape(p), [
      { program: 'other', depth: 1, topIndex: 0, data: [], oddData: 0 },
      { program: 'pump', depth: 2, topIndex: 0, data: [[0xbd, 0xdb, 1, 2]], oddData: 0 },
      { program: 'spl-token', depth: 3, topIndex: 0, data: [], oddData: 0 },
      { program: 'pumpswap', depth: 1, topIndex: 1, data: [[0x67, 0xf4], [9]], oddData: 0 },
    ]);
    assert.deepEqual([p.firstFailure, p.truncated, p.broken, p.unknownLines], [null, false, false, 0]);
  });

  it('every known program by name, from venues/programs.ts; any other id is \'other\' and is not kept', () => {
    const names = Object.keys(PROGRAMS) as (keyof typeof PROGRAMS)[];
    const p = parse(names.flatMap((n) => [invoke(PROGRAMS[n], 1), ok(PROGRAMS[n])]));
    assert.deepEqual(p.frames.map((f) => f.program), names);
    assert.deepEqual(names.sort(), ['ata', 'jupiter-v6', 'pump', 'pump-fees', 'pumpswap', 'spl-token', 'system', 'token-2022']);
    const q = parse([invoke(X, 1), ok(X)]);
    assert.ok(!JSON.stringify(q).includes(X.slice(0, 12)));
  });

  it('an end off the stack top breaks the note: success or failure of a program not on top, or with nothing open (P)', () => {
    for (const lines of [
      [invoke(X, 1), invoke(Y, 2), ok(X)],
      [invoke(X, 1), invoke(Y, 2), failed(X, 'custom program error: 0x1')],
      [ok(X)],
      [invoke(X, 1), ok(X), ok(X)],
      [failed(X, 'custom program error: 0x1')],
      [invoke(X, 1), consumed(Y), ok(X)],
    ]) {
      assert.equal(parse(lines).broken, true, lines.join(' | '));
    }
  });

  it('an invoke must open exactly one level deeper than the stack: a skipped or repeated depth breaks the note (P)', () => {
    for (const lines of [
      [invoke(X, 2), ok(X)],
      [invoke(X, 1), invoke(Y, 3), ok(Y), ok(X)],
      [invoke(X, 1), invoke(Y, 1), ok(Y), ok(X)],
      [invoke(X, 0), ok(X)],
      [`Program ${X} invoke [01]`, ok(X)],
      [`Program ${X} invoke [1] `, ok(X)],
    ]) {
      assert.equal(parse(lines).broken, true, lines.join(' | '));
    }
  });

  it('at most 9 levels (VERIFIED_FACTS s.11, U27: SIMD-0268\'s bound, 5 without it): a tenth breaks the note (P)', () => {
    const ids = Array.from({ length: 10 }, (_v, i) => other(10 + i));
    const nest = (n: number): string[] => [...ids.slice(0, n).map((id, i) => invoke(id, i + 1)), ...ids.slice(0, n).reverse().map(ok)];
    assert.deepEqual([parse(nest(9)).broken, parse(nest(9)).frames.length], [false, 9]);
    assert.equal(parse(nest(10)).broken, true);
  });

  it('frames left open without truncation break the note; a log, data or a return outside any frame too (P)', () => {
    assert.equal(parse([invoke(X, 1), log('x')]).broken, true);
    assert.equal(parse([log('x')]).broken, true);
    assert.equal(parse([data(bytes(1))]).broken, true);
    assert.equal(parse([invoke(X, 1), ok(X), log('after')]).broken, true);
    assert.equal(parse([]).broken, false, 'no lines: nothing ran (a fee-payer failure, say)');
  });

  it('a broken note yields nothing: no frame, no payload and no failure, whatever came before the break (s.5.2; R1 risk 1) (P)', () => {
    const custom = 'custom program error: 0x11';
    const cases = [
      // a failure attributed, then a caller's end with another id
      [invoke(PUMP, 1), data(bytes(1)), invoke(X, 2), failed(X, custom), failed(Y, custom)],
      // frames left open without truncation, a payload and a failure inside
      [invoke(PUMP, 1), data(bytes(1)), invoke(X, 2), failed(X, custom)],
      // a skipped depth after a whole frame
      [invoke(PUMP, 1), data(bytes(1)), ok(PUMP), invoke(X, 2)],
    ];
    for (const lines of cases) {
      const p = parse([...lines, 'raw text']);
      assert.equal(p.broken, true, lines.join(' | '));
      assert.deepEqual([p.frames, p.firstFailure], [[], null], lines.join(' | '));
    }
    const counted = parse(['raw text', invoke(X, 2)]);
    assert.deepEqual([counted.broken, counted.unknownLines], [true, 1], 'unknown lines before the break are still counted');
  });

  it('`Log truncated`: legs before it count, the frames stay open without breaking, no failure can be attributed (P)', () => {
    const p = parse([invoke(PUMP, 1), data(bytes(1, 2)), invoke(X, 2), failed(X, 'custom program error: 0x10'), 'Log truncated']);
    assert.equal(p.truncated, true);
    assert.equal(p.broken, false);
    assert.equal(p.firstFailure, null, 'truncated logs attribute nothing (s.11)');
    assert.deepEqual(shape(p)[0], { program: 'pump', depth: 1, topIndex: 0, data: [[1, 2]], oddData: 0 });
    assert.equal(parse(['Log truncated']).truncated, true);
  });

  it('nothing after `Log truncated` is read: the collector still adds shorter lines after it (U27), and none of them counts or breaks (P)', () => {
    const p = parse([invoke(PUMP, 1), data(bytes(1)), 'Log truncated', data(bytes(2)), ok(PUMP), ok(X), 'raw text', invoke(Y, 5), 'Log truncated']);
    assert.deepEqual([p.truncated, p.broken, p.unknownLines, p.firstFailure], [true, false, 0, null]);
    assert.deepEqual(shape(p), [{ program: 'pump', depth: 1, topIndex: 0, data: [[1]], oddData: 0 }]);
  });

  it('unknown lines are counted and change nothing else: a raw builtin message, a near miss of each form, an empty line (P)', () => {
    const p = parse([
      invoke(X, 1),
      'Transfer: insufficient lamports 0, need 1000',
      '',
      'program log: lower case',
      'Program log:no space',
      `Program ${X} invoked [1]`,
      `Program ${X}  success`,
      `Program ${X} success `,
      `Program ${X.slice(0, 20)} success`,
      'Program is not deployed',
      `Program ${X} consumed 12 of 34 compute unit`,
      `Program ${X} consumed 012 of 34 compute units`,
      `Program ${X} consumed 12 of 034 compute units`,
      'Log truncated ',
      ok(X),
    ]);
    assert.equal(p.unknownLines, 13);
    assert.equal(p.broken, false);
    assert.equal(p.truncated, false);
    assert.deepEqual(shape(p), [{ program: 'other', depth: 1, topIndex: 0, data: [], oddData: 0 }]);
  });

  it('consumed and log lines belong to the top frame; `Program consumption:` is a known form inside a frame', () => {
    const p = parse([invoke(X, 1), 'Program consumption: 199000 units remaining', consumed(X, 1_000, 200_000), ok(X)]);
    assert.deepEqual([p.broken, p.unknownLines], [false, 0]);
    assert.equal(parse(['Program consumption: 1 units remaining']).broken, true, 'outside a frame');
    assert.equal(parse([invoke(X, 1), 'Program consumption: x units remaining', ok(X)]).broken, true, 'a bad number in a known form');
  });
});

describe('parseLogs: `Program data:` and `Program return:` (U27, VERIFIED_FACTS s.11)', () => {
  it('data: a line of exactly one non-empty part is one payload; zero parts, an empty part or several parts are odd data, counted in the frame (P)', () => {
    const p = parse([invoke(PUMP, 1), data(bytes(7, 8)), data(bytes(1), bytes(2, 3)), data(), data(bytes()), data(bytes(1), bytes(), bytes(2)), ok(PUMP)]);
    assert.deepEqual(shape(p), [{ program: 'pump', depth: 1, topIndex: 0, data: [[7, 8]], oddData: 4 }]);
    assert.deepEqual([p.broken, p.unknownLines], [false, 0], 'odd data is still well formed');
  });

  it('a line of many parts is odd data, each part still checked, none kept: 256 KiB of spaces, or of empty and short parts (R1 security 7) (P)', () => {
    const spaces = `Program data: ${' '.repeat(256 * 1_024)}`;
    const shortParts = `Program data: ${Array.from({ length: 50_000 }, (_v, i) => (i % 3 === 0 ? '' : 'AQ==')).join(' ')}`;
    for (const line of [spaces, shortParts]) {
      const p = parse([invoke(PUMP, 1), line, data(bytes(5)), ok(PUMP)]);
      assert.deepEqual([p.broken, p.unknownLines], [false, 0]);
      assert.deepEqual(shape(p), [{ program: 'pump', depth: 1, topIndex: 0, data: [[5]], oddData: 1 }]);
    }
    // one bad part among the many, first, in the middle or last, breaks the note
    for (const bad of [`AR== ${' '.repeat(1_000)}`, `${' '.repeat(500)}_-8=${' '.repeat(500)}`, `${'AQ== '.repeat(1_000)}AQ`]) {
      assert.equal(parse([invoke(X, 1), `Program data: ${bad}`, ok(X)]).broken, true);
    }
  });

  it('every part is checked: one that is not canonical padded base64 breaks the note, in any position (P)', () => {
    for (const bad of ['Program data: AQ', 'Program data: AQ==x', 'Program data: _-8=', 'Program data: AR==', `Program data: AQ== AQ`, 'Program data: AQ==\tAg==']) {
      assert.equal(parse([invoke(X, 1), bad, ok(X)]).broken, true, bad);
    }
  });

  it('a return: the closing (top) frame\'s id, one space, 1 to 1,368 characters of canonical base64 (1,024 bytes); it adds no payload (P)', () => {
    const ret = (id: string, b: Uint8Array): string => `Program return: ${id} ${base64Of(b)}`;
    const p = parse([invoke(X, 1), invoke(Y, 2), consumed(Y), ret(Y, bytes(1, 0, 0, 0)), ok(Y), ret(X, new Uint8Array(1_024)), ok(X)]);
    assert.deepEqual([p.broken, p.unknownLines], [false, 0]);
    assert.deepEqual(shape(p), [
      { program: 'other', depth: 1, topIndex: 0, data: [], oddData: 0 },
      { program: 'other', depth: 2, topIndex: 0, data: [], oddData: 0 },
    ]);
    for (const bad of [
      ret(Y, bytes(1)), // not the top frame's id
      `Program return: ${X} `, // empty data is never written
      ret(X, new Uint8Array(1_025)),
      `Program return: ${X}`,
      `Program return: ${X} AQ`,
      'Program return: xyz AQ==',
      `Program return: ${X} AQ== AQ==`,
      `Program return: ${X}  AQ==`,
    ]) {
      assert.equal(parse([invoke(X, 1), bad, ok(X)]).broken, true, bad.slice(0, 40));
    }
  });
});

describe('parseLogs: the first failure (s.11; the probe\'s attribution)', () => {
  it('the FIRST `failed` line names the program the error came from, its top-level index and its Custom code (P)', () => {
    const p = parse([
      invoke(X, 1),
      ok(X),
      invoke(PUMP, 1),
      invoke(TOKEN, 2),
      failed(TOKEN, 'custom program error: 0x11'),
      failed(PUMP, 'custom program error: 0x11'),
    ]);
    assert.deepEqual(p.firstFailure, { program: 'spl-token', topIndex: 1, insideToken2022: false, custom: 17 });
    assert.equal(p.broken, false);
  });

  it('a failure inside a Token-2022 frame (a transfer hook): the hook is \'other\', insideToken2022 is true (P)', () => {
    const p = parse([
      invoke(SWAP, 1),
      invoke(T22, 2),
      invoke(X, 3),
      failed(X, 'custom program error: 0x1770'),
      failed(T22, 'custom program error: 0x1770'),
      failed(SWAP, 'custom program error: 0x1770'),
    ]);
    assert.deepEqual(p.firstFailure, { program: 'other', topIndex: 0, insideToken2022: true, custom: 6_000 });
    const own = parse([invoke(SWAP, 1), invoke(T22, 2), failed(T22, 'custom program error: 0x43'), failed(SWAP, 'custom program error: 0x43')]);
    assert.deepEqual(own.firstFailure, { program: 'token-2022', topIndex: 0, insideToken2022: false, custom: 67 }, 'Token-2022 itself is not inside its own frame');
  });

  it('only `custom program error: 0x<hex>` in its canonical form is a Custom code; any other error is a failure with custom null (P)', () => {
    const codeOf = (err: string): number | null | undefined => parse([invoke(X, 1), failed(X, err)]).firstFailure?.custom;
    assert.equal(codeOf('custom program error: 0x0'), 0);
    assert.equal(codeOf('custom program error: 0xffffffff'), 4_294_967_295);
    assert.equal(codeOf('custom program error: 0x17d6'), 6_102);
    for (const err of ['custom program error: 0x', 'custom program error: 0x01', 'custom program error: 0xFF', 'custom program error: 0x100000000', 'custom program error: 17', 'Custom program error: 0x1', 'custom program error: 0x1 ', 'invalid account data for instruction', 'Program failed to complete', '']) {
      const f = parse([invoke(X, 1), failed(X, err)]).firstFailure;
      assert.ok(f !== null, err);
      assert.equal(f.custom, null, err);
    }
  });

  it('no failure without a failed line; a failure stays the first one when its callers fail too', () => {
    assert.equal(parse([invoke(X, 1), ok(X)]).firstFailure, null);
    const p = parse([invoke(X, 1), invoke(Y, 2), failed(Y, 'custom program error: 0x2'), failed(X, 'custom program error: 0x3')]);
    assert.equal(p.firstFailure?.custom, 2);
  });
});

describe('parseLogs: what leaves it', () => {
  it('two different lines are deep-equal objects, yet parsed apart: text is read only through untrustedText (C28)', () => {
    const a = linesOf([invoke(PUMP, 1), ok(PUMP)]);
    const b = linesOf([invoke(SWAP, 1), ok(SWAP)]);
    assert.deepEqual(a, b, 'every log line is an empty frozen object');
    assert.deepEqual([parseLogs(a).frames[0]?.program, parseLogs(b).frames[0]?.program], ['pump', 'pumpswap']);
  });

  it('a value decode.ts did not make is a TypeError (the note\'s own try/catch counts it, s.5.1)', () => {
    const forged = Object.freeze({}) as unknown as UntrustedText;
    assert.throws(() => parseLogs([forged]), TypeError);
    assert.throws(() => parseLogs(structuredClone(linesOf([ok(X)])) as readonly UntrustedText[]), TypeError);
  });

  it('at most MAX_LOG_LINES lines (what decode.ts lets through): more is a TypeError', () => {
    const many = linesOf(new Array<string>(MAX_LOG_LINES).fill(log('x')));
    assert.equal(parseLogs([...many]).broken, true, 'logs outside a frame');
    assert.throws(() => parseLogs([...many, ...linesOf([log('x')])]), TypeError);
  });

  it('the answer is frozen through, holds no string but program names, and its payloads are its own copies', () => {
    const p = parse([invoke(PUMP, 1), data(bytes(1, 2, 3)), log(`a ${X} b`), ok(PUMP)]);
    assert.ok(Object.isFrozen(p) && Object.isFrozen(p.frames) && Object.isFrozen(p.frames[0]) && Object.isFrozen(p.frames[0]?.data));
    const text = JSON.stringify(p, (_k, v: unknown) => (v instanceof Uint8Array ? [...v] : v));
    assert.ok(!text.includes(X.slice(0, 12)) && !text.includes('Program'));
    const first = p.frames[0]?.data[0];
    assert.ok(first !== undefined);
    first[0] = 99;
    assert.equal(parse([invoke(PUMP, 1), data(bytes(1, 2, 3)), ok(PUMP)]).frames[0]?.data[0]?.[0], 1);
  });
});

describe('logChars (P147)', () => {
  it('the characters of all lines together, no line ends, whatever the parser makes of them', () => {
    const sum = (texts: readonly string[]): number => logChars(linesOf(texts));
    assert.equal(sum([]), 0);
    assert.equal(sum(['']), 0);
    assert.equal(sum(['', 'a', '']), 1);
    assert.equal(sum([log('x'), log('')]), 14 + 13);
    assert.equal(sum([log('\u00e9')]), 14, 'characters, not bytes');
    assert.equal(sum([invoke(X, 1), ok(X)]), invoke(X, 1).length + ok(X).length);
    const broken = [ok(X), log('after the break'), 'nothing it knows'];
    assert.equal(sum(broken), broken.join('').length);
    const cut = [invoke(X, 1), 'Log truncated', log('later')];
    assert.equal(sum(cut), cut.join('').length);
    assert.equal(sum([log('x'.repeat(60_000)), log('y'.repeat(5_000))]), 65_026);
    assert.equal(sum(new Array<string>(MAX_LOG_LINES).fill('abc')), MAX_LOG_LINES * 3);
  });

  it('a line chain/decode.ts did not make is a TypeError wherever it stands, never a number', () => {
    const real = linesOf([log('a'), log('b')]);
    for (const forged of [Object.freeze({}), 'Program log: a', null, undefined, 5, { length: 3 }]) {
      const line = forged as unknown as UntrustedText;
      for (const lines of [[line], [line, ...real], [...real, line]]) {
        assert.throws(() => logChars(lines), TypeError, String(forged));
      }
    }
    assert.throws(() => logChars(structuredClone(real) as readonly UntrustedText[]), TypeError);
    assert.equal(logChars(real), 28, 'the list itself is left as it was');
  });
});
