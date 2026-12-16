// venues/events.ts (step 3f-1, PHASE3_DESIGN s.19.1 and s.19.7; VERIFIED_FACTS s.18 "U38 addendum"): EVENT_RULES,
// decodeCurveTradeEvent (pump.fun TradeEvent) and decodeSwapSellEvent (PumpSwap SellEvent), on SYNTHETIC payloads
// built by tests/unit/venues/event-layouts.ts from the IDL order and U38's recorded offsets: no live payload, every key
// synthetic (D13). Written before the code (D14). Covers the discriminator by decoder, every read field at its offset,
// is_buy's bool, ix_name's bounded length (0, 4, 64 accepted, 65 'malformed', past the payload 'short'), cashback at
// 263 + n, netOut = sol_amount - fee - creator_fee - cashback (negative 'malformed'), the signed i128 virtual quote,
// the exact minimum length and one byte short, trailing bytes not judged, frozen answers, inputs. Each test names the
// s.19.17 planted bug it is aimed at ("P: ...").
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_RULES, decodeCurveTradeEvent, decodeSwapSellEvent } from '../../../src/venues/events.ts';
import {
  EVENT_CPI_TAG,
  IX_NAME_AT,
  SELL_EVENT_DISC,
  SELL_IDL_BYTES,
  SELL_LIVE_BYTES,
  SELL_MIN_BYTES,
  SELL_SPECS,
  SHAREHOLDERS_AT,
  TRADE_DEFAULTS,
  TRADE_EVENT_DISC,
  TRADE_FIXED,
  TRADE_SHIFTED,
  anchorEventDisc,
  assertEvTiles,
  buildSellEvent,
  buildTradeEvent,
  cashbackAt,
  expectCurveEvent,
  expectSwapEvent,
  tradeMinBytes,
  type SellFields,
  type TradeFields,
} from './event-layouts.ts';
import { I128_MAX, I128_MIN, U64_MAX, hexBytes, isDeepFrozen, keyBytes, keyOf, leBytes, show } from './layouts.ts';

/** s.19.1's EventParse, CurveSellEvent and SwapSellEvent as this test reads them (the brands erased). */
type Parse<T> = { readonly ok: true; readonly event: T } | { readonly ok: false; readonly why: string };
interface CurveEv {
  readonly mint: string;
  readonly user: string;
  readonly isBuy: boolean;
  readonly tokenAmount: bigint;
  readonly solAmount: bigint;
  readonly virtualSolAfter: bigint;
  readonly virtualTokenAfter: bigint;
  readonly netOut: bigint;
  readonly bytes: number;
}
interface SwapEv {
  readonly pool: string;
  readonly user: string;
  readonly baseAmountIn: bigint;
  readonly userQuoteOut: bigint;
  readonly poolBaseBefore: bigint;
  readonly poolQuoteBefore: bigint;
  readonly virtualQuote: bigint;
  readonly bytes: number;
}
const curve = (p: Uint8Array): Parse<CurveEv> => decodeCurveTradeEvent(p) as Parse<CurveEv>;
const swap = (p: Uint8Array): Parse<SwapEv> => decodeSwapSellEvent(p) as Parse<SwapEv>;
const WHYS = ['discriminator', 'short', 'malformed'];
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const whyOf = (r: Parse<unknown>): string => (r.ok ? 'ok' : r.why);
function eventOf<T>(r: Parse<T>, what = 'the payload'): T {
  if (!r.ok) {
    assert.fail(`${what}: expected ok, got ${show(r)}`);
  }
  return r.event;
}
/** A copy of `p` with its first 8 bytes replaced by the discriminator `hex`. */
function withDisc(p: Uint8Array, hex: string): Uint8Array {
  const out = p.slice();
  out.set(hexBytes(hex), 0);
  return out;
}
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let at = 0;
  for (const x of parts) {
    out.set(x, at);
    at += x.length;
  }
  return out;
};
/** A key whose first byte is `b` (the rest a synthetic key's). */
function keyStartingWith(b: number, tag: number): Uint8Array {
  const k = keyBytes(tag);
  k[0] = b;
  return k;
}

// ---------------------------------------------------------------- EVENT_RULES and the encoder

describe('EVENT_RULES (s.19.1, U38)', () => {
  it('is frozen and exactly { tradeEvent, sellEvent, maxStringBytes: 64 }', () => {
    assert.ok(Object.isFrozen(EVENT_RULES));
    assert.deepEqual(EVENT_RULES, { tradeEvent: 'bddb7fd34ee661ee', sellEvent: '3e2f370aa503dc2a', maxStringBytes: 64 });
  });

  it("each discriminator is Anchor's sha256(\"event:<Name>\")[0..8] (U38 \"event framing\"), computed here", () => {
    assert.equal(anchorEventDisc('TradeEvent'), EVENT_RULES.tradeEvent);
    assert.equal(anchorEventDisc('SellEvent'), EVENT_RULES.sellEvent);
    assert.equal(TRADE_EVENT_DISC, EVENT_RULES.tradeEvent);
    assert.equal(SELL_EVENT_DISC, EVENT_RULES.sellEvent);
  });
});

describe('the encoder follows VERIFIED_FACTS s.18 "U38 addendum" (a check of the test helper itself)', () => {
  it('TradeEvent: the fixed fields tile 0..250, ix_name at 250, the shifted fields tile 254..287 (+ n), shareholders at 287 + n', () => {
    assertEvTiles(TRADE_FIXED, 0, IX_NAME_AT, 'TradeEvent fixed');
    assertEvTiles(TRADE_SHIFTED, 254, SHAREHOLDERS_AT, 'TradeEvent after ix_name (n = 0)');
    const at = (name: string): number | undefined => [...TRADE_FIXED, ...TRADE_SHIFTED].find((s) => s.name === name)?.off;
    assert.deepEqual(
      ['mint', 'solAmount', 'tokenAmount', 'isBuy', 'user', 'virtualSolReserves', 'virtualTokenReserves', 'fee', 'creatorFee', 'cashback'].map(at),
      [0, 32, 40, 48, 49, 89, 97, 161, 209, 263],
    );
  });

  it('TradeEvent: the default is the live shape, 399 B with ix_name "sell" (n = 4), cashback at payload byte 275 (offset 267)', () => {
    const p = buildTradeEvent();
    assert.equal(p.length, 399);
    assert.equal(cashbackAt(4), 275);
    assert.deepEqual([...p.subarray(8 + 250, 8 + 254)], [4, 0, 0, 0], 'the u32 length, little-endian');
    assert.deepEqual([...p.subarray(275, 283)], [...leBytes(TRADE_DEFAULTS.cashback, 8)]);
    assert.equal(tradeMinBytes(4), 283);
  });

  it('SellEvent: the 33 fields tile 0..433 (441 B with the discriminator); the default is the live 449 B; virtual_quote_reserves at 384', () => {
    assertEvTiles(SELL_SPECS, 0, SELL_IDL_BYTES - 8, 'SellEvent');
    assert.equal(SELL_SPECS.length, 33);
    assert.equal(buildSellEvent().length, SELL_LIVE_BYTES);
    const at = (name: keyof SellFields): number | undefined => SELL_SPECS.find((s) => s.name === name)?.off;
    assert.deepEqual(
      (['baseAmountIn', 'poolBaseTokenReserves', 'poolQuoteTokenReserves', 'userQuoteAmountOut', 'pool', 'user', 'virtualQuoteReserves'] as const).map(at),
      [8, 40, 48, 104, 112, 144, 384],
    );
  });
});

// ---------------------------------------------------------------- decodeCurveTradeEvent

describe('decodeCurveTradeEvent: every read field at its U38 offset', () => {
  it('the live-shape payload (399 B) decodes to exactly the contract fields, frozen', () => {
    const r = curve(buildTradeEvent());
    assert.deepEqual(r, { ok: true, event: expectCurveEvent() });
    assert.deepEqual(eventOf(r), {
      mint: keyOf(120),
      user: keyOf(121),
      isBuy: false,
      tokenAmount: 987_654_321_098_765n,
      solAmount: 1_234_567_890_123n,
      virtualSolAfter: 45_678_901_234n,
      virtualTokenAfter: 765_432_109_876_543n,
      netOut: 1_216_666_655_715n, // 1,234,567,890,123 - 11,728,394,957 - 3,703,703,671 - 2,469,135,780
      bytes: 399,
    });
  });

  const fresh: readonly (readonly [string, Partial<TradeFields>])[] = [
    ['mint (0)', { mint: keyBytes(140) }],
    ['user (49)', { user: keyBytes(141) }],
    ['sol_amount (32)', { solAmount: 2_000_000_000_001n }],
    ['token_amount (40)', { tokenAmount: 123_456_789_012_345n }],
    ['virtual_sol_reserves (89)', { virtualSolReserves: 98_765_432_101n }],
    ['virtual_token_reserves (97)', { virtualTokenReserves: 543_210_987_654_321n }],
    ['fee (161)', { fee: 1_111_111_111n }],
    ['creator_fee (209)', { creatorFee: 222_222_222n }],
    ['cashback (263 + n)', { cashback: 333_333_333n }],
  ];
  for (const [what, fields] of fresh) {
    it(`P: off by one, a swapped field: ${what} alone changed reads back alone`, () => {
      assert.deepEqual(curve(buildTradeEvent(fields)), { ok: true, event: expectCurveEvent(fields) });
    });
  }

  it('P: big-endian: 0x0102030405060708, 2^53 + 1 and 1 in each u64 read field read back exactly', () => {
    const names = ['solAmount', 'tokenAmount', 'virtualSolReserves', 'virtualTokenReserves', 'fee', 'creatorFee', 'cashback'] as const;
    for (const name of names) {
      for (const v of [0x0102030405060708n, 2n ** 53n + 1n, 1n]) {
        // a large sol_amount under a fee, no fees under a small sol_amount: netOut stays at or above zero
        const fields: Partial<TradeFields> = name === 'solAmount' ? { solAmount: v, fee: 0n, creatorFee: 0n, cashback: 0n } : { [name]: v, solAmount: U64_MAX };
        assert.deepEqual(curve(buildTradeEvent(fields)), { ok: true, event: expectCurveEvent(fields) }, `${name} = ${v}`);
      }
    }
  });

  it('the bytes skipped between fields are not judged: every skipped field at its largest (0xff keys, bools 0xff) or at zero gives the same event', () => {
    const ff = new Uint8Array(32).fill(0xff);
    const loud: Partial<TradeFields> = {
      timestamp: U64_MAX,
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
      buybackFeeBasisPoints: U64_MAX,
      buybackFee: U64_MAX,
      shareholders: [[ff, 0xffff], [keyBytes(142), 1]],
      tail: new Uint8Array(96).fill(0xff),
    };
    const p = buildTradeEvent(loud);
    assert.deepEqual(curve(p), { ok: true, event: expectCurveEvent(loud, p.length) });
    const z = new Uint8Array(32);
    const quiet: Partial<TradeFields> = {
      timestamp: 0n,
      realSolReserves: 0n,
      realTokenReserves: 0n,
      feeRecipient: z,
      feeBasisPoints: 0n,
      creator: z,
      creatorFeeBasisPoints: 0n,
      trackVolume: 0,
      totalUnclaimedTokens: 0n,
      totalClaimedTokens: 0n,
      currentSolVolume: 0n,
      lastUpdateTimestamp: 0n,
      mayhemMode: 0,
      cashbackFeeBasisPoints: 0n,
      buybackFeeBasisPoints: 0n,
      buybackFee: 0n,
      shareholders: [],
      tail: new Uint8Array(96),
    };
    assert.deepEqual(curve(buildTradeEvent(quiet)), { ok: true, event: expectCurveEvent(quiet) });
  });
});

describe('decodeCurveTradeEvent: is_buy (byte 48 after the discriminator)', () => {
  it("0 reads isBuy false, 1 reads true; 2, 3, 0x80 and 0xff are 'malformed'", () => {
    assert.equal(eventOf(curve(buildTradeEvent({ isBuy: 0 }))).isBuy, false);
    assert.equal(eventOf(curve(buildTradeEvent({ isBuy: 1 }))).isBuy, true);
    for (const v of [2, 3, 0x80, 0xff]) {
      assert.deepEqual(curve(buildTradeEvent({ isBuy: v })), { ok: false, why: 'malformed' }, `is_buy ${v}`);
    }
  });

  it("P: is_buy at the wrong byte: token_amount's top byte (47) and user's first byte (49) do not move it", () => {
    const topSet = (1n << 56n) + 12_345n;
    assert.equal(eventOf(curve(buildTradeEvent({ isBuy: 0, tokenAmount: topSet }))).isBuy, false, 'byte 47 = 1, is_buy 0');
    assert.equal(eventOf(curve(buildTradeEvent({ isBuy: 1, tokenAmount: 12_345n }))).isBuy, true, 'byte 47 = 0, is_buy 1');
    assert.equal(eventOf(curve(buildTradeEvent({ isBuy: 0, user: keyStartingWith(1, 143) }))).isBuy, false, 'byte 49 = 1, is_buy 0');
    assert.equal(eventOf(curve(buildTradeEvent({ isBuy: 1, user: keyStartingWith(0, 143) }))).isBuy, true, 'byte 49 = 0, is_buy 1');
  });
});

describe('decodeCurveTradeEvent: ix_name (u32 length n at 250, at most maxStringBytes) and cashback at 263 + n', () => {
  for (const n of [0, 4, 64]) {
    it(`P: a string length not skipped: n = ${n} is accepted and cashback is read at 263 + ${n} (payload byte ${cashbackAt(n)})`, () => {
      const fields: Partial<TradeFields> = { ixName: new Uint8Array(n).fill(0x61 + (n % 20)), cashback: 400_000_000n + BigInt(n) };
      const p = buildTradeEvent(fields);
      assert.deepEqual(curve(p), { ok: true, event: expectCurveEvent(fields) });
      assert.equal(eventOf(curve(p)).netOut, TRADE_DEFAULTS.solAmount - TRADE_DEFAULTS.fee - TRADE_DEFAULTS.creatorFee - (400_000_000n + BigInt(n)));
    });
  }

  it('n = 5 and n = 3 shift cashback by one byte each way (a reader fixed at the live 267 reads another value)', () => {
    for (const name of ['sell2', 'buy']) {
      const fields: Partial<TradeFields> = { ixName: utf8(name), cashback: 777_777_777n };
      assert.deepEqual(curve(buildTradeEvent(fields)), { ok: true, event: expectCurveEvent(fields) }, name);
    }
  });

  it("P: no bound: n = 65 (one past maxStringBytes) is 'malformed' in a payload long enough to hold it; so are 100 and 1,000", () => {
    for (const n of [EVENT_RULES.maxStringBytes + 1, 100, 1_000]) {
      const p = buildTradeEvent({ ixName: new Uint8Array(n).fill(0x62) });
      assert.ok(p.length >= tradeMinBytes(n), 'long enough');
      assert.deepEqual(curve(p), { ok: false, why: 'malformed' }, `n = ${n}`);
    }
  });

  it("a huge length (2^31, 2^32 - 1) is refused, never read (not ok: 'malformed', or 'short' as the payload cannot hold it)", () => {
    for (const len of [2 ** 31, 2 ** 32 - 1]) {
      const r = curve(buildTradeEvent({}, { ixNameLength: len }));
      assert.equal(r.ok, false);
      assert.ok(['malformed', 'short'].includes(whyOf(r)), whyOf(r));
    }
  });

  it("a length past the payload is 'short': n = 64 with 30 name bytes there, n = 20 with 10, then the payload ends", () => {
    const p64 = buildTradeEvent({ ixName: new Uint8Array(64).fill(0x63) }).slice(0, 8 + 254 + 30);
    assert.deepEqual(curve(p64), { ok: false, why: 'short' });
    const p20 = buildTradeEvent({ ixName: new Uint8Array(20).fill(0x64) }).slice(0, 8 + 254 + 10);
    assert.deepEqual(curve(p20), { ok: false, why: 'short' });
  });

  it('the name\'s bytes are not judged: "buy", "sell_v2", invalid UTF-8 and 64 bytes of 0xff are accepted', () => {
    for (const name of [utf8('buy'), utf8('sell_v2'), Uint8Array.of(0xff, 0x00, 0xfe, 0x80), new Uint8Array(64).fill(0xff)]) {
      const fields: Partial<TradeFields> = { ixName: name };
      assert.deepEqual(curve(buildTradeEvent(fields)), { ok: true, event: expectCurveEvent(fields) }, show([...name]));
    }
  });
});

describe('decodeCurveTradeEvent: netOut = sol_amount - fee - creator_fee - cashback (U38: the seller\'s payout)', () => {
  it('cashback 0: sol_amount - fee - creator_fee', () => {
    const r = eventOf(curve(buildTradeEvent({ solAmount: 1_000_000n, fee: 9_500n, creatorFee: 3_000n, cashback: 0n })));
    assert.equal(r.netOut, 987_500n);
    assert.equal(typeof r.netOut, 'bigint');
  });

  it('P: cashback not subtracted (the pump-sdk formula): a non-zero cashback comes off too', () => {
    const r = eventOf(curve(buildTradeEvent({ solAmount: 1_000_000n, fee: 9_500n, creatorFee: 0n, cashback: 3_000n })));
    assert.equal(r.netOut, 987_500n);
    assert.notEqual(r.netOut, 990_500n, 'sol_amount - fee - creator_fee would be 990,500');
  });

  it('exactly zero is accepted (netOut 0); the largest sol_amount with no fees is 2^64 - 1', () => {
    assert.equal(eventOf(curve(buildTradeEvent({ solAmount: 100n, fee: 50n, creatorFee: 30n, cashback: 20n }))).netOut, 0n);
    assert.equal(eventOf(curve(buildTradeEvent({ solAmount: U64_MAX, fee: 0n, creatorFee: 0n, cashback: 0n }))).netOut, U64_MAX);
  });

  it("a negative result is 'malformed': one lamport short, and each of fee, creator_fee and cashback alone above sol_amount; never wrapped mod 2^64", () => {
    const cases: readonly Partial<TradeFields>[] = [
      { solAmount: 100n, fee: 50n, creatorFee: 30n, cashback: 21n },
      { solAmount: 100n, fee: 101n, creatorFee: 0n, cashback: 0n },
      { solAmount: 100n, fee: 0n, creatorFee: 101n, cashback: 0n },
      { solAmount: 100n, fee: 0n, creatorFee: 0n, cashback: 101n },
      { solAmount: 0n, fee: 1n, creatorFee: 0n, cashback: 0n },
      { solAmount: U64_MAX, fee: U64_MAX, creatorFee: 1n, cashback: 0n },
      { solAmount: U64_MAX, fee: U64_MAX, creatorFee: U64_MAX, cashback: U64_MAX },
    ];
    for (const fields of cases) {
      assert.deepEqual(curve(buildTradeEvent(fields)), { ok: false, why: 'malformed' }, show(fields));
    }
  });
});

describe('decodeCurveTradeEvent: lengths (at least 8 + 271 + n bytes: cashback is the last field read)', () => {
  for (const n of [0, 4, 64]) {
    it(`n = ${n}: exactly ${tradeMinBytes(n)} B is accepted (bytes = ${tradeMinBytes(n)}); one byte short is 'short'; every length from 8 up is 'short'`, () => {
      const fields: Partial<TradeFields> = { ixName: new Uint8Array(n).fill(0x65) };
      const full = buildTradeEvent(fields);
      const min = tradeMinBytes(n);
      assert.deepEqual(curve(full.slice(0, min)), { ok: true, event: expectCurveEvent(fields, min) });
      assert.deepEqual(curve(full.slice(0, min - 1)), { ok: false, why: 'short' }, 'P: a payload one byte short of the last field accepted');
      for (let len = 8; len < min; len += 1) {
        assert.deepEqual(curve(full.slice(0, len)), { ok: false, why: 'short' }, `${len} B`);
      }
    });
  }

  it("below 8 bytes (no whole discriminator) it is not ok: 'short' or 'discriminator', never a throw", () => {
    const full = buildTradeEvent();
    for (let len = 0; len < 8; len += 1) {
      const r = curve(full.slice(0, len));
      assert.equal(r.ok, false, `${len} B`);
      assert.ok(['short', 'discriminator'].includes(whyOf(r)), `${len} B: ${whyOf(r)}`);
    }
  });
});

describe('decodeCurveTradeEvent: bytes past cashback are not judged (the prefix rule)', () => {
  it('the live 399 B, the live shape plus 1..64 arbitrary bytes, and 1 MiB are accepted, bytes = the payload length', () => {
    const base = buildTradeEvent();
    for (const extra of [1, 8, 33, 64]) {
      const p = concat(base, Uint8Array.from({ length: extra }, (_v, i) => (i * 97 + 13) & 255));
      assert.deepEqual(curve(p), { ok: true, event: expectCurveEvent({}, p.length) }, `+${extra} B`);
    }
    const big = concat(base, new Uint8Array(1 << 20).fill(0xa5));
    assert.deepEqual(curve(big), { ok: true, event: expectCurveEvent({}, big.length) });
  });

  it('a shareholders count of 2^32 - 1 with no items, and a tail of 0xff, are accepted (a vec after the last field read is never walked)', () => {
    const p = buildTradeEvent({ tail: new Uint8Array(96).fill(0xff) }, { shareholderCount: 2 ** 32 - 1 });
    assert.deepEqual(curve(p), { ok: true, event: expectCurveEvent({ tail: new Uint8Array(96).fill(0xff) }) });
  });
});

describe('decodeCurveTradeEvent: the discriminator by decoder', () => {
  it("P: another event is refused, 'discriminator': SellEvent, BuyEvent, CreateEvent and CompleteEvent (computed), zero bytes", () => {
    for (const name of ['SellEvent', 'BuyEvent', 'CreateEvent', 'CompleteEvent']) {
      assert.deepEqual(curve(withDisc(buildTradeEvent(), anchorEventDisc(name))), { ok: false, why: 'discriminator' }, name);
    }
    assert.deepEqual(curve(withDisc(buildTradeEvent(), '0000000000000000')), { ok: false, why: 'discriminator' });
  });

  it("a whole SellEvent payload (449 B) is 'discriminator'", () => {
    assert.deepEqual(curve(buildSellEvent()), { ok: false, why: 'discriminator' });
  });

  it("each discriminator byte changed (xor 0x01, xor 0x80) is 'discriminator'", () => {
    const p = buildTradeEvent();
    for (let i = 0; i < 8; i += 1) {
      for (const x of [0x01, 0x80]) {
        const q = p.slice();
        q[i] = (q[i] as number) ^ x;
        assert.deepEqual(curve(q), { ok: false, why: 'discriminator' }, `byte ${i} xor ${x}`);
      }
    }
  });

  it("no prefix is skipped: the event-CPI tag before the payload is 'discriminator' (U38: never in a log line)", () => {
    assert.deepEqual(curve(concat(hexBytes(EVENT_CPI_TAG), buildTradeEvent())), { ok: false, why: 'discriminator' });
  });

  it("a wrong discriminator is 'discriminator' at any length from 8 bytes (judged before the length)", () => {
    const sell = withDisc(buildTradeEvent(), SELL_EVENT_DISC);
    for (const len of [8, 100, 282, 399]) {
      assert.deepEqual(curve(sell.slice(0, len)), { ok: false, why: 'discriminator' }, `${len} B`);
    }
  });
});

// ---------------------------------------------------------------- decodeSwapSellEvent

describe('decodeSwapSellEvent: every read field at its U38 offset', () => {
  it('the live-shape payload (449 B) decodes to exactly the contract fields', () => {
    const r = swap(buildSellEvent());
    assert.deepEqual(r, { ok: true, event: expectSwapEvent() });
    assert.deepEqual(eventOf(r), {
      pool: keyOf(130),
      user: keyOf(131),
      baseAmountIn: 555_444_333_222_111n,
      userQuoteOut: 10_138_833_222n,
      poolBaseBefore: 206_900_123_456_789n,
      poolQuoteBefore: 84_321_987_654n,
      virtualQuote: 27_000_000_123n,
      bytes: 449,
    });
  });

  const fresh: readonly (readonly [string, Partial<SellFields>])[] = [
    ['pool (112)', { pool: keyBytes(144) }],
    ['user (144)', { user: keyBytes(145) }],
    ['base_amount_in (8)', { baseAmountIn: 111_222_333_444_555n }],
    ['user_quote_amount_out (104)', { userQuoteAmountOut: 9_909_846_001n }],
    ['pool_base_token_reserves (40)', { poolBaseTokenReserves: 300_000_000_000_007n }],
    ['pool_quote_token_reserves (48)', { poolQuoteTokenReserves: 70_000_000_009n }],
    ['virtual_quote_reserves (384)', { virtualQuoteReserves: 5_555_555_555n }],
  ];
  for (const [what, fields] of fresh) {
    it(`P: off by one, a swapped field: ${what} alone changed reads back alone`, () => {
      assert.deepEqual(swap(buildSellEvent(fields)), { ok: true, event: expectSwapEvent(fields) });
    });
  }

  it('P: big-endian: 0x0102030405060708, 2^53 + 1 and 2^64 - 1 in each u64 read field read back exactly', () => {
    for (const name of ['baseAmountIn', 'userQuoteAmountOut', 'poolBaseTokenReserves', 'poolQuoteTokenReserves'] as const) {
      for (const v of [0x0102030405060708n, 2n ** 53n + 1n, U64_MAX]) {
        assert.deepEqual(swap(buildSellEvent({ [name]: v })), { ok: true, event: expectSwapEvent({ [name]: v }) }, `${name} = ${v}`);
      }
    }
  });

  it('the fields not read are not judged: each at its largest (0xff keys, can_boost 0xff) or zero gives the same event', () => {
    const read = new Set(['baseAmountIn', 'userQuoteAmountOut', 'poolBaseTokenReserves', 'poolQuoteTokenReserves', 'pool', 'user', 'virtualQuoteReserves']);
    const others = SELL_SPECS.filter((s) => !read.has(s.name));
    const loud = Object.fromEntries(others.map((s) => [s.name, s.kind === 'key' ? new Uint8Array(32).fill(0xff) : s.kind === 'u8' ? 0xff : U64_MAX])) as Partial<SellFields>;
    assert.deepEqual(swap(buildSellEvent(loud, new Uint8Array(8).fill(0xff))), { ok: true, event: expectSwapEvent(loud) });
    const quiet = Object.fromEntries(others.map((s) => [s.name, s.kind === 'key' ? new Uint8Array(32) : s.kind === 'u8' ? 0 : 0n])) as Partial<SellFields>;
    assert.deepEqual(swap(buildSellEvent(quiet)), { ok: true, event: expectSwapEvent(quiet) });
  });

  it("P: quote_amount_out (56) read for the payout: the user's own amount (104) is the one returned", () => {
    const e = eventOf(swap(buildSellEvent({ quoteAmountOut: 10_236_078n, userQuoteAmountOut: 10_138_833n })));
    assert.equal(e.userQuoteOut, 10_138_833n);
  });
});

describe('decodeSwapSellEvent: virtual_quote_reserves is a signed i128 at 384 (U38; s.19.7 step 5 adds it signed)', () => {
  const cases: readonly (readonly [string, bigint])[] = [
    ['0', 0n],
    ['1', 1n],
    ['-1 (16 bytes 0xff: unsigned reads 2^128 - 1, a u64 read 2^64 - 1)', -1n],
    ['a positive live-like value (27 SOL)', 27_000_000_000n],
    ['a negative value (the docs allow it)', -1_234_567_890n],
    ['-2^127 (the smallest)', I128_MIN],
    ['2^127 - 1 (the largest)', I128_MAX],
    ['2^64 + 5 (a u64 read sees 5)', 2n ** 64n + 5n],
    ['-(2^64) - 5', -(2n ** 64n) - 5n],
    ['2^63 (a signed 8-byte read sees -2^63)', 2n ** 63n],
    ['2^64 - 1', U64_MAX],
  ];
  for (const [what, v] of cases) {
    it(`P: read unsigned, read as u64: ${what} reads back exactly, a bigint`, () => {
      const e = eventOf(swap(buildSellEvent({ virtualQuoteReserves: v })));
      assert.equal(e.virtualQuote, v);
      assert.equal(typeof e.virtualQuote, 'bigint');
    });
  }

  it('the bytes: 0xff x 16 is -1; 0x80 in the top byte alone is -2^127; can_boost (400) at 0xff right after it changes nothing', () => {
    const at = 8 + 384;
    const ff = buildSellEvent();
    ff.fill(0xff, at, at + 16);
    assert.equal(eventOf(swap(ff)).virtualQuote, -1n);
    const min = buildSellEvent();
    min.fill(0, at, at + 16);
    min[at + 15] = 0x80;
    assert.equal(eventOf(swap(min)).virtualQuote, I128_MIN);
    assert.equal(eventOf(swap(buildSellEvent({ virtualQuoteReserves: 5n, canBoost: 0xff }))).virtualQuote, 5n);
  });
});

describe('decodeSwapSellEvent: lengths (at least 8 + 400 bytes: virtual_quote_reserves is the last field read)', () => {
  it(`exactly ${SELL_MIN_BYTES} B is accepted (bytes = ${SELL_MIN_BYTES}); 407 B is 'short'; every length from 8 to 407 is 'short'`, () => {
    const full = buildSellEvent();
    assert.deepEqual(swap(full.slice(0, SELL_MIN_BYTES)), { ok: true, event: expectSwapEvent({}, SELL_MIN_BYTES) });
    assert.deepEqual(swap(full.slice(0, SELL_MIN_BYTES - 1)), { ok: false, why: 'short' }, 'P: a payload one byte short of the last field accepted');
    for (let len = 8; len < SELL_MIN_BYTES; len += 1) {
      assert.deepEqual(swap(full.slice(0, len)), { ok: false, why: 'short' }, `${len} B`);
    }
  });

  it("below 8 bytes it is not ok: 'short' or 'discriminator', never a throw", () => {
    for (let len = 0; len < 8; len += 1) {
      const r = swap(buildSellEvent().slice(0, len));
      assert.equal(r.ok, false);
      assert.ok(['short', 'discriminator'].includes(whyOf(r)), `${len} B: ${whyOf(r)}`);
    }
  });

  it('extra bytes are accepted and not judged: the IDL 441 B, the live 449 B (one more zero u64), a non-zero trailing u64, 10,000 B', () => {
    assert.deepEqual(swap(buildSellEvent({}, new Uint8Array(0))), { ok: true, event: expectSwapEvent({}, SELL_IDL_BYTES) });
    assert.deepEqual(swap(buildSellEvent()), { ok: true, event: expectSwapEvent({}, SELL_LIVE_BYTES) });
    assert.deepEqual(swap(buildSellEvent({}, leBytes(U64_MAX, 8))), { ok: true, event: expectSwapEvent({}, SELL_LIVE_BYTES) });
    const big = buildSellEvent({}, Uint8Array.from({ length: 10_000 - SELL_IDL_BYTES }, (_v, i) => (i * 31 + 7) & 255));
    assert.deepEqual(swap(big), { ok: true, event: expectSwapEvent({}, 10_000) });
  });
});

describe('decodeSwapSellEvent: the discriminator by decoder', () => {
  it("P: the TradeEvent accepted by the swap decoder: a TradeEvent is 'discriminator', at its live 399 B and padded to 449 B", () => {
    assert.deepEqual(swap(buildTradeEvent()), { ok: false, why: 'discriminator' });
    assert.deepEqual(swap(concat(buildTradeEvent(), new Uint8Array(50))), { ok: false, why: 'discriminator' });
  });

  it("P: a BuyEvent accepted: BuyEvent's, CreatePoolEvent's and TradeEvent's discriminators on a sell body are 'discriminator'", () => {
    for (const hex of [anchorEventDisc('BuyEvent'), anchorEventDisc('CreatePoolEvent'), TRADE_EVENT_DISC, '0000000000000000']) {
      assert.deepEqual(swap(withDisc(buildSellEvent(), hex)), { ok: false, why: 'discriminator' }, hex);
    }
  });

  it("each discriminator byte changed is 'discriminator'; the event-CPI tag before the payload is 'discriminator'", () => {
    const p = buildSellEvent();
    for (let i = 0; i < 8; i += 1) {
      const q = p.slice();
      q[i] = (q[i] as number) ^ 0x01;
      assert.deepEqual(swap(q), { ok: false, why: 'discriminator' }, `byte ${i}`);
    }
    assert.deepEqual(swap(concat(hexBytes(EVENT_CPI_TAG), p)), { ok: false, why: 'discriminator' });
  });

  it("a wrong discriminator is 'discriminator' at any length from 8 bytes (judged before the length)", () => {
    const wrong = withDisc(buildSellEvent(), TRADE_EVENT_DISC);
    for (const len of [8, 100, 407, 449]) {
      assert.deepEqual(swap(wrong.slice(0, len)), { ok: false, why: 'discriminator' }, `${len} B`);
    }
  });
});

// ---------------------------------------------------------------- both: inputs, frozen answers

describe('both decoders: inputs and frozen answers', () => {
  const decoders: readonly (readonly [string, (p: Uint8Array) => Parse<{ readonly bytes: number }>, () => Uint8Array])[] = [
    ['decodeCurveTradeEvent', curve, () => buildTradeEvent()],
    ['decodeSwapSellEvent', swap, () => buildSellEvent()],
  ];

  for (const [name, decode, build] of decoders) {
    it(`${name}: the answer and its event are deeply frozen; a refusal is frozen too`, () => {
      const r = decode(build());
      assert.ok(r.ok && Object.isFrozen(r) && Object.isFrozen(r.event) && isDeepFrozen(r));
      assert.throws(() => {
        (r.event as { bytes: number }).bytes = 0;
      }, TypeError);
      const bad = decode(new Uint8Array(3));
      assert.ok(!bad.ok && Object.isFrozen(bad));
    });

    it(`${name}: a view at byteOffset 9 decodes as its own bytes; a Buffer works; the input is not changed`, () => {
      const p = build();
      const big = new Uint8Array(9 + p.length + 5).fill(0x5a);
      big.set(p, 9);
      assert.deepEqual(decode(big.subarray(9, 9 + p.length)), decode(p));
      assert.deepEqual(decode(Buffer.from(p)), decode(p));
      const before = p.slice();
      decode(p);
      assert.deepEqual(p, before);
    });

    it(`${name}: non-Uint8Array input is not ok (one of the three whys), never a throw`, () => {
      const p = build();
      for (const bad of [[...p], p.buffer, 'payload', 42, undefined, null, { length: p.length }, new DataView(p.buffer)]) {
        let r: Parse<unknown>;
        try {
          r = decode(bad as unknown as Uint8Array);
        } catch (e) {
          assert.fail(`${name} threw on ${typeof bad}: ${String(e)}`);
        }
        assert.ok(!r.ok && WHYS.includes(r.why), show(r));
      }
    });

    it(`${name}: an empty payload is not ok, never a throw`, () => {
      const r = decode(new Uint8Array(0));
      assert.equal(r.ok, false);
      assert.ok(WHYS.includes(whyOf(r)));
    });

    // Added by the main session after the planted-bug run (a decoder reading the caller's bytes in place survived):
    // the payload is copied once by venues/bytes.ts's accountBytes, as every venue decoder does (review R2 part 2 and
    // part 4, security 1), so bytes that cannot be copied are 'malformed', never decoded, never a throw.
    it(`${name}: a Proxy of a good payload, a detached view, an out-of-bounds view and a Proxy whose getPrototypeOf throws are 'malformed', never decoded`, () => {
      const good = build();
      assert.equal(decode(good).ok, true, 'the good payload itself decodes');
      const detached = good.slice();
      detached.buffer.transfer();
      const rb = new ArrayBuffer(good.length, { maxByteLength: good.length + 64 });
      const outOfBounds = new Uint8Array(rb, 0, good.length);
      outOfBounds.set(good);
      rb.resize(8);
      const protoThrows = new Proxy(good.slice(), {
        getPrototypeOf(): never {
          throw new Error('proto');
        },
      });
      for (const [what, bad] of [
        ['a Proxy of a good payload', new Proxy(good.slice(), {})],
        ['a detached view', detached],
        ['an out-of-bounds view of a shrunk resizable buffer', outOfBounds],
        ['a Proxy whose getPrototypeOf throws', protoThrows],
      ] as const) {
        let r: Parse<unknown>;
        try {
          r = decode(bad);
        } catch (e) {
          assert.fail(`${name} threw on ${what}: ${String(e)}`);
        }
        assert.deepEqual(r, { ok: false, why: 'malformed' }, what);
      }
    });
  }
});

// ---------------------------------------------------------------- U38's live numbers on synthetic events

describe("U38's live numbers on synthetic events (numbers only, synthetic keys; VERIFIED_FACTS s.18 \"U38 addendum\")", () => {
  it('#11 (sell_v3, not cashback): 10,915,460 - 103,697 - 32,747 - 0 = 10,779,016, on the live 399 B shape', () => {
    const fields: Partial<TradeFields> = { solAmount: 10_915_460n, fee: 103_697n, creatorFee: 32_747n, cashback: 0n, ixName: utf8('sell') };
    const p = buildTradeEvent(fields);
    assert.equal(p.length, 399);
    const e = eventOf(curve(p));
    assert.equal(e.netOut, 10_779_016n);
    assert.deepEqual(e, expectCurveEvent(fields, 399));
  });

  it('#36 and #39 (sell_v2, cashback curve): 9,997,282 - 94,975 - 0 - 29,992 = 9,872,315, not the pump-sdk 9,902,307', () => {
    const fields: Partial<TradeFields> = { solAmount: 9_997_282n, fee: 94_975n, creatorFee: 0n, cashback: 29_992n, ixName: utf8('sell') };
    const e = eventOf(curve(buildTradeEvent(fields)));
    assert.equal(e.netOut, 9_872_315n);
    assert.notEqual(e.netOut, 9_902_307n);
  });

  it("#18 and #41 (PumpSwap sell): user_quote_amount_out 10,138,833 and 9,909,846 are the payout, not quote_amount_out (10,236,078, 9,999,845), on the live 449 B", () => {
    for (const [user, gross] of [
      [10_138_833n, 10_236_078n],
      [9_909_846n, 9_999_845n],
    ] as const) {
      const p = buildSellEvent({ userQuoteAmountOut: user, quoteAmountOut: gross });
      assert.equal(p.length, 449);
      const e = eventOf(swap(p));
      assert.equal(e.userQuoteOut, user);
      assert.notEqual(e.userQuoteOut, gross);
    }
  });
});
