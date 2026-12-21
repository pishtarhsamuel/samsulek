// The note builder of the 3g fixtures (tests/unit/fomo/flow-fixtures.ts, PHASE3_DESIGN s.20.15), checked against the real
// decoder and the real parser before any test rests on it: every field of a LogsNote settable, every line a real
// UntrustedText, the frame tree read back by ingest/logs.ts as it was written (program, depth, parent, payloads, odd
// lines), a cut, and each way to break a note. These tests need no code of step 3g-3: they pass today. Synthetic keys only
// (D13); the seven live multi-hop shapes are frame trees with the counts of VERIFIED_FACTS s.19.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { untrustedText } from '../../../src/chain/decode.ts';
import type { LogsNote } from '../../../src/chain/ws.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { parseLogs, type FrameProgram, type ParsedLogs } from '../../../src/ingest/logs.ts';
import { ROUTER_LABELS } from '../../../src/venues/labels.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import {
  CPMM_SWAP,
  DFLOW_LINE,
  DFLOW_TWO_PART,
  ERR_6001,
  LAUNCHLAB_TRADE,
  MULTI_HOP_SHAPES,
  NOTE_SLOT,
  accClose,
  accInit,
  buyEvent,
  curveTrade,
  dataLine,
  frame,
  knownEvent,
  logLine,
  metaOf,
  note,
  noteLines,
  otherProgram,
  poolTrade,
  programId,
  rawLine,
  sellEvent,
  synthSig,
  topLevel,
  tradeEvent,
  type NoteSpec,
} from './flow-fixtures.ts';
import { isDeepFrozen } from '../venues/layouts.ts';

const parse = (s: NoteSpec): ParsedLogs => parseLogs(note(s).logs);
const texts = (n: LogsNote): string[] => n.logs.map((l) => untrustedText(l));
/** program, depth and parent of each frame. */
const tree = (p: ParsedLogs): readonly (readonly [FrameProgram, number, number | null])[] => p.frames.map((f) => [f.program, f.depth, f.parent] as const);

describe('the note builder: a LogsNote as chain/ws.ts queues it', () => {
  it('defaults: an empty successful note, frozen, with exactly the eight fields', () => {
    const n = note();
    assert.deepEqual(n, { sub: 0, round: 1, seq: 1, generation: 1, slot: NOTE_SLOT, signature: base58Of(synthSig('flow-note', 1)), err: null, logs: [] });
    assert.ok(isDeepFrozen(n));
  });

  it('every field is settable; the default signature differs by seq', () => {
    const signature = synthSig('builder', 3);
    const n = note({ sub: 1, round: 4, seq: 77, generation: 9, slot: 5n, signature, err: ERR_6001, frames: [frame('system')] });
    assert.deepEqual([n.sub, n.round, n.seq, n.generation, n.slot, n.signature], [1, 4, 77, 9, 5n, base58Of(signature)]);
    assert.deepEqual(n.err, { kind: 'instruction', index: 2, custom: 6_001, name: null });
    assert.equal(n.logs.length, 2);
    assert.notEqual(note({ seq: 2 }).signature, note({ seq: 3 }).signature);
    assert.deepEqual(note({ err: 'AccountInUse' }).err, { kind: 'unit', name: 'AccountInUse' });
  });

  it('metaOf gives what the reader hands on: slot, receive time, late, failed from err, the 64 signature bytes', () => {
    const signature = synthSig('builder', 4);
    assert.deepEqual(metaOf(note({ signature, slot: 9n })), { slot: 9n, monoMs: 5_000, late: false, failed: false, signatureBytes: signature });
    assert.deepEqual(metaOf(note({ signature, err: ERR_6001 }), { monoMs: 8, late: true }), { slot: NOTE_SLOT, monoMs: 8, late: true, failed: true, signatureBytes: signature });
  });

  it('the lines are the grammar of VERIFIED_FACTS s.11, real UntrustedText from chain/decode.ts', () => {
    const X = otherProgram(1);
    const n = note({ frames: [frame('dflow', [logLine('Instruction: Swap'), DFLOW_LINE, frame(X, [dataLine(Uint8Array.of(1), Uint8Array.of(2))], { failed: 'custom program error: 0x1' })], { failed: 'custom program error: 0x1' })] });
    assert.deepEqual(texts(n), [
      `Program ${ROUTER_LABELS.dflow} invoke [1]`,
      'Program log: Instruction: Swap',
      'Program data: ZHIw',
      `Program ${X} invoke [2]`,
      'Program data: AQ== Ag==',
      `Program ${X} failed: custom program error: 0x1`,
      `Program ${ROUTER_LABELS.dflow} failed: custom program error: 0x1`,
    ]);
    assert.throws(() => untrustedText({ ...n.logs[0] } as (typeof n.logs)[number]), TypeError, 'a copy of a line is no line');
  });

  it('programId: a known name, a label, an other id as it is', () => {
    assert.equal(programId('pump'), PROGRAMS.pump);
    assert.equal(programId('okx-router'), ROUTER_LABELS['okx-router']);
    assert.equal(programId(otherProgram(2)), otherProgram(2));
  });
});

describe('the note builder against the real parser', () => {
  it('a DFlow curve buy at FOMO\'s top level: the frames, their parents, the payloads', () => {
    const trade = tradeEvent({ isBuy: 1, ixName: 'buy' });
    const p = parse({ frames: topLevel(frame('dflow', [DFLOW_LINE, accInit('pump'), curveTrade(trade), accClose('pump')])) });
    assert.deepEqual([p.broken, p.truncated, p.unknownLines, p.firstFailure], [false, false, 0, null]);
    assert.deepEqual(tree(p), [
      ['ata', 1, null],
      ['system', 2, 0],
      ['spl-token', 2, 0],
      ['dflow', 1, null],
      ['pump', 2, 3], // init accumulator
      ['pump', 3, 4], // its self-invoke
      ['pump', 2, 3], // the trade
      ['pump-fees', 3, 6],
      ['spl-token', 3, 6],
      ['pump', 3, 6],
      ['pump', 2, 3], // close accumulator
      ['pump', 3, 10],
      ['other', 1, null], // prepare_vault
      ['spl-token', 1, null],
      ['system', 1, null],
    ]);
    assert.deepEqual(p.frames[3]?.data, [DFLOW_LINE]);
    assert.deepEqual(p.frames[4]?.data, [knownEvent('pump', 'InitUserVolumeAccumulatorEvent')]);
    assert.deepEqual(p.frames[6]?.data, [trade]);
    assert.deepEqual(p.frames[10]?.data, [knownEvent('pump', 'CloseUserVolumeAccumulatorEvent')]);
    assert.deepEqual([p.frames[5]?.data, p.frames[9]?.data], [[], []], 'the self-invokes write no line');
  });

  it("DFlow's two-part line is odd data of its own frame", () => {
    const p = parse({ frames: [frame('dflow', [DFLOW_TWO_PART, poolTrade(sellEvent())])] });
    assert.deepEqual([p.frames[0]?.data, p.frames[0]?.oddData], [[], 1]);
    assert.deepEqual([p.frames[1]?.data, p.frames[1]?.oddData], [[sellEvent()], 0]);
  });

  it('the seven live multi-hop shapes: one PumpSwap frame, its events first, each curve hop a pump frame at depth 3 under it; 89 notes in all', () => {
    assert.equal(MULTI_HOP_SHAPES.length, 7);
    assert.equal(
      MULTI_HOP_SHAPES.reduce((n, s) => n + s.live, 0),
      89,
    );
    for (const s of MULTI_HOP_SHAPES) {
      const p = parse({ frames: topLevel(frame('okx-router', [s.route])) });
      const at = p.frames.findIndex((f) => f.program === 'pumpswap');
      const curves = p.frames.filter((f) => f.program === 'pump' && f.data.length > 0);
      assert.equal(p.frames[at]?.depth, 2, s.name);
      assert.equal(p.frames[at]?.data.length, s.legs.filter(([v]) => v === 'pumpswap').length, s.name);
      assert.equal(curves.length, s.legs.filter(([v]) => v === 'pump-curve').length, s.name);
      assert.ok(
        curves.every((f) => f.depth === 3 && f.parent === at),
        s.name,
      );
    }
  });

  it('the pool-sell + curve shape logs the SellEvent before the curve hop opens (VERIFIED_FACTS s.19: log order is not hop order)', () => {
    const lines = noteLines([MULTI_HOP_SHAPES.find((s) => s.name === 'pool sell + curve')?.route ?? assert.fail('the shape')]);
    const event = lines.findIndex((l) => l.startsWith('Program data: '));
    const curve = lines.indexOf(`Program ${PROGRAMS.pump} invoke [2]`);
    assert.ok(event >= 0 && curve > event, `${event} before ${curve}`);
  });

  it('foreign events: 170 B and 147 B, in the frames they are put in', () => {
    const p = parse({ frames: [frame(otherProgram(1), [CPMM_SWAP]), frame(otherProgram(2), [LAUNCHLAB_TRADE])] });
    assert.deepEqual(
      p.frames.map((f) => [f.program, f.data.map((d) => d.length)]),
      [
        ['other', [170]],
        ['other', [147]],
      ],
    );
  });

  it('truncate: the lines before the cut are kept, `Log truncated` replaces the rest, a tail may follow it', () => {
    const frames = [frame('jupiter-v6', [poolTrade(buyEvent()), poolTrade(sellEvent())])];
    const lines = noteLines(frames);
    const cut = lines.lastIndexOf(`Program ${PROGRAMS.pumpswap} invoke [2]`); // the second trade's frame never opens
    const n = note({ frames, truncate: cut, tail: ['Program log: short'] });
    assert.deepEqual(texts(n), [...lines.slice(0, cut), 'Log truncated', 'Program log: short']);
    const p = parseLogs(n.logs);
    assert.deepEqual([p.truncated, p.broken], [true, false]);
    assert.deepEqual(
      p.frames.filter((f) => f.data.length > 0).map((f) => [f.program, f.data]),
      [['pumpswap', [buyEvent()]]],
    );
    // cut before the first line: nothing; cut after the last: the router and four frames per trade
    assert.deepEqual([parse({ frames, truncate: 0 }).frames, parse({ frames, truncate: lines.length }).frames.length], [[], 9]);
  });

  it('each way to break a note: an end off the stack, an end of another program, no end, a wrong depth, an event outside a frame', () => {
    const trade = curveTrade(tradeEvent());
    const broken: readonly NoteSpec[] = [
      { frames: [trade], broken: true },
      { frames: [{ ...trade, end: { successOf: 'pumpswap' } }] },
      { frames: [{ ...trade, end: 'open' }] },
      { frames: [{ ...trade, depth: 2 }] },
      { frames: [trade, tradeEvent()] },
      { frames: [trade, rawLine(`Program ${PROGRAMS.pump} success`)] },
    ];
    for (const [i, s] of broken.entries()) {
      const p = parse(s);
      assert.deepEqual([p.broken, p.frames], [true, []], `case ${String(i)}`);
    }
    assert.deepEqual([parse({ frames: [trade] }).broken, parse({ frames: [trade] }).frames.length], [false, 4], 'the control');
  });
});
