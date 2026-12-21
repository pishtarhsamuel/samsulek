// venues/events.ts, step 3g-1 (PHASE3_DESIGN s.20.1's events block, s.20.6, s.20.19's 3g-1 list; VERIFIED_FACTS s.18
// "U38 addendum", s.19 and its C109 addendum): FLOW_EVENT_RULES with the two C109 event lists, classifyEvent keyed by
// (program, discriminator), and the three flow decoders decodeCurveTradeLeg (pump.fun TradeEvent, 37 fields),
// decodeSwapBuyLeg (PumpSwap BuyEvent, the SDK's 41 fields) and decodeSwapSellLeg (PumpSwap SellEvent, 449 B). Written
// from the design text before the code exists (D14), on SYNTHETIC payloads from tests/unit/fomo/flow-fixtures.ts: no
// live payload, every mint, user and pool synthetic (D13). Each test names the planted bug it is aimed at ("P: ...",
// s.20.19). 3f's decoders and EVENT_RULES keep their own tests (events.test.ts) and a source pin
// (tests/architecture/events-pin.test.ts).
//
// Readings of points s.20 leaves open (numbered for the main session; R8 to R12 are in the other 3g-1 files):
// - R1 FLOW_EVENT_RULES.knownPump and .knownPumpSwap are frozen plain objects {name: discriminator hex}, their own keys
//   exactly the C109 names as written, in IDL order (32 and 27, the trade events included); KNOWN_PUMP_EVENTS and
//   KNOWN_PUMPSWAP_EVENTS are read only through FLOW_EVENT_RULES (not imported by name).
// - R2 FLOW_EVENT_RULES has exactly s.20.1's eight keys and is frozen through (sizeIncompleteWith included); its
//   tradeEvent and sellEvent equal EVENT_RULES'.
// - R3 the flow decoders answer with 3f's EventParse: `{ ok: true, event }` (the field is `event`); classifyEvent's
//   'trade' carries that answer as `leg`. A leg has exactly the fields of s.20.1's interface, no more.
// - R4 the refusal order, as pinned: not a copyable Uint8Array 'malformed'; under 8 bytes 'short' whatever the bytes;
//   another discriminator 'discriminator' at any length from 8; the right discriminator cut short 'short' even with a
//   bad is_buy (the bool is judged after every length); ix_name over 64 and shareholders over 16 'malformed' in a
//   payload long enough to hold them. Where the payload is also too short for the bad length, 'short' and 'malformed'
//   are both accepted (s.20.6's table and its order read both ways).
// - R5 classifyEvent: a payload under 8 bytes, or whose first 8 bytes are in no list of that program, is
//   {kind: 'unknown'}; a trade discriminator is {kind: 'trade', leg} with leg deep-equal to that decoder's answer for the
//   same bytes, a refusal included; a listed non-trade event is {kind: 'known', name} at any length from 8. A hostile
//   payload never throws (which kind is not pinned).
// - R6 `newer` is true exactly when the payload is longer than the known end, and changes no other field.
// - R7 multiHop is true exactly when ix_name's bytes are the 14 ASCII bytes "multi_hop_swap".
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Address } from '../../../src/core/solana.ts';
import type { Lamports, TokenUnits } from '../../../src/core/units.ts';
import {
  EVENT_RULES,
  FLOW_EVENT_RULES,
  classifyEvent,
  decodeCurveTradeEvent,
  decodeCurveTradeLeg,
  decodeSwapBuyLeg,
  decodeSwapSellLeg,
  type EventParse,
} from '../../../src/venues/events.ts';
import {
  BUY_DEFAULTS,
  BUY_FIXED,
  BUY_GOLDEN,
  BUY_IX_NAME_AT,
  BUY_SHIFTED,
  KNOWN_PUMP,
  KNOWN_PUMPSWAP,
  MULTI_HOP,
  ONLY_IN,
  QUOTE_AMOUNT_AT,
  QUOTE_MINT_AT,
  SELL_IDL,
  SELL_KNOWN,
  SHARED_NAMES,
  TAIL_DEFAULTS,
  TRADE_END_AT,
  TRADE_GOLDEN,
  TRADE_NAMES,
  TRADE_TAIL,
  addr,
  asRecord,
  buyEvent,
  buyIdlEnd,
  buyKnownEnd,
  concat,
  expectCurveLeg,
  expectSwapBuyLeg,
  expectSwapSellLeg,
  knownEvent,
  listOf,
  sellEvent,
  synth,
  synthOnCurve,
  tailAt,
  trade35End,
  tradeEvent,
  tradeKnownEnd,
  type BuySpec,
  type SellSpec,
  type TradeSpec,
  type Venue,
} from '../fomo/flow-fixtures.ts';
import { EVENT_CPI_TAG, IX_NAME_AT, SELL_EVENT_DISC, TRADE_DEFAULTS, TRADE_EVENT_DISC, anchorEventDisc, assertEvTiles } from './event-layouts.ts';
import { U64_MAX, hexBytes, isDeepFrozen, keyBytes, show } from './layouts.ts';

// ---------------------------------------------------------------- the types (s.20.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
interface ContractCurveLeg {
  readonly mint: Address;
  readonly user: Address;
  readonly isBuy: boolean;
  readonly tokens: TokenUnits;
  readonly solAmount: Lamports;
  readonly quoteMint: Address | null;
  readonly quoteAmount: bigint;
  readonly fee: Lamports;
  readonly creatorFee: Lamports;
  readonly multiHop: boolean;
  readonly newer: boolean;
  readonly bytes: number;
}
interface ContractBuyLeg {
  readonly pool: Address;
  readonly user: Address;
  readonly baseOut: TokenUnits;
  readonly quoteIn: bigint;
  readonly multiHop: boolean;
  readonly newer: boolean;
  readonly bytes: number;
}
interface ContractSellLeg {
  readonly pool: Address;
  readonly user: Address;
  readonly baseIn: TokenUnits;
  readonly quoteOut: bigint;
  readonly newer: boolean;
  readonly bytes: number;
}
type ContractClass =
  | { readonly kind: 'trade'; readonly leg: EventParse<ContractCurveLeg | ContractBuyLeg | ContractSellLeg> }
  | { readonly kind: 'known'; readonly name: string }
  | { readonly kind: 'unknown' };
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<Parameters<typeof decodeCurveTradeLeg>, [Uint8Array]>,
  true satisfies Same<ReturnType<typeof decodeCurveTradeLeg>, EventParse<ContractCurveLeg>>,
  true satisfies Same<Parameters<typeof decodeSwapBuyLeg>, [Uint8Array]>,
  true satisfies Same<ReturnType<typeof decodeSwapBuyLeg>, EventParse<ContractBuyLeg>>,
  true satisfies Same<Parameters<typeof decodeSwapSellLeg>, [Uint8Array]>,
  true satisfies Same<ReturnType<typeof decodeSwapSellLeg>, EventParse<ContractSellLeg>>,
  true satisfies Same<Parameters<typeof classifyEvent>, ['pump' | 'pumpswap', Uint8Array]>,
  true satisfies Same<ReturnType<typeof classifyEvent>, ContractClass>,
];

// ---------------------------------------------------------------- views and helpers

type Parse<T> = { readonly ok: true; readonly event: T } | { readonly ok: false; readonly why: string };
interface CurveLegV {
  readonly mint: string;
  readonly user: string;
  readonly isBuy: boolean;
  readonly tokens: bigint;
  readonly solAmount: bigint;
  readonly quoteMint: string | null;
  readonly quoteAmount: bigint;
  readonly fee: bigint;
  readonly creatorFee: bigint;
  readonly multiHop: boolean;
  readonly newer: boolean;
  readonly bytes: number;
}
interface BuyLegV {
  readonly pool: string;
  readonly user: string;
  readonly baseOut: bigint;
  readonly quoteIn: bigint;
  readonly multiHop: boolean;
  readonly newer: boolean;
  readonly bytes: number;
}
interface SellLegV {
  readonly pool: string;
  readonly user: string;
  readonly baseIn: bigint;
  readonly quoteOut: bigint;
  readonly newer: boolean;
  readonly bytes: number;
}
type ClassV = { readonly kind: 'trade'; readonly leg: Parse<unknown> } | { readonly kind: 'known'; readonly name: string } | { readonly kind: 'unknown' };

const curve = (p: unknown): Parse<CurveLegV> => decodeCurveTradeLeg(p as Uint8Array) as Parse<CurveLegV>;
const buy = (p: unknown): Parse<BuyLegV> => decodeSwapBuyLeg(p as Uint8Array) as Parse<BuyLegV>;
const sell = (p: unknown): Parse<SellLegV> => decodeSwapSellLeg(p as Uint8Array) as Parse<SellLegV>;
const classify = (program: Venue, p: unknown): ClassV => classifyEvent(program, p as Uint8Array) as ClassV;
const WHYS = ['discriminator', 'short', 'malformed'];
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const whyOf = (r: Parse<unknown>): string => (r.ok ? 'ok' : r.why);
const disc8 = (name: string): string => createHash('sha256').update(`event:${name}`, 'utf8').digest('hex').slice(0, 16);
function eventOf<T>(r: Parse<T>, what = 'the payload'): T {
  if (!r.ok) {
    assert.fail(`${what}: expected ok, got ${show(r)}`);
  }
  return r.event;
}
function withDisc(p: Uint8Array, hex: string): Uint8Array {
  const out = p.slice();
  out.set(hexBytes(hex), 0);
  return out;
}
const flipped = (p: Uint8Array, i: number, x: number): Uint8Array => {
  const q = p.slice();
  q[i] = (q[i] as number) ^ x;
  return q;
};
/** k shareholders with synthetic keys and distinct bps. */
const holders = (k: number): readonly (readonly [Uint8Array, number])[] => Array.from({ length: k }, (_v, i) => [keyBytes(160 + i), i * 7 + 1] as const);
/** A key whose first byte is `b`. */
function keyStartingWith(b: number, i: number): Uint8Array {
  const k = synth('flow-first-byte', i).slice();
  k[0] = b;
  return k;
}
const QUOTE_MINT = synth('flow-quote-mint', 1);

// ---------------------------------------------------------------- FLOW_EVENT_RULES and the C109 lists

describe('FLOW_EVENT_RULES (s.20.1; R1, R2)', () => {
  it('is frozen through and has exactly the eight keys of s.20.1, with the C109 lists as {name: discriminator}', () => {
    assert.ok(isDeepFrozen(FLOW_EVENT_RULES), 'frozen through');
    assert.deepEqual(FLOW_EVENT_RULES, {
      tradeEvent: 'bddb7fd34ee661ee',
      buyEvent: '67f4521f2cf57777',
      sellEvent: '3e2f370aa503dc2a',
      maxStringBytes: 64,
      maxShareholders: 16,
      knownPump: asRecord(KNOWN_PUMP),
      knownPumpSwap: asRecord(KNOWN_PUMPSWAP),
      sizeIncompleteWith: ['CompleteEvent', 'PostCompleteBuyEvent'],
    });
  });

  it('tradeEvent and sellEvent are EVENT_RULES\' own; each trade discriminator is sha256("event:<Name>")[0..8], computed here', () => {
    assert.equal(FLOW_EVENT_RULES.tradeEvent, EVENT_RULES.tradeEvent);
    assert.equal(FLOW_EVENT_RULES.sellEvent, EVENT_RULES.sellEvent);
    assert.equal(FLOW_EVENT_RULES.maxStringBytes, EVENT_RULES.maxStringBytes);
    assert.equal(FLOW_EVENT_RULES.tradeEvent, disc8('TradeEvent'));
    assert.equal(FLOW_EVENT_RULES.buyEvent, disc8('BuyEvent'));
    assert.equal(FLOW_EVENT_RULES.sellEvent, disc8('SellEvent'));
  });

  it('C109: the lists hold 32 and 27 names, in IDL order, with no other key (P: the two lists merged)', () => {
    const pump = FLOW_EVENT_RULES.knownPump as Readonly<Record<string, string>>;
    const swap = FLOW_EVENT_RULES.knownPumpSwap as Readonly<Record<string, string>>;
    assert.equal(Object.keys(pump).length, 32);
    assert.equal(Object.keys(swap).length, 27);
    assert.deepEqual(Object.keys(pump), KNOWN_PUMP.map(([n]) => n));
    assert.deepEqual(Object.keys(swap), KNOWN_PUMPSWAP.map(([n]) => n));
    assert.ok(Object.isFrozen(pump) && Object.isFrozen(swap));
    assert.equal(new Set([...Object.keys(pump), ...Object.keys(swap)]).size, 50, '59 entries, 50 distinct names (9 shared)');
  });

  it('C109: every entry\'s discriminator is the first 8 bytes of sha256("event:" + name), the name exactly as written (P: one name misspelt)', () => {
    for (const [list, rec] of [
      ['pump', FLOW_EVENT_RULES.knownPump],
      ['pumpswap', FLOW_EVENT_RULES.knownPumpSwap],
    ] as const) {
      for (const [name, hex] of Object.entries(rec as Readonly<Record<string, string>>)) {
        assert.match(hex, /^[0-9a-f]{16}$/, `${list} ${name}`);
        assert.equal(hex, disc8(name), `${list} ${name}`);
      }
    }
  });

  it('C109: no collision inside a list; across them exactly the 9 shared names share a discriminator, each with the same name', () => {
    for (const v of ['pump', 'pumpswap'] as const) {
      const discs = listOf(v).map(([, d]) => d);
      assert.equal(new Set(discs).size, discs.length, v);
    }
    const pumpByDisc = new Map(KNOWN_PUMP.map(([n, d]) => [d, n]));
    const shared = KNOWN_PUMPSWAP.filter(([, d]) => pumpByDisc.has(d));
    assert.equal(shared.length, 9);
    for (const [n, d] of shared) {
      assert.equal(pumpByDisc.get(d), n, `${d} names ${n} in both lists`);
    }
    assert.deepEqual(
      [...SHARED_NAMES].sort(),
      [
        'AdminUpdateTokenIncentivesEvent',
        'ClaimCashbackEvent',
        'ClaimTokenIncentivesEvent',
        'CloseUserVolumeAccumulatorEvent',
        'ExtendAccountEvent',
        'InitUserVolumeAccumulatorEvent',
        'ReservedFeeRecipientsEvent',
        'SyncUserVolumeAccumulatorEvent',
        'UpdateCreatorFeeConfigEvent',
      ],
    );
  });

  it("C109: the snake_case and camelCase forms of the names match no discriminator of either list", () => {
    const all = new Set([...KNOWN_PUMP, ...KNOWN_PUMPSWAP].map(([, d]) => d));
    for (const [name] of [...KNOWN_PUMP, ...KNOWN_PUMPSWAP]) {
      const snake = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      const camel = name.charAt(0).toLowerCase() + name.slice(1);
      assert.ok(!all.has(disc8(snake)) && !all.has(disc8(camel)), name);
    }
  });

  it('the trade events are in their own lists; sizeIncompleteWith names two pump.fun events and no PumpSwap one (s.20.5 L6)', () => {
    const pump = FLOW_EVENT_RULES.knownPump as Readonly<Record<string, string>>;
    const swap = FLOW_EVENT_RULES.knownPumpSwap as Readonly<Record<string, string>>;
    assert.equal(pump['TradeEvent'], FLOW_EVENT_RULES.tradeEvent);
    assert.equal(swap['BuyEvent'], FLOW_EVENT_RULES.buyEvent);
    assert.equal(swap['SellEvent'], FLOW_EVENT_RULES.sellEvent);
    assert.ok(!Object.hasOwn(swap, 'TradeEvent') && !Object.hasOwn(pump, 'BuyEvent') && !Object.hasOwn(pump, 'SellEvent'));
    for (const n of FLOW_EVENT_RULES.sizeIncompleteWith as readonly string[]) {
      assert.ok(Object.hasOwn(pump, n) && !Object.hasOwn(swap, n), n);
    }
  });
});

describe('the fixture tables follow VERIFIED_FACTS s.19 and C109 (a check of the test helper itself)', () => {
  it('C109 as recorded: 32 and 27 rows, each discriminator = sha256("event:" + name)[0..8] computed here; the two UpdateCreatorFeeConfigEvent lengths differ', () => {
    assert.equal(KNOWN_PUMP.length, 32);
    assert.equal(KNOWN_PUMPSWAP.length, 27);
    for (const [n, d] of [...KNOWN_PUMP, ...KNOWN_PUMPSWAP]) {
      assert.equal(d, disc8(n), n);
    }
    const len = (v: Venue, n: string): number | undefined => listOf(v).find(([m]) => m === n)?.[2];
    assert.deepEqual([len('pump', 'UpdateCreatorFeeConfigEvent'), len('pumpswap', 'UpdateCreatorFeeConfigEvent')], [65, 57]);
    assert.deepEqual([len('pump', 'ExtendAccountEvent'), len('pumpswap', 'ExtendAccountEvent')], [96, 96]);
    assert.deepEqual([len('pump', 'CloseUserVolumeAccumulatorEvent'), len('pumpswap', 'InitUserVolumeAccumulatorEvent'), len('pump', 'ClaimCashbackEvent')], [80, 80, 72]);
    assert.equal(knownEvent('pump', 'UpdateCreatorFeeConfigEvent').length, 65);
    assert.equal(knownEvent('pumpswap', 'UpdateCreatorFeeConfigEvent').length, 57);
    assert.ok(ONLY_IN.pump.length === 32 - 9 - 1 && ONLY_IN.pumpswap.length === 27 - 9 - 2);
  });

  it('TradeEvent: the tail after shareholders tiles 291..387 (n = k = 0); the default is the live 399 B sell (n = 4, k = 0, SOL)', () => {
    assertEvTiles(TRADE_TAIL, QUOTE_MINT_AT, TRADE_END_AT, 'TradeEvent tail');
    assert.equal(QUOTE_AMOUNT_AT, 323);
    assert.equal(tradeEvent().length, 399);
    assert.equal(tradeKnownEnd(4, 0), 399);
    assert.equal(tradeEvent({ ixName: MULTI_HOP, shareholders: holders(2) }).length, tradeKnownEnd(14, 2));
    assert.equal(tailAt('quoteMint', 14, 2), 8 + 291 + 14 + 68);
    assert.equal(trade35End(4, 0), 383);
  });

  it('BuyEvent: the fixed fields tile 0..393, ix_name at 393, the shifted ones 397..486 (+ n); the default is the live 500 B (buy_v2)', () => {
    assertEvTiles(BUY_FIXED, 0, BUY_IX_NAME_AT, 'BuyEvent fixed');
    assertEvTiles(BUY_SHIFTED, BUY_IX_NAME_AT + 4, 486, 'BuyEvent after ix_name (n = 0)');
    assert.equal(BUY_FIXED.length + 1 + BUY_SHIFTED.length, 41, "the SDK's 41 fields");
    const at = (name: string): number | undefined => BUY_FIXED.find((s) => s.name === name)?.off;
    assert.deepEqual(['baseAmountOut', 'quoteAmountIn', 'userQuoteAmountIn', 'pool', 'user', 'minBaseAmountOut'].map(at), [8, 56, 104, 112, 144, 385]);
    assert.equal(buyEvent().length, 500);
    assert.equal(buyKnownEnd(6), 500);
    assert.equal(buyIdlEnd(6), 492);
  });

  it('SellEvent: 449 B by default (the IDL 441 plus quote_transfer_fee)', () => {
    assert.equal(sellEvent().length, SELL_KNOWN);
    assert.equal(SELL_IDL, 441);
  });
});

// ---------------------------------------------------------------- decodeCurveTradeLeg

describe('decodeCurveTradeLeg: every read field at its U38 and s.19 offset', () => {
  it('the live 399 B sell decodes to exactly the contract fields (R3)', () => {
    const r = curve(tradeEvent());
    assert.deepEqual(r, { ok: true, event: expectCurveLeg() });
    assert.deepEqual(eventOf(r), {
      mint: addr(synth('flow-mint', 1)),
      user: addr(synthOnCurve('flow-user', 1)),
      isBuy: false,
      tokens: TRADE_DEFAULTS.tokenAmount,
      solAmount: TRADE_DEFAULTS.solAmount,
      quoteMint: null,
      quoteAmount: TAIL_DEFAULTS.quoteAmount,
      fee: TRADE_DEFAULTS.fee,
      creatorFee: TRADE_DEFAULTS.creatorFee,
      multiHop: false,
      newer: false,
      bytes: 399,
    });
  });

  const fresh: readonly (readonly [string, TradeSpec])[] = [
    ['mint (0)', { mint: synth('flow-mint', 2) }],
    ['sol_amount (32)', { solAmount: 2_000_000_000_001n }],
    ['token_amount (40)', { tokenAmount: 123_456_789_012_345n }],
    ['user (49)', { user: synthOnCurve('flow-user', 2) }],
    ['fee (161)', { fee: 1_111_111_111n }],
    ['creator_fee (209)', { creatorFee: 222_222_222n }],
    ['quote_mint (291 + n + 34k)', { quoteMint: QUOTE_MINT }],
    ['quote_amount (323 + n + 34k)', { quoteAmount: 333_333_333n }],
  ];
  for (const [what, spec] of fresh) {
    it(`P: off by one at each field, a swapped field: ${what} alone changed reads back alone`, () => {
      assert.deepEqual(curve(tradeEvent(spec)), { ok: true, event: expectCurveLeg(spec) });
    });
  }

  it('P: big-endian: 0x0102030405060708, 2^53 + 1, 1 and 2^64 - 1 in each u64 read field read back exactly', () => {
    for (const name of ['solAmount', 'tokenAmount', 'fee', 'creatorFee', 'quoteAmount'] as const) {
      for (const v of [0x0102030405060708n, 2n ** 53n + 1n, 1n, U64_MAX]) {
        const spec: TradeSpec = { [name]: v };
        assert.deepEqual(curve(tradeEvent(spec)), { ok: true, event: expectCurveLeg(spec) }, `${name} = ${v}`);
      }
    }
  });

  it('the bytes no field of the leg comes from are not judged: each at its largest (0xff, bools 0xff) or zero gives the same leg', () => {
    const ff = new Uint8Array(32).fill(0xff);
    const loud: TradeSpec = {
      timestamp: U64_MAX,
      virtualSolReserves: U64_MAX,
      virtualTokenReserves: U64_MAX,
      realSolReserves: U64_MAX,
      realTokenReserves: U64_MAX,
      feeRecipient: ff,
      feeBasisPoints: U64_MAX,
      creator: ff,
      creatorFeeBasisPoints: U64_MAX,
      trackVolume: 0xff,
      totalUnclaimedTokens: U64_MAX,
      totalClaimedTokens: U64_MAX,
      currentSolVolume: U64_MAX,
      lastUpdateTimestamp: U64_MAX,
      mayhemMode: 0xff,
      cashbackFeeBasisPoints: U64_MAX,
      cashback: U64_MAX,
      buybackFeeBasisPoints: U64_MAX,
      buybackFee: U64_MAX,
      shareholders: [[ff, 0xffff]],
      virtualQuoteReserves: U64_MAX,
      realQuoteReserves: U64_MAX,
      holderRewardsBps: U64_MAX,
      holderRewards: U64_MAX,
      creatorFeeUnclaimed: U64_MAX,
      quoteTransferFee: U64_MAX,
      block0Fee: U64_MAX,
    };
    assert.deepEqual(curve(tradeEvent(loud)), { ok: true, event: expectCurveLeg(loud) });
    const quiet: TradeSpec = Object.fromEntries(Object.entries(loud).map(([k, v]) => [k, typeof v === 'bigint' ? 0n : typeof v === 'number' ? 0 : k === 'shareholders' ? [] : new Uint8Array(32)]));
    assert.deepEqual(curve(tradeEvent(quiet)), { ok: true, event: expectCurveLeg(quiet) });
  });

  it('P: 3f\'s netOut check copied in: sol_amount 0 with fees set (a non-SOL leg) decodes, and so do fees and cashback above sol_amount', () => {
    const nonSol: TradeSpec = { solAmount: 0n, fee: 1_234n, creatorFee: 300n, cashback: 50n, quoteMint: QUOTE_MINT, quoteAmount: 98_765n };
    const leg = eventOf(curve(tradeEvent(nonSol)));
    assert.deepEqual(leg, expectCurveLeg(nonSol));
    assert.deepEqual([leg.solAmount, leg.fee, leg.creatorFee, leg.quoteMint, leg.quoteAmount], [0n, 1_234n, 300n, addr(QUOTE_MINT), 98_765n]);
    for (const spec of [
      { solAmount: 100n, fee: 101n },
      { solAmount: 100n, creatorFee: 101n },
      { solAmount: 1n, fee: U64_MAX, creatorFee: U64_MAX, cashback: U64_MAX },
    ] as const satisfies readonly TradeSpec[]) {
      assert.deepEqual(curve(tradeEvent(spec)), { ok: true, event: expectCurveLeg(spec) }, show(spec));
    }
    // 3f's decoder keeps its own judgement (s.20.6: not touched): the same non-SOL payload is 'malformed' there
    assert.deepEqual(decodeCurveTradeEvent(tradeEvent(nonSol)), { ok: false, why: 'malformed' });
  });
});

describe('decodeCurveTradeLeg: is_buy (a strict bool at 48)', () => {
  it("0 is false, 1 is true; 2, 0x80 and 0xff are 'malformed' in a whole payload", () => {
    assert.equal(eventOf(curve(tradeEvent({ isBuy: 0 }))).isBuy, false);
    assert.equal(eventOf(curve(tradeEvent({ isBuy: 1 }))).isBuy, true);
    for (const v of [2, 0x80, 0xff]) {
      assert.deepEqual(curve(tradeEvent({ isBuy: v })), { ok: false, why: 'malformed' }, `is_buy ${v}`);
    }
  });

  it("P: is_buy read at 49 or 47: user's first byte (49) and token_amount's top byte (47) never move it", () => {
    assert.equal(eventOf(curve(tradeEvent({ isBuy: 0, user: keyStartingWith(1, 1) }))).isBuy, false, 'byte 49 = 1, is_buy 0');
    assert.equal(eventOf(curve(tradeEvent({ isBuy: 1, user: keyStartingWith(0, 2) }))).isBuy, true, 'byte 49 = 0, is_buy 1');
    assert.equal(eventOf(curve(tradeEvent({ isBuy: 0, tokenAmount: (1n << 56n) + 7n }))).isBuy, false, 'byte 47 = 1, is_buy 0');
    assert.equal(eventOf(curve(tradeEvent({ isBuy: 1, tokenAmount: 7n }))).isBuy, true, 'byte 47 = 0, is_buy 1');
  });

  it('P: user read at 48: the user is the 32 bytes from 49, whatever is_buy holds', () => {
    for (const isBuy of [0, 1]) {
      const user = keyStartingWith(0x5a, 3 + isBuy);
      assert.equal(eventOf(curve(tradeEvent({ isBuy, user }))).user, addr(user));
    }
  });
});

describe('decodeCurveTradeLeg: ix_name (u32 n at 250, at most 64) and multiHop', () => {
  for (const [n, name] of [
    [0, ''],
    [4, 'sell'],
    [14, MULTI_HOP],
    [64, 'b'.repeat(64)],
  ] as const) {
    it(`P: a string length not skipped: n = ${n} decodes, every field after it at its shifted offset`, () => {
      const spec: TradeSpec = { ixName: name, shareholders: holders(1), quoteMint: QUOTE_MINT, quoteAmount: 500_000_000n + BigInt(n) };
      const p = tradeEvent(spec);
      assert.equal(p.length, tradeKnownEnd(n, 1));
      assert.deepEqual(curve(p), { ok: true, event: expectCurveLeg(spec) });
      assert.equal(eventOf(curve(p)).multiHop, n === 14);
    });
  }

  it('P: the string compared by prefix: only exactly "multi_hop_swap" is multiHop (R7)', () => {
    assert.equal(eventOf(curve(tradeEvent({ ixName: MULTI_HOP }))).multiHop, true);
    for (const name of ['multi_hop_swapx', 'multi_hop_swa', 'Multi_hop_swap', `${MULTI_HOP}\u0000`, 'multi_hop_curve_swap', `${MULTI_HOP}${'_'.repeat(50)}`, 'xmulti_hop_swap', 'buy', 'sell']) {
      assert.equal(eventOf(curve(tradeEvent({ ixName: name }))).multiHop, false, JSON.stringify(name));
    }
  });

  it("P: no bound: n = 65, 100 and 1,000 are 'malformed' in a payload long enough to hold them", () => {
    for (const n of [FLOW_EVENT_RULES.maxStringBytes + 1, 100, 1_000]) {
      const p = tradeEvent({ ixName: new Uint8Array(n).fill(0x62) });
      assert.equal(p.length, tradeKnownEnd(n, 0));
      assert.deepEqual(curve(p), { ok: false, why: 'malformed' }, `n = ${n}`);
    }
  });

  it("a huge length (2^31, 2^32 - 1) is refused, never read: 'malformed' or 'short' (R4)", () => {
    for (const len of [2 ** 31, 2 ** 32 - 1]) {
      const r = curve(tradeEvent({ ixNameLength: len }));
      assert.ok(['malformed', 'short'].includes(whyOf(r)), whyOf(r));
    }
  });

  it('the name\'s bytes are not judged: invalid UTF-8 and 64 bytes of 0xff decode', () => {
    for (const name of [Uint8Array.of(0xff, 0x00, 0xfe, 0x80), new Uint8Array(64).fill(0xff)]) {
      assert.deepEqual(curve(tradeEvent({ ixName: name })), { ok: true, event: expectCurveLeg({ ixName: name }) });
    }
  });
});

describe('decodeCurveTradeLeg: shareholders (u32 k at 287 + n, 34 B each, at most 16) and the quote fields after it', () => {
  for (const k of [0, 1, 16]) {
    it(`P: the 34-byte stride as 32: k = ${k} decodes with quote_mint at 291 + n + 34k and quote_amount at 323 + n + 34k`, () => {
      for (const ixName of ['sell', MULTI_HOP]) {
        const spec: TradeSpec = { ixName, shareholders: holders(k), quoteMint: QUOTE_MINT, quoteAmount: 600_000_000n + BigInt(k) };
        const p = tradeEvent(spec);
        const n = ixName.length;
        assert.deepEqual([...p.subarray(tailAt('quoteMint', n, k), tailAt('quoteMint', n, k) + 32)], [...QUOTE_MINT], 'the encoder put the quote mint there');
        assert.deepEqual(curve(p), { ok: true, event: expectCurveLeg(spec) }, `k = ${k}, n = ${n}`);
      }
    });
  }

  it("P: no bound: k = 17 is 'malformed' in a payload long enough to hold 17 entries", () => {
    const p = tradeEvent({ shareholders: holders(17) });
    assert.equal(p.length, tradeKnownEnd(4, 17));
    assert.deepEqual(curve(p), { ok: false, why: 'malformed' });
    const r = curve(tradeEvent({ shareholderCount: 2 ** 32 - 1 }));
    assert.ok(['malformed', 'short'].includes(whyOf(r)), `a count of 2^32 - 1: ${whyOf(r)} (R4)`);
  });

  it('the entries are skipped, not judged: 0xff keys and bps, zero keys', () => {
    for (const entries of [[[new Uint8Array(32).fill(0xff), 0xffff]], [[new Uint8Array(32), 0]]] as const) {
      const spec: TradeSpec = { shareholders: entries };
      assert.deepEqual(curve(tradeEvent(spec)), { ok: true, event: expectCurveLeg(spec) });
    }
  });

  it('P: zero kept as an address: a zero quote_mint is null (SOL); any non-zero one is kept, even one with a single non-zero byte', () => {
    assert.equal(eventOf(curve(tradeEvent({ quoteMint: new Uint8Array(32) }))).quoteMint, null);
    for (const at of [0, 15, 31]) {
      const k = new Uint8Array(32);
      k[at] = 1;
      assert.equal(eventOf(curve(tradeEvent({ quoteMint: k }))).quoteMint, addr(k), `byte ${at}`);
    }
    assert.equal(eventOf(curve(tradeEvent({ quoteMint: QUOTE_MINT }))).quoteMint, addr(QUOTE_MINT));
  });

  it('P: the n or the k term dropped: quote_amount and quote_mint read back for every n in {0, 4, 14, 64} and k in {0, 1, 16}', () => {
    for (const n of [0, 4, 14, 64]) {
      for (const k of [0, 1, 16]) {
        const spec: TradeSpec = { ixName: 'q'.repeat(n), shareholders: holders(k), quoteMint: synth('flow-quote-mint', 10 + n + k), quoteAmount: 1_000_000_007n * BigInt(1 + n) + BigInt(k) };
        assert.deepEqual(curve(tradeEvent(spec)), { ok: true, event: expectCurveLeg(spec) }, `n = ${n}, k = ${k}`);
      }
    }
  });
});

describe('decodeCurveTradeLeg: lengths (the known end 395 + n + 34k) and newer (R6)', () => {
  for (const [n, k] of [
    [0, 0],
    [4, 0],
    [14, 1],
    [64, 16],
  ] as const) {
    it(`P: newer on the exact length; 'short' accepted: n = ${n}, k = ${k}: exactly ${tradeKnownEnd(n, k)} B decodes newer false, one byte less 'short', one more newer true`, () => {
      const spec: TradeSpec = { ixName: 'z'.repeat(n), shareholders: holders(k) };
      const end = tradeKnownEnd(n, k);
      const exact = tradeEvent(spec);
      assert.equal(exact.length, end);
      assert.deepEqual(curve(exact), { ok: true, event: expectCurveLeg(spec, end) });
      assert.equal(eventOf(curve(exact)).newer, false);
      assert.deepEqual(curve(exact.slice(0, end - 1)), { ok: false, why: 'short' });
      const longer = tradeEvent({ ...spec, extra: Uint8Array.of(0) });
      assert.deepEqual(curve(longer), { ok: true, event: expectCurveLeg({ ...spec, extra: Uint8Array.of(0) }, end + 1) });
      assert.equal(eventOf(curve(longer)).newer, true);
      for (let len = 8; len < end; len += 1) {
        assert.deepEqual(curve(exact.slice(0, len)), { ok: false, why: 'short' }, `${len} B`);
      }
    });
  }

  it('newer changes no field: the live shape plus 8, 96 and 1 MiB of arbitrary bytes gives the same leg with newer true', () => {
    const base = eventOf(curve(tradeEvent()));
    for (const extra of [new Uint8Array(8).fill(0xff), Uint8Array.from({ length: 96 }, (_v, i) => (i * 37 + 11) & 255), new Uint8Array(1 << 20).fill(0xa5)]) {
      const p = tradeEvent({ extra });
      assert.deepEqual(eventOf(curve(p)), { ...base, newer: true, bytes: p.length });
    }
  });

  it("P: prefix-decoded: the 35-field TradeEvent (cut at creator_fee_unclaimed's end, IDL 639b87f) is 'short' (P101)", () => {
    for (const [n, k] of [
      [4, 0],
      [3, 0],
      [14, 1],
    ] as const) {
      const p = tradeEvent({ ixName: 'y'.repeat(n), shareholders: holders(k) }).slice(0, trade35End(n, k));
      assert.equal(p.length, tradeKnownEnd(n, k) - 16);
      assert.deepEqual(curve(p), { ok: false, why: 'short' }, `n = ${n}, k = ${k}`);
    }
  });

  it("under 8 bytes is 'short' whatever the bytes (R4)", () => {
    const p = tradeEvent();
    for (let len = 0; len < 8; len += 1) {
      assert.deepEqual(curve(p.slice(0, len)), { ok: false, why: 'short' }, `${len} B`);
      assert.deepEqual(curve(new Uint8Array(len).fill(0x3e)), { ok: false, why: 'short' }, `${len} B of another discriminator's first byte`);
    }
  });

  it("R4: the lengths come before the bool: a cut payload with is_buy 2 is 'short'; whole, it is 'malformed'", () => {
    const p = tradeEvent({ isBuy: 2 });
    assert.deepEqual(curve(p), { ok: false, why: 'malformed' });
    for (const len of [57, 262, 300, p.length - 1]) {
      assert.deepEqual(curve(p.slice(0, len)), { ok: false, why: 'short' }, `${len} B`);
    }
  });
});

describe('decodeCurveTradeLeg: the discriminator by decoder', () => {
  it("another event is 'discriminator': BuyEvent, SellEvent, CompleteEvent, the event-CPI tag, zero bytes; at any length from 8", () => {
    for (const hex of [disc8('BuyEvent'), disc8('SellEvent'), disc8('CompleteEvent'), disc8('PostCompleteBuyEvent'), EVENT_CPI_TAG, '0000000000000000']) {
      for (const len of [8, 100, 398, 399]) {
        assert.deepEqual(curve(withDisc(tradeEvent({ isBuy: 7 }), hex).slice(0, len)), { ok: false, why: 'discriminator' }, `${hex} at ${len} B`);
      }
    }
  });

  it("each discriminator byte changed is 'discriminator'; a BuyEvent or SellEvent payload is 'discriminator'; no prefix is skipped", () => {
    const p = tradeEvent();
    for (let i = 0; i < 8; i += 1) {
      assert.deepEqual(curve(flipped(p, i, 0x01)), { ok: false, why: 'discriminator' }, `byte ${i}`);
    }
    assert.deepEqual(curve(buyEvent()), { ok: false, why: 'discriminator' });
    assert.deepEqual(curve(sellEvent()), { ok: false, why: 'discriminator' });
    assert.deepEqual(curve(concat(hexBytes(EVENT_CPI_TAG), p)), { ok: false, why: 'discriminator' });
  });
});

describe('decodeCurveTradeLeg: the live golden sizes (VERIFIED_FACTS s.19: 395 + n, k = 0)', () => {
  for (const [ixName, len, isBuy] of TRADE_GOLDEN) {
    it(`${ixName}: ${len} B decodes with newer false`, () => {
      const spec: TradeSpec = { ixName, isBuy };
      const p = tradeEvent(spec);
      assert.equal(p.length, len);
      const leg = eventOf(curve(p));
      assert.deepEqual(leg, expectCurveLeg(spec, len));
      assert.deepEqual([leg.newer, leg.isBuy, leg.multiHop, leg.bytes], [false, isBuy === 1, ixName === MULTI_HOP, len]);
    });
  }
});

// ---------------------------------------------------------------- decodeSwapBuyLeg

describe('decodeSwapBuyLeg: the fields at 8, 56, 112 and 144, ix_name at 393', () => {
  it('the live 500 B (buy_v2) decodes to exactly the contract fields (R3)', () => {
    assert.deepEqual(buy(buyEvent()), { ok: true, event: expectSwapBuyLeg() });
    assert.deepEqual(eventOf(buy(buyEvent())), {
      pool: addr(synth('flow-pool', 1)),
      user: addr(synthOnCurve('flow-user', 1)),
      baseOut: BUY_DEFAULTS.baseAmountOut,
      quoteIn: BUY_DEFAULTS.quoteAmountIn,
      multiHop: false,
      newer: false,
      bytes: 500,
    });
  });

  const fresh: readonly (readonly [string, BuySpec])[] = [
    ['base_amount_out (8)', { baseAmountOut: 111_222_333_444_555n }],
    ['quote_amount_in (56)', { quoteAmountIn: 9_876_543_211n }],
    ['pool (112)', { pool: synth('flow-pool', 2) }],
    ['user (144)', { user: synthOnCurve('flow-user', 3) }],
  ];
  for (const [what, spec] of fresh) {
    it(`P: off by one, a swapped field: ${what} alone changed reads back alone`, () => {
      assert.deepEqual(buy(buyEvent(spec)), { ok: true, event: expectSwapBuyLeg(spec) });
    });
  }

  it("P: a neighbour read for quoteIn: max_quote_amount_in (16), quote_amount_in_with_lp_fee (96) and user_quote_amount_in (104) are not it", () => {
    const leg = eventOf(buy(buyEvent({ maxQuoteAmountIn: 1n, quoteAmountIn: 2n, quoteAmountInWithLpFee: 3n, userQuoteAmountIn: 4n })));
    assert.equal(leg.quoteIn, 2n);
  });

  it('P: big-endian: 0x0102030405060708, 2^53 + 1 and 2^64 - 1 in both u64 read fields', () => {
    for (const name of ['baseAmountOut', 'quoteAmountIn'] as const) {
      for (const v of [0x0102030405060708n, 2n ** 53n + 1n, U64_MAX]) {
        assert.deepEqual(buy(buyEvent({ [name]: v })), { ok: true, event: expectSwapBuyLeg({ [name]: v }) }, `${name} = ${v}`);
      }
    }
  });

  it('the bytes no field of the leg comes from are not judged (track_volume and can_boost 0xff included)', () => {
    const read = new Set(['baseAmountOut', 'quoteAmountIn', 'pool', 'user']);
    const others = [...BUY_FIXED, ...BUY_SHIFTED].filter((s) => !read.has(s.name));
    const loud = Object.fromEntries(others.map((s) => [s.name, s.kind === 'key' ? new Uint8Array(32).fill(0xff) : s.kind === 'u8' ? 0xff : s.kind === 'i128' ? -1n : U64_MAX])) as BuySpec;
    assert.deepEqual(buy(buyEvent(loud)), { ok: true, event: expectSwapBuyLeg(loud) });
    const quiet = Object.fromEntries(others.map((s) => [s.name, s.kind === 'key' ? new Uint8Array(32) : s.kind === 'u8' ? 0 : 0n])) as BuySpec;
    assert.deepEqual(buy(buyEvent(quiet)), { ok: true, event: expectSwapBuyLeg(quiet) });
  });

  it('P: ix_name read at 392 or 397: n = 0, 3, 6, 14 and 64 decode, whatever min_base_amount_out (385..393) holds', () => {
    for (const min of [0n, 0x1122_3344_5566_7788n, U64_MAX]) {
      for (const n of [0, 3, 6, 14, 64]) {
        const spec: BuySpec = { minBaseAmountOut: min, ixName: n === 14 ? MULTI_HOP : 'c'.repeat(n) };
        const p = buyEvent(spec);
        assert.deepEqual([...p.subarray(8 + BUY_IX_NAME_AT, 8 + BUY_IX_NAME_AT + 4)], [n, 0, 0, 0], 'the encoder put n at 393');
        assert.deepEqual(buy(p), { ok: true, event: expectSwapBuyLeg(spec) }, `min ${min}, n = ${n}`);
      }
    }
  });

  it('multiHop only for exactly "multi_hop_swap" (R7)', () => {
    assert.equal(eventOf(buy(buyEvent({ ixName: MULTI_HOP }))).multiHop, true);
    for (const name of ['multi_hop_swapx', 'multi_hop_swa', 'MULTI_HOP_SWAP', 'buy_v2', '']) {
      assert.equal(eventOf(buy(buyEvent({ ixName: name }))).multiHop, false, name);
    }
  });

  it("P: no bound: n = 65 and 300 are 'malformed' in a payload long enough; a huge n is 'malformed' or 'short' (R4)", () => {
    for (const n of [65, 300]) {
      const p = buyEvent({ ixName: new Uint8Array(n).fill(0x63) });
      assert.equal(p.length, buyKnownEnd(n));
      assert.deepEqual(buy(p), { ok: false, why: 'malformed' }, `n = ${n}`);
    }
    for (const len of [2 ** 31, 2 ** 32 - 1]) {
      assert.ok(['malformed', 'short'].includes(whyOf(buy(buyEvent({ ixNameLength: len })))));
    }
  });
});

describe('decodeSwapBuyLeg: lengths (the known end 494 + n) and newer (R6)', () => {
  for (const n of [0, 6, 14, 64]) {
    it(`P: the IDL length 486 + n taken as known: n = ${n}: ${buyKnownEnd(n)} B decodes newer false, ${buyKnownEnd(n) - 1} 'short', ${buyIdlEnd(n)} (the IDL's) 'short', +1 newer`, () => {
      const spec: BuySpec = { ixName: 'd'.repeat(n) };
      const end = buyKnownEnd(n);
      const p = buyEvent(spec);
      assert.equal(p.length, end);
      assert.equal(eventOf(buy(p)).newer, false);
      assert.deepEqual(buy(p.slice(0, end - 1)), { ok: false, why: 'short' });
      assert.deepEqual(buy(p.slice(0, buyIdlEnd(n))), { ok: false, why: 'short' });
      const longer = buyEvent({ ...spec, extra: Uint8Array.of(9) });
      assert.deepEqual(buy(longer), { ok: true, event: expectSwapBuyLeg({ ...spec, extra: Uint8Array.of(9) }, end + 1) });
      assert.equal(eventOf(buy(longer)).newer, true);
      for (let len = 8; len < end; len += 1) {
        assert.deepEqual(buy(p.slice(0, len)), { ok: false, why: 'short' }, `${len} B`);
      }
    });
  }

  it("under 8 bytes 'short'; another discriminator 'discriminator' at any length from 8 (TradeEvent, SellEvent, CreatePoolEvent, zeros)", () => {
    for (let len = 0; len < 8; len += 1) {
      assert.deepEqual(buy(buyEvent().slice(0, len)), { ok: false, why: 'short' });
    }
    for (const hex of [TRADE_EVENT_DISC, SELL_EVENT_DISC, disc8('CreatePoolEvent'), '0000000000000000']) {
      for (const len of [8, 404, 500]) {
        assert.deepEqual(buy(withDisc(buyEvent(), hex).slice(0, len)), { ok: false, why: 'discriminator' }, `${hex} at ${len} B`);
      }
    }
    for (let i = 0; i < 8; i += 1) {
      assert.deepEqual(buy(flipped(buyEvent(), i, 0x80)), { ok: false, why: 'discriminator' }, `byte ${i}`);
    }
  });
});

describe('decodeSwapBuyLeg: the live golden sizes (VERIFIED_FACTS s.19: 494 + n)', () => {
  for (const [ixName, len] of BUY_GOLDEN) {
    it(`${ixName}: ${len} B decodes with newer false (P: every live event newer)`, () => {
      const p = buyEvent({ ixName });
      assert.equal(p.length, len);
      const leg = eventOf(buy(p));
      assert.deepEqual(leg, expectSwapBuyLeg({ ixName }, len));
      assert.deepEqual([leg.newer, leg.multiHop, leg.bytes], [false, ixName === MULTI_HOP, len]);
    });
  }
});

// ---------------------------------------------------------------- decodeSwapSellLeg

describe('decodeSwapSellLeg: the fields at 8, 104, 112 and 144; the known length 449', () => {
  it('the live 449 B decodes to exactly the contract fields (R3)', () => {
    assert.deepEqual(sell(sellEvent()), { ok: true, event: expectSwapSellLeg() });
    const leg = eventOf(sell(sellEvent()));
    assert.deepEqual(Object.keys(leg).sort(), ['baseIn', 'bytes', 'newer', 'pool', 'quoteOut', 'user']);
    assert.deepEqual([leg.pool, leg.user, leg.newer, leg.bytes], [addr(synth('flow-pool', 1)), addr(synthOnCurve('flow-user', 1)), false, 449]);
  });

  const fresh: readonly (readonly [string, SellSpec])[] = [
    ['base_amount_in (8)', { baseAmountIn: 111_222_333_444_555n }],
    ['user_quote_amount_out (104)', { userQuoteAmountOut: 9_909_846_001n }],
    ['pool (112)', { pool: synth('flow-pool', 3) }],
    ['user (144)', { user: synthOnCurve('flow-user', 4) }],
  ];
  for (const [what, spec] of fresh) {
    it(`P: off by one, a swapped field: ${what} alone changed reads back alone`, () => {
      assert.deepEqual(sell(sellEvent(spec)), { ok: true, event: expectSwapSellLeg(spec) });
    });
  }

  it("P: a neighbour read for quoteOut: quote_amount_out (56) and quote_amount_out_without_lp_fee (96) are not it", () => {
    assert.equal(eventOf(sell(sellEvent({ quoteAmountOut: 1n, quoteAmountOutWithoutLpFee: 2n, userQuoteAmountOut: 3n }))).quoteOut, 3n);
  });

  it('P: big-endian: 0x0102030405060708, 2^53 + 1 and 2^64 - 1 in both u64 read fields', () => {
    for (const name of ['baseAmountIn', 'userQuoteAmountOut'] as const) {
      for (const v of [0x0102030405060708n, 2n ** 53n + 1n, U64_MAX]) {
        assert.deepEqual(sell(sellEvent({ [name]: v })), { ok: true, event: expectSwapSellLeg({ [name]: v }) }, `${name} = ${v}`);
      }
    }
  });

  it('the bytes no field of the leg comes from are not judged: can_boost 0xff, a negative virtual quote, a non-zero quote_transfer_fee', () => {
    for (const spec of [{ canBoost: 0xff }, { virtualQuoteReserves: -5n }, { quoteTransferFee: U64_MAX }, { quoteAmountOut: U64_MAX, coinCreator: new Uint8Array(32) }] as const satisfies readonly SellSpec[]) {
      assert.deepEqual(sell(sellEvent(spec)), { ok: true, event: expectSwapSellLeg(spec) }, show(spec));
    }
  });

  it("P: 441 taken as known: 449 B newer false; 448 and the IDL's 441 'short'; 450 newer true; every length from 8 to 448 'short' (R6)", () => {
    const p = sellEvent();
    assert.equal(eventOf(sell(p)).newer, false);
    assert.deepEqual(sell(p.slice(0, 448)), { ok: false, why: 'short' });
    assert.deepEqual(sell(p.slice(0, SELL_IDL)), { ok: false, why: 'short' });
    const longer = sellEvent({ extra: Uint8Array.of(1) });
    assert.deepEqual(sell(longer), { ok: true, event: expectSwapSellLeg({ extra: Uint8Array.of(1) }, 450) });
    assert.equal(eventOf(sell(longer)).newer, true);
    for (let len = 8; len < SELL_KNOWN; len += 1) {
      assert.deepEqual(sell(p.slice(0, len)), { ok: false, why: 'short' }, `${len} B`);
    }
    for (let len = 0; len < 8; len += 1) {
      assert.deepEqual(sell(p.slice(0, len)), { ok: false, why: 'short' }, `${len} B`);
    }
  });

  it("another discriminator is 'discriminator' at any length from 8: TradeEvent, BuyEvent, zeros; a TradeEvent or BuyEvent payload", () => {
    for (const hex of [TRADE_EVENT_DISC, disc8('BuyEvent'), '0000000000000000']) {
      for (const len of [8, 448, 449]) {
        assert.deepEqual(sell(withDisc(sellEvent(), hex).slice(0, len)), { ok: false, why: 'discriminator' }, `${hex} at ${len} B`);
      }
    }
    assert.deepEqual(sell(tradeEvent()), { ok: false, why: 'discriminator' });
    assert.deepEqual(sell(buyEvent()), { ok: false, why: 'discriminator' });
  });
});

// ---------------------------------------------------------------- the three decoders: inputs, hostile values, frozen answers

describe('the three flow decoders: inputs and frozen answers', () => {
  const decoders: readonly (readonly [string, (p: unknown) => Parse<{ readonly bytes: number }>, () => Uint8Array])[] = [
    ['decodeCurveTradeLeg', curve, () => tradeEvent()],
    ['decodeSwapBuyLeg', buy, () => buyEvent()],
    ['decodeSwapSellLeg', sell, () => sellEvent()],
  ];
  const answer = (name: string, decode: (p: unknown) => unknown, v: unknown): Parse<{ readonly bytes: number }> => {
    try {
      return decode(v) as Parse<{ readonly bytes: number }>;
    } catch (e) {
      assert.fail(`${name} threw: ${String(e)}`);
    }
  };

  for (const [name, decode, build] of decoders) {
    it(`${name}: the answer is frozen through; a refusal is frozen too`, () => {
      const r = decode(build());
      assert.ok(r.ok && isDeepFrozen(r));
      assert.throws(() => {
        (r.event as { bytes: number }).bytes = 0;
      }, TypeError);
      const bad = decode(new Uint8Array(3));
      assert.ok(!bad.ok && Object.isFrozen(bad));
    });

    it(`${name}: a view at byteOffset 13 decodes as its own bytes; a Buffer works; the input is not changed`, () => {
      const p = build();
      const big = new Uint8Array(13 + p.length + 5).fill(0x5a);
      big.set(p, 13);
      assert.deepEqual(decode(big.subarray(13, 13 + p.length)), decode(p));
      assert.deepEqual(decode(Buffer.from(p)), decode(p));
      const before = p.slice();
      decode(p);
      assert.deepEqual(p, before);
    });

    it(`${name}: R4: what is no Uint8Array is 'malformed', never a throw (an array, an ArrayBuffer, a DataView, a Uint16Array, text, numbers, null)`, () => {
      const p = build();
      for (const bad of [[...p], p.buffer, new DataView(p.buffer), new Uint16Array(p.length), new Int8Array(p.buffer), 'payload', 42, 42n, undefined, null, { length: p.length }]) {
        assert.deepEqual(answer(name, decode, bad), { ok: false, why: 'malformed' }, typeof bad);
      }
    });

    it(`${name}: P: the payload read in place, not copied: a Proxy of a good payload, a detached view, an out-of-bounds view and proxies whose traps throw are 'malformed'`, () => {
      const good = build();
      assert.equal(decode(good).ok, true, 'the good payload itself decodes');
      const detached = good.slice();
      detached.buffer.transfer();
      const rb = new ArrayBuffer(good.length, { maxByteLength: good.length + 64 });
      const outOfBounds = new Uint8Array(rb, 0, good.length);
      outOfBounds.set(good);
      rb.resize(8);
      const boom = (): never => {
        throw new Error('a hostile trap');
      };
      for (const [what, bad] of [
        ['a Proxy of a good payload', new Proxy(good.slice(), {})],
        ['a detached view', detached],
        ['an out-of-bounds view of a shrunk resizable buffer', outOfBounds],
        ['a Proxy whose getPrototypeOf throws', new Proxy(good.slice(), { getPrototypeOf: boom })],
        ['a Proxy whose every trap throws', new Proxy(good.slice(), { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom })],
      ] as const) {
        assert.deepEqual(answer(name, decode, bad), { ok: false, why: 'malformed' }, what);
      }
    });

    it(`${name}: throwing getters, a hostile prototype and a length-tracking view of a resized buffer: never a throw, an allowed answer`, () => {
      const good = build();
      const getter = good.slice();
      for (const prop of ['length', 'byteOffset', 'buffer', 'subarray', 'slice']) {
        Object.defineProperty(getter, prop, {
          get(): never {
            throw new Error('a hostile getter');
          },
        });
      }
      const r1 = answer(name, decode, getter);
      assert.ok(!r1.ok ? WHYS.includes(r1.why) : r1.event.bytes === good.length, show(r1));
      const proto = good.slice();
      Object.setPrototypeOf(
        proto,
        new Proxy(Uint8Array.prototype, {
          getPrototypeOf(): never {
            throw new Error('a hostile prototype');
          },
        }),
      );
      const r2 = answer(name, decode, proto);
      assert.ok(!r2.ok ? WHYS.includes(r2.why) : r2.event.bytes === good.length, show(r2));
      const rb = new ArrayBuffer(good.length, { maxByteLength: good.length + 64 });
      const tracking = new Uint8Array(rb);
      tracking.set(good);
      rb.resize(good.length - 1);
      assert.deepEqual(answer(name, decode, tracking), { ok: false, why: 'short' }, 'shrunk by one byte: its own bytes, one short');
      rb.resize(good.length + 3);
      const r3 = answer(name, decode, tracking);
      assert.ok(r3.ok && r3.event.bytes === good.length + 3, `grown by three: ${show(r3)}`);
    });
  }
});

// ---------------------------------------------------------------- classifyEvent

describe('classifyEvent: keyed by (program, discriminator) (s.20.6; R5)', () => {
  it('P: the discriminator alone: a TradeEvent in a PumpSwap frame, and a BuyEvent or SellEvent in a pump.fun frame, are unknown', () => {
    assert.deepEqual(classify('pumpswap', tradeEvent()), { kind: 'unknown' });
    assert.deepEqual(classify('pump', buyEvent()), { kind: 'unknown' });
    assert.deepEqual(classify('pump', sellEvent()), { kind: 'unknown' });
  });

  it('a trade discriminator in its own venue goes to its decoder: the answer is that decoder\'s, as `leg` (R3)', () => {
    const t = tradeEvent();
    const b = buyEvent({ ixName: MULTI_HOP });
    const s = sellEvent();
    assert.deepEqual(classify('pump', t), { kind: 'trade', leg: decodeCurveTradeLeg(t) });
    assert.deepEqual(classify('pumpswap', b), { kind: 'trade', leg: decodeSwapBuyLeg(b) });
    assert.deepEqual(classify('pumpswap', s), { kind: 'trade', leg: decodeSwapSellLeg(s) });
    assert.deepEqual(classify('pump', t), { kind: 'trade', leg: { ok: true, event: expectCurveLeg() } });
  });

  it('a trade discriminator that fails to decode is still a trade, with the refusal (DECODE counts it; VENUE_CHANGED (b) does not)', () => {
    const short35 = tradeEvent().slice(0, trade35End(4, 0));
    assert.deepEqual(classify('pump', short35), { kind: 'trade', leg: { ok: false, why: 'short' } });
    assert.deepEqual(classify('pump', hexBytes(TRADE_EVENT_DISC)), { kind: 'trade', leg: { ok: false, why: 'short' } });
    assert.deepEqual(classify('pump', tradeEvent({ isBuy: 9 })), { kind: 'trade', leg: { ok: false, why: 'malformed' } });
    assert.deepEqual(classify('pumpswap', buyEvent().slice(0, buyIdlEnd(6))), { kind: 'trade', leg: { ok: false, why: 'short' } });
    assert.deepEqual(classify('pumpswap', sellEvent().slice(0, SELL_IDL)), { kind: 'trade', leg: { ok: false, why: 'short' } });
  });

  it('every listed non-trade event is known, by its name, in its own venue', () => {
    for (const v of ['pump', 'pumpswap'] as const) {
      for (const [name] of listOf(v)) {
        if (TRADE_NAMES[v].includes(name)) {
          continue;
        }
        assert.deepEqual(classify(v, knownEvent(v, name)), { kind: 'known', name }, `${v} ${name}`);
      }
    }
  });

  it('P: the two lists merged: a name in one list only is unknown in the other venue; the 9 shared names are known in both', () => {
    for (const name of ONLY_IN.pump) {
      assert.deepEqual(classify('pumpswap', knownEvent('pump', name)), { kind: 'unknown' }, `pump-only ${name} in a PumpSwap frame`);
    }
    for (const name of ONLY_IN.pumpswap) {
      assert.deepEqual(classify('pump', knownEvent('pumpswap', name)), { kind: 'unknown' }, `PumpSwap-only ${name} in a pump.fun frame`);
    }
    for (const name of SHARED_NAMES) {
      for (const from of ['pump', 'pumpswap'] as const) {
        for (const to of ['pump', 'pumpswap'] as const) {
          assert.deepEqual(classify(to, knownEvent(from, name)), { kind: 'known', name }, `${name} built as ${from}, read in ${to}`);
        }
      }
    }
    assert.ok(ONLY_IN.pump.includes('CompleteEvent') && ONLY_IN.pumpswap.includes('CreatePoolEvent'));
  });

  it('a known event is never length-judged: the discriminator alone, one byte under and over its length, 1,000 B more, 0xff bodies', () => {
    for (const [v, name, len] of [
      ['pump', 'CloseUserVolumeAccumulatorEvent', 80],
      ['pumpswap', 'InitUserVolumeAccumulatorEvent', 80],
      ['pump', 'ClaimCashbackEvent', 72],
      ['pumpswap', 'ExtendAccountEvent', 96],
      ['pump', 'CompleteEvent', 144],
      ['pump', 'PostCompleteBuyEvent', 240],
      ['pump', 'CreateEvent', 272],
      ['pumpswap', 'UpdateCreatorFeeConfigEvent', 57],
    ] as const) {
      for (const length of [8, len - 1, len, len + 1, len + 1_000]) {
        for (const fill of [0, 0xff]) {
          assert.deepEqual(classify(v, knownEvent(v, name, { length, fill })), { kind: 'known', name }, `${v} ${name} at ${length} B, fill ${fill}`);
        }
      }
    }
  });

  it('outside the venue\'s list is unknown: other programs\' events, the event-CPI tag, snake_case forms, a flipped bit, a shifted discriminator', () => {
    const outside = [
      disc8('Foo'),
      disc8('trade_event'),
      disc8('close_user_volume_accumulator_event'),
      '40c6cde8260871e2', // SwapEvent (Raydium CPMM and CLMM, DFlow's and OKX's IDLs; VERIFIED_FACTS s.19)
      '494f4e7fb8d50ddc', // DFlow's FeeEvent
      '1041ae916c1621b8', // DFlow's FeeWithdrawalEvent
      EVENT_CPI_TAG,
      '0000000000000000',
      'ffffffffffffffff',
    ];
    for (const v of ['pump', 'pumpswap'] as const) {
      for (const hex of outside) {
        assert.deepEqual(classify(v, concat(hexBytes(hex), new Uint8Array(80))), { kind: 'unknown' }, `${v} ${hex}`);
      }
      for (const [name] of listOf(v)) {
        const p = TRADE_NAMES[v].includes(name) ? (name === 'TradeEvent' ? tradeEvent() : name === 'BuyEvent' ? buyEvent() : sellEvent()) : knownEvent(v, name);
        assert.deepEqual(classify(v, flipped(p, 7, 0x01)), { kind: 'unknown' }, `${v} ${name} with its last discriminator bit flipped`);
        assert.deepEqual(classify(v, concat(Uint8Array.of(0), p)), { kind: 'unknown' }, `${v} ${name} one byte late`);
      }
    }
  });

  it('R5: a payload under 8 bytes is unknown in both venues, even the start of a listed discriminator', () => {
    for (const v of ['pump', 'pumpswap'] as const) {
      for (let len = 0; len < 8; len += 1) {
        assert.deepEqual(classify(v, hexBytes(TRADE_EVENT_DISC).slice(0, len)), { kind: 'unknown' }, `${v} ${len} B`);
        assert.deepEqual(classify(v, hexBytes(disc8('ClaimCashbackEvent')).slice(0, len)), { kind: 'unknown' }, `${v} ${len} B`);
      }
    }
  });

  it('every answer is frozen through and has exactly its kind\'s fields', () => {
    const answers = [classify('pump', tradeEvent()), classify('pump', knownEvent('pump', 'CompleteEvent')), classify('pumpswap', knownEvent('pump', 'CompleteEvent')), classify('pumpswap', hexBytes(EVENT_CPI_TAG))];
    for (const a of answers) {
      assert.ok(isDeepFrozen(a), show(a));
    }
    assert.deepEqual(answers.map((a) => Object.keys(a).sort()), [['kind', 'leg'], ['kind', 'name'], ['kind'], ['kind']]);
  });

  it('hostile payloads never throw: proxies, detached views, non-bytes; the answer is one of the three kinds (R5)', () => {
    const good = tradeEvent();
    const detached = good.slice();
    detached.buffer.transfer();
    const boom = (): never => {
      throw new Error('a hostile trap');
    };
    for (const v of ['pump', 'pumpswap'] as const) {
      for (const bad of [new Proxy(good.slice(), {}), new Proxy(good.slice(), { get: boom, getPrototypeOf: boom }), detached, [...good], good.buffer, 'x', 7, null, undefined, { length: 9 }]) {
        let a: ClassV;
        try {
          a = classify(v, bad);
        } catch (e) {
          assert.fail(`classifyEvent threw: ${String(e)}`);
        }
        assert.ok(['trade', 'known', 'unknown'].includes(a.kind), show(a));
        if (a.kind === 'trade') {
          assert.equal(a.leg.ok, false, 'a hostile payload is never a decoded leg');
        }
      }
    }
  });

  it('the IX_NAME_AT of 3f\'s TradeEvent encoder is the one these payloads use (250)', () => {
    assert.equal(IX_NAME_AT, 250);
    assert.equal(anchorEventDisc('TradeEvent'), TRADE_EVENT_DISC);
  });
});

describe('the types are the contract (checked by tsc; see TYPES_PINNED)', () => {
  it('eight pins', () => {
    assert.equal(TYPES_PINNED.length, 8);
  });
});

// Main session (3g-1): a program name outside the two venues (a caller bug or a hostile value) is 'unknown', never a
// decode under the wrong program and never a throw.
describe('classifyEvent outside the two venues (main session, 3g-1)', () => {
  it("any other program name is 'unknown', even for a trade or listed discriminator", () => {
    for (const program of ['other', 'jupiter-v6', '', 'Pump', 'pumpswap ', undefined, null, 7]) {
      for (const payload of [tradeEvent(), knownEvent('pump', 'CompleteEvent'), knownEvent('pumpswap', 'CreatePoolEvent')]) {
        assert.deepEqual(classifyEvent(program as never, payload), { kind: 'unknown' }, String(program));
      }
    }
  });
});
