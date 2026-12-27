// The message templates (ENGINE_DESIGN s.7, s.17 8h, s.22.2 8h, s.22.4, s.28.2; step 8h part 2). Pure, core/ only: every
// text the owner reads is built here from typed values, never from third-party text.
// - ASCII only, at most 1,000 characters (MESSAGE_MAX_CHARS): a list that does not fit is cut, and the text says how
//   many were left out; the lines that matter come first.
// - SOL from lamports exactly (bigint arithmetic, trailing zeros dropped), never a float; a mint only as its first and
//   last four characters; an age instead of a date (no clock is read here).
// - An order or position id only through its typed slot, checked by its own grammar (core/ids.ts) and by the address
//   scan (core/rng.ts never makes an id that fails it); a seed or a nonce has no slot, so no text can carry one.
// - Codes from the database go through the code grammar; every finished text through the outbox's own rule
//   (core/redact.ts messageTextProblem): a text that fails it is refused ('withheld'), never repaired, and the caller
//   sends withheldText instead. A bad slot is refused as 'bad-slot'. An error never repeats the text.
import { isOwnId, type StrategyId } from '../core/ids.ts';
import { MESSAGE_MAX_CHARS, addressLike, messageTextProblem } from '../core/redact.ts';

export type FormatErrorCode = 'bad-slot' | 'withheld';

export class FormatError extends Error {
  readonly code: FormatErrorCode;

  constructor(code: FormatErrorCode, what: string) {
    super(`${what}: ${code === 'bad-slot' ? 'a value that cannot go into this slot' : 'the text failed the message rule'}`);
    this.name = 'FormatError';
    this.code = code;
  }
}

const LAMPORTS_PER_SOL = 1_000_000_000n;
const CODE = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const INPUT_KEY = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/;
const LABEL = /^[a-z0-9][a-z0-9:._-]{0,31}$/;
const TUNABLE = /^[a-z][a-zA-Z0-9]*\.[a-zA-Z][a-zA-Z0-9]*$/;

// ---------------------------------------------------------------- the parts

/** Lamports as SOL, exactly: the integer part, then up to nine decimals without trailing zeros. */
export function solText(lamports: bigint): string {
  if (typeof lamports !== 'bigint') {
    throw new TypeError('SOL is shown from a bigint of lamports');
  }
  const sign = lamports < 0n ? '-' : '';
  const abs = lamports < 0n ? -lamports : lamports;
  const fraction = (abs % LAMPORTS_PER_SOL).toString().padStart(9, '0').replace(/0+$/, '');
  return `${sign}${abs / LAMPORTS_PER_SOL}${fraction === '' ? '' : `.${fraction}`}`;
}

/** A mint as its first and last four characters (s.7); only a base58 address of 32 to 44 characters. */
export function shortMint(mint: string): string {
  if (typeof mint !== 'string' || !MINT.test(mint)) {
    throw new FormatError('bad-slot', 'a mint');
  }
  return `${mint.slice(0, 4)}..${mint.slice(-4)}`;
}

/** An age: seconds, minutes, hours under two days, then days; a negative one (a clock behind) is 0s. */
export function ageText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1_000));
  if (s < 60) {
    return `${s}s`;
  }
  if (s < 3_600) {
    return `${Math.floor(s / 60)}m`;
  }
  return s < 172_800 ? `${Math.floor(s / 3_600)}h` : `${Math.floor(s / 86_400)}d`;
}

/** An order or position id, by its own grammar, that passes the address scan (s.17 8h: typed slots only). */
function idSlot(kind: 'order' | 'position', id: string): string {
  if (!isOwnId(kind, id) || addressLike(id)) {
    throw new FormatError('bad-slot', `an ${kind} id`);
  }
  return id;
}

function codeSlot(code: string): string {
  if (typeof code !== 'string' || !CODE.test(code)) {
    throw new FormatError('bad-slot', 'a code');
  }
  return code;
}

function tunableSlot(path: string): string {
  if (typeof path !== 'string' || path.length < 3 || path.length > 64 || !TUNABLE.test(path)) {
    throw new FormatError('bad-slot', "a tunable's name");
  }
  return path;
}

const num = (v: bigint | number): string => {
  if (typeof v === 'bigint' || (typeof v === 'number' && Number.isSafeInteger(v))) {
    return v.toString();
  }
  throw new FormatError('bad-slot', 'a whole number');
};

/** The finished text: the message rule, or 'withheld'. */
function finish(lines: readonly string[], what: string): string {
  const text = lines.join('\n');
  const problem = messageTextProblem(text);
  if (problem !== null) {
    throw new FormatError('withheld', `${what} (${problem})`); // the rule's name, never the text
  }
  return text;
}

/**
 * Lines that must all fit first, then `items` one per line while they fit with room for the note of how many were
 * left out (`(n more)`, or the given word).
 */
function fitted(head: readonly string[], items: readonly string[], word = 'more', unread = 0): string[] {
  const out = [...head];
  let used = head.join('\n').length;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i] ?? '';
    const left = items.length - i - 1 + unread;
    const note = left > 0 ? `\n(${left} ${word})`.length : 0;
    if (used + 1 + item.length + note > MESSAGE_MAX_CHARS) {
      out.push(`(${items.length - i + unread} ${word})`);
      return out;
    }
    out.push(item);
    used += 1 + item.length;
  }
  if (unread > 0) {
    out.push(`(${unread} ${word})`);
  }
  return out;
}

/** A label and a list on one line, cut to `room` characters with "+n more". */
function listLine(label: string, items: readonly string[], room: number): string {
  let line = label;
  for (let i = 0; i < items.length; i += 1) {
    const sep = i === 0 ? ' ' : ', ';
    const left = items.length - i - 1;
    const tail = left > 0 ? ` +${left} more`.length : 0;
    const item = items[i] ?? '';
    if (line.length + sep.length + item.length + tail > room) {
      return `${line} +${items.length - i} more`;
    }
    line += sep + item;
  }
  return items.length === 0 ? `${label} none` : line;
}

const onOff = (v: boolean): string => (v ? 'on' : 'off');

// ---------------------------------------------------------------- the read-only replies

export function helpText(): string {
  return finish(
    [
      'Commands (paper):',
      '/status - flags, halts, money, queue',
      '/positions - open positions',
      '/pnl - paper SOL, realized, fees, the day',
      '/limits - risk, exit and paper values',
      '/strategies - each strategy\'s mode',
      '/trades [1-10] - the last orders',
      '/why <order or position id> - one trade',
      '/set <name> <value> - change a value (confirm)',
      '/rollback - undo the last change (confirm)',
      '/cancel <name> - drop a waiting change',
      '/resume peak|streak - lift that halt (confirm)',
      '/pause - stop new buys now',
      '/resume pause - end the pause (confirm)',
      '/kill - stop new buys; only the PC can undo it (confirm)',
      '/panic - stop new buys and sell everything (confirm)',
      '/sell <position id> - sell one position (confirm)',
      'No answer means it was NOT done: send it again, or type .\\fomo kill at the PC.',
    ],
    'help',
  );
}

/** What the running parts say of themselves (app/status-facts.ts; PHASE3_DESIGN s.24.26); null: it could not be read. */
export interface StatusFacts {
  /** The open breakers: lower case, `_` as `-`, each once. */
  readonly breakers: readonly string[] | null;
  /** The slot feed knows a slot. */
  readonly chainSeen: boolean | null;
  /** Own position ids. */
  readonly cannotSell: readonly string[] | null;
  readonly records: { readonly paused: number; readonly slow: number; readonly impossible: number; readonly notLater: number } | null;
  readonly restarts: number | null;
}

export interface StatusView {
  readonly kill: boolean;
  readonly paused: boolean;
  /** The owner's /panic and /sell that still run: `left` and `gaveUp` count the open positions they cover (C144). */
  readonly orders: readonly { readonly kind: 'panic' | 'sell'; readonly positionId: string | null; readonly left: number; readonly gaveUp: number }[];
  /** Halt reason codes. */
  readonly halts: readonly string[];
  /** The entry latch's reasons (the engine's memory). */
  readonly latched: readonly string[];
  readonly telegramDown: boolean;
  readonly paperSol: bigint;
  readonly positions: number;
  readonly entriesToday: number;
  readonly entriesPerDay: number;
  readonly configVersion: number;
  readonly pending: number;
  readonly outbox: { readonly queued: number; readonly overflow: number; readonly rejected: number };
  /** The decision log's stub lines per kind since the start (S13). */
  readonly stubs: Readonly<Record<string, number>>;
  /** null: none of them could be read. */
  readonly facts: StatusFacts | null;
}

/** `/panic (2 left, 1 gave up)`, `/sell <id>`: a sell names its one position, and says so only when that one gave up. */
function orderItem(o: StatusView['orders'][number]): string {
  const counts = `(${num(o.left)} left${num(o.gaveUp) === '0' ? '' : `, ${num(o.gaveUp)} gave up`})`;
  if (o.kind === 'panic') {
    return `/panic ${counts}`;
  }
  return `/sell ${idSlot('position', o.positionId as string)}${o.gaveUp > 0 ? ` ${counts}` : ''}`; // no id: refused there
}

/** The running parts' lines, the most important first: they give way to the lines above them. */
function factLines(f: StatusFacts | null): string[] {
  const list = (label: string, items: readonly string[] | null | undefined, slot: (item: string) => string, room: number): string =>
    items === null || items === undefined ? `${label} unknown` : listLine(label, items.map(slot), room);
  const seen = f?.chainSeen ?? null;
  const r = f?.records ?? null;
  const restarts = f?.restarts ?? null;
  return [
    list('Buys stopped by:', f?.breakers, codeSlot, 100),
    `Chain seen: ${seen === null ? 'unknown' : seen ? 'yes' : 'no'}`,
    list('Cannot be sold now:', f?.cannotSell, (id) => idSlot('position', id), 160),
    `Records: ${r === null ? 'unknown' : `paused ${num(r.paused)}, slow ${num(r.slow)}, impossible ${num(r.impossible)}, late ${num(r.notLater)}`}`,
    `Starts in the 30 min before this one: ${restarts === null ? 'unknown' : num(restarts)}`,
  ];
}

export function statusText(v: StatusView): string {
  const stubs = Object.entries(v.stubs)
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([kind, n]) => `${codeSlot(kind)} ${num(n)}`);
  return finish(
    fitted(
      [
        'Status (paper)',
        `KILL: ${v.kill ? 'ON' : 'off'} | Pause: ${onOff(v.paused)}`,
        ...(v.orders.length > 0 ? [listLine('Selling by your order:', v.orders.map(orderItem), 200)] : []),
        listLine('Halts:', v.halts.map(codeSlot), 200),
        listLine('Entries latched:', v.latched.map(codeSlot), 200),
        `Telegram down: ${v.telegramDown ? 'yes' : 'no'}`,
        `Paper SOL: ${solText(v.paperSol)}`,
        `Positions: ${num(v.positions)} active | Entries today: ${num(v.entriesToday)} of ${num(v.entriesPerDay)}`,
        `Config: version ${num(v.configVersion)}, ${num(v.pending)} waiting`,
        `Outbox: ${num(v.outbox.queued)} queued, ${num(v.outbox.overflow)} dropped, ${num(v.outbox.rejected)} rejected`,
        listLine('Log stubs:', stubs, 180),
      ],
      factLines(v.facts),
    ),
    'status',
  );
}

export interface PositionView {
  readonly id: string;
  readonly mint: string;
  readonly strategy: StrategyId;
  readonly status: string;
  readonly tokenUnits: bigint;
  readonly costBasis: bigint;
  readonly openedAt: number;
}

export function positionsText(list: readonly PositionView[], now: number): string {
  if (list.length === 0) {
    return finish(['No open positions.'], 'positions');
  }
  const items = list.map(
    (p) => `${idSlot('position', p.id)} ${shortMint(p.mint)} ${codeSlot(p.strategy)} ${codeSlot(p.status)} tokens ${num(p.tokenUnits)} basis ${solText(p.costBasis)} SOL ${ageText(now - p.openedAt)}`,
  );
  return finish(fitted([`Positions (${list.length}):`], items), 'positions');
}

export interface PnlView {
  readonly sol: bigint;
  readonly deposits: bigint;
  readonly withdrawals: bigint;
  /** Realized over every position. */
  readonly realized: bigint;
  /** The cost basis of the positions still held. */
  readonly openCost: bigint;
  readonly fees: { readonly venue: bigint; readonly network: bigint; readonly failed: bigint; readonly tips: bigint };
  readonly dayStart: bigint;
  readonly lastEquity: bigint;
  readonly peak: bigint | null;
  readonly dailyStopStreak: number;
}

export function pnlText(v: PnlView): string {
  return finish(
    [
      'PnL (paper, SOL)',
      `Paper SOL: ${solText(v.sol)} | deposits ${solText(v.deposits)} | withdrawals ${solText(v.withdrawals)}`,
      `Realized: ${solText(v.realized)} | held at cost ${solText(v.openCost)}`,
      `Fees: venue ${solText(v.fees.venue)}, network ${solText(v.fees.network)}, failed ${solText(v.fees.failed)}, tips ${solText(v.fees.tips)}`,
      `Today: start ${solText(v.dayStart)}, last ${solText(v.lastEquity)} | peak: ${v.peak === null ? 'none' : solText(v.peak)}`,
      `Daily stop streak: ${num(v.dailyStopStreak)}`,
    ],
    'pnl',
  );
}

export interface LimitsView {
  readonly values: readonly { readonly path: string; readonly value: bigint | number }[];
  readonly pending: readonly { readonly path: string; readonly to: bigint | number; readonly applyAt: number }[];
  readonly now: number;
}

export function limitsText(v: LimitsView): string {
  const waits = v.pending.map((p) => `${tunableSlot(p.path)} -> ${num(p.to)} in ${ageText(p.applyAt - v.now)}`);
  const head = ['Limits (active values)'];
  const tail = waits.length === 0 ? ['Nothing waits.'] : ['Waiting (/cancel <name>):', ...waits];
  // what waits is a loosening the owner can still stop: it comes first, then the values while they fit
  return finish(fitted([...head, ...tail], v.values.map((x) => `${tunableSlot(x.path)} ${num(x.value)}`)), 'limits');
}

export interface StrategyView {
  readonly id: StrategyId;
  readonly mode: 'off' | 'paper' | 'live';
  readonly paused: boolean;
  readonly off: boolean;
}

export function strategiesText(list: readonly StrategyView[]): string {
  const line = (s: StrategyView): string => {
    const marks = [s.paused ? 'paused' : null, s.off ? 'switched off' : null].filter((m) => m !== null);
    return `${codeSlot(s.id)}: ${codeSlot(s.mode)}${marks.length === 0 ? '' : ` (${marks.join(', ')})`}`;
  };
  return finish(['Strategies', ...list.map(line)], 'strategies');
}

export interface TradeView {
  readonly orderId: string;
  readonly positionId: string;
  readonly kind: string;
  readonly status: string;
  readonly inAmount: bigint;
  readonly outAmount: bigint | null;
  readonly fees: bigint;
  readonly updatedAt: number;
}

export function tradesText(list: readonly TradeView[], now: number): string {
  if (list.length === 0) {
    return finish(['No trades yet.'], 'trades');
  }
  const items = list.map(
    (t) =>
      `${idSlot('order', t.orderId)} ${codeSlot(t.kind)} ${codeSlot(t.status)} in ${num(t.inAmount)} out ${t.outAmount === null ? '-' : num(t.outAmount)} fees ${solText(t.fees)} ${ageText(now - t.updatedAt)} (${idSlot('position', t.positionId)})`,
  );
  return finish(fitted(['Last trades (newest first; amounts in base units):'], items), 'trades');
}

// ---------------------------------------------------------------- /why

export type InputValue = number | string | boolean | null;

export interface WhyOrderView {
  readonly order: {
    readonly id: string;
    readonly positionId: string;
    readonly kind: string;
    readonly status: string;
    readonly inAmount: bigint;
    readonly minOut: bigint;
    readonly maxSpend: bigint;
    readonly quoteSlot: bigint;
  };
  readonly intent: { readonly kind: string; readonly strategy: StrategyId | null; readonly reasons: readonly string[]; readonly inputs: Readonly<Record<string, InputValue>> };
  readonly decision: {
    readonly approved: boolean;
    readonly stage: string | null;
    readonly reasons: readonly string[];
    readonly size: bigint | null;
    readonly limitedBy: string | null;
    readonly binding: string | null;
  };
  readonly fill: {
    readonly status: string;
    readonly inAmount: bigint;
    readonly outAmount: bigint;
    readonly venueFee: bigint;
    readonly networkFee: bigint;
    readonly tip: bigint;
    readonly rentPaid: bigint;
    readonly rentRefunded: bigint;
    readonly latencyMs: number;
  } | null;
  readonly attempts: readonly { readonly n: number; readonly outcome: string; readonly baseFee: bigint; readonly priorityFee: bigint }[];
  readonly costs: readonly { readonly kind: string; readonly lamports: bigint }[];
  readonly position: { readonly id: string; readonly mint: string; readonly status: string; readonly tokenUnits: bigint; readonly costBasis: bigint; readonly realized: bigint };
}

/** An input shown as key=value when it is a plain whole or finite number, a flag, null or a short label; else hidden. */
function inputItem(key: string, v: InputValue): string | null {
  if (!INPUT_KEY.test(key)) {
    return null;
  }
  if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && LABEL.test(v))) {
    return `${key}=${String(v)}`;
  }
  return null;
}

/** One order in one message (s.7): the money lines first, then the decision and the intent's lists, cut to fit. */
export function whyOrderText(e: WhyOrderView, now: number): string {
  void now;
  const o = e.order;
  const f = e.fill;
  const p = e.position;
  if (p.id !== o.positionId) {
    throw new FormatError('bad-slot', "the order's position");
  }
  // amounts in and out are base units (lamports into a buy, tokens into a sell); fees and spend in SOL
  const money = [
    `Order ${idSlot('order', o.id)}: ${codeSlot(o.kind)} ${codeSlot(o.status)}`,
    `Position ${idSlot('position', o.positionId)} ${shortMint(p.mint)}`,
    `Plan: in ${num(o.inAmount)}, min out ${num(o.minOut)}, max spend ${solText(o.maxSpend)} SOL`,
    f === null ? 'Fill: none yet' : `Fill: ${codeSlot(f.status)} in ${num(f.inAmount)} out ${num(f.outAmount)}, ${num(f.latencyMs)} ms`,
    listLine(
      'Attempts:',
      e.attempts.map((a) => `${num(a.n)} ${codeSlot(a.outcome)} ${solText(a.baseFee + a.priorityFee)}`),
      200,
    ),
    listLine(
      'Costs (SOL):',
      e.costs.map((c) => `${codeSlot(c.kind)} ${solText(c.lamports)}`),
      260,
    ),
    `Position after: ${codeSlot(p.status)}, tokens ${num(p.tokenUnits)}, basis ${solText(p.costBasis)}, realized ${solText(p.realized)}`,
  ];
  const d = e.decision;
  const decisionParts = [
    d.approved ? 'approved' : 'refused',
    ...(d.stage === null ? [] : [`at ${codeSlot(d.stage)}`]),
    `size ${d.size === null ? '-' : solText(d.size)}`,
    ...(d.limitedBy === null ? [] : [`limited by ${codeSlot(d.limitedBy)}`]),
    ...(d.binding === null ? [] : [`binding ${codeSlot(d.binding)}`]),
  ];
  const decision = listLine('Decision:', decisionParts, 220);
  const shown: string[] = [];
  let hidden = 0;
  for (const [k, v] of Object.entries(e.intent.inputs)) {
    const item = inputItem(k, v);
    if (item === null) {
      hidden += 1;
    } else {
      shown.push(item);
    }
  }
  const used = (lines: readonly string[]): number => lines.join('\n').length + 1;
  const head = [...money, decision];
  const intentHead = `Intent: ${codeSlot(e.intent.kind)}${e.intent.strategy === null ? '' : ` ${codeSlot(e.intent.strategy)}`}`;
  const lines = [...head, intentHead];
  // the three lists share what is left, each cut with how many it left out; the decision's reasons first
  const lists: readonly (readonly [string, readonly string[]])[] = [
    ['Refused for:', d.reasons],
    ['Reasons:', e.intent.reasons],
    [`Inputs${hidden > 0 ? ` (${hidden} hidden)` : ''}:`, shown],
  ];
  for (const [label, items] of lists) {
    if (items.length === 0 && label === 'Refused for:') {
      continue;
    }
    const room = MESSAGE_MAX_CHARS - used(lines);
    const checked = label === 'Inputs:' || label.startsWith('Inputs') ? items : items.map(codeSlot);
    lines.push(room < label.length + 12 ? `${label} +${items.length} more` : listLine(label, checked, room));
  }
  return finish(lines, 'why');
}

export interface WhyPositionView {
  readonly position: {
    readonly id: string;
    readonly mint: string;
    readonly strategy: StrategyId;
    readonly status: string;
    readonly tokenUnits: bigint;
    readonly costBasis: bigint;
    readonly realized: bigint;
    readonly openedAt: number;
  };
  /** In the order they were made: the newest ones read. */
  readonly orders: readonly { readonly id: string; readonly kind: string; readonly status: string }[];
  /** How many older orders were not read. */
  readonly earlier: number;
}

/** A position and its orders (each id for /why); the newest orders are kept when they do not all fit. */
export function whyPositionText(v: WhyPositionView, now: number): string {
  const p = v.position;
  const head = [
    `Position ${idSlot('position', p.id)} ${shortMint(p.mint)} ${codeSlot(p.strategy)} ${codeSlot(p.status)}, opened ${ageText(now - p.openedAt)} ago`,
    `Tokens ${num(p.tokenUnits)} basis ${solText(p.costBasis)} SOL realized ${solText(p.realized)} SOL`,
  ];
  const total = v.orders.length + Math.max(0, v.earlier);
  if (total === 0) {
    return finish([...head, 'No orders.'], 'why');
  }
  const items = v.orders.map((o) => `${idSlot('order', o.id)} ${codeSlot(o.kind)} ${codeSlot(o.status)}`).reverse();
  const kept = fitted([...head, `Orders (${num(total)}, newest first; /why <order id>):`], items, 'earlier', Math.max(0, v.earlier));
  return finish(kept, 'why');
}

export function notFoundText(kind: 'order' | 'position'): string {
  return finish([`No such ${kind}. /trades and /positions show the ids.`], 'why');
}

// ---------------------------------------------------------------- confirmations and outcomes

export type ConfirmView =
  | { readonly kind: 'set'; readonly path: string; readonly from: bigint | number; readonly to: bigint | number }
  | { readonly kind: 'rollback' }
  | { readonly kind: 'resume'; readonly which: 'peak' | 'streak' }
  | { readonly kind: 'kill' }
  | { readonly kind: 'panic'; readonly positions: number; readonly maxSlippageBps: number }
  | { readonly kind: 'sell'; readonly id: string; readonly mint: string; readonly maxSlippageBps: number }
  | { readonly kind: 'unpause' };

const TAP = 'Tap Confirm within 60 s, or Cancel.';
const PAUSED_NOW = 'New buys are stopped now (paused).';

/** How many positions: a whole number from `min`. */
function countSlot(n: number, min: 0 | 1): string {
  if (!Number.isSafeInteger(n) || n < min) {
    throw new FormatError('bad-slot', 'a count');
  }
  return n.toString();
}

/** A slippage cap as a whole percent. */
function percentSlot(bps: number): string {
  if (!Number.isSafeInteger(bps) || bps < 100 || bps > 10_000 || bps % 100 !== 0) {
    throw new FormatError('bad-slot', 'a whole percent');
  }
  return `${bps / 100}%`;
}

export function confirmText(a: ConfirmView): string {
  if (a.kind === 'kill') {
    return finish([`${PAUSED_NOW} Set KILL too? Only the PC can lift it. It sells nothing; /panic sells.`, TAP], 'confirm');
  }
  if (a.kind === 'panic') {
    const what = a.positions === 1 ? 'the 1 open position' : `all ${countSlot(a.positions, 1)} open positions`;
    return finish([`${PAUSED_NOW} Sell ${what} now, at up to ${percentSlot(a.maxSlippageBps)} below the price seen?`, TAP], 'confirm');
  }
  if (a.kind === 'sell') {
    return finish([`Sell all of ${idSlot('position', a.id)} ${shortMint(a.mint)} now, at up to ${percentSlot(a.maxSlippageBps)} below the price seen?`, TAP], 'confirm');
  }
  if (a.kind === 'unpause') {
    return finish(['End the pause? New buys may start again, unless something else stops them (/status).', TAP], 'confirm');
  }
  if (a.kind === 'set') {
    return finish([`Set ${tunableSlot(a.path)} from ${num(a.from)} to ${num(a.to)}?`, TAP], 'confirm');
  }
  if (a.kind === 'rollback') {
    return finish(['Roll back the last config change?', TAP], 'confirm');
  }
  const what = a.which === 'peak' ? 'the paper peak halt (the peak restarts at the current equity)' : 'the halt after two daily stops in a row';
  return finish([`Lift ${what}?`, TAP], 'confirm');
}

export type ConfigOutcomeView =
  | {
      readonly kind: 'done';
      readonly at: number;
      readonly clockBehind: boolean;
      readonly versionId: number | null;
      readonly applied: readonly { readonly path: string; readonly from: bigint | number; readonly to: bigint | number }[];
      readonly pending: readonly { readonly path: string; readonly to: bigint | number; readonly applyAt: number }[];
      readonly cancelled: readonly string[];
      readonly kept: readonly string[];
      readonly demoted: readonly string[];
      readonly restarted: readonly string[];
    }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'error'; readonly code: string };

const NOTHING_CHANGED = 'Nothing changed.';

/** The reply from a /set, /rollback or /cancel outcome (s.17.15). */
export function configOutcomeText(command: 'set' | 'rollback' | 'cancel', o: ConfigOutcomeView, now: number): string {
  const name = `/${command}`;
  if (o.kind === 'refused') {
    return finish([`${name} refused: ${codeSlot(o.reason)}. ${NOTHING_CHANGED}`], 'outcome');
  }
  if (o.kind === 'error') {
    return finish([`${name} failed (${codeSlot(o.code)}). ${NOTHING_CHANGED}`], 'outcome');
  }
  const lines = [o.versionId === null ? `${name} done.` : `${name} done: config version ${num(o.versionId)}.`];
  if (o.applied.length > 0) {
    lines.push(listLine('Applied:', o.applied.map((a) => `${tunableSlot(a.path)} ${num(a.from)} -> ${num(a.to)}`), 300));
  }
  for (const w of o.pending) {
    lines.push(`Waits: ${tunableSlot(w.path)} -> ${num(w.to)} in ${ageText(w.applyAt - now)} (/cancel ${tunableSlot(w.path)} stops it)`);
  }
  const named: readonly (readonly [string, readonly string[], (v: string) => string])[] = [
    ['Cancelled:', o.cancelled, tunableSlot],
    ['Kept (never less pessimistic):', o.kept, tunableSlot],
    ['Demoted to paper:', o.demoted, codeSlot],
    ['Go-live counts restarted:', o.restarted, codeSlot],
  ];
  for (const [label, items, slot] of named) {
    if (items.length > 0) {
      lines.push(listLine(label, items.map(slot), 200));
    }
  }
  if (o.clockBehind) {
    lines.push('Note: the clock read earlier than the last change, so it is dated at that change.');
  }
  return finish(fitted(lines, []), 'outcome');
}

export type ResumeOutcomeView =
  | { readonly kind: 'resumed'; readonly which: 'peak' | 'streak'; readonly at: number }
  | { readonly kind: 'refused'; readonly reason: 'not-halted' | 'jump-held' | 'equity-unknown' | 'observe-first' }
  | { readonly kind: 'error'; readonly code: string };

const RESUME_REFUSED: Readonly<Record<'not-halted' | 'jump-held' | 'equity-unknown' | 'observe-first', string>> = Object.freeze({
  'not-halted': 'that halt is not set.',
  'jump-held': 'a +50% equity jump waits for the check at the server; it must be confirmed there first.',
  'equity-unknown': 'the equity is not known yet.',
  'observe-first': 'no fresh money check that valued everything; try again in a minute.',
});

export function resumeOutcomeText(o: ResumeOutcomeView): string {
  if (o.kind === 'resumed') {
    return finish([o.which === 'peak' ? 'The paper peak halt is lifted; the peak restarts now.' : 'The two-daily-stops halt is lifted.'], 'outcome');
  }
  if (o.kind === 'refused') {
    return finish([`/resume refused: ${RESUME_REFUSED[o.reason]} ${NOTHING_CHANGED}`], 'outcome');
  }
  return finish([`/resume failed (${codeSlot(o.code)}). ${NOTHING_CHANGED}`], 'outcome');
}

// ---------------------------------------------------------------- the stop commands (PHASE3_DESIGN s.24.19)

const PAUSE_STAYS = 'New buys stay paused; /resume pause ends that.';

export function pauseText(already: boolean): string {
  return finish([`${already ? 'Already paused' : 'Paused'}: no new buys. Selling goes on. /resume pause ends it.`], 'stop');
}

export type StopRefusal = 'nothing-to-sell' | 'no-position' | 'opening' | 'not-paused';

const STOP_REFUSED: Readonly<Record<StopRefusal, string>> = Object.freeze({
  'nothing-to-sell': 'New buys are stopped (paused). There is nothing to sell.', // a /panic paused first
  'no-position': `No such open position. /positions shows the ids. ${NOTHING_CHANGED}`,
  opening: `That position is still being bought. Try again in a minute. ${NOTHING_CHANGED}`,
  'not-paused': `There is no pause to end. ${NOTHING_CHANGED}`,
});

export function stopRefusedText(reason: StopRefusal): string {
  if (!Object.hasOwn(STOP_REFUSED, reason)) {
    throw new FormatError('bad-slot', 'a reason');
  }
  return finish([STOP_REFUSED[reason]], 'stop');
}

/** What the button of a stop command did (storage/repo-owner-requests.ts RequestUse, but for an unknown button). */
export type StopUseView =
  | { readonly kind: 'confirmed'; readonly request: 'kill'; readonly was: 'set' | 'already-set' }
  | { readonly kind: 'confirmed'; readonly request: 'panic'; readonly positions: number }
  | { readonly kind: 'confirmed'; readonly request: 'sell'; readonly positionId: string; readonly closed: boolean }
  | { readonly kind: 'confirmed'; readonly request: 'unpause' }
  | { readonly kind: 'cancelled' | 'expired' | 'already'; readonly request: 'kill' | 'panic' | 'sell' | 'unpause' }
  | { readonly kind: 'not-paused' };

const STOP_CANCELLED = Object.freeze({
  kill: `Cancelled: no KILL is set by it. ${PAUSE_STAYS}`,
  panic: `Cancelled: nothing is sold by it. ${PAUSE_STAYS}`,
  sell: 'Cancelled: nothing is sold by it.',
  unpause: 'Cancelled: the pause stays.',
} as const);

function confirmedLine(u: Extract<StopUseView, { kind: 'confirmed' }>): string {
  switch (u.request) {
    case 'kill': {
      const head = u.was === 'set' ? 'KILL is set: no new buys until it is lifted at the PC.' : 'KILL was set already.';
      return `${head} Nothing was sold: the exit rules go on, and /panic sells. The pause stays too.`;
    }
    case 'panic':
      return u.positions === 0
        ? `There is nothing left to sell. ${PAUSE_STAYS}`
        : `Selling everything that is open now: ${countSlot(u.positions, 0)} position${u.positions === 1 ? '' : 's'}. /positions shows what is left. ${PAUSE_STAYS}`;
    case 'sell':
      return u.closed ? 'That position is closed already: nothing to sell.' : `Selling ${idSlot('position', u.positionId)} now. /positions shows it until it is sold.`;
    case 'unpause':
      return 'The pause is lifted. /status shows what else stops new buys.';
  }
}

export function stopOutcomeText(u: StopUseView): string {
  switch (u.kind) {
    case 'confirmed':
      return finish([confirmedLine(u)], 'stop');
    case 'cancelled':
      return finish([STOP_CANCELLED[u.request]], 'stop');
    case 'expired':
      return finish(['This button has expired: send the command again. /status shows what is stopped.'], 'stop');
    case 'already':
      return finish(['This button was used already. /status shows what is stopped.'], 'stop');
    case 'not-paused':
      return stopRefusedText('not-paused');
  }
}

/** A stop command that failed: what is not stored, and what still holds. `paused`: the pause of its first message is stored. */
export function stopFailedText(f: { readonly command: 'pause' | 'kill' | 'panic' | 'sell'; readonly code: string; readonly paused: boolean }): string {
  const head = `/${f.command} failed (${codeSlot(f.code)}):`;
  const buys = f.paused ? 'New buys are paused.' : 'New buys are stopped only until a restart.';
  switch (f.command) {
    case 'pause':
      return finish([`${head} it is NOT stored. New buys are stopped only until a restart. Send it again, or type .\\fomo kill at the PC.`], 'stop');
    case 'kill':
      return finish([`${head} KILL is NOT stored. ${buys} Send it again, or type .\\fomo kill at the PC.`], 'stop');
    case 'panic':
      return finish([`${head} nothing is sold by it. ${buys} Send it again.`], 'stop');
    case 'sell':
      return finish([`${head} nothing is sold by it. Send it again.`], 'stop');
    default:
      throw new FormatError('bad-slot', 'a stop command');
  }
}

/** A stop command ran, and its answer could not be stored: no claim about what is stored. */
export function stopReplyLostText(command: string, code: string): string {
  return finish([`The answer to /${codeSlot(command)} was lost (${codeSlot(code)}). /status shows what is stopped.`], 'stop');
}

/** A command that failed on a fault (its code, never the error's text). */
export function failedText(command: string, code: string): string {
  return finish([`/${codeSlot(command)} failed (${codeSlot(code)}). ${NOTHING_CHANGED}`], 'failed');
}

export function tapText(kind: 'expired' | 'unknown' | 'cancelled'): string {
  return finish([kind === 'cancelled' ? `Cancelled. ${NOTHING_CHANGED}` : 'This button has expired: send the command again.'], 'tap');
}

export function slowDownText(): string {
  return finish(['Slow down: too many commands or confirmed changes. Nothing was done; try again in a few minutes.'], 'slow');
}

const USAGE: Readonly<Record<string, string>> = Object.freeze({
  trades: '/trades or /trades <1-10>',
  why: '/why <order or position id>',
  set: '/set <group.name> <digits>',
  cancel: '/cancel <group.name>',
  resume: '/resume peak, /resume streak or /resume pause',
  sell: '/sell <position id>',
});

/** `stop`: the refused text was meant to stop something (telegram/commands.ts looksLikeStop). */
export function refusalText(reason: 'not-a-command' | 'unknown' | 'bad-args', name: string | null, stop = false): string {
  const nothing = stop ? ['Nothing was stopped.'] : [];
  if (reason !== 'bad-args' || name === null) {
    return finish(['Unknown command. /help lists them.', ...nothing], 'refusal');
  }
  const usage = Object.hasOwn(USAGE, name) ? USAGE[name] : `/${codeSlot(name)} takes no arguments`;
  return finish([`Usage: ${usage ?? ''}`, ...nothing], 'refusal');
}

// ---------------------------------------------------------------- alerts

const ALERTS: Readonly<Record<string, string>> = Object.freeze({
  // R6: the owner must know what it costs
  'decision-log-failed': 'The decision log cannot be written: new buys stop until a restart. Selling goes on.',
  'decision-line-refused': 'A decision line was refused by a filter and logged as a stub (/status counts them).',
  'config-clock-behind': 'An owner command ran with the clock behind the last change: it is dated at that change.',
  // the Telegram loop's own (step 8h part 3)
  'telegram-down': 'Telegram was unreachable for 30 minutes: new buys stop until it has been reachable for 5. Selling goes on.',
  'telegram-up': 'Telegram is reachable again: new buys may resume.',
  'telegram-poll-failing': 'The bot has not been able to read your messages for 10 minutes; at 30 new buys stop.',
  'alert-move-failed': 'An alert could not be stored for Telegram and was dropped (its code is in the decision log).',
  'telegram-conflict':
    'Another program is reading this bot\'s messages (a second copy, or the token leaked): this one stopped reading them and new buys stop. Stop the other copy, or make a new token with BotFather (/token) and put it on the server. To stop the bot, type .\\fomo kill at the PC.',
  'telegram-unauthorized':
    "Telegram refuses the bot's token: it can read and send nothing, and new buys stop. Selling goes on. To stop the bot, type .\\fomo kill at the PC.",
  'telegram-malformed': 'Telegram answered twice with something unreadable: new buys stop until it has been readable for 5 minutes.',
  'telegram-rate-limited': 'Telegram asked the bot to wait more than 10 minutes: new buys stop until it is reachable again.',
  'telegram-text-withheld': 'A reply was replaced by "text withheld": it failed the message rule.',
  'alert-queue-overflow': 'More than 500 alerts waited at once: the oldest of the least urgent were dropped.',
  'log-rotation-stopped': 'A log file has a date in the future, so old logs are not deleted. Delete the file with the wrong date in the log folder.',
  // the stop commands (PHASE3_DESIGN s.24.19)
  'owner-update-refused': 'A message was refused. Nothing ran: no stop, no sale. To stop the bot, type .\\fomo kill at the PC.',
  'pause-write-failed': 'A pause could not be stored: new buys are stopped only until a restart. Send /pause again, or type .\\fomo kill at the PC.',
  'kill-write-failed': 'KILL could not be stored: new buys are stopped only until a restart. Type .\\fomo kill at the PC.',
  // the exit loop (PHASE3_DESIGN s.24.23)
  'exits-blind-provider': 'The data server blocks the bot for about 15 minutes. It cannot sell until then. Restarting makes it worse.',
  'exits-blind-cluster': 'The data server did not prove which chain it is on. The bot cannot sell. If this stays for 10 minutes, restart it.',
  'exits-blind-slot': "The chain's clock is not visible. Paper sales stop until it is.",
  'exits-blind-pool': 'This coin cannot be priced now, so it cannot be sold. The bot keeps trying.',
  'exits-see-again': 'Every open position can be priced again.',
  'exit-honeypot': 'A test sale of this coin fails. Automatic sales of it wait until one works. /sell still tries.',
  'exit-blocked': 'Five tries to sell this position failed in a row. The bot keeps trying. /status shows more.',
  'approvals-stuck': 'The data server gave a false time of the chain for a while. Nothing can be bought or sold until you restart the bot.',
  'owner-order-gave-up':
    'Ten sales in a row failed, so your order for this position stopped. Its automatic sales may be off until the next day (Athens). /sell tries again at once.',
  'exit-rest-locked': 'Sold, but its account could not be closed yet: the rent stays locked. The bot keeps trying.',
  'exit-no-pool': 'The bot does not know where it bought this coin, so it cannot sell it.',
  'exit-loop-failed': 'The part that sells failed five times in a row. New buys are off until a restart. It keeps trying.',
  // the run loop and its breakers (s.24.26)
  'loop-late': 'The bot was more than 5 seconds late for 30 seconds, or its clock could not be read. No new buys until 10 minutes are normal. Selling goes on.',
  slept: 'The bot stood still for more than a minute (did the PC sleep?). No new buys for 15 minutes. Check /positions.',
  'restart-loop': 'The bot was started more than 3 times in 30 minutes, or it cannot count its starts. No new buys for 15 minutes.',
  'order-held-long': 'An order has been running for more than 5 minutes. The bot waits for it.',
  'disk-low': 'Less than 300 MB is free on the disk. New buys are stopped until you make room and lift the halt at the PC. Selling goes on.',
  'disk-unknown': 'The bot cannot see how much disk space is free. No new buys until it can. Selling goes on.',
  // the start and the stop (s.24.27)
  'bot-started': 'The bot has started (paper, no real money). New buys wait at least 5 minutes. /status shows more.',
  'bot-stopped': 'The bot is stopping. No position is open.',
  'bot-stopped-open': 'The bot is stopping. Positions may be open, and nobody watches them until it runs again. To sell them: start it and send /panic.',
  'telegram-off': 'No Telegram: the bot runs, but it can never buy and nobody can command it. To stop it: Ctrl+C.',
  'telegram-ended': 'The part that talks to Telegram ended. New buys stop until a restart. Selling goes on. To stop buying for good, type .\\fomo kill at the PC.',
  'recover-failed': 'Orders from before the restart could not be settled yet. The bot tries again within minutes. Nothing is sold twice.',
  'run-lock-lost': "The bot's lock file is gone or was replaced. The bot stops, so that two never run at once. Start it again.",
  uncaught: 'The bot met an error it does not know. It stops. Start it again.',
  'breaker-clear:resources': 'The bot runs normally again. New buys may start, unless something else stops them (/status).',
});

/** To the new owner, after a matching /pair (s.7). */
export function pairedText(): string {
  return finish(['Paired: this chat now controls the bot (paper). /help lists the commands.'], 'pair');
}

/** To the old owner, directly, when a claim moved the bot to another chat (s.31). */
export function repairedText(): string {
  return finish(['This bot was paired to another account with a code from the server. If that was not you, stop the bot at the server.'], 'pair');
}

/** To the owner, when a new pairing code waits at the server (s.31). */
export function pairCodeNoticeText(): string {
  return finish(['A new pairing code was made at the server: whoever sends it with /pair in the next 10 minutes takes over this bot. If that was not you, stop the bot at the server.'], 'pair');
}

/** The hourly count of what was ignored, per code only (s.7: never an id or a text). */
export function droppedText(counts: Readonly<Record<string, number>>): string {
  const items = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([code, n]) => `${codeSlot(code)} ${num(n)}`);
  return finish([listLine('Ignored in the last hour:', items, MESSAGE_MAX_CHARS)], 'dropped');
}

/** `position`: the one position the alert is about, in its typed slot (PHASE3_DESIGN s.24.9). */
export function alertText(a: { readonly code: string; readonly severity: string; readonly count: number; readonly position?: string | null }): string {
  const code = codeSlot(a.code);
  const count = a.count > 1 ? ` x${num(a.count)}` : '';
  const known = Object.hasOwn(ALERTS, code) ? ALERTS[code] : undefined;
  const position = a.position ?? null;
  const about = position === null ? [] : [`Position: ${idSlot('position', position)} (/why shows it)`];
  return finish([`Alert (${codeSlot(a.severity)}): ${code}${count}`, ...(known === undefined ? [] : [known]), ...about], 'alert');
}

/** What is sent instead of a text that failed (s.7): its kind and code, or the kind alone when the code fails too. */
export function withheldText(kind: 'alert' | 'reply', code: string): string {
  const named = `${kind} ${code} (text withheld)`;
  return typeof code === 'string' && CODE.test(code) && messageTextProblem(named) === null ? named : `${kind} (text withheld)`;
}
