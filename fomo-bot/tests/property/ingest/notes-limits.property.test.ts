// Property tests of the limits on a tick's work in ingest/notes.ts (PHASE3_DESIGN s.21.20, P147, its "Added while building"
// included). Written before the code (D14); the readings R357, R359 and R366 are in tests/unit/ingest/notes.test.ts's
// header. Real ledger, parser and trade builder; synthetic keys only (D13). A failure prints the seed and the shrunk case.
// (7) Drains of notes with 0 to 40 trades, past the 200 legs of a tick: which are read, against a count kept here.
// (8) Drains past the 800,000 characters of log text a tick reads (charsPerTick), copies and trades among them.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { LogsNote } from '../../../src/chain/ws.ts';
import { base58Of } from '../../../src/core/encode.ts';
import type { Signature } from '../../../src/core/solana.ts';
import { curveTrade, frame, logLine, note, noteLines, synthSig, type NoteItem } from '../../unit/fomo/flow-fixtures.ts';
import { T0, curveBuy, feedAt, gap, liveRig, manyTrades, sameGaps, tagOf } from '../../unit/ingest/notes-fixtures.ts';

// ---------------------------------------------------------------- (7) the legs of a tick

describe('(7) drains past the limit of legs', () => {
  const size = fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 20, max: 32 }) }, { weight: 2, arbitrary: fc.integer({ min: 0, max: 8 }) }, { weight: 1, arbitrary: fc.constantFrom(31, 32, 33, 34, 40) });

  it('a note is read while under 200 legs were built in its tick, whole; the others are uncounted, in one gap; no tick builds over 231, and each starts anew', () => {
    const seen = { full: 0, over: 0, exact: 0 };
    fc.assert(
      fc.property(fc.array(fc.array(size, { minLength: 1, maxLength: 12, size: 'max' }), { minLength: 1, maxLength: 2 }), (drains) => {
        const r = liveRig(T0);
        let m = T0;
        for (const sizes of drains) {
          m += 250;
          let [legs, skipped, over] = [0, 0, 0];
          const want: ('counted' | 'uncounted')[] = [];
          for (const n of sizes) {
            if (legs >= 200) {
              skipped += 1;
              want.push('uncounted');
            } else if (n > 32) {
              over += 1;
              want.push('uncounted');
            } else {
              seen.exact += legs + n === 200 ? 1 : 0;
              legs += n;
              want.push('counted');
            }
          }
          const d = r.tick(m, sizes.map((n) => manyTrades(n)));
          assert.deepEqual([d.adds.length, d.counts.legs.total, d.counts.overLimit, d.counts.accepted], [legs, legs, skipped + over, sizes.length - skipped]);
          assert.ok(legs <= 231);
          sameGaps(d.gaps, skipped + over === 0 ? [] : [gap('over-limit', m - 250, m, skipped + over)]);
          assert.deepEqual(d.notes.map((n) => r.ingest.delivered(tagOf(n))), want);
          seen.full += skipped > 0 ? 1 : 0;
          seen.over += over > 0 ? 1 : 0;
        }
      }),
      { numRuns: 100, examples: [[[[32, 32, 32, 32, 32, 32, 8, 5, 33], [33, 8]]]] }, // each run is a drain or two of up to 231 trades; the example meets every case
    );
    assert.ok(seen.full > 0 && seen.over > 0 && seen.exact > 0, JSON.stringify(seen));
  });
});

// ---------------------------------------------------------------- (8) the text of a tick

describe('(8) drains past the limit of characters', () => {
  /** Notes by their exact number of characters, each built once: a buy of coin 1, then one long log line. */
  const SIZES = [7_000, 65_000, 100_000, 199_999, 200_000, 200_001, 350_000, 800_000] as const;
  const made = new Map<number, LogsNote>();
  const sized = (chars: number): LogsNote => {
    const known = made.get(chars);
    if (known !== undefined) {
      return known;
    }
    const frames = (pad: number): readonly NoteItem[] => [curveTrade(curveBuy(1)), frame('system', [logLine('x'.repeat(pad))])];
    const least = noteLines(frames(0)).join('').length;
    const n = note({ frames: frames(chars - least) });
    made.set(chars, n);
    return n;
  };
  const item = fc.record({ chars: fc.constantFrom(...SIZES), copy: fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }) });

  it('a note is read while under 800,000 characters were parsed in its tick; a copy adds none; the others are uncounted, in one gap; each tick starts anew', () => {
    const seen = { full: 0, exact: 0, copies: 0 };
    fc.assert(
      fc.property(fc.array(fc.array(item, { minLength: 1, maxLength: 14, size: 'max' }), { minLength: 1, maxLength: 3 }), (drains) => {
        const r = liveRig(T0);
        let m = T0;
        let sigs = 0;
        for (const items of drains) {
          m += 250;
          let [chars, read, skipped, copies] = [0, 0, 0, 0];
          const list: LogsNote[] = [];
          for (const { chars: size, copy } of items) {
            const isCopy = copy && list.length > 0;
            const signature = isCopy ? (list[0] as LogsNote).signature : (base58Of(synthSig('notes-text', (sigs += 1))) as Signature);
            list.push(Object.freeze({ ...sized(size), seq: r.seq + list.length + 1, generation: r.stats.generation, slot: feedAt(m), signature }));
            if (isCopy) {
              copies += 1;
            } else if (chars >= 800_000) {
              skipped += 1;
            } else {
              read += 1;
              chars += size;
              seen.exact += chars === 800_000 ? 1 : 0;
            }
          }
          const d = r.tick(m, list);
          assert.deepEqual([d.counts.accepted, d.counts.overLimit, d.counts.duplicates, d.adds.length], [read, skipped, copies, read]);
          sameGaps(d.gaps, skipped === 0 ? [] : [gap('over-limit', m - 250, m, skipped)]);
          seen.full += skipped > 0 ? 1 : 0;
          seen.copies += copies;
        }
      }),
      { numRuns: 200, examples: [[[[{ chars: 200_000, copy: false }, { chars: 800_000, copy: true }, { chars: 200_000, copy: false }, { chars: 350_000, copy: false }, { chars: 350_000, copy: false }, { chars: 7_000, copy: false }], [{ chars: 800_000, copy: false }, { chars: 7_000, copy: false }]]]] }, // meets every case
    );
    assert.ok(seen.full > 0 && seen.exact > 0 && seen.copies > 0, JSON.stringify(seen));
  });
});
