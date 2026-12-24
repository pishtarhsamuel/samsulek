// The owner's command parser (ENGINE_DESIGN s.7, s.17 8h; step 8h part 1): the text of a checked owner message in,
// one command of s.7's list out, or a refusal with a code. Pure.
// - A command is `/name` in lower case, then its arguments separated by single spaces, nothing before or after; no
//   `@bot` suffix (private chats only), at most MAX_COMMAND_CHARS characters (a longer text is not read at all).
// - Only s.7's commands exist here: the read-only ones, /trades [n], /why id, /set path value, /rollback, /cancel path,
//   /resume peak|streak|pause, the stop commands /pause, /kill, /panic and /sell id (PHASE3_DESIGN s.24.6), and /start
//   (Telegram's first message, as /help). Every other name, the commands of later phases (/golive, /withdraw and the
//   like) among them, is unknown: Telegram cannot reach them here.
// - /trades takes 1 to 10 (5 without a number); /why an own order or position id by its exact grammar (core/ids.ts);
//   /set and /cancel a tunable's name in its shape (`group.name`; the planner checks it is a tunable) and /set a value
//   of digits only (no sign, dot, exponent or space) within u64; /resume peak, streak or pause; /sell an own position id.
// A refusal carries a code and the command's known name only, never the text.
import { isOwnId } from '../core/ids.ts';

/** The longest command line read (s.7's longest, /set with a 64-character name and 20 digits, fits well). */
export const MAX_COMMAND_CHARS = 128;
/** The /trades count without a number, and its largest. */
const TRADES_DEFAULT = 5;
const TRADES_MAX = 10;
const U64_MAX = 2n ** 64n - 1n;

export type ReadOnlyName = 'help' | 'status' | 'positions' | 'pnl' | 'limits' | 'strategies';
export type PausingName = 'pause' | 'kill' | 'panic';
export type CommandName = ReadOnlyName | PausingName | 'start' | 'trades' | 'why' | 'set' | 'rollback' | 'cancel' | 'resume' | 'sell';

export type Command =
  | { readonly kind: ReadOnlyName }
  | { readonly kind: PausingName }
  | { readonly kind: 'sell'; readonly id: string }
  | { readonly kind: 'trades'; readonly count: number }
  | { readonly kind: 'why'; readonly ref: { readonly kind: 'order' | 'position'; readonly id: string } }
  | { readonly kind: 'set'; readonly path: string; readonly value: bigint }
  | { readonly kind: 'rollback' }
  | { readonly kind: 'cancel'; readonly path: string }
  | { readonly kind: 'resume'; readonly which: 'peak' | 'streak' | 'pause' };

export type Parsed =
  | { readonly ok: true; readonly command: Command }
  | { readonly ok: false; readonly reason: 'not-a-command' | 'unknown' | 'bad-args'; readonly name: CommandName | null };

const READ_ONLY: readonly ReadOnlyName[] = Object.freeze(['help', 'status', 'positions', 'pnl', 'limits', 'strategies']);
export const COMMAND_NAMES: readonly CommandName[] = Object.freeze([...READ_ONLY, 'start', 'trades', 'why', 'set', 'rollback', 'cancel', 'resume', 'pause', 'kill', 'panic', 'sell']);

/** `/name` and its arguments: lower-case letters, then single spaces between plain printable words. */
const LINE = /^\/([a-z]+)((?: [!-~]+)*)$/;
const TRADES = /^[1-9][0-9]?$/;
const DIGITS = /^[0-9]{1,20}$/;
/** A tunable's name in its shape (storage/config-tree.ts isConfigPath's, 3 to 64 characters). */
const PATH = /^[a-z][a-zA-Z0-9]*\.[a-zA-Z][a-zA-Z0-9]*$/;

const refuse = (reason: 'not-a-command' | 'unknown' | 'bad-args', name: CommandName | null): Parsed => Object.freeze({ ok: false, reason, name });
const accept = (command: Command): Parsed => Object.freeze({ ok: true, command: Object.freeze(command) });
const isName = (v: string): v is CommandName => (COMMAND_NAMES as readonly string[]).includes(v);
const isPath = (v: string | undefined): v is string => v !== undefined && v.length >= 3 && v.length <= 64 && PATH.test(v);

function withArgs(name: CommandName, args: readonly string[]): Parsed {
  const bad = refuse('bad-args', name);
  const [first, second] = args;
  switch (name) {
    case 'help':
    case 'status':
    case 'positions':
    case 'pnl':
    case 'limits':
    case 'strategies':
    case 'start':
    case 'rollback':
    case 'pause':
    case 'kill':
    case 'panic':
      return args.length === 0 ? accept({ kind: name === 'start' ? 'help' : name }) : bad;
    case 'trades':
      if (args.length === 0) {
        return accept({ kind: 'trades', count: TRADES_DEFAULT });
      }
      return args.length === 1 && first !== undefined && TRADES.test(first) && Number(first) <= TRADES_MAX ? accept({ kind: 'trades', count: Number(first) }) : bad;
    case 'why': {
      if (args.length !== 1 || first === undefined) {
        return bad;
      }
      const kind = isOwnId('order', first) ? 'order' : isOwnId('position', first) ? 'position' : null;
      return kind === null ? bad : accept({ kind: 'why', ref: Object.freeze({ kind, id: first }) });
    }
    case 'set': {
      if (args.length !== 2 || !isPath(first) || second === undefined || !DIGITS.test(second)) {
        return bad;
      }
      const value = BigInt(second);
      return value > U64_MAX ? bad : accept({ kind: 'set', path: first, value });
    }
    case 'cancel':
      return args.length === 1 && isPath(first) ? accept({ kind: 'cancel', path: first }) : bad;
    case 'resume':
      return args.length === 1 && (first === 'peak' || first === 'streak' || first === 'pause') ? accept({ kind: 'resume', which: first }) : bad;
    case 'sell':
      return args.length === 1 && first !== undefined && isOwnId('position', first) ? accept({ kind: 'sell', id: first }) : bad;
  }
}

/** Stop words: a stop command's name, or what a person types in a hurry. */
const STOP_WORD = /^\s*\/?(?:stop|halt|pause|kill|panic|sell)\b/i;

/** A refused text that was meant to stop something: its reply then says that nothing was (PHASE3_DESIGN s.24.26). */
export function looksLikeStop(text: string): boolean {
  return typeof text === 'string' && STOP_WORD.test(text);
}

/** The owner's text as one command of s.7, or a refusal with its code (never the text). */
export function parseCommand(text: string): Parsed {
  if (typeof text !== 'string' || !text.startsWith('/')) {
    return refuse('not-a-command', null);
  }
  if (text.length > MAX_COMMAND_CHARS) {
    return refuse('unknown', null);
  }
  const line = LINE.exec(text);
  const rawName = line?.[1];
  if (line === null || rawName === undefined) {
    return refuse('unknown', null);
  }
  if (!isName(rawName)) {
    return refuse('unknown', null);
  }
  const rest = line[2] ?? '';
  return withArgs(rawName, rest === '' ? [] : rest.slice(1).split(' '));
}
