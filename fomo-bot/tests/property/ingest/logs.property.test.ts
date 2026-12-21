// Property tests of ingest/logs.ts's step 3g-1 additions (PHASE3_DESIGN s.20.1): over random well-formed invoke trees
// (up to 9 deep, several top-level instructions, programs drawn from venues/programs.ts, both router labels of
// venues/labels.ts and synthetic ids), every frame's program name, depth, top-level index and `parent` equal the tree's
// own (parent = the index in `frames` of the invoking frame, null at depth 1); a `Log truncated` at any point keeps
// the frames opened before it with the same parents. Written before the change (D14); synthetic ids only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { base58Of } from '../../../src/core/encode.ts';
import { parseLossless } from '../../../src/core/json.ts';
import { decodeLogsResult, type UntrustedText } from '../../../src/chain/decode.ts';
import { parseLogs } from '../../../src/ingest/logs.ts';
import { ROUTER_LABELS } from '../../../src/venues/labels.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const SIG = base58Of(new Uint8Array(64).fill(12));
function linesOf(texts: readonly string[]): readonly UntrustedText[] {
  const d = decodeLogsResult(parseLossless(`{"context":{"slot":5},"value":{"signature":"${SIG}","err":null,"logs":${JSON.stringify(texts)}}}`));
  assert.ok(d.ok, 'the test lines decode');
  return d.value.logs;
}

/** [id, the name the parser must give it]. */
const NAMED: readonly (readonly [string, string])[] = [
  ...(Object.keys(PROGRAMS) as (keyof typeof PROGRAMS)[]).map((n) => [PROGRAMS[n] as string, n] as const),
  ...(Object.keys(ROUTER_LABELS) as (keyof typeof ROUTER_LABELS)[]).map((n) => [ROUTER_LABELS[n] as string, n] as const),
  ...[1, 2, 3].map((i) => [base58Of(Uint8Array.from({ length: 32 }, (_v, j) => (j * 13 + i * 7 + 1) & 255)), 'other'] as const),
];

/**
 * A forest in invoke order: each frame a program and a step from the depth before it (the first frame at depth 1; a
 * frame at most one deeper than the one before it, at least 1, at most 9). Up to 200 frames, so at most 401 lines.
 */
const forest = fc.array(fc.record({ who: fc.integer({ min: 0, max: NAMED.length - 1 }), step: fc.oneof(fc.constant(1), fc.constant(0), fc.integer({ min: -8, max: -1 })) }), { minLength: 1, maxLength: 200 });

interface Want {
  readonly program: string;
  readonly depth: number;
  readonly topIndex: number;
  readonly parent: number | null;
}
/** The lines of a forest and the frames the parser must return, in invoke order, kept by an independent stack walk. */
function render(steps: readonly { readonly who: number; readonly step: number }[]): { readonly lines: string[]; readonly want: Want[]; readonly openAt: number[] } {
  const lines: string[] = [];
  const want: Want[] = [];
  const openAt: number[] = []; // the line index of each frame's invoke
  const stack: { readonly id: string; readonly index: number }[] = [];
  let tops = -1;
  for (const { who, step } of steps) {
    const depth = Math.max(1, Math.min(stack.length + 1, 9, stack.length + step));
    while (stack.length >= depth) {
      lines.push(`Program ${stack.pop()?.id ?? assert.fail('open')} success`);
    }
    const [id, name] = NAMED[who] ?? assert.fail('a program');
    if (depth === 1) {
      tops += 1;
    }
    const index = want.length;
    openAt.push(lines.length);
    lines.push(`Program ${id} invoke [${depth}]`);
    want.push({ program: name, depth, topIndex: tops, parent: stack.at(-1)?.index ?? null });
    stack.push({ id, index });
  }
  while (stack.length > 0) {
    lines.push(`Program ${stack.pop()?.id ?? assert.fail('open')} success`);
  }
  return { lines, want, openAt };
}

describe('ingest/logs.ts: parent over random invoke trees (s.20.1)', () => {
  it('every frame\'s program, depth, topIndex and parent equal the tree\'s', () => {
    fc.assert(
      fc.property(forest, (steps) => {
        const { lines, want } = render(steps);
        const p = parseLogs(linesOf(lines));
        assert.equal(p.broken, false);
        assert.deepEqual(
          p.frames.map((f) => ({ program: f.program, depth: f.depth, topIndex: f.topIndex, parent: f.parent })),
          want,
        );
      }),
    );
  });

  it('`Log truncated` at any line keeps the frames opened before it, with their parents', () => {
    fc.assert(
      fc.property(forest, fc.nat(), (steps, cut) => {
        const { lines, want, openAt } = render(steps);
        const at = cut % (lines.length + 1);
        const p = parseLogs(linesOf([...lines.slice(0, at), 'Log truncated', ...lines.slice(at)]));
        assert.equal(p.truncated, true);
        assert.equal(p.broken, false);
        const opened = openAt.filter((l) => l < at).length;
        assert.deepEqual(
          p.frames.map((f) => ({ program: f.program, depth: f.depth, topIndex: f.topIndex, parent: f.parent })),
          want.slice(0, opened),
        );
      }),
      { numRuns: 500 },
    );
  });
});
