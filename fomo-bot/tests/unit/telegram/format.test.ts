// The message templates (ENGINE_DESIGN s.7, s.17 8h, s.22.2 8h, s.22.4, s.28.2; step 8h part 2): every text the owner
// reads is built here from typed values, ASCII only, at most 1,000 characters, SOL shown from lamports exactly, a mint
// only as 4 + 4 characters, an order or position id only through its typed slot (its own grammar), never a seed or a
// nonce; /why fits one message for the largest trade; /status counts the decision log's stubs per kind (S13); the
// decision-log-failed alert says new buys stop until a restart (R6). Every text passes the outbox's own rule
// (core/redact.ts messageTextProblem), or the formatter refuses it (the caller sends the withheld text). Written
// before src/telegram/format.ts.
// Step 3k-5a (PHASE3_DESIGN s.24.23, C144): /status names the owner's orders that still run. Written before it. Readings:
// - R601: the bracket is a /panic's. A /sell is `/sell <id>` alone while its position is left; when that gave up a bracket
//   says so (`gave up` in it; the plan gives no exact words, so the test takes any bracket with those).
// - R602: "a line under KILL" is the very next line. An order that covers nothing any more is still named: `/panic (0 left)`.
// - R603: "everything else at its longest": every latch reason and every stub kind the source knows, the seven halts the paper
//   engine can set, and counts of six digits. Four lists of 200 characters each would not fit in 1,000 with the rest.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LATCH_REASONS } from '../../../src/app/faults.ts';
import { MESSAGE_MAX_CHARS, messageTextProblem } from '../../../src/core/redact.ts';
import { DECISION_KINDS } from '../../../src/ops/decision-log.ts';
import { BREAKER_NAMES } from '../../../src/risk/blocks.ts';
import {
  FormatError,
  failedText,
  notFoundText,
  ageText,
  alertText,
  confirmText,
  configOutcomeText,
  helpText,
  limitsText,
  pnlText,
  positionsText,
  refusalText,
  resumeOutcomeText,
  shortMint,
  slowDownText,
  solText,
  statusText,
  strategiesText,
  tapText,
  tradesText,
  whyOrderText,
  whyPositionText,
  withheldText,
  type ConfigOutcomeView,
  type PositionView,
  type StatusView,
  type TradeView,
  type WhyOrderView,
} from '../../../src/telegram/format.ts';

const NOW = 1_800_000_000_000;
const U64 = 2n ** 64n - 1n;
const MINT = 'So11111111111111111111111111111111111111112';
const ORDER = (n: number): string => `or_${n.toString(16).padStart(32, '0')}`;
const POSITION = (n: number): string => `ps_${n.toString(16).padStart(32, '0')}`;
const SEED = `sd_${'1'.padStart(32, '0')}`;
const NONCE = `cf_${'2'.padStart(32, '0')}`;
/** An own id whose body has no 0: a base58 run of 32 (core/rng.ts never makes one). */
const ADDRESS_LIKE_ORDER = `or_${'1'.repeat(32)}`;

/** Every text the formatter returns: ASCII, at most 1,000 characters, and passes the outbox's rule. */
function sendable(text: string): string {
  assert.equal(typeof text, 'string');
  assert.ok(text.length >= 1 && text.length <= MESSAGE_MAX_CHARS, `length ${text.length}`);
  assert.equal(messageTextProblem(text), null, text);
  return text;
}

function formatError(fn: () => unknown, code: 'bad-slot' | 'withheld'): void {
  assert.throws(fn, (e: unknown) => e instanceof FormatError && e.code === code && !/[0-9a-f]{32}/.test(e.message));
}

const STATUS: StatusView = Object.freeze({
  kill: false,
  paused: false,
  orders: [],
  halts: [],
  latched: [],
  telegramDown: false,
  paperSol: 550_000_000n,
  positions: 0,
  entriesToday: 0,
  entriesPerDay: 8,
  configVersion: 1,
  pending: 0,
  outbox: { queued: 0, overflow: 0, rejected: 0 },
  stubs: {},
  // step 3k-7b (PHASE3_DESIGN s.24.26, 4.2)
  facts: { breakers: [], chainSeen: true, cannotSell: [], records: { paused: 0, slow: 0, impossible: 0, notLater: 0 }, restarts: 0 },
});

function explanation(over: Partial<WhyOrderView> = {}): WhyOrderView {
  return {
    order: { id: ORDER(1), positionId: POSITION(1), kind: 'buy', status: 'landed', inAmount: 50_000_000n, minOut: 400_000n, maxSpend: 52_000_000n, quoteSlot: 1_005n },
    intent: { kind: 'entry', strategy: 'crowdflow', reasons: ['crowd:buyers-up'], inputs: { buyers5m: 12, fresh: true } },
    decision: { approved: true, stage: null, reasons: [], size: 50_000_000n, limitedBy: 'trade-pct', binding: null },
    fill: { status: 'landed', inAmount: 50_000_000n, outAmount: 410_000n, venueFee: 500_000n, networkFee: 15_000n, tip: 0n, rentPaid: 2_039_280n, rentRefunded: 0n, latencyMs: 2_400 },
    attempts: [
      { n: 1, outcome: 'rolled-fail', baseFee: 5_000n, priorityFee: 2_500n },
      { n: 2, outcome: 'landed', baseFee: 5_000n, priorityFee: 2_500n },
    ],
    costs: [
      { kind: 'venue-fee', lamports: 500_000n },
      { kind: 'base-fee', lamports: 10_000n },
      { kind: 'priority-fee', lamports: 5_000n },
      { kind: 'rent-paid', lamports: 2_039_280n },
    ],
    position: { id: POSITION(1), mint: MINT, status: 'open', tokenUnits: 410_000n, costBasis: 52_054_280n, realized: 0n },
    ...over,
  };
}

describe('the parts of a text: SOL, a short mint, an age, an id slot', () => {
  it('solText shows lamports exactly, trailing zeros dropped, never a float', () => {
    const cases: [bigint, string][] = [
      [0n, '0'],
      [1n, '0.000000001'],
      [61_500_000n, '0.0615'],
      [1_000_000_000n, '1'],
      [1_500_000_001n, '1.500000001'],
      [-1_500_000_000n, '-1.5'],
      [-1n, '-0.000000001'],
      [U64, '18446744073.709551615'],
      [-U64, '-18446744073.709551615'],
    ];
    for (const [v, text] of cases) {
      assert.equal(solText(v), text);
    }
    for (const bad of [1, 0.5, '1', null]) {
      assert.throws(() => solText(bad as unknown as bigint), TypeError);
    }
  });

  it('shortMint: the first 4 and last 4 characters of a base58 address of 32 to 44; anything else is a bad slot', () => {
    assert.equal(shortMint(MINT), 'So11..1112');
    assert.equal(shortMint('A'.repeat(32)), 'AAAA..AAAA');
    for (const bad of ['A'.repeat(31), 'A'.repeat(45), `${'A'.repeat(31)}0`, `${'A'.repeat(31)}l`, 'So11 1111111111111111111111111111111111112', 7]) {
      formatError(() => shortMint(bad as string), 'bad-slot');
    }
  });

  it('ageText: seconds, minutes, hours up to two days, then days; a negative age (a clock behind) is 0s', () => {
    const cases: [number, string][] = [
      [-5_000, '0s'],
      [0, '0s'],
      [59_999, '59s'],
      [60_000, '1m'],
      [3_599_999, '59m'],
      [3_600_000, '1h'],
      [172_799_999, '47h'],
      [172_800_000, '2d'],
    ];
    for (const [ms, text] of cases) {
      assert.equal(ageText(ms), text);
    }
  });

  it('an id reaches a text only through its typed slot: an order or position id of its own grammar, never a seed, a nonce, another kind or an address-like body', () => {
    const trade: TradeView = { orderId: ORDER(7), positionId: POSITION(7), kind: 'buy', status: 'landed', inAmount: 1n, outAmount: 2n, fees: 3n, updatedAt: NOW };
    const ok = sendable(tradesText([trade], NOW));
    assert.ok(ok.includes(ORDER(7)) && ok.includes(POSITION(7)));
    for (const bad of [SEED, NONCE, POSITION(7), `or_${'A'.repeat(32)}`, `${ORDER(7)}x`, ADDRESS_LIKE_ORDER, '', 'en_' + 'a'.repeat(40)]) {
      formatError(() => tradesText([{ ...trade, orderId: bad }], NOW), 'bad-slot');
    }
    for (const bad of [SEED, NONCE, ORDER(7)]) {
      formatError(() => tradesText([{ ...trade, positionId: bad }], NOW), 'bad-slot');
    }
  });
});

describe('the read-only replies (s.7)', () => {
  it('/help lists s.7\'s commands and the stop commands of step 3k-2 only', () => {
    const t = sendable(helpText());
    for (const c of ['/status', '/positions', '/pnl', '/limits', '/strategies', '/trades', '/why', '/set', '/rollback', '/cancel', '/resume', '/pause', '/kill', '/panic', '/sell']) {
      assert.ok(t.includes(c), c);
    }
    for (const never of ['/golive', '/withdraw', '/pair', '/unpause', '/clearkill']) {
      assert.ok(!t.includes(never), never);
    }
  });

  it('/status: KILL, pause, halts, the latch, Telegram, paper SOL, positions, entries, config, outbox, and the stub counts per kind (S13)', () => {
    const quiet = sendable(statusText(STATUS));
    assert.match(quiet, /KILL: off/);
    assert.match(quiet, /Paper SOL: 0\.55/);
    assert.match(quiet, /Log stubs: none/);
    const busy = sendable(
      statusText({
        ...STATUS,
        kill: true,
        paused: true,
        halts: ['peak-halt:paper', 'paper-ledger:paper'],
        latched: ['decision-log', 'storage'],
        telegramDown: true,
        positions: 3,
        entriesToday: 5,
        configVersion: 12,
        pending: 2,
        outbox: { queued: 4, overflow: 1, rejected: 2 },
        stubs: { order: 2, fill: 1, settle: 0 },
      }),
    );
    for (const part of ['KILL: ON', 'Pause: on', 'peak-halt:paper', 'paper-ledger:paper', 'decision-log', 'Telegram down: yes', 'Entries today: 5 of 8', 'version 12', '2 waiting', '4 queued', 'fill 1', 'order 2']) {
      assert.ok(busy.includes(part), part);
    }
    assert.ok(!busy.includes('settle 0'), 'a kind without stubs is not listed');
  });

  describe("/status: the owner's orders that still run (C144, step 3k-5a)", () => {
    type Order = StatusView['orders'][number];
    const panic = (left: number, gaveUp = 0): Order => ({ kind: 'panic', positionId: null, left, gaveUp });
    const sell = (n: number, gaveUp = 0): Order => ({ kind: 'sell', positionId: POSITION(n), left: 1 - gaveUp, gaveUp });
    const linesOf = (orders: readonly Order[], more: Partial<StatusView> = {}): readonly string[] => sendable(statusText({ ...STATUS, ...more, orders })).split('\n');

    it('none: no such line, and the text as it was before the step (P: the label with "none")', () => {
      assert.equal(
        sendable(statusText(STATUS)),
        ['Status (paper)', 'KILL: off | Pause: off', 'Halts: none', 'Entries latched: none', 'Telegram down: no', 'Paper SOL: 0.55', 'Positions: 0 active | Entries today: 0 of 8', 'Config: version 1, 0 waiting', 'Outbox: 0 queued, 0 dropped, 0 rejected', 'Log stubs: none', 'Buys stopped by: none', 'Chain seen: yes', 'Cannot be sold now: none', 'Records: paused 0, slow 0, impossible 0, late 0', 'Starts in the 30 min before this one: 0'].join('\n'),
      );
    });

    it('one more line right under KILL, word for word, and no other line changed (R602; P: "0 gave up")', () => {
      const before = linesOf([]);
      const cases: readonly (readonly [readonly Order[], string])[] = [
        [[panic(2, 1)], 'Selling by your order: /panic (2 left, 1 gave up)'],
        [[panic(3)], 'Selling by your order: /panic (3 left)'],
        [[panic(0, 4)], 'Selling by your order: /panic (0 left, 4 gave up)'],
        [[panic(0)], 'Selling by your order: /panic (0 left)'],
        [[sell(1)], `Selling by your order: /sell ${POSITION(1)}`],
        [[panic(2, 1), sell(7)], `Selling by your order: /panic (2 left, 1 gave up), /sell ${POSITION(7)}`],
        [[sell(1), panic(1), sell(2)], `Selling by your order: /sell ${POSITION(1)}, /panic (1 left), /sell ${POSITION(2)}`],
      ];
      for (const [orders, want] of cases) {
        const got = linesOf(orders);
        assert.equal(got[2], want);
        assert.deepEqual(got.filter((_l, i) => i !== 2), before);
      }
    });

    it('a /panic and three /sell, one of which gave up: all four on the line, and the one says so (R601; P: a /sell that gave up shown as selling)', () => {
      const line = linesOf([panic(2, 1), sell(1), sell(2, 1), sell(3)])[2] ?? '';
      const rest = line.replace(/ \([^()]*gave up\)(?=, \/sell ps_0*3$)/, '');
      assert.notEqual(rest, line, line);
      assert.equal(rest, `Selling by your order: /panic (2 left, 1 gave up), /sell ${POSITION(1)}, /sell ${POSITION(2)}, /sell ${POSITION(3)}`);
    });

    it('at most 200 characters: what does not fit is counted (P: no bound)', () => {
      const line = linesOf([panic(1), ...Array.from({ length: 9 }, (_v, i) => sell(i + 1))])[2] ?? '';
      assert.ok(line.length <= 200, `${line.length}`);
      const shown = line.match(/\/sell /g)?.length ?? 0;
      assert.ok(shown >= 3, line);
      assert.ok(line.endsWith(` +${9 - shown} more`), line);
    });

    it('fits one message with everything else at its longest (R603)', () => {
      const longest = statusText({
        ...STATUS,
        kill: true,
        paused: true,
        orders: [panic(8, 8), ...Array.from({ length: 4 }, (_v, i) => sell(i + 1, 1))],
        halts: ['clock-chain:paper', 'clock-wall-mono:paper', 'daily-stop-twice:paper', 'day-state-error:paper', 'disk-db', 'paper-ledger:paper', 'peak-halt:paper'],
        latched: LATCH_REASONS,
        telegramDown: true,
        paperSol: U64,
        positions: 999_999,
        entriesToday: 999_999,
        entriesPerDay: 999_999,
        configVersion: 999_999,
        pending: 999_999,
        outbox: { queued: 999_999, overflow: 999_999, rejected: 999_999 },
        stubs: Object.fromEntries(DECISION_KINDS.map((k) => [k, 999_999])),
        facts: {
          breakers: BREAKER_NAMES.map((b) => b.toLowerCase().replaceAll('_', '-')),
          chainSeen: false,
          cannotSell: [1, 2, 3, 4].map(POSITION),
          records: { paused: 999_999, slow: 999_999, impossible: 999_999, notLater: 999_999 },
          restarts: 999_999,
        },
      });
      assert.ok(sendable(longest).length <= MESSAGE_MAX_CHARS, `${longest.length}`);
      assert.ok(longest.includes('KILL: ON') && longest.includes('Selling by your order: /panic (8 left, 8 gave up)'));
      // step 3k-7b, test 23: what stops the buys always fits, on its one line of at most 100 characters
      const stops = longest.split('\n').find((l) => l.startsWith('Buys stopped by: '));
      assert.ok(stops !== undefined && stops.length <= 100 && /^Buys stopped by: data-stale, fomo-signal, .* \+[0-9]+ more$/.test(stops), longest);
    });

    it('a /sell says so only when its position gave up, in these words', () => {
      const line = (gaveUp: number): string => statusText({ ...STATUS, orders: [{ ...sell(1), left: 1 - gaveUp, gaveUp }] }).split('\n')[2] ?? '';
      assert.equal(line(0), `Selling by your order: /sell ${POSITION(1)}`);
      assert.equal(line(1), `Selling by your order: /sell ${POSITION(1)} (0 left, 1 gave up)`);
    });

    it("an id that is no position's, or none for a /sell, and a count that is no whole number are refused, never shown", () => {
      for (const positionId of [null, '', ORDER(1), SEED, NONCE, `ps_${'1'.repeat(32)}`, `${POSITION(1)}x`]) {
        formatError(() => statusText({ ...STATUS, orders: [{ ...sell(1), positionId }] }), 'bad-slot');
      }
      for (const wrong of [1.5, Number.NaN, '2', null, undefined]) {
        formatError(() => statusText({ ...STATUS, orders: [{ ...panic(1), left: wrong as number }] }), 'bad-slot');
      }
    });
  });

  it('/positions: each with its id (for /why), a short mint, strategy, status, tokens, basis and age; at most what fits, then how many more', () => {
    const p = (n: number): PositionView => ({ id: POSITION(n), mint: MINT, strategy: 'momentum', status: 'open', tokenUnits: U64, costBasis: U64, openedAt: NOW - 90_000 });
    assert.match(sendable(positionsText([], NOW)), /No open positions/);
    const one = sendable(positionsText([p(1)], NOW));
    assert.ok(one.includes(POSITION(1)) && one.includes('So11..1112') && one.includes('momentum') && one.includes('1m') && !one.includes(MINT));
    const many = sendable(positionsText(Array.from({ length: 40 }, (_v, i) => p(i + 1)), NOW));
    assert.match(many, /\(\d+ more\)/);
  });

  it('/pnl: paper SOL, deposits, realized, fees, the day\'s equity and the peak', () => {
    const t = sendable(
      pnlText({ sol: 500_000_000n, deposits: 550_000_000n, withdrawals: 0n, realized: -12_500_000n, openCost: 52_054_280n, fees: { venue: 500_000n, network: 15_000n, failed: 7_500n, tips: 0n }, dayStart: 560_000_000n, lastEquity: 552_000_000n, peak: null, dailyStopStreak: 1 }),
    );
    for (const part of ['0.5', '0.55', '-0.0125', '0.052054280'.replace(/0+$/, ''), 'peak: none', 'streak: 1']) {
      assert.ok(t.includes(part), part);
    }
    sendable(pnlText({ sol: U64, deposits: U64, withdrawals: U64, realized: -U64, openCost: U64, fees: { venue: U64, network: U64, failed: U64, tips: U64 }, dayStart: U64, lastEquity: U64, peak: U64, dailyStopStreak: 999 }));
  });

  it('/limits: the risk, exit and paper values by name, and what waits with when it applies', () => {
    const values = Array.from({ length: 22 }, (_v, i) => ({ path: `risk.someLongTunableName${i}`, value: i % 2 === 0 ? U64 : Number.MAX_SAFE_INTEGER }));
    const t = sendable(limitsText({ values, pending: [{ path: 'risk.entriesPerDay', to: 12, applyAt: NOW + 3 * 3_600_000 }], now: NOW }));
    assert.ok(t.includes('Waiting (/cancel <name>):\nrisk.entriesPerDay -> 12 in 3h'), 'what waits always shows, before the values');
    const small = sendable(limitsText({ values: [{ path: 'risk.entriesPerDay', value: 8 }], pending: [], now: NOW }));
    assert.match(small, /risk\.entriesPerDay 8/);
    assert.match(small, /Nothing waits/);
  });

  it('/strategies: each mode, and a strategy pause or off in force', () => {
    const t = sendable(
      strategiesText([
        { id: 'crowdflow', mode: 'paper', paused: false, off: false },
        { id: 'momentum', mode: 'off', paused: true, off: false },
        { id: 'launch', mode: 'live', paused: false, off: true },
      ]),
    );
    assert.match(t, /crowdflow: paper/);
    assert.match(t, /momentum: off \(paused\)/);
    assert.match(t, /launch: live \(switched off\)/);
  });

  it('/trades: newest first as given, one line each; none says so', () => {
    assert.match(sendable(tradesText([], NOW)), /No trades yet/);
    const lines: TradeView[] = Array.from({ length: 10 }, (_v, i) => ({ orderId: ORDER(i + 1), positionId: POSITION(i + 1), kind: 'sell', status: i % 2 === 0 ? 'landed' : 'failed', inAmount: U64, outAmount: i % 2 === 0 ? U64 : null, fees: U64, updatedAt: NOW - i * 60_000 }));
    const t = sendable(tradesText(lines, NOW));
    assert.ok(t.indexOf(ORDER(1)) < t.indexOf(ORDER(2)));
  });
});

describe('/why: one trade in one message (s.7)', () => {
  it('an order: its kind and status, the plan, the fill, the attempts, the costs, the position after, the decision and the intent', () => {
    const t = sendable(whyOrderText(explanation(), NOW));
    for (const part of [ORDER(1), POSITION(1), 'buy landed', 'So11..1112', 'rolled-fail', 'landed', 'crowd:buyers-up', 'buyers5m=12', 'trade-pct', '0.05', '0.002039280'.replace(/0+$/, '')]) {
      assert.ok(t.includes(part), part);
    }
    assert.ok(!t.includes(MINT));
  });

  it('the largest trade fits one message: u64 amounts, 3 attempts, every cost kind, 16 long reasons, 32 inputs; the money lines come first and the lists are cut with how many are left', () => {
    // 63 characters: the longest code the secret filter passes (64 base64url characters in a row are key-like)
    const long = (i: number): string => `r${i}-${'abc-'.repeat(16)}`.slice(0, 63);
    const e = explanation({
      order: { id: ORDER(9), positionId: POSITION(9), kind: 'sell', status: 'landed', inAmount: U64, minOut: U64, maxSpend: U64, quoteSlot: U64 },
      intent: { kind: 'exit', strategy: 'launch', reasons: Array.from({ length: 16 }, (_v, i) => long(i)), inputs: Object.fromEntries(Array.from({ length: 32 }, (_v, i) => [`inputNumber${i}`, Number.MAX_SAFE_INTEGER])) },
      decision: { approved: false, stage: 'risk-check-with-a-long-stage-name', reasons: Array.from({ length: 16 }, (_v, i) => long(i + 16)), size: U64, limitedBy: 'limit-by-'.repeat(7), binding: 'binding-'.repeat(8).slice(0, 63) },
      fill: { status: 'landed', inAmount: U64, outAmount: U64, venueFee: U64, networkFee: U64, tip: U64, rentPaid: U64, rentRefunded: U64, latencyMs: 2_147_483_647 },
      attempts: [1, 2, 3].map((n) => ({ n, outcome: 'below-min-out', baseFee: U64, priorityFee: U64 })),
      costs: (['venue-fee', 'base-fee', 'priority-fee', 'tip', 'rent-paid', 'rent-refunded'] as const).map((kind) => ({ kind, lamports: U64 })),
      position: { id: POSITION(9), mint: MINT, status: 'closed', tokenUnits: U64, costBasis: U64, realized: -U64 },
    });
    const t = sendable(whyOrderText(e, NOW));
    for (const part of [ORDER(9), 'Fill:', 'Costs (SOL):', 'Position after:', '18446744073.709551615']) {
      assert.ok(t.includes(part), part);
    }
    assert.match(t, /\+\d+ more/);
  });

  it('a waiting order has no fill yet; an input that is not a plain number, flag or short label is not shown (counted)', () => {
    const t = sendable(whyOrderText(explanation({ fill: null, attempts: [], costs: [], intent: { kind: 'entry', strategy: null, reasons: [], inputs: { label: 'ok-label', weird: 'Has Spaces', big: 1.5, n: null } } }), NOW));
    assert.match(t, /Fill: none yet/);
    assert.match(t, /\nReasons: none\n/, 'an empty list says none');
    assert.ok(t.includes('label=ok-label') && t.includes('big=1.5') && t.includes('n=null') && !t.includes('Has Spaces'));
    assert.match(t, /1 hidden/);
  });

  it('a text that would carry a 32-hex run, an address or a secret is withheld, never sent (a code from the database is not trusted)', () => {
    const phrase = [...Array.from({ length: 11 }, () => 'abandon'), 'about']; // twelve BIP39 words in a row
    for (const reasons of [[`seed-${'a'.repeat(32)}`], [`x${'b'.repeat(32)}`], ['a'.repeat(44)], phrase]) {
      formatError(() => whyOrderText(explanation({ intent: { kind: 'entry', strategy: 'crowdflow', reasons, inputs: {} } }), NOW), 'withheld');
    }
    formatError(() => whyOrderText(explanation({ intent: { kind: 'entry', strategy: 'crowdflow', reasons: ['Not A Code'], inputs: {} } }), NOW), 'bad-slot');
    formatError(() => whyOrderText(explanation({ order: { ...explanation().order, id: SEED } }), NOW), 'bad-slot');
    formatError(() => whyOrderText(explanation({ position: { ...explanation().position, mint: 'not-a-mint' } }), NOW), 'bad-slot');
  });

  it('a slot that cannot hold its value is refused: a tunable\'s name, a number that is no whole number, an order whose position is another; an input under a bad key is hidden', () => {
    for (const path of ['risk', 'Risk.x', 'risk.', `risk.${'a'.repeat(60)}`, 'risk.a b', 'ri']) {
      formatError(() => limitsText({ values: [{ path, value: 1 }], pending: [], now: NOW }), 'bad-slot');
    }
    for (const value of [1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      formatError(() => limitsText({ values: [{ path: 'risk.entriesPerDay', value }], pending: [], now: NOW }), 'bad-slot');
    }
    formatError(() => whyOrderText(explanation({ position: { ...explanation().position, id: POSITION(2) } }), NOW), 'bad-slot');
    const t = sendable(whyOrderText(explanation({ intent: { kind: 'entry', strategy: null, reasons: [], inputs: { '1bad': 1, 'with space': 2, good: 3 } } }), NOW));
    assert.ok(t.includes('good=3') && !t.includes('1bad') && t.includes('(2 hidden)'));
  });

  it('a position: its summary and its orders, newest last, each id for /why; many orders are cut with how many are left', () => {
    const position = { id: POSITION(3), mint: MINT, strategy: 'crowdflow' as const, status: 'exiting' as const, tokenUnits: 5n, costBasis: 6n, realized: -7n, openedAt: NOW - 7_200_000 };
    const one = sendable(whyPositionText({ position, orders: [{ id: ORDER(1), kind: 'buy', status: 'landed' }], earlier: 0 }, NOW));
    assert.ok(one.includes(POSITION(3)) && one.includes(ORDER(1)) && one.includes('2h') && !one.includes('earlier)'));
    const thirty = Array.from({ length: 30 }, (_v, i) => ({ id: ORDER(i + 1), kind: 'sell' as const, status: 'failed' as const }));
    const many = sendable(whyPositionText({ position, orders: thirty, earlier: 0 }, NOW));
    assert.ok(many.includes(ORDER(30)), 'the newest is shown');
    const cut = Number(/\((\d+) earlier\)/.exec(many)?.[1]);
    assert.equal(cut + (many.match(/or_/g) ?? []).length, 30, 'every order is shown or counted');
    const unread = sendable(whyPositionText({ position, orders: thirty, earlier: 100 }, NOW));
    assert.match(unread, /Orders \(130,/);
    assert.equal(Number(/\((\d+) earlier\)/.exec(unread)?.[1]), cut + 100, 'the orders not read are counted too');
    assert.match(sendable(whyPositionText({ position, orders: thirty.slice(0, 2), earlier: 1 }, NOW)), /\(1 earlier\)$/);
    // every count of orders and of orders not read fits, and every order is shown or counted
    for (let n = 1; n <= 30; n += 1) {
      for (const earlier of [0, 1, 9, 10, 99, 100, 999, 1_000]) {
        const text = sendable(whyPositionText({ position, orders: thirty.slice(0, n), earlier }, NOW));
        const counted = Number(/\((\d+) earlier\)$/.exec(text)?.[1] ?? 0);
        assert.equal(counted + (text.match(/or_/g) ?? []).length, n + earlier, `${n} and ${earlier}`);
      }
    }
    // and at every margin: lines one character longer each time, so some last line fits only without its note (from 3
    // letters: twelve 'sell' lines whose status is one or two letters are twelve BIP39 words in a row, withheld)
    for (let k = 3; k <= 22; k += 1) {
      const orders = thirty.map((o) => ({ ...o, status: 'f'.repeat(k) }));
      for (let n = 10; n <= 25; n += 1) {
        for (const earlier of [1, 999]) {
          const text = sendable(whyPositionText({ position, orders: orders.slice(0, n), earlier }, NOW));
          assert.equal(Number(/\((\d+) earlier\)$/.exec(text)?.[1]) + (text.match(/or_/g) ?? []).length, n + earlier);
        }
      }
    }
    const two = sendable(whyPositionText({ position, orders: thirty.slice(0, 2), earlier: 5 }, NOW));
    assert.match(two, /\(5 earlier\)$/);
    assert.match(sendable(whyPositionText({ position, orders: [], earlier: 0 }, NOW)), /No orders/);
  });

  it('an unknown id says so and where the ids are; a failed command names its code and that nothing changed', () => {
    assert.match(sendable(notFoundText('order')), /No such order/);
    assert.match(sendable(notFoundText('position')), /No such position/);
    assert.equal(sendable(failedText('status', 'error:storage-busy')), '/status failed (error:storage-busy). Nothing changed.');
    formatError(() => failedText('status', 'Not A Code'), 'bad-slot');
  });
});

describe('confirmations and outcomes (s.7, s.17.15)', () => {
  it('the confirmation says what a tap will do and that it lasts 60 s; never the nonce', () => {
    const set = sendable(confirmText({ kind: 'set', path: 'risk.entriesPerDay', from: 8, to: 4n }));
    assert.ok(set.includes('risk.entriesPerDay') && set.includes('8') && set.includes('4') && set.includes('60 s') && !set.includes('cf_'));
    assert.match(sendable(confirmText({ kind: 'rollback' })), /[Rr]oll back/);
    assert.match(sendable(confirmText({ kind: 'resume', which: 'peak' })), /peak/);
    assert.match(sendable(confirmText({ kind: 'resume', which: 'streak' })), /two daily stops/);
  });

  it('a config outcome says what applied, what waits and when, what was cancelled, kept, demoted and restarted, and a clock behind', () => {
    const o: ConfigOutcomeView = {
      kind: 'done',
      at: NOW,
      clockBehind: true,
      versionId: 7,
      applied: [{ path: 'risk.entriesPerDay', from: 8, to: 4 }],
      pending: [{ path: 'exits.trailBps', to: 4_000, applyAt: NOW + 86_400_000 }],
      cancelled: ['risk.openPositions'],
      kept: ['paper.pFailBps'],
      demoted: ['momentum'],
      restarted: ['launch'],
    };
    const t = sendable(configOutcomeText('set', o, NOW));
    for (const part of ['version 7', 'risk.entriesPerDay 8 -> 4', 'exits.trailBps -> 4000 in 24h', '/cancel exits.trailBps', 'risk.openPositions', 'paper.pFailBps', 'momentum', 'launch', 'clock']) {
      assert.ok(t.includes(part), part);
    }
    assert.match(sendable(configOutcomeText('cancel', { ...o, versionId: null, applied: [], pending: [], kept: [], demoted: [], restarted: [], clockBehind: false }, NOW)), /Cancelled: risk\.openPositions/);
    assert.match(sendable(configOutcomeText('set', { kind: 'refused', reason: 'out-of-bounds' }, NOW)), /out-of-bounds/);
    assert.match(sendable(configOutcomeText('rollback', { kind: 'error', code: 'error:storage-busy' }, NOW)), /Nothing changed/);
  });

  it('a resume outcome: lifted, or why not (each refusal its own words), or an error', () => {
    assert.match(sendable(resumeOutcomeText({ kind: 'resumed', which: 'peak', at: NOW })), /lifted/);
    for (const reason of ['not-halted', 'jump-held', 'equity-unknown', 'observe-first'] as const) {
      sendable(resumeOutcomeText({ kind: 'refused', reason }));
    }
    assert.notEqual(resumeOutcomeText({ kind: 'refused', reason: 'jump-held' }), resumeOutcomeText({ kind: 'refused', reason: 'observe-first' }));
    assert.match(sendable(resumeOutcomeText({ kind: 'error', code: 'error:storage' })), /Nothing changed/);
  });

  it('a press that did nothing: expired asks to send the command again; cancelled; slow down', () => {
    assert.match(sendable(tapText('expired')), /send the command again/);
    assert.match(sendable(tapText('unknown')), /send the command again/);
    assert.match(sendable(tapText('cancelled')), /Nothing changed/);
    assert.match(sendable(slowDownText()), /[Ss]low down/);
  });

  it('a refused command names the command and its usage, never the text', () => {
    assert.match(sendable(refusalText('unknown', null)), /\/help/);
    assert.match(sendable(refusalText('not-a-command', null)), /\/help/);
    for (const name of ['trades', 'why', 'set', 'cancel', 'resume', 'status'] as const) {
      assert.match(sendable(refusalText('bad-args', name)), new RegExp(`/${name}`));
    }
  });
});

describe('alerts (s.7, R6)', () => {
  it('decision-log-failed says new buys stop until a restart and selling goes on (R6)', () => {
    const t = sendable(alertText({ code: 'decision-log-failed', severity: 'warn', count: 1 }));
    assert.match(t, /new buys stop until a restart/i);
    assert.match(t, /[Ss]elling goes on/);
  });

  it("the run loop's seven say what they mean, word for word, and can be sent (PHASE3_DESIGN s.24.26, 3.3)", () => {
    const texts: readonly (readonly [code: string, severity: string, words: string])[] = [
      ['loop-late', 'warn', 'The bot was more than 5 seconds late for 30 seconds, or its clock could not be read. No new buys until 10 minutes are normal. Selling goes on.'],
      ['slept', 'warn', 'The bot stood still for more than a minute (did the PC sleep?). No new buys for 15 minutes. Check /positions.'],
      ['restart-loop', 'warn', 'The bot was started more than 3 times in 30 minutes, or it cannot count its starts. No new buys for 15 minutes.'],
      ['order-held-long', 'warn', 'An order has been running for more than 5 minutes. The bot waits for it.'],
      ['disk-low', 'warn', 'Less than 300 MB is free on the disk. New buys are stopped until you make room and lift the halt at the PC. Selling goes on.'],
      ['disk-unknown', 'warn', 'The bot cannot see how much disk space is free. No new buys until it can. Selling goes on.'],
      ['breaker-clear:resources', 'info', 'The bot runs normally again. New buys may start, unless something else stops them (/status).'],
    ];
    for (const [code, severity, words] of texts) {
      assert.equal(sendable(alertText({ code, severity, count: 1 })), `Alert (${severity}): ${code}\n${words}`);
      assert.match(sendable(alertText({ code, severity, count: 12 })), / x12\n/);
    }
  });

  it('any other alert names its code and severity, and its count when coalesced', () => {
    assert.match(sendable(alertText({ code: 'config-clock-behind', severity: 'warn', count: 1 })), /config-clock-behind/);
    assert.match(sendable(alertText({ code: 'error:paper-look-ahead', severity: 'bug', count: 3 })), /x3/);
    assert.match(sendable(alertText({ code: 'error:paper-look-ahead', severity: 'bug', count: 2 })), /x2/);
    assert.doesNotMatch(sendable(alertText({ code: 'error:paper-look-ahead', severity: 'bug', count: 1 })), /x1/);
    formatError(() => alertText({ code: `x${'c'.repeat(32)}`, severity: 'bug', count: 1 }), 'withheld');
    formatError(() => alertText({ code: 'Not A Code', severity: 'bug', count: 1 }), 'bad-slot');
  });

  it('the withheld text names the kind and a code that passes, else the kind alone', () => {
    assert.equal(sendable(withheldText('alert', 'paper-run')), 'alert paper-run (text withheld)');
    assert.equal(sendable(withheldText('reply', 'why')), 'reply why (text withheld)');
    assert.equal(sendable(withheldText('alert', `seed-${'d'.repeat(32)}`)), 'alert (text withheld)');
    assert.equal(sendable(withheldText('alert', 'Bad Code')), 'alert (text withheld)');
  });
});
