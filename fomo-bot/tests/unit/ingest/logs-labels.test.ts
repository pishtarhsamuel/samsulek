// ingest/logs.ts, step 3g-1 (PHASE3_DESIGN s.20.1's logs block, s.20.4, s.20.5 L2, s.20.19's 3g-1 list): the frame names
// gain the two router labels of venues/labels.ts ('dflow', 'okx-router'; VERIFIED_FACTS s.19, MEDIUM, labels only), and
// every Frame gains `parent`, the index in `frames` of the frame that invoked it (null at depth 1). Nothing else of the
// parser changes: 3b's tests (logs.test.ts) are unchanged and still pass. Written from the design text before the change
// (D14). The router ids are imported from venues/labels.ts (A8: no test writes them); every other program is from
// venues/programs.ts or a synthetic id built from bytes.
//
// Readings (R1 to R7 are tests/unit/venues/flow-events.test.ts's):
// - R9 a Frame has exactly six fields: program, depth, topIndex, parent, data, oddData. LogFailure is unchanged but for
//   its program's type: a failure in a label's frame names the label (the probe judges it 'other', probe-labels.test.ts).
//   Frames open at a `Log truncated` keep their parent; a broken note still yields no frame.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Of, base64Of } from '../../../src/core/encode.ts';
import { parseLossless } from '../../../src/core/json.ts';
import { decodeLogsResult, type UntrustedText } from '../../../src/chain/decode.ts';
import { parseLogs, type Frame, type FrameProgram, type ParsedLogs } from '../../../src/ingest/logs.ts';
import type { KnownProgram } from '../../../src/venues/programs.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { ROUTER_LABELS, type RouterLabel } from '../../../src/venues/labels.ts';

// ---------------------------------------------------------------- the types (s.20.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<RouterLabel, 'dflow' | 'okx-router'>,
  true satisfies Same<FrameProgram, KnownProgram | 'dflow' | 'okx-router' | 'other'>,
  true satisfies Same<Frame['parent'], number | null>,
];

// ---------------------------------------------------------------- lines as chain/decode.ts makes them

const SIG = base58Of(new Uint8Array(64).fill(11));
function linesOf(texts: readonly string[]): readonly UntrustedText[] {
  const d = decodeLogsResult(parseLossless(`{"context":{"slot":5},"value":{"signature":"${SIG}","err":null,"logs":${JSON.stringify(texts)}}}`));
  assert.ok(d.ok, 'the test lines decode');
  return d.value.logs;
}
const parse = (texts: readonly string[]): ParsedLogs => parseLogs(linesOf(texts));

const other = (n: number): string => base58Of(Uint8Array.from({ length: 32 }, (_v, i) => (i * 11 + n) & 255));
const X = other(3);
const Y = other(4);
const DFLOW: string = ROUTER_LABELS.dflow;
const OKX: string = ROUTER_LABELS['okx-router'];
const PUMP = PROGRAMS.pump;
const SWAP = PROGRAMS.pumpswap;
const TOKEN = PROGRAMS['spl-token'];
const T22 = PROGRAMS['token-2022'];
const SYS = PROGRAMS.system;
const ATA = PROGRAMS.ata;
const JUP = PROGRAMS['jupiter-v6'];

const invoke = (id: string, n: number): string => `Program ${id} invoke [${n}]`;
const ok = (id: string): string => `Program ${id} success`;
const failed = (id: string, err: string): string => `Program ${id} failed: ${err}`;
const data = (...parts: readonly Uint8Array[]): string => `Program data: ${parts.map((p) => base64Of(p)).join(' ')}`;
const bytes = (...b: readonly number[]): Uint8Array => Uint8Array.from(b);

/** program, depth, topIndex and parent of each frame. */
const tree = (p: ParsedLogs): readonly (readonly [string, number, number, number | null])[] => p.frames.map((f) => [f.program, f.depth, f.topIndex, f.parent] as const);

// ---------------------------------------------------------------- the two labels

describe('ingest/logs.ts: the router labels (s.20.1; VERIFIED_FACTS s.19)', () => {
  it("P: a label missing, so 'other': a frame of each router id is named 'dflow' / 'okx-router', at depth 1 and below", () => {
    const p = parse([invoke(DFLOW, 1), invoke(PUMP, 2), ok(PUMP), ok(DFLOW), invoke(OKX, 1), invoke(SWAP, 2), ok(SWAP), ok(OKX), invoke(X, 1), invoke(DFLOW, 2), invoke(OKX, 3), ok(OKX), ok(DFLOW), ok(X)]);
    assert.deepEqual(
      p.frames.map((f) => f.program),
      ['dflow', 'pump', 'okx-router', 'pumpswap', 'other', 'dflow', 'okx-router'],
    );
    assert.deepEqual([p.broken, p.truncated, p.unknownLines, p.firstFailure], [false, false, 0, null]);
  });

  it('every known program and both labels by name; any other id is still \'other\' (the labels sit beside PROGRAMS, not in it)', () => {
    const names = Object.keys(PROGRAMS) as KnownProgram[];
    const labels = Object.keys(ROUTER_LABELS) as RouterLabel[];
    const ids = [...names.map((n) => PROGRAMS[n] as string), ...labels.map((l) => ROUTER_LABELS[l] as string), X];
    const p = parse(ids.flatMap((id) => [invoke(id, 1), ok(id)]));
    assert.deepEqual(p.frames.map((f) => f.program), [...names, ...labels, 'other']);
    assert.deepEqual(labels, ['dflow', 'okx-router']);
    assert.ok(!(Object.keys(PROGRAMS) as string[]).some((n) => n === 'dflow' || n === 'okx-router'), 'PROGRAMS keeps its eight names');
  });

  it('no label id leaves the parser: the answer names the frame only', () => {
    const p = parse([invoke(DFLOW, 1), data(bytes(0x64, 0x72, 0x30)), ok(DFLOW), invoke(OKX, 1), ok(OKX)]);
    const text = JSON.stringify(p, (_k, v: unknown) => (v instanceof Uint8Array ? [...v] : v));
    assert.ok(!text.includes(DFLOW.slice(0, 12)) && !text.includes(OKX.slice(0, 12)), text);
  });

  it("DFlow's 3-byte line is a payload of its own frame; its two-part line (4 + 56 B) is odd data there (VERIFIED_FACTS s.19)", () => {
    const p = parse([invoke(DFLOW, 1), data(bytes(0x64, 0x72, 0x30)), data(new Uint8Array(4).fill(1), new Uint8Array(56).fill(2)), invoke(PUMP, 2), data(bytes(0xbd, 0xdb)), ok(PUMP), ok(DFLOW)]);
    assert.deepEqual(
      p.frames.map((f) => ({ program: f.program, data: f.data.map((d) => [...d]), oddData: f.oddData })),
      [
        { program: 'dflow', data: [[0x64, 0x72, 0x30]], oddData: 1 },
        { program: 'pump', data: [[0xbd, 0xdb]], oddData: 0 },
      ],
    );
  });

  it('a failure in a label\'s frame names the label, its top-level index and its code (the probe maps it, probe-labels.test.ts)', () => {
    const p = parse([invoke(ATA, 1), ok(ATA), invoke(OKX, 1), invoke(OKX, 2), failed(OKX, 'custom program error: 0x1771'), failed(OKX, 'custom program error: 0x1771')]);
    assert.deepEqual(p.firstFailure, { program: 'okx-router', topIndex: 1, insideToken2022: false, custom: 6_001 });
    const hook = parse([invoke(SWAP, 1), invoke(T22, 2), invoke(DFLOW, 3), failed(DFLOW, 'custom program error: 0x7'), failed(T22, 'custom program error: 0x7'), failed(SWAP, 'custom program error: 0x7')]);
    assert.deepEqual(hook.firstFailure, { program: 'dflow', topIndex: 0, insideToken2022: true, custom: 7 });
  });
});

// ---------------------------------------------------------------- Frame.parent

describe('ingest/logs.ts: Frame.parent, the index of the invoking frame (s.20.1; s.20.5 L2)', () => {
  it('null at depth 1, for every top-level frame', () => {
    const p = parse([invoke(ATA, 1), ok(ATA), invoke(DFLOW, 1), ok(DFLOW), invoke(TOKEN, 1), ok(TOKEN), invoke(SYS, 1), ok(SYS)]);
    assert.deepEqual(
      p.frames.map((f) => f.parent),
      [null, null, null, null],
    );
  });

  it('P: the previous frame taken as parent: a nested frame names its invoker\'s index across siblings and their children', () => {
    // 0 jupiter [1]; 1 pump [2] < 0; 2 token [3] < 1; 3 system [3] < 1 (after its sibling closed); 4 pumpswap [2] < 0;
    // 5 token-2022 [3] < 4; 6 other [4] < 5; 7 pump [3] < 4; 8 X [1]; 9 token [2] < 8
    const p = parse([
      invoke(JUP, 1),
      invoke(PUMP, 2),
      invoke(TOKEN, 3),
      ok(TOKEN),
      invoke(SYS, 3),
      ok(SYS),
      ok(PUMP),
      invoke(SWAP, 2),
      invoke(T22, 3),
      invoke(Y, 4),
      ok(Y),
      ok(T22),
      invoke(PUMP, 3),
      ok(PUMP),
      ok(SWAP),
      ok(JUP),
      invoke(X, 1),
      invoke(TOKEN, 2),
      ok(TOKEN),
      ok(X),
    ]);
    assert.deepEqual(tree(p), [
      ['jupiter-v6', 1, 0, null],
      ['pump', 2, 0, 0],
      ['spl-token', 3, 0, 1],
      ['system', 3, 0, 1],
      ['pumpswap', 2, 0, 0],
      ['token-2022', 3, 0, 4],
      ['other', 4, 0, 5],
      ['pump', 3, 0, 4],
      ['other', 1, 1, null],
      ['spl-token', 2, 1, 8],
    ]);
  });

  it("the multi-hop shape (s.20.5 L2): a pump.fun frame at depth 3 under a PumpSwap frame, logged after the SOL-side SellEvent, names the PumpSwap frame", () => {
    const p = parse([
      invoke(ATA, 1),
      ok(ATA),
      invoke(OKX, 1),
      invoke(SWAP, 2),
      invoke(TOKEN, 3),
      ok(TOKEN),
      data(bytes(0x3e, 0x2f, 1)),
      invoke(PUMP, 3),
      invoke(TOKEN, 4),
      ok(TOKEN),
      data(bytes(0xbd, 0xdb, 2)),
      invoke(PUMP, 4),
      ok(PUMP),
      ok(PUMP),
      invoke(SWAP, 3),
      ok(SWAP),
      ok(SWAP),
      ok(OKX),
    ]);
    assert.deepEqual(tree(p), [
      ['ata', 1, 0, null],
      ['okx-router', 1, 1, null],
      ['pumpswap', 2, 1, 1],
      ['spl-token', 3, 1, 2],
      ['pump', 3, 1, 2],
      ['spl-token', 4, 1, 4],
      ['pump', 4, 1, 4],
      ['pumpswap', 3, 1, 2],
    ]);
    const curveFrame = p.frames[4];
    const ancestors: string[] = [];
    for (let at = curveFrame?.parent ?? null; at !== null; at = p.frames[at]?.parent ?? null) {
      ancestors.push(p.frames[at]?.program ?? '?');
    }
    assert.deepEqual(ancestors, ['pumpswap', 'okx-router']);
  });

  it('a chain nine deep: each frame names the one before it', () => {
    const ids = Array.from({ length: 9 }, (_v, i) => other(40 + i));
    const p = parse([...ids.map((id, i) => invoke(id, i + 1)), ...[...ids].reverse().map(ok)]);
    assert.deepEqual(
      p.frames.map((f) => f.parent),
      [null, 0, 1, 2, 3, 4, 5, 6, 7],
    );
  });

  it('frames open at `Log truncated` keep their parents; a broken note still yields no frame', () => {
    const p = parse([invoke(DFLOW, 1), invoke(PUMP, 2), ok(PUMP), invoke(SWAP, 2), invoke(TOKEN, 3), 'Log truncated', ok(TOKEN)]);
    assert.equal(p.truncated, true);
    assert.deepEqual(tree(p), [
      ['dflow', 1, 0, null],
      ['pump', 2, 0, 0],
      ['pumpswap', 2, 0, 0],
      ['spl-token', 3, 0, 2],
    ]);
    const broken = parse([invoke(DFLOW, 1), invoke(PUMP, 2), ok(DFLOW)]);
    assert.deepEqual([broken.broken, broken.frames], [true, []]);
  });

  it('R9: each frame has exactly program, depth, topIndex, parent, data and oddData, frozen; a parent is always an earlier frame one level up in the same instruction', () => {
    const p = parse([invoke(DFLOW, 1), invoke(PUMP, 2), data(bytes(1)), invoke(TOKEN, 3), ok(TOKEN), ok(PUMP), ok(DFLOW), invoke(OKX, 1), invoke(SWAP, 2), ok(SWAP), ok(OKX)]);
    assert.deepEqual([p.broken, p.frames.length], [false, 5], 'the loop below is not vacuous');
    for (const [i, f] of p.frames.entries()) {
      assert.deepEqual(Object.keys(f).sort(), ['data', 'depth', 'oddData', 'parent', 'program', 'topIndex']);
      assert.ok(Object.isFrozen(f) && Object.isFrozen(f.data));
      if (f.parent === null) {
        assert.equal(f.depth, 1);
      } else {
        const up = p.frames[f.parent];
        assert.ok(f.parent < i && up !== undefined && up.depth === f.depth - 1 && up.topIndex === f.topIndex, `frame ${i}`);
      }
    }
  });
});

describe('the types are the contract (checked by tsc; see TYPES_PINNED)', () => {
  it('three pins', () => {
    assert.equal(TYPES_PINNED.length, 3);
  });
});
