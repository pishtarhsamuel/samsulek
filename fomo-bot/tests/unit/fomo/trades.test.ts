// fomo/trades.ts (step 3g-3, PHASE3_DESIGN s.20.1, s.20.4, s.20.5, s.20.10 "DECODE", s.20.12, s.20.15, s.20.19): tradeOf
// turns one parsed FOMO note into its family, router, legs and counts. Written from the design text before the code
// existed (D14). Every note is built by tests/unit/fomo/flow-fixtures.ts, read by the real chain/decode.ts and parsed by
// the real ingest/logs.ts; the tags are app/tags.ts's under a synthetic key. Synthetic keys only: no live payload, no
// person's or coin's address (D13). Answers are compared whole, so a missing or an extra field fails. The random trees
// and the hostile inputs are in tests/property/fomo/trades.property.test.ts.
//
// Each "P:" is a planted bug of s.20.19's 3g-3 list that the test is aimed at.
//
// Readings of points s.20 leaves open, each decided to fail closed (for the main session to answer):
// - R23 a PumpSwap leg is always `quote: 'pending'` here, with `mint` null and `pool` set. Its quote amount (a buy's
//   quote_amount_in, a sell's user_quote_amount_out) is in `quoteAmount`, never in `lamports`: until the pool is known
//   nobody may read it as SOL. The reader (3g-4) moves it to `lamports` when the pool's quote is WSOL.
// - R24 at most one of `lamports` and `quoteAmount` is set. A SOL curve leg has `quoteAmount` null whatever the event's
//   quote_amount says; a non-SOL one has `lamports` null whatever its sol_amount says. "Non-SOL" is any non-zero quote
//   mint, WSOL's included (s.20.5 L7 as written). The quote mint itself is not handed on.
// - R25 a size-incomplete leg (L6) has `tokens`, `lamports` and `quoteAmount` all null, on SOL and non-SOL curves; its
//   `quote`, `side`, `mint` and tag stay.
// - R26 a failed note hands out no leg and is outside `decode` ({0, 0}), but keeps its family, router, `truncated`,
//   `undecodedLegs` and `venue` counts (health numbers). Only its signature is tagged, never a user (D13).
// - R27 a broken note reads nothing past `broken`: its venue counts and `undecodedLegs` are 0. `decode` is {1, 0} when
//   the note succeeded and {0, 0} when it failed (s.20.10: "one per successful 'unknown'-family note"). The same holds
//   for a truncated or unknown-event note.
// - R28 `zeroFee` is true only on a single-hop curve leg with both fees 0 (SOL or not, sized or not): never on a multi
//   leg, never on a pool leg.
// - R29 L2's "holds 2 or more trade events" counts trade discriminators, decoded or not; its third test holds for any
//   pump.fun frame with a PumpSwap frame anywhere above it, with or without an event of its own.
// - R30 `noUser` is 'router' for every leg of an okx-router note, an off-curve user included (L4 before L5), and no user
//   is tagged for a no-user leg.
// - R31 legs are in frame (invoke) order, then line order.
// - R32 a zero amount is an amount: 0n is a set size for DECODE, not a missing one.
// - R33 a tagger's throw leaves tradeOf as it is (the reader counts the note unreadable): no leg without its tag.
// - R34 `tradeOf` is the module's only run-time export (and TRADE_RULES since P147).
//
// Changed for review R4 part 1 (s.21.20, P147), before its code: a successful note with more than 32 decoded trades is
// over the limit: no leg, 1 leg and 0 decoded for DECODE, no user looked at. Planted bugs: 32 already over (>= for >);
// the limit on trade discriminators and not on decoded trades, or on the legs a failed note never hands out; the first
// 32 legs handed out; the tags made before the legs are thrown away; decode {33, 33} or {33, 0}.
// - R356: an over-limit note keeps its family, router, `truncated`, `undecodedLegs` and `venue` counts: they are health
//   numbers and cost no curve check. A trade that did not decode is no decoded trade and does not count to the 32.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTagger } from '../../../src/app/tags.ts';
import type { LogsNote } from '../../../src/chain/ws.ts';
import { base58Exact, base58Of, base64Of, base64UrlOf, hexOf } from '../../../src/core/encode.ts';
import type { Address, Slot } from '../../../src/core/solana.ts';
import type { Tag, TagDomain, Tagger } from '../../../src/core/tags.ts';
import type { Lamports, TokenUnits } from '../../../src/core/units.ts';
import { TRADE_RULES, tradeOf, type FomoLeg, type FomoTrade, type NoteMeta, type NoUser, type Router } from '../../../src/fomo/trades.ts';
import * as tradesFile from '../../../src/fomo/trades.ts';
import { parseLogs, type ParsedLogs } from '../../../src/ingest/logs.ts';
import { WSOL } from '../../../src/venues/programs.ts';
import {
  CPMM_SWAP,
  DFLOW_LINE,
  DFLOW_TWO_PART,
  ERR_6001,
  FLOW_MINT,
  FLOW_POOL,
  FLOW_USER,
  LAUNCHLAB_TRADE,
  MULTI_HOP,
  MULTI_HOP_SHAPES,
  ZERO32,
  accClose,
  accInit,
  addr,
  buyEvent,
  curveTrade,
  dataLine,
  foreignEvent,
  frame,
  hopMint,
  hopPool,
  knownEvent,
  metaOf,
  note,
  noteLines,
  otherProgram,
  poolTrade,
  programId,
  sellEvent,
  synth,
  synthOffCurve,
  synthOnCurve,
  synthSig,
  topLevel,
  trade35End,
  tradeEvent,
  venueFrame,
  type FrameSpec,
  type NoteItem,
  type NoteSpec,
  type TradeSpec,
  type Who,
} from './flow-fixtures.ts';
import { SELL_DEFAULTS, TRADE_DEFAULTS } from '../venues/event-layouts.ts';
import { isDeepFrozen, show } from '../venues/layouts.ts';

// ---------------------------------------------------------------- the types (s.20.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type SameKeys<A, B> = Same<keyof A, keyof B>;
interface ContractLeg {
  readonly venue: 'pump-curve' | 'pumpswap';
  readonly side: 'buy' | 'sell';
  readonly mint: Address | null;
  readonly pool: Address | null;
  readonly userTag: Tag | null;
  readonly noUser: 'router' | 'pda' | null;
  readonly tokens: TokenUnits | null;
  readonly lamports: Lamports | null;
  readonly quoteAmount: bigint | null;
  readonly quote: 'sol' | 'other' | 'pending';
  readonly hop: 'single' | 'multi';
  readonly zeroFee: boolean;
  readonly sizeComplete: boolean;
  readonly newer: boolean;
}
interface ContractTrade {
  readonly sigTag: Tag;
  readonly slot: Slot;
  readonly monoMs: number;
  readonly late: boolean;
  readonly failed: boolean;
  readonly family: 'pump' | 'other' | 'unknown';
  readonly router: 'dflow' | 'okx-router' | 'jupiter-v6' | 'direct' | 'other';
  readonly truncated: boolean;
  /** P147 */
  readonly overLimit: boolean;
  readonly legs: readonly ContractLeg[];
  readonly undecodedLegs: number;
  readonly venue: {
    readonly unknown: { readonly pump: number; readonly pumpswap: number };
    readonly newer: { readonly pump: number; readonly pumpswap: number };
    readonly known: number;
  };
  readonly decode: { readonly legs: number; readonly decoded: number };
}
interface ContractMeta {
  readonly slot: Slot;
  readonly monoMs: number;
  readonly late: boolean;
  readonly failed: boolean;
  readonly signatureBytes: Uint8Array;
}
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<FomoLeg, ContractLeg>,
  true satisfies SameKeys<FomoLeg, ContractLeg>,
  true satisfies Same<FomoTrade, ContractTrade>,
  true satisfies SameKeys<FomoTrade, ContractTrade>,
  true satisfies Same<NoteMeta, ContractMeta>,
  true satisfies SameKeys<NoteMeta, ContractMeta>,
  true satisfies Same<Router, ContractTrade['router']>,
  true satisfies Same<NoUser, 'router' | 'pda'>,
  true satisfies Same<Parameters<typeof tradeOf>, [NoteMeta, ParsedLogs, Tagger]>,
  true satisfies Same<ReturnType<typeof tradeOf>, FomoTrade>,
];

// ---------------------------------------------------------------- driving tradeOf

const TAGGER = createTagger(synth('trades-tag-key', 1));
const userTag = (user: Uint8Array): Tag => TAGGER.tag('user', user);
/** OKX's shared account in every fixture: off the curve, as live (VERIFIED_FACTS s.19). */
const SHARED = synthOffCurve('okx-shared', 1);
const USER_2 = synthOnCurve('flow-user', 2);

const readNote = (n: LogsNote, o: { readonly monoMs?: number; readonly late?: boolean } = {}, tagger: Tagger = TAGGER): FomoTrade => tradeOf(metaOf(n, o), parseLogs(n.logs), tagger);
const read = (s: NoteSpec): FomoTrade => readNote(note(s));

const NO_VENUE: FomoTrade['venue'] = { unknown: { pump: 0, pumpswap: 0 }, newer: { pump: 0, pumpswap: 0 }, known: 0 };
/** The whole answer for a note: these fields, and s.20.1's defaults for an uneventful one. */
function expectTrade(s: NoteSpec, want: Partial<FomoTrade>, what = ''): FomoTrade {
  const n = note(s);
  const t = readNote(n);
  const base: FomoTrade = {
    sigTag: TAGGER.tag('sig', metaOf(n).signatureBytes),
    slot: n.slot,
    monoMs: 5_000,
    late: false,
    failed: n.err !== null,
    family: 'other',
    router: 'other',
    truncated: false,
    overLimit: false,
    legs: [],
    undecodedLegs: 0,
    venue: NO_VENUE,
    decode: { legs: 0, decoded: 0 },
  };
  assert.deepEqual(t, { ...base, ...want }, what);
  assert.ok(isDeepFrozen(t), `${what}: frozen through`);
  return t;
}

/** The leg of the default SOL sell `tradeEvent()` (flow-fixtures.ts), changed by `o`. */
const curveLeg = (o: Partial<FomoLeg> = {}): FomoLeg => ({
  venue: 'pump-curve',
  side: 'sell',
  mint: addr(FLOW_MINT),
  pool: null,
  userTag: userTag(FLOW_USER),
  noUser: null,
  tokens: 987_654_321_098_765n as TokenUnits,
  lamports: 1_234_567_890_123n as Lamports,
  quoteAmount: null,
  quote: 'sol',
  hop: 'single',
  zeroFee: false,
  sizeComplete: true,
  newer: false,
  ...o,
});
/** The leg of the default BuyEvent `buyEvent()`. */
const buyLeg = (o: Partial<FomoLeg> = {}): FomoLeg => ({
  venue: 'pumpswap',
  side: 'buy',
  mint: null,
  pool: addr(FLOW_POOL),
  userTag: userTag(FLOW_USER),
  noUser: null,
  tokens: 444_333_222_111_001n as TokenUnits,
  lamports: null,
  quoteAmount: 10_101_010_103n,
  quote: 'pending',
  hop: 'single',
  zeroFee: false,
  sizeComplete: true,
  newer: false,
  ...o,
});
/** The leg of the default SellEvent `sellEvent()`. */
const sellLeg = (o: Partial<FomoLeg> = {}): FomoLeg => buyLeg({ side: 'sell', tokens: 555_444_333_222_111n as TokenUnits, quoteAmount: 10_138_833_222n, ...o });

const QUOTE = synth('quote-mint', 1);
/** A non-SOL curve trade as live: sol_amount 0, the amount in quote_amount, fees set. */
const nonSol = (s: TradeSpec = {}): Uint8Array => tradeEvent({ quoteMint: QUOTE, solAmount: 0n, quoteAmount: 70_123_456_789n, ...s });
const nonSolLeg = (o: Partial<FomoLeg> = {}): FomoLeg => curveLeg({ lamports: null, quoteAmount: 70_123_456_789n, quote: 'other', ...o });
/** A TradeEvent cut at creator_fee_unclaimed's end: the 35-field form ('short', s.20.6, P101). */
const cut35 = (s: TradeSpec = {}): Uint8Array => tradeEvent(s).slice(0, trade35End(4, 0));
/** 8 bytes in no list of either venue. */
const UNKNOWN_EVENT = foreignEvent('0102030405060708', 40);

const hops = (t: FomoTrade): readonly string[] => t.legs.map((l) => l.hop);

// ---------------------------------------------------------------- the module and the note's own fields

describe('fomo/trades.ts: the module (s.20.1)', () => {
  it('R34: tradeOf and TRADE_RULES (P147), nothing else at run time; the types are s.20.1\'s (checked by tsc)', () => {
    assert.deepEqual(Object.keys(tradesFile).sort(), ['TRADE_RULES', 'tradeOf']);
    assert.deepEqual(TRADE_RULES, { maxLegs: 32 });
    assert.ok(Object.isFrozen(TRADE_RULES));
    assert.equal(TYPES_PINNED.length, 10);
  });

  it('the fixtures\' values the legs below rest on', () => {
    assert.deepEqual([TRADE_DEFAULTS.solAmount, TRADE_DEFAULTS.tokenAmount, TRADE_DEFAULTS.isBuy], [1_234_567_890_123n, 987_654_321_098_765n, 0]);
    assert.deepEqual([SELL_DEFAULTS.baseAmountIn, SELL_DEFAULTS.userQuoteAmountOut], [555_444_333_222_111n, 10_138_833_222n]);
  });
});

describe('tradeOf: the note\'s own fields', () => {
  it('slot, monoMs, late and failed come from the note\'s facts; sigTag is the tag of its 64 signature bytes', () => {
    const signature = synthSig('trades', 1);
    for (const [late, monoMs] of [
      [true, 123_456.5],
      [false, 0],
    ] as const) {
      const t = readNote(note({ signature, slot: 42n, frames: [frame('system')] }), { late, monoMs });
      assert.deepEqual(t, { sigTag: TAGGER.tag('sig', signature), slot: 42n, monoMs, late, failed: false, family: 'other', router: 'other', truncated: false, overLimit: false, legs: [], undecodedLegs: 0, venue: NO_VENUE, decode: { legs: 0, decoded: 0 } });
    }
  });

  it('`failed` is the note\'s err, never read from the lines (s.20.4)', () => {
    const failing = frame('dflow', [curveTrade(tradeEvent())], { failed: 'custom program error: 0x1771' });
    expectTrade({ frames: [failing] }, { failed: false, family: 'pump', router: 'dflow', legs: [curveLeg()], decode: { legs: 1, decoded: 1 } }, 'a failed line, err null');
    expectTrade({ frames: [frame('dflow', [curveTrade(tradeEvent())])], err: ERR_6001 }, { failed: true, family: 'pump', router: 'dflow' }, 'no failed line, err set');
  });
});

// ---------------------------------------------------------------- s.20.15's plain fixtures, whole

describe('tradeOf: the single-venue fixtures of s.20.15', () => {
  it('a DFlow curve buy and sell at FOMO\'s top level: router dflow, one leg, two known events', () => {
    for (const [side, isBuy, ixName] of [
      ['buy', 1, 'buy'],
      ['sell', 0, 'sell'],
    ] as const) {
      expectTrade(
        { frames: topLevel(frame('dflow', [DFLOW_LINE, accInit('pump'), curveTrade(tradeEvent({ isBuy, ixName })), accClose('pump')])) },
        { family: 'pump', router: 'dflow', legs: [curveLeg({ side })], venue: { ...NO_VENUE, known: 2 }, decode: { legs: 1, decoded: 1 } },
        side,
      );
    }
  });

  it('R23: a PumpSwap buy (500 B) and sell (449 B) under Jupiter: pending, the pool kept, the amount in quoteAmount and never called lamports', () => {
    assert.deepEqual([buyEvent().length, sellEvent().length], [500, 449]);
    expectTrade({ frames: topLevel(frame('jupiter-v6', [poolTrade(buyEvent())])) }, { family: 'pump', router: 'jupiter-v6', legs: [buyLeg()], decode: { legs: 1, decoded: 1 } });
    expectTrade({ frames: topLevel(frame('jupiter-v6', [poolTrade(sellEvent())])) }, { family: 'pump', router: 'jupiter-v6', legs: [sellLeg()], decode: { legs: 1, decoded: 1 } });
  });

  it('L7, R24: a non-SOL curve trade (P: lamports from sol_amount 0): quote other, lamports null, quoteAmount set, decoded', () => {
    expectTrade({ frames: [frame('dflow', [curveTrade(nonSol({ isBuy: 1 }))])] }, { family: 'pump', router: 'dflow', legs: [nonSolLeg({ side: 'buy' })], decode: { legs: 1, decoded: 1 } });
  });

  it('R24: the amounts never mix: a non-SOL leg with a sol_amount still has lamports null; a SOL leg\'s quote_amount is not handed on; WSOL as a quote mint is a non-zero mint', () => {
    assert.deepEqual(read({ frames: [curveTrade(nonSol({ solAmount: 5n, quoteAmount: 6n }))] }).legs, [nonSolLeg({ quoteAmount: 6n })]);
    assert.deepEqual(read({ frames: [curveTrade(tradeEvent({ solAmount: 5n, quoteAmount: 6n }))] }).legs, [curveLeg({ lamports: 5n as Lamports })]);
    const wsol = base58Exact(WSOL, 32) ?? assert.fail('WSOL is an address');
    assert.deepEqual(read({ frames: [curveTrade(nonSol({ quoteMint: wsol }))] }).legs, [nonSolLeg()]);
  });

  it('the accumulator events alone: known, never decoded, family other', () => {
    expectTrade({ frames: topLevel(frame('dflow', [accInit('pump'), accInit('pumpswap'), accClose('pumpswap'), accClose('pump')])) }, { router: 'dflow', venue: { ...NO_VENUE, known: 4 } });
  });

  it('no venue frame at all: family other, outside DECODE', () => {
    expectTrade({ frames: topLevel(frame('jupiter-v6', [frame(otherProgram(1), [CPMM_SWAP])])) }, { router: 'jupiter-v6' });
    expectTrade({ frames: [] }, {}, 'an empty note');
  });
});

// ---------------------------------------------------------------- C63 and the family rule (s.20.4)

describe('tradeOf: the family rule, in order (s.20.4)', () => {
  const dflowTrade = [frame('dflow', [curveTrade(tradeEvent())])];

  it('C63, step 1: a broken note is unknown, router other, no legs, one undecoded leg, though its lines held events (P: broken read after the frames, so other)', () => {
    expectTrade({ frames: dflowTrade, broken: true }, { family: 'unknown', decode: { legs: 1, decoded: 0 } }, 'an end off the stack');
    expectTrade({ frames: [frame('dflow', [curveTrade(tradeEvent())], 'open')] }, { family: 'unknown', decode: { legs: 1, decoded: 0 } }, 'no end line');
  });

  it('C63, R27: `broken` is read before the frames: a parsed note that is broken and yet holds frames gives nothing of them', () => {
    const n = note({ frames: [frame('okx-router', [poolTrade(sellEvent(), UNKNOWN_EVENT), accInit('pump'), curveTrade(cut35())])] });
    const whole = parseLogs(n.logs);
    assert.ok(whole.frames.length > 0 && !whole.broken, 'the control');
    const t = tradeOf(metaOf(n), Object.freeze({ ...whole, broken: true }), TAGGER);
    assert.deepEqual([t.family, t.router, t.legs, t.undecodedLegs, t.venue, t.decode], ['unknown', 'other', [], 0, NO_VENUE, { legs: 1, decoded: 0 }]);
  });

  it('step 2: a trade discriminator in a venue frame is family pump, decoded or not, at any depth', () => {
    expectTrade({ frames: dflowTrade }, { family: 'pump', router: 'dflow', legs: [curveLeg()], decode: { legs: 1, decoded: 1 } });
    expectTrade({ frames: [frame('dflow', [curveTrade(cut35())])] }, { family: 'pump', router: 'dflow', undecodedLegs: 1, decode: { legs: 1, decoded: 0 } }, 'the 35-field form');
    const deep = frame(otherProgram(1), [frame(otherProgram(2), [frame('dflow', [poolTrade(sellEvent())])])]);
    expectTrade({ frames: [deep] }, { family: 'pump', legs: [sellLeg()], decode: { legs: 1, decoded: 1 } }, 'depth 4');
  });

  it('step 2 before step 3: with a trade, an unknown discriminator is counted per venue and changes nothing else', () => {
    expectTrade(
      { frames: [frame('dflow', [curveTrade(UNKNOWN_EVENT, tradeEvent()), poolTrade(UNKNOWN_EVENT)])] },
      { family: 'pump', router: 'dflow', legs: [curveLeg()], venue: { ...NO_VENUE, unknown: { pump: 1, pumpswap: 1 } }, decode: { legs: 1, decoded: 1 } },
    );
  });

  it('step 3: only unknown discriminators: unknown, one undecoded leg per note, counted per venue (P: read as other)', () => {
    expectTrade(
      { frames: [frame('jupiter-v6', [curveTrade(UNKNOWN_EVENT, UNKNOWN_EVENT), poolTrade(UNKNOWN_EVENT), accInit('pump')])] },
      { family: 'unknown', router: 'jupiter-v6', venue: { ...NO_VENUE, unknown: { pump: 2, pumpswap: 1 }, known: 1 }, decode: { legs: 1, decoded: 0 } },
    );
    expectTrade({ frames: [poolTrade(Uint8Array.of(1, 2, 3))] }, { family: 'unknown', router: 'direct', venue: { ...NO_VENUE, unknown: { pump: 0, pumpswap: 1 } }, decode: { legs: 1, decoded: 0 } }, 'under 8 bytes');
  });

  it('step 4: truncated with nothing decoded is unknown, one undecoded leg; the router and the counts before the cut stay', () => {
    const frames = topLevel(frame('dflow', [accInit('pump'), curveTrade(tradeEvent())]));
    const cut = noteLines(frames).findIndex((l) => l === `Program data: ${base64Of(tradeEvent())}`);
    assert.ok(cut > 0);
    expectTrade({ frames, truncate: cut }, { family: 'unknown', router: 'dflow', truncated: true, venue: { ...NO_VENUE, known: 1 }, decode: { legs: 1, decoded: 0 } });
    expectTrade({ frames, truncate: 0 }, { family: 'unknown', truncated: true, decode: { legs: 1, decoded: 0 } }, 'nothing before the cut');
  });

  it('step 2 before step 4: a truncated note with a decoded leg is pump, its leg handed out (P: unknown)', () => {
    const frames = [frame('dflow', [curveTrade(tradeEvent()), poolTrade(sellEvent())])];
    const cut = noteLines(frames).findIndex((l) => l === `Program ${programId('pumpswap')} invoke [2]`);
    assert.ok(cut > 0);
    expectTrade({ frames, truncate: cut }, { family: 'pump', router: 'dflow', truncated: true, legs: [curveLeg()], decode: { legs: 1, decoded: 1 } });
  });

  it('step 5: only listed non-trade events, whole: other', () => {
    expectTrade({ frames: [frame('dflow', [venueFrame('pump', [knownEvent('pump', 'CreateEvent')]), venueFrame('pumpswap', [knownEvent('pumpswap', 'CreatePoolEvent')])])] }, { router: 'dflow', venue: { ...NO_VENUE, known: 2 } });
  });
});

// ---------------------------------------------------------------- the router (s.20.4)

describe('tradeOf: the router, the first of the five at depth 1 (s.20.4)', () => {
  const routerOf = (frames: readonly NoteItem[]): string => read({ frames }).router;
  const inner = poolTrade(sellEvent());

  it('each of the five by its frame at depth 1, FOMO\'s plumbing before it ignored; a venue at depth 1 is direct; none is other', () => {
    assert.equal(routerOf(topLevel(frame('dflow', [inner]))), 'dflow');
    assert.equal(routerOf(topLevel(frame('okx-router', [inner]))), 'okx-router');
    assert.equal(routerOf(topLevel(frame('jupiter-v6', [inner]))), 'jupiter-v6');
    assert.equal(routerOf(topLevel(curveTrade(tradeEvent()))), 'direct');
    assert.equal(routerOf(topLevel(inner)), 'direct');
    assert.equal(routerOf(topLevel()), 'other');
    assert.equal(routerOf([frame(otherProgram(1), [inner]), frame('pump-fees'), frame('token-2022')]), 'other');
  });

  it('P: a depth-2 router taken: a router or a venue under another program is not the router', () => {
    for (const who of ['dflow', 'okx-router', 'jupiter-v6'] as const) {
      const t = read({ frames: topLevel(frame(otherProgram(1), [frame(who, [inner])])) });
      assert.equal(t.router, 'other', who);
      assert.deepEqual(t.legs, [sellLeg()], `${who} at depth 2 hides no user either`);
    }
    assert.equal(routerOf([frame(otherProgram(1), [frame('dflow')]), frame('jupiter-v6', [frame('okx-router', [inner])])]), 'jupiter-v6');
  });

  it('P: the last taken instead of the first', () => {
    const five: readonly (readonly [Who, string])[] = [
      ['dflow', 'dflow'],
      ['okx-router', 'okx-router'],
      ['jupiter-v6', 'jupiter-v6'],
      ['pump', 'direct'],
      ['pumpswap', 'direct'],
    ];
    for (const [first, want] of five) {
      for (const [second] of five) {
        assert.equal(routerOf(topLevel(frame(first), frame(second))), want, `${first} then ${second}`);
      }
    }
  });
});

// ---------------------------------------------------------------- L1

describe('tradeOf: L1, one trade event is one leg', () => {
  it('P: one leg per frame: two events in one frame are two legs, in line order; frames in invoke order (R31)', () => {
    expectTrade(
      { frames: [frame('dflow', [poolTrade(sellEvent({ pool: hopPool(1) })), curveTrade(tradeEvent({ solAmount: 1n }), tradeEvent({ solAmount: 2n, user: USER_2 }))])] },
      {
        family: 'pump',
        router: 'dflow',
        legs: [sellLeg({ pool: addr(hopPool(1)) }), curveLeg({ lamports: 1n as Lamports }), curveLeg({ lamports: 2n as Lamports, userTag: userTag(USER_2) })],
        decode: { legs: 3, decoded: 3 },
      },
    );
  });

  it('P: discriminator alone: CPMM, LaunchLab and even whole venue events in other programs\' frames are never read', () => {
    const elsewhere: readonly NoteItem[] = [CPMM_SWAP, LAUNCHLAB_TRADE, tradeEvent(), buyEvent(), sellEvent()];
    for (const who of [otherProgram(1), 'dflow', 'jupiter-v6', 'pump-fees', 'spl-token'] as const) {
      const t = read({ frames: [frame(otherProgram(2), [frame(who, elsewhere)])] });
      assert.deepEqual([t.family, t.legs, t.undecodedLegs, t.venue, t.decode], ['other', [], 0, NO_VENUE, { legs: 0, decoded: 0 }], who);
    }
  });

  it('a venue\'s event in the other venue\'s frame is an unknown discriminator there, never a leg', () => {
    expectTrade(
      { frames: [curveTrade(buyEvent(), sellEvent()), poolTrade(tradeEvent())] },
      { family: 'unknown', router: 'direct', venue: { ...NO_VENUE, unknown: { pump: 2, pumpswap: 1 } }, decode: { legs: 1, decoded: 0 } },
    );
  });

  it("DFlow's two-part line (4 + 56 B) is never a leg and changes nothing", () => {
    const n = note({ frames: [frame('dflow', [DFLOW_TWO_PART, curveTrade(tradeEvent())])] });
    assert.equal(parseLogs(n.logs).frames[0]?.oddData, 1);
    expectTrade({ frames: [frame('dflow', [DFLOW_TWO_PART, curveTrade(tradeEvent())])] }, { family: 'pump', router: 'dflow', legs: [curveLeg()], decode: { legs: 1, decoded: 1 } });
  });

  it('an event split over two parts in the venue\'s own frame is odd data: never joined, never a leg', () => {
    const e = tradeEvent();
    expectTrade({ frames: [curveTrade(dataLine(e.slice(0, 8), e.slice(8)), dataLine(e, new Uint8Array(0)))] }, { router: 'direct' });
  });
});

// ---------------------------------------------------------------- L2

describe('tradeOf: L2, multi-hop marks every leg of the note', () => {
  // beside each route, an ordinary sell in a frame of its own: P: only the hop legs marked, not all legs
  const plain = poolTrade(sellEvent({ pool: hopPool(9) }));

  it('P: the ix_name test removed: one TradeEvent, or one BuyEvent, named exactly multi_hop_swap', () => {
    assert.deepEqual(hops(read({ frames: [frame('dflow', [curveTrade(tradeEvent({ ixName: MULTI_HOP })), plain])] })), ['multi', 'multi']);
    assert.deepEqual(hops(read({ frames: [frame('dflow', [plain, curveTrade(tradeEvent({ ixName: MULTI_HOP }))])] })), ['multi', 'multi'], 'the plain leg first');
    assert.deepEqual(hops(read({ frames: [frame('dflow', [poolTrade(buyEvent({ ixName: MULTI_HOP })), plain])] })), ['multi', 'multi']);
    for (const near of ['multi_hop_swa', 'multi_hop_swapx', 'multi_hop_curve_swap']) {
      assert.deepEqual(hops(read({ frames: [curveTrade(tradeEvent({ ixName: near })), plain] })), ['single', 'single'], near);
    }
  });

  it('P: the two-events test removed: two or three trade events in one PumpSwap frame, no ix_name anywhere', () => {
    assert.deepEqual(hops(read({ frames: [frame('dflow', [poolTrade(sellEvent(), sellEvent({ pool: hopPool(1) })), plain])] })), ['multi', 'multi', 'multi']);
    assert.deepEqual(hops(read({ frames: [poolTrade(sellEvent(), buyEvent(), sellEvent())] })), ['multi', 'multi', 'multi']);
  });

  it('the count is per PumpSwap frame: one event in each of two frames, or two in a pump.fun frame, are single', () => {
    assert.deepEqual(hops(read({ frames: [frame('dflow', [poolTrade(sellEvent()), poolTrade(buyEvent())])] })), ['single', 'single']);
    assert.deepEqual(hops(read({ frames: [curveTrade(tradeEvent(), tradeEvent())] })), ['single', 'single']);
    assert.deepEqual(hops(read({ frames: [poolTrade(sellEvent(), knownEvent('pumpswap', 'ClaimCashbackEvent'), UNKNOWN_EVENT)] })), ['single'], 'other events in the frame are no hop');
  });

  it('R29: an event that did not decode still counts towards two in the frame', () => {
    const t = read({ frames: [poolTrade(sellEvent(), sellEvent().slice(0, 441))] });
    assert.deepEqual([hops(t), t.undecodedLegs, t.decode], [['multi'], 1, { legs: 2, decoded: 1 }]);
  });

  it('P: the ancestor test removed: a pool sell + curve route with no ix_name, the curve frame at depth 3 logged second', () => {
    const route = poolTrade(sellEvent(), curveTrade(tradeEvent({ isBuy: 1, ixName: 'buy' })));
    const t = read({ frames: topLevel(frame('jupiter-v6', [route, plain])) });
    assert.deepEqual(t.legs, [sellLeg({ hop: 'multi' }), curveLeg({ side: 'buy', hop: 'multi' }), sellLeg({ pool: addr(hopPool(9)), hop: 'multi' })]);
  });

  it('the ancestor may be further up than the parent; the reverse nesting, and a sibling, are not multi', () => {
    const far = poolTrade(sellEvent(), frame(otherProgram(1), [frame(otherProgram(2), [curveTrade(tradeEvent())])]));
    assert.deepEqual(hops(read({ frames: [far] })), ['multi', 'multi']);
    assert.deepEqual(hops(read({ frames: [curveTrade(tradeEvent(), poolTrade(sellEvent()))] })), ['single', 'single'], 'PumpSwap under pump.fun');
    assert.deepEqual(hops(read({ frames: [frame('dflow', [poolTrade(sellEvent()), curveTrade(tradeEvent())])] })), ['single', 'single'], 'siblings');
  });

  it('R29: a pump.fun frame under PumpSwap marks the note even with no event of its own; the pump fees program is not pump.fun', () => {
    assert.deepEqual(hops(read({ frames: [poolTrade(sellEvent(), frame('pump'))] })), ['multi']);
    assert.deepEqual(hops(read({ frames: [poolTrade(sellEvent(), frame('pump-fees'))] })), ['single']);
  });

  it('the seven live shapes, routed by OKX: every leg multi, every leg counted, no user', () => {
    for (const s of MULTI_HOP_SHAPES) {
      const legs = s.legs.map(([venue, side, i]): FomoLeg => {
        const o: Partial<FomoLeg> = { side, hop: 'multi', userTag: null, noUser: 'router' };
        return venue === 'pump-curve' ? curveLeg({ ...o, mint: addr(hopMint(i)) }) : side === 'buy' ? buyLeg({ ...o, pool: addr(hopPool(i)) }) : sellLeg({ ...o, pool: addr(hopPool(i)) });
      });
      expectTrade({ frames: topLevel(frame('okx-router', [s.route])) }, { family: 'pump', router: 'okx-router', legs, decode: { legs: legs.length, decoded: legs.length } }, s.name);
    }
  });
});

// ---------------------------------------------------------------- L3

describe('tradeOf: L3, a failed note hands out no leg (R26)', () => {
  it('P: legs handed out: a failed note with a TradeEvent and a BuyEvent keeps its family and router, and is outside DECODE', () => {
    expectTrade({ frames: topLevel(frame('jupiter-v6', [curveTrade(tradeEvent()), poolTrade(buyEvent())], { failed: 'custom program error: 0x1771' })), err: ERR_6001 }, { family: 'pump', router: 'jupiter-v6' });
  });

  it('its health counts stay: undecoded, unknown, newer and known events', () => {
    const grown = tradeEvent({ extra: Uint8Array.of(1) });
    expectTrade(
      { frames: [frame('dflow', [curveTrade(cut35(), grown, UNKNOWN_EVENT), poolTrade(sellEvent({ extra: Uint8Array.of(1) }), UNKNOWN_EVENT), accInit('pumpswap')])], err: 'ProgramFailedToComplete' },
      { family: 'pump', router: 'dflow', undecodedLegs: 1, venue: { unknown: { pump: 1, pumpswap: 1 }, newer: { pump: 1, pumpswap: 1 }, known: 1 } },
    );
  });

  it('R27: a failed note that is broken, truncated or only unknown keeps family unknown and is outside DECODE too', () => {
    const frames = [frame('dflow', [curveTrade(tradeEvent())])];
    expectTrade({ frames, broken: true, err: ERR_6001 }, { family: 'unknown' }, 'broken');
    expectTrade({ frames, truncate: 1, err: ERR_6001 }, { family: 'unknown', router: 'dflow', truncated: true }, 'truncated');
    expectTrade({ frames: [curveTrade(UNKNOWN_EVENT)], err: ERR_6001 }, { family: 'unknown', router: 'direct', venue: { ...NO_VENUE, unknown: { pump: 1, pumpswap: 0 } } }, 'unknown events');
  });
});

// ---------------------------------------------------------------- L4 and L5

describe('tradeOf: L4 and L5, no user', () => {
  it('L4 (P: only the first leg): every leg of an okx-router note has no tag and noUser router, an on-curve user\'s too (R30)', () => {
    const trade = frame('okx-router', [curveTrade(tradeEvent({ user: SHARED })), poolTrade(buyEvent({ user: SHARED })), poolTrade(sellEvent({ user: FLOW_USER })), curveTrade(nonSol({ user: USER_2 }))]);
    const o: Partial<FomoLeg> = { userTag: null, noUser: 'router' };
    expectTrade({ frames: topLevel(trade) }, { family: 'pump', router: 'okx-router', legs: [curveLeg(o), buyLeg(o), sellLeg(o), nonSolLeg(o)], decode: { legs: 4, decoded: 4 } });
  });

  it('L5 (P: isOnCurve inverted): an off-curve user is no user under any other router, an on-curve one is tagged', () => {
    for (const who of ['dflow', 'jupiter-v6', otherProgram(1)] as const) {
      const t = read({ frames: [frame(who, [curveTrade(tradeEvent({ user: SHARED })), poolTrade(buyEvent({ user: SHARED })), poolTrade(sellEvent({ user: SHARED })), curveTrade(tradeEvent({ user: USER_2 }))])] });
      const pda: Partial<FomoLeg> = { userTag: null, noUser: 'pda' };
      assert.deepEqual(t.legs, [curveLeg(pda), buyLeg(pda), sellLeg(pda), curveLeg({ userTag: userTag(USER_2) })], who);
      assert.deepEqual(t.decode, { legs: 4, decoded: 4 }, `${who}: a known no-user is decoded`);
    }
    assert.equal(read({ frames: [poolTrade(sellEvent({ user: SHARED }))] }).legs[0]?.noUser, 'pda', 'direct');
  });
});

// ---------------------------------------------------------------- L6

describe('tradeOf: L6, completing buys', () => {
  const COMPLETE = knownEvent('pump', 'CompleteEvent');
  const POST = knownEvent('pump', 'PostCompleteBuyEvent');
  const buy = tradeEvent({ isBuy: 1, ixName: 'buy' });
  /** R25: no amount at all; mint, side, quote and tag kept. */
  const unsized: Partial<FomoLeg> = { side: 'buy', tokens: null, lamports: null, quoteAmount: null, sizeComplete: false };

  it('a completing v3 buy (docs, U42): TradeEvent, CompleteEvent, PostCompleteBuyEvent in one frame', () => {
    expectTrade({ frames: [frame('dflow', [curveTrade(buy, COMPLETE, POST)])] }, { family: 'pump', router: 'dflow', legs: [curveLeg(unsized)], venue: { ...NO_VENUE, known: 2 }, decode: { legs: 1, decoded: 0 } });
  });

  it('P: only one of the two names checked: either alone, before or after the trade', () => {
    for (const body of [
      [buy, COMPLETE],
      [COMPLETE, buy],
      [buy, POST],
      [POST, buy],
    ]) {
      expectTrade({ frames: [curveTrade(...body)] }, { family: 'pump', router: 'direct', legs: [curveLeg(unsized)], venue: { ...NO_VENUE, known: 1 }, decode: { legs: 1, decoded: 0 } });
    }
  });

  it('P: the whole note marked: only that frame\'s legs lose their size; another pump.fun frame and a pool leg keep theirs', () => {
    expectTrade(
      { frames: [frame('dflow', [curveTrade(buy, COMPLETE), curveTrade(tradeEvent()), poolTrade(sellEvent())])] },
      { family: 'pump', router: 'dflow', legs: [curveLeg(unsized), curveLeg(), sellLeg()], venue: { ...NO_VENUE, known: 1 }, decode: { legs: 3, decoded: 2 } },
    );
    assert.deepEqual(read({ frames: [curveTrade(tradeEvent(), venueFrame('pump', [COMPLETE]))] }).legs, [curveLeg()], 'the event in a frame below it');
  });

  it('every leg of the frame, and a non-SOL one (R25); other known events beside a trade change nothing', () => {
    assert.deepEqual(read({ frames: [curveTrade(buy, nonSol({ isBuy: 1 }), COMPLETE)] }).legs, [curveLeg(unsized), nonSolLeg(unsized)]);
    assert.deepEqual(read({ frames: [curveTrade(tradeEvent(), knownEvent('pump', 'ExtendAccountEvent'), knownEvent('pump', 'CompletePumpAmmMigrationEvent'))] }).legs, [curveLeg()]);
  });
});

// ---------------------------------------------------------------- L8

describe('tradeOf: L8, zero-fee curve legs (R28)', () => {
  const zeroFees = (s: TradeSpec): boolean | undefined => read({ frames: [curveTrade(tradeEvent(s))] }).legs[0]?.zeroFee;

  it('both fees 0 is zeroFee, SOL or not; P: either alone', () => {
    expectTrade({ frames: [curveTrade(nonSol({ fee: 0n, creatorFee: 0n }))] }, { family: 'pump', router: 'direct', legs: [nonSolLeg({ zeroFee: true })], decode: { legs: 1, decoded: 1 } });
    assert.equal(zeroFees({ fee: 0n, creatorFee: 0n }), true);
    assert.equal(zeroFees({ fee: 0n, creatorFee: 30n }), false);
    assert.equal(zeroFees({ fee: 1n, creatorFee: 0n }), false);
    assert.equal(zeroFees({ fee: 95n, creatorFee: 30n }), false);
  });

  it('never on a multi-hop leg (its own hop, or another\'s) and never on a pool leg', () => {
    const free = { fee: 0n, creatorFee: 0n };
    assert.deepEqual(read({ frames: [curveTrade(tradeEvent({ ...free, ixName: MULTI_HOP }))] }).legs, [curveLeg({ hop: 'multi' })]);
    assert.deepEqual(read({ frames: [curveTrade(tradeEvent(free)), poolTrade(sellEvent(), sellEvent())] }).legs.map((l) => l.zeroFee), [false, false, false]);
    const noFees = { lpFee: 0n, protocolFee: 0n, coinCreatorFee: 0n, lpFeeBasisPoints: 0n, protocolFeeBasisPoints: 0n, coinCreatorFeeBasisPoints: 0n };
    assert.deepEqual(read({ frames: [poolTrade(buyEvent(noFees)), poolTrade(sellEvent(noFees))] }).legs, [buyLeg(), sellLeg()]);
  });
});

// ---------------------------------------------------------------- L10 and DECODE

describe('tradeOf: L10 and DECODE (s.20.10)', () => {
  const three = (first: FrameSpec): FomoTrade['decode'] => read({ frames: [frame('dflow', [first, curveTrade(nonSol()), poolTrade(buyEvent())])] }).decode;

  it('a SOL leg, a non-SOL leg and a pending pool leg are all decoded', () => {
    assert.deepEqual(three(curveTrade(tradeEvent())), { legs: 3, decoded: 3 });
  });

  it('P each: a leg without its side, its mint or its size drops decoded by one and stays in legs', () => {
    assert.deepEqual(three(curveTrade(tradeEvent({ isBuy: 2 }))), { legs: 3, decoded: 2 }, 'side: is_buy is no bool');
    assert.deepEqual(three(curveTrade(cut35())), { legs: 3, decoded: 2 }, 'the event cut short');
    assert.deepEqual(three(curveTrade(tradeEvent().slice(0, 40))), { legs: 3, decoded: 2 }, 'cut inside its fields');
    assert.deepEqual(three(curveTrade(tradeEvent(), knownEvent('pump', 'CompleteEvent'))), { legs: 3, decoded: 2 }, 'size: a completing buy');
    assert.deepEqual(three(poolTrade(buyEvent().slice(0, 492))), { legs: 3, decoded: 2 }, 'a BuyEvent of the IDL length');
    assert.deepEqual(three(poolTrade(sellEvent().slice(0, 441))), { legs: 3, decoded: 2 }, 'a SellEvent of the IDL length');
  });

  it('an OKX leg and an off-curve user are decoded (P: a missing tag read as a missing user)', () => {
    assert.deepEqual(read({ frames: [frame('okx-router', [curveTrade(tradeEvent({ user: SHARED }))])] }).decode, { legs: 1, decoded: 1 });
    assert.deepEqual(read({ frames: [curveTrade(tradeEvent({ user: SHARED }))] }).decode, { legs: 1, decoded: 1 });
  });

  it('R32: an amount of 0 is a size (P: 0n read as missing)', () => {
    expectTrade({ frames: [curveTrade(tradeEvent({ solAmount: 0n, tokenAmount: 0n }))] }, { family: 'pump', router: 'direct', legs: [curveLeg({ lamports: 0n as Lamports, tokens: 0n as TokenUnits })], decode: { legs: 1, decoded: 1 } });
    assert.deepEqual(read({ frames: [curveTrade(nonSol({ quoteAmount: 0n })), poolTrade(sellEvent({ userQuoteAmountOut: 0n }))] }).decode, { legs: 2, decoded: 2 });
  });

  it('P each: known events and failed notes are outside it; multi-hop and zero-fee legs are inside', () => {
    assert.deepEqual(read({ frames: [accInit('pump'), curveTrade(tradeEvent()), accClose('pump')] }).decode, { legs: 1, decoded: 1 });
    assert.deepEqual(read({ frames: [curveTrade(tradeEvent())], err: ERR_6001 }).decode, { legs: 0, decoded: 0 });
    assert.deepEqual(read({ frames: [curveTrade(tradeEvent({ ixName: MULTI_HOP }), tradeEvent({ fee: 0n, creatorFee: 0n }))] }).decode, { legs: 2, decoded: 2 });
  });
});

// ---------------------------------------------------------------- P147: more trades in a note than a real one has

describe('tradeOf: at most 32 decoded trades in a note (P147)', () => {
  /** `n` single-hop curve trades, each in its own frame. */
  const curves = (n: number, s: TradeSpec = {}): FrameSpec[] => Array.from({ length: n }, () => curveTrade(tradeEvent(s)));
  const OVER = { overLimit: true, legs: [], decode: { legs: 1, decoded: 0 } } as const;

  it('32 are handed out; 33 are over the limit: no leg, 1 leg and 0 decoded (P: >= for >; the first 32 handed out; decode {33, 33})', () => {
    expectTrade({ frames: [frame('dflow', curves(32))] }, { family: 'pump', router: 'dflow', legs: Array.from({ length: 32 }, () => curveLeg()), decode: { legs: 32, decoded: 32 } });
    expectTrade({ frames: [frame('dflow', curves(33))] }, { family: 'pump', router: 'dflow', ...OVER });
    expectTrade({ frames: [frame('dflow', curves(120))] }, { family: 'pump', router: 'dflow', ...OVER });
  });

  it('both venues count together, whatever kind of leg each would be', () => {
    const mixed = (n: number): FomoTrade => read({ frames: [frame('dflow', [...curves(n, { fee: 0n, creatorFee: 0n }), poolTrade(...Array.from({ length: 16 }, () => sellEvent()))])] });
    assert.deepEqual([mixed(16).overLimit, mixed(16).legs.length], [false, 32]);
    assert.deepEqual([mixed(17).overLimit, mixed(17).legs.length, mixed(17).decode], [true, 0, { legs: 1, decoded: 0 }]);
    const completing = read({ frames: [curveTrade(...Array.from({ length: 33 }, () => tradeEvent()), knownEvent('pump', 'CompleteEvent'))] });
    assert.deepEqual([completing.overLimit, completing.legs], [true, []], 'a leg without its size is a decoded trade too');
  });

  it('a trade that did not decode does not count to the 32, and stays counted beside an over-limit answer (reading R356)', () => {
    const cuts = Array.from({ length: 5 }, () => curveTrade(cut35()));
    const under = read({ frames: [frame('dflow', [...curves(32), ...cuts])] });
    assert.deepEqual([under.overLimit, under.legs.length, under.undecodedLegs, under.decode], [false, 32, 5, { legs: 37, decoded: 32 }]);
    expectTrade({ frames: [frame('dflow', [...curves(33), ...cuts, accInit('pump')])] }, { family: 'pump', router: 'dflow', ...OVER, undecodedLegs: 5, venue: { ...NO_VENUE, known: 1 } });
    assert.equal(read({ frames: Array.from({ length: 40 }, () => curveTrade(cut35())) }).overLimit, false, '40 trades, none decoded');
  });

  it('a failed note with 33 is not over it: it hands out no leg anyway (P)', () => {
    expectTrade({ frames: [frame('dflow', curves(33))], err: ERR_6001 }, { family: 'pump', router: 'dflow' });
  });

  it('a truncated note with 33 before the cut is over it', () => {
    const frames = [frame('dflow', curves(33))];
    const t = read({ frames, truncate: noteLines(frames).length });
    assert.deepEqual([t.truncated, t.overLimit, t.legs, t.decode], [true, true, [], { legs: 1, decoded: 0 }]);
  });

  it('no user of it is looked at: a tagger that throws for every user is never asked (P: the legs built first, then thrown away)', () => {
    const domains: TagDomain[] = [];
    const tagger: Tagger = {
      tag(d: TagDomain, bytes: Uint8Array): Tag {
        domains.push(d);
        if (d === 'user') {
          throw new Error('a user was looked at');
        }
        return TAGGER.tag(d, bytes);
      },
    };
    assert.throws(() => readNote(note({ frames: curves(32) }), {}, tagger), /a user was looked at/, 'the control: 32 are looked at');
    domains.length = 0;
    assert.equal(readNote(note({ frames: curves(33) }), {}, tagger).overLimit, true);
    assert.deepEqual(domains, ['sig']);
  });
});

// ---------------------------------------------------------------- L11 and D13

describe('tradeOf: L11, the tags (s.20.5, s.20.12)', () => {
  /** Records each call (domain, whether the bytes are a Uint8Array, their hex) and answers as the real tagger. */
  function recorder(): { readonly tagger: Tagger; readonly calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      tagger: {
        tag(domain: TagDomain, bytes: Uint8Array): Tag {
          calls.push(`${domain} ${bytes instanceof Uint8Array ? hexOf(bytes) : `not bytes: ${typeof bytes}`}`);
          return TAGGER.tag(domain, bytes);
        },
      },
    };
  }
  const signature = synthSig('trades', 2);
  const sigCall = `sig ${hexOf(signature)}`;

  it('P: the mint tagged; base58 text tagged: the tagger gets the 64 signature bytes in sig and each user\'s 32 bytes in user, nothing else', () => {
    const { tagger, calls } = recorder();
    const n = note({ signature, frames: [frame('dflow', [curveTrade(tradeEvent({ user: FLOW_USER })), poolTrade(buyEvent({ user: USER_2 })), poolTrade(sellEvent({ user: SHARED }))])] });
    const t = readNote(n, {}, tagger);
    assert.deepEqual([...calls].sort(), [sigCall, `user ${hexOf(FLOW_USER)}`, `user ${hexOf(USER_2)}`].sort());
    assert.deepEqual(
      [t.sigTag, ...t.legs.map((l) => l.userTag)],
      [TAGGER.tag('sig', signature), userTag(FLOW_USER), userTag(USER_2), null],
    );
  });

  it('R26, R30: no user is tagged for a no-user leg, or in a failed, broken or legless note; the signature always is', () => {
    const okx = [frame('okx-router', [curveTrade(tradeEvent()), poolTrade(buyEvent({ user: SHARED }))])];
    const cases: readonly (readonly [string, NoteSpec])[] = [
      ['okx-router', { frames: okx }],
      ['failed', { frames: [curveTrade(tradeEvent())], err: ERR_6001 }],
      ['broken', { frames: [curveTrade(tradeEvent())], broken: true }],
      ['no leg', { frames: [accInit('pump')] }],
    ];
    for (const [what, s] of cases) {
      const { tagger, calls } = recorder();
      readNote(note({ ...s, signature }), {}, tagger);
      assert.deepEqual(calls, [sigCall], what);
    }
  });

  it('R33: a tagger\'s refusal comes out as it is, for a user and for the signature', () => {
    const refusal = new TypeError('a tag covers 1 to 64 bytes');
    for (const domain of ['user', 'sig'] as const) {
      const tagger: Tagger = {
        tag(d: TagDomain, bytes: Uint8Array): Tag {
          if (d === domain) {
            throw refusal;
          }
          return TAGGER.tag(d, bytes);
        },
      };
      assert.throws(
        () => readNote(note({ frames: [curveTrade(tradeEvent())] }), {}, tagger),
        (e) => e === refusal,
        domain,
      );
    }
  });

  it('no user, quote mint or signature leaves in any form (s.20.12): only the legs\' mints and pools', () => {
    const n = note({ signature, frames: [frame('dflow', [curveTrade(tradeEvent()), curveTrade(nonSol({ user: USER_2 })), poolTrade(buyEvent({ user: SHARED }))])] });
    const text = show(readNote(n));
    for (const [what, b] of [
      ['the first user', FLOW_USER],
      ['the second user', USER_2],
      ['the shared account', SHARED],
      ['the quote mint', QUOTE],
      ['the signature', signature],
    ] as const) {
      for (const form of [base58Of(b), base64Of(b), base64UrlOf(b), hexOf(b), hexOf(b).toUpperCase(), [...b].join(',')]) {
        assert.ok(!text.includes(form), `${what} as ${form.slice(0, 6)}...`);
      }
    }
    assert.ok(text.includes(addr(FLOW_MINT)) && text.includes(addr(FLOW_POOL)), 'the control: mints and pools are there');
  });
});

// ---------------------------------------------------------------- venue counts

describe('tradeOf: the venue counts (s.20.6)', () => {
  it('P: newer counted as unknown: a longer event is decoded, its leg newer, counted per venue', () => {
    const extra = Uint8Array.of(7);
    expectTrade(
      { frames: [frame('dflow', [curveTrade(tradeEvent({ extra })), poolTrade(buyEvent({ extra })), poolTrade(sellEvent({ extra }))])] },
      { family: 'pump', router: 'dflow', legs: [curveLeg({ newer: true }), buyLeg({ newer: true }), sellLeg({ newer: true })], venue: { ...NO_VENUE, newer: { pump: 1, pumpswap: 2 } }, decode: { legs: 3, decoded: 3 } },
    );
  });

  it('known counts both venues\' listed non-trade events; a trade event, decoded or not, is neither known nor unknown', () => {
    expectTrade(
      { frames: [frame('dflow', [accInit('pump'), accClose('pumpswap'), curveTrade(cut35()), poolTrade(sellEvent()), venueFrame('pump', [knownEvent('pump', 'ClaimCashbackEvent')])])] },
      { family: 'pump', router: 'dflow', legs: [sellLeg()], undecodedLegs: 1, venue: { ...NO_VENUE, known: 3 }, decode: { legs: 2, decoded: 1 } },
    );
  });

  it('a name listed for one venue only is unknown in the other\'s frame', () => {
    expectTrade(
      { frames: [venueFrame('pumpswap', [knownEvent('pump', 'CompleteEvent')]), venueFrame('pump', [knownEvent('pumpswap', 'CreatePoolEvent')])] },
      { family: 'unknown', router: 'direct', venue: { ...NO_VENUE, unknown: { pump: 1, pumpswap: 1 } }, decode: { legs: 1, decoded: 0 } },
    );
  });
});

describe('the zero key as a quote mint is SOL (the fixtures\' default)', () => {
  it('written out', () => {
    assert.deepEqual(read({ frames: [curveTrade(tradeEvent({ quoteMint: ZERO32 }))] }).legs, [curveLeg()]);
  });
});
