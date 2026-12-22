// The log parser (PHASE3_DESIGN s.3, s.5.2, step 3b; C26, C28): one strict reader of a transaction's log lines, for
// stream notes and simulations alike. Pure. The only runtime importer of untrustedText (rule A2), which it only calls.
//
// Grammar (agave's stable_log.rs; VERIFIED_FACTS s.11, U27 settled 2026-12-06):
// - `Program <id> invoke [n]`: opens a frame; n must be the stack's depth + 1 and at most 9 (SIMD-0268's bound).
//   A malformed depth (`[0]`, `[01]`, a number) breaks the note.
// - `Program <id> success` and `Program <id> failed: <error>` close the top frame, which must be <id>; `Program <id>
//   consumed <n> of <m> compute units` names the top frame. Otherwise the note is broken.
// - `Program log: ...`, `Program data: <parts>`, `Program return: <id> <base64>` and `Program consumption: <n> units
//   remaining` are written inside a frame only: outside one the note is broken. Data parts are joined by exactly one
//   space, each canonical padded base64 (an empty part is empty data); a line of exactly one non-empty part is one
//   payload, any other (zero parts, an empty part, several parts) is odd data, counted in its frame; only a line of
//   one part is decoded, the parts of the others are checked and dropped (R1 security 7). A return names
//   the top frame and holds 1 to 1,024 bytes (empty data is never written).
// - `Log truncated`: the collector's limit; later shorter lines can still follow it (U27), so nothing after it is
//   read. Frames open then do not break the note, and no failure is attributed.
// - Anything else (a raw builtin message, a near miss of a form) is an unknown line: counted only.
// A broken note yields no frame and no failure (s.5.2: no legs; review R1, risk 1): only its counts.
// The first `failed` line names the program the error came from (a failing CPI ends each caller with the same error):
// its program, its top-level index (its position among the `invoke [1]` lines, not the instruction index), whether a
// Token-2022 frame is among its callers (a transfer hook), and its Custom code (`custom program error: 0x<hex>` in
// canonical form, a u32). Program ids are compared against venues/programs.ts and the two router labels of
// venues/labels.ts (s.20.1: labels only, never money; the probe judges a label as 'other'); any other program is
// 'other' and its id is not kept. Raw lines in a failed note are counted as unknown lines; the probe's rules for them
// are 3f's. Each frame names the frame that invoked it (`parent`, s.20.1), which 3g's multi-hop rule reads (s.20.5 L2).
// No text leaves the parser: the answer holds program names, numbers and its own copies of the payloads.
import { untrustedText, MAX_LOG_LINES, type UntrustedText } from '../chain/decode.ts';
import { base58Exact, base64Canonical, base64Strict } from '../core/encode.ts';
import { ROUTER_LABELS, type RouterLabel } from '../venues/labels.ts';
import { PROGRAMS, type KnownProgram } from '../venues/programs.ts';

export type { KnownProgram } from '../venues/programs.ts';
export type { RouterLabel } from '../venues/labels.ts';

/** The parser's fixed bounds (VERIFIED_FACTS s.11, U27). */
export const LOG_RULES = Object.freeze({
  /** The deepest invoke (SIMD-0268's bound; 5 without it, whose activation is UNVERIFIED: 9 is the safe side). */
  maxDepth: 9,
  /** A return's data: 1 to 1,024 bytes. */
  maxReturnBytes: 1_024,
});

export type FrameProgram = KnownProgram | RouterLabel | 'other';

export interface Frame {
  readonly program: FrameProgram;
  /** 1 for a top-level instruction. */
  readonly depth: number;
  /** The index in `frames` of the frame that invoked it; null at depth 1. */
  readonly parent: number | null;
  /** Its top-level instruction's position among the `invoke [1]` lines (from 0). */
  readonly topIndex: number;
  /** The payloads of its `Program data:` lines of exactly one non-empty part, in order (copies). */
  readonly data: readonly Uint8Array[];
  /** Its other `Program data:` lines (zero parts, an empty part, several parts): well formed, never an event. */
  readonly oddData: number;
}

export interface LogFailure {
  readonly program: FrameProgram;
  readonly topIndex: number;
  /** A Token-2022 frame is among its callers (a transfer hook failed inside it). */
  readonly insideToken2022: boolean;
  /** The Custom code, or null when the error is no `custom program error: 0x<hex>` in canonical form. */
  readonly custom: number | null;
}

export interface ParsedLogs {
  /** In invoke order; none when broken. */
  readonly frames: readonly Frame[];
  /** The first `failed` line; null without one, and always null when truncated or broken. */
  readonly firstFailure: LogFailure | null;
  readonly truncated: boolean;
  /** The stack did not hold: frames and firstFailure are then empty. Parsing stops at the first break. */
  readonly broken: boolean;
  readonly unknownLines: number;
}

const NAMES: ReadonlyMap<string, KnownProgram | RouterLabel> = new Map<string, KnownProgram | RouterLabel>([
  ...(Object.keys(PROGRAMS) as KnownProgram[]).map((k): [string, KnownProgram] => [PROGRAMS[k], k]),
  ...(Object.keys(ROUTER_LABELS) as RouterLabel[]).map((k): [string, RouterLabel] => [ROUTER_LABELS[k], k]),
]);
const CUSTOM = /^custom program error: 0x(0|[1-9a-f][0-9a-f]{0,7})$/;
const DEPTH = /^invoke \[([0-9]+)\]$/;
const CONSUMED = /^consumed (0|[1-9][0-9]*) of (0|[1-9][0-9]*) compute units$/;
const CONSUMPTION = /^(0|[1-9][0-9]*) units remaining$/;

interface Open {
  readonly id: string;
  readonly program: FrameProgram;
  readonly depth: number;
  /** Its own index in `frames`. */
  readonly index: number;
  readonly parent: number | null;
  readonly topIndex: number;
  readonly data: Uint8Array[];
  oddData: number;
}

/**
 * A `Program data:` line: its payload when it is one non-empty part; 'odd' for one empty part or several parts (an
 * event is one part), each still checked as canonical padded base64 but never decoded or kept (R1 security 7: a line
 * of 256 KiB of spaces once made about 262k empty arrays); null when a part is not canonical.
 */
function dataLine(rest: string): Uint8Array | 'odd' | null {
  if (!rest.includes(' ')) {
    const bytes = base64Strict(rest, rest.length);
    return bytes === null ? null : bytes.length > 0 ? bytes : 'odd';
  }
  for (let start = 0; ; ) {
    const end = rest.indexOf(' ', start);
    if (!base64Canonical(end < 0 ? rest.slice(start) : rest.slice(start, end))) {
      return null;
    }
    if (end < 0) {
      return 'odd';
    }
    start = end + 1;
  }
}

/** `<id> <rest>` with a canonical 32-byte base58 id, or null. */
function idAndRest(text: string): { readonly id: string; readonly rest: string } | null {
  const space = text.indexOf(' ');
  const id = space < 0 ? text : text.slice(0, space);
  if (space < 0 || base58Exact(id, 32) === null) {
    return null;
  }
  return { id, rest: text.slice(space + 1) };
}

/** How many characters these lines have, for the limit on a tick's work (P147). A line decode.ts did not make: TypeError. */
export const logChars = (lines: readonly UntrustedText[]): number => lines.reduce((n, line) => n + untrustedText(line).length, 0);

/**
 * Parses a transaction's log lines (what chain/decode.ts made). More than MAX_LOG_LINES lines, or a line decode.ts did
 * not make, is a TypeError: the caller's note handler counts it (s.5.1).
 */
export function parseLogs(lines: readonly UntrustedText[]): ParsedLogs {
  if (!Array.isArray(lines) || lines.length > MAX_LOG_LINES) {
    throw new TypeError(`parseLogs takes at most ${MAX_LOG_LINES} log lines`);
  }
  const frames: Open[] = [];
  const stack: Open[] = [];
  let tops = 0;
  let firstFailure: LogFailure | null = null;
  let truncated = false;
  let broken = false;
  let unknownLines = 0;
  const count = lines.length;
  for (let i = 0; i < count && !broken; i += 1) {
    const line = lines[i];
    if (line === undefined) {
      throw new TypeError('parseLogs takes a list of log lines without holes');
    }
    const text = untrustedText(line);
    const top = stack.at(-1);
    if (text === 'Log truncated') {
      truncated = true;
      break;
    }
    if (text.startsWith('Program log: ')) {
      broken = top === undefined;
      continue;
    }
    if (text.startsWith('Program data: ')) {
      const payload = dataLine(text.slice('Program data: '.length));
      if (top === undefined || payload === null) {
        broken = true;
      } else if (payload === 'odd') {
        top.oddData += 1;
      } else {
        top.data.push(payload);
      }
      continue;
    }
    if (text.startsWith('Program return: ')) {
      const r = idAndRest(text.slice('Program return: '.length));
      const bytes = r === null ? null : base64Strict(r.rest, LOG_RULES.maxReturnBytes); // the size checked before decoding
      broken = top === undefined || r === null || r.id !== top.id || bytes === null || bytes.length === 0;
      continue;
    }
    if (text.startsWith('Program consumption: ')) {
      broken = top === undefined || !CONSUMPTION.test(text.slice('Program consumption: '.length));
      continue;
    }
    const r = text.startsWith('Program ') ? idAndRest(text.slice('Program '.length)) : null;
    if (r === null) {
      unknownLines += 1;
      continue;
    }
    const depth = DEPTH.exec(r.rest);
    if (depth !== null) {
      const digits = depth[1] ?? '';
      const n = /^[1-9][0-9]?$/.test(digits) ? Number(digits) : 0;
      if (n !== stack.length + 1 || n > LOG_RULES.maxDepth) {
        broken = true;
        continue;
      }
      if (n === 1) {
        tops += 1;
      }
      const frame: Open = {
        id: r.id,
        program: NAMES.get(r.id) ?? 'other',
        depth: n,
        index: frames.length,
        parent: top === undefined ? null : top.index, // the invoker is the open frame on top of the stack
        topIndex: tops - 1,
        data: [],
        oddData: 0,
      };
      frames.push(frame);
      stack.push(frame);
      continue;
    }
    const ends = r.rest === 'success' || r.rest.startsWith('failed: ');
    if (!ends && !CONSUMED.test(r.rest)) {
      unknownLines += 1;
      continue;
    }
    if (top === undefined || top.id !== r.id) {
      broken = true;
      continue;
    }
    if (!ends) {
      continue; // consumed: the top frame's
    }
    stack.pop();
    if (r.rest !== 'success' && firstFailure === null) {
      const code = CUSTOM.exec(r.rest.slice('failed: '.length));
      firstFailure = Object.freeze({
        program: top.program,
        topIndex: top.topIndex,
        insideToken2022: stack.some((f) => f.program === 'token-2022'),
        custom: code === null ? null : Number.parseInt(code[1] ?? '', 16),
      });
    }
  }
  if (!truncated && !broken && stack.length > 0) {
    broken = true;
  }
  if (broken) {
    // the stack did not hold: no frame, payload or failure of this note is read (s.5.2: no legs; R1 risk 1)
    return Object.freeze({ frames: Object.freeze([]), firstFailure: null, truncated, broken, unknownLines });
  }
  return Object.freeze({
    frames: Object.freeze(
      // each payload is base64Strict's own new array, decoded for this answer alone: a copy already
      frames.map((f) =>
        Object.freeze({ program: f.program, depth: f.depth, parent: f.parent, topIndex: f.topIndex, data: Object.freeze(f.data), oddData: f.oddData }),
      ),
    ),
    firstFailure: truncated ? null : firstFailure,
    truncated,
    broken,
    unknownLines,
  });
}
