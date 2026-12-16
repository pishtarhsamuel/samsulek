// Property tests of venues/events.ts (step 3f-1, PHASE3_DESIGN s.19.1; VERIFIED_FACTS s.18 "U38 addendum"): neither
// decoder throws on any input (random bytes, the right discriminator with a random body, one byte changed, a cut,
// non-Uint8Array values, a huge tail), and every answer is a frozen { ok: false, why } with one of the three whys or a
// frozen { ok: true, event } whose `bytes` is the payload length. Round trips on synthetic payloads
// (tests/unit/venues/event-layouts.ts): random field values, ix_name lengths 0..64 with random bytes, random skipped
// fields and trailing bytes read back as the contract maps them; netOut below zero, is_buy above 1 and ix_name above
// 64 are 'malformed'; any cut below the minimum is 'short'. Synthetic keys only (D13). Written before the code (D14).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { decodeCurveTradeEvent, decodeSwapSellEvent } from '../../../src/venues/events.ts';
import {
  SELL_EVENT_DISC,
  SELL_MIN_BYTES,
  TRADE_EVENT_DISC,
  buildSellEvent,
  buildTradeEvent,
  expectCurveEvent,
  expectSwapEvent,
  tradeMinBytes,
  type SellFields,
  type TradeFields,
} from '../../unit/venues/event-layouts.ts';
import { I128_MAX, I128_MIN, U64_MAX, hexBytes, isDeepFrozen, show } from '../../unit/venues/layouts.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

type Decode = (p: Uint8Array) => unknown;
const DECODERS: readonly (readonly [string, Decode, string])[] = [
  ['decodeCurveTradeEvent', decodeCurveTradeEvent as Decode, TRADE_EVENT_DISC],
  ['decodeSwapSellEvent', decodeSwapSellEvent as Decode, SELL_EVENT_DISC],
];
const WHYS = new Set(['discriminator', 'short', 'malformed']);

/** Runs a decoder, turning a throw into a failure that names it. */
function answer(name: string, decode: Decode, p: unknown): unknown {
  try {
    return decode(p as Uint8Array);
  } catch (e) {
    assert.fail(`${name} threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
  }
}
/** The answer is a frozen refusal with one of the three whys, or a frozen ok with bytes = the payload length. */
function assertAllowed(name: string, a: unknown, len: number | null): void {
  assert.ok(typeof a === 'object' && a !== null && isDeepFrozen(a), `${name}: ${show(a)} is a deeply frozen object`);
  const r = a as { ok?: unknown; why?: unknown; event?: { bytes?: unknown } };
  if (r.ok === false) {
    assert.deepEqual(Object.keys(r).sort(), ['ok', 'why']);
    assert.ok(typeof r.why === 'string' && WHYS.has(r.why), `${name}: why ${String(r.why)}`);
    return;
  }
  assert.equal(r.ok, true, `${name}: ok is true or false`);
  assert.deepEqual(Object.keys(r).sort(), ['event', 'ok']);
  assert.ok(len !== null, `${name}: a non-Uint8Array input is never ok`);
  assert.equal(r.event?.bytes, len);
}

const u64 = fc.bigInt({ min: 0n, max: U64_MAX });
const key = fc.uint8Array({ minLength: 32, maxLength: 32 });
/** Fees from small (a valid payout) to the full range (often a negative one). */
const fee = fc.oneof(fc.bigInt({ min: 0n, max: 10n ** 12n }), u64);

const tradeFields: fc.Arbitrary<Partial<TradeFields>> = fc.record({
  mint: key,
  solAmount: u64,
  tokenAmount: u64,
  isBuy: fc.constantFrom(0, 1),
  user: key,
  timestamp: u64,
  virtualSolReserves: u64,
  virtualTokenReserves: u64,
  realSolReserves: u64,
  feeRecipient: key,
  fee,
  creator: key,
  creatorFee: fee,
  trackVolume: fc.integer({ min: 0, max: 255 }),
  ixName: fc.uint8Array({ maxLength: 64 }),
  mayhemMode: fc.integer({ min: 0, max: 255 }),
  cashbackFeeBasisPoints: u64,
  cashback: fee,
  buybackFee: u64,
  shareholders: fc.array(fc.tuple(key, fc.integer({ min: 0, max: 65_535 })), { maxLength: 3 }),
  tail: fc.uint8Array({ maxLength: 200 }),
});
const sellFields: fc.Arbitrary<Partial<SellFields>> = fc.record({
  timestamp: u64,
  baseAmountIn: u64,
  poolBaseTokenReserves: u64,
  poolQuoteTokenReserves: u64,
  quoteAmountOut: u64,
  userQuoteAmountOut: u64,
  pool: key,
  user: key,
  coinCreator: key,
  cashback: u64,
  virtualQuoteReserves: fc.bigInt({ min: I128_MIN, max: I128_MAX }),
  canBoost: fc.integer({ min: 0, max: 255 }),
  creatorFeeUnclaimed: u64,
});

describe('both decoders: never a throw, every answer allowed', () => {
  it('random bytes of 0 to 5,000 B', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 5_000 }), (p) => {
        for (const [name, decode] of DECODERS) {
          assertAllowed(name, answer(name, decode, p), p.length);
        }
      }),
    );
  });

  it('the right discriminator with a random body of 0 to 1,200 B', () => {
    for (const [name, decode, disc] of DECODERS) {
      fc.assert(
        fc.property(fc.uint8Array({ maxLength: 1_200 }), (body) => {
          const p = new Uint8Array(8 + body.length);
          p.set(hexBytes(disc), 0);
          p.set(body, 8);
          assertAllowed(name, answer(name, decode, p), p.length);
        }),
        { numRuns: 500 },
      );
    }
  });

  it('a valid payload with one byte changed (any position, any value)', () => {
    const valid: readonly (readonly [string, Decode, Uint8Array])[] = [
      ['decodeCurveTradeEvent', DECODERS[0]?.[1] as Decode, buildTradeEvent()],
      ['decodeSwapSellEvent', DECODERS[1]?.[1] as Decode, buildSellEvent()],
    ];
    fc.assert(
      fc.property(fc.constantFrom(...valid), fc.nat(), fc.integer({ min: 0, max: 255 }), ([name, decode, p], at, v) => {
        const q = p.slice();
        q[at % q.length] = v;
        assertAllowed(name, answer(name, decode, q), q.length);
      }),
    );
  });

  it('non-Uint8Array values are refused (one of the three whys), never a throw', () => {
    const notBytes = fc.oneof(
      fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 500 }),
      fc.string(),
      fc.integer(),
      fc.bigInt(),
      fc.constant(undefined),
      fc.constant(null),
      fc.constant({ length: 449 }),
      fc.uint8Array({ maxLength: 500 }).map((u) => u.buffer),
    );
    fc.assert(
      fc.property(notBytes, (v) => {
        for (const [name, decode] of DECODERS) {
          const a = answer(name, decode, v);
          assertAllowed(name, a, null);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('a valid payload followed by a large random tail (up to 64 KiB) is accepted, bytes = the length', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 65_536 }), (tail) => {
        for (const [name, decode, p] of [
          ['decodeCurveTradeEvent', DECODERS[0]?.[1] as Decode, buildTradeEvent()],
          ['decodeSwapSellEvent', DECODERS[1]?.[1] as Decode, buildSellEvent()],
        ] as const) {
          const q = new Uint8Array(p.length + tail.length);
          q.set(p, 0);
          q.set(tail, p.length);
          const a = answer(name, decode, q) as { ok?: unknown };
          assert.equal(a.ok, true, `${name}: ${show(a)}`);
          assertAllowed(name, a, q.length);
        }
      }),
      { numRuns: 50 },
    );
  });
});

describe('round trips on synthetic payloads', () => {
  it('decodeCurveTradeEvent: any fields, ix_name 0..64 random bytes, any skipped bytes and tail: the contract, or malformed when netOut < 0', () => {
    fc.assert(
      fc.property(tradeFields, (fields) => {
        const p = buildTradeEvent(fields);
        const f = { solAmount: 0n, fee: 0n, creatorFee: 0n, cashback: 0n, ...fields };
        const net = (f.solAmount ?? 0n) - (f.fee ?? 0n) - (f.creatorFee ?? 0n) - (f.cashback ?? 0n);
        const want = net < 0n ? { ok: false, why: 'malformed' } : { ok: true, event: expectCurveEvent(fields, p.length) };
        assert.deepEqual(decodeCurveTradeEvent(p), want);
      }),
    );
  });

  it('decodeSwapSellEvent: any fields, the i128 over its whole range, any trailing bytes', () => {
    fc.assert(
      fc.property(sellFields, fc.uint8Array({ maxLength: 64 }), (fields, trailing) => {
        const p = buildSellEvent(fields, trailing);
        assert.deepEqual(decodeSwapSellEvent(p), { ok: true, event: expectSwapEvent(fields, p.length) });
      }),
    );
  });

  it("is_buy 2..255 is 'malformed'; ix_name 65..2,000 (in a payload that holds it) is 'malformed'", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 255 }), fc.integer({ min: 65, max: 2_000 }), (isBuy, n) => {
        assert.deepEqual(decodeCurveTradeEvent(buildTradeEvent({ isBuy })), { ok: false, why: 'malformed' }, `is_buy ${isBuy}`);
        const p = buildTradeEvent({ ixName: new Uint8Array(n).fill(0x41) });
        assert.ok(p.length >= tradeMinBytes(n));
        assert.deepEqual(decodeCurveTradeEvent(p), { ok: false, why: 'malformed' }, `n = ${n}`);
      }),
      { numRuns: 300 },
    );
  });

  it("any cut from 8 bytes to one short of the minimum is 'short' (TradeEvent with any n in 0..64; SellEvent below 408)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 64 }), fc.nat(), (n, cut) => {
        const t = buildTradeEvent({ ixName: new Uint8Array(n).fill(0x42) });
        const tLen = 8 + (cut % (tradeMinBytes(n) - 8));
        assert.deepEqual(decodeCurveTradeEvent(t.slice(0, tLen)), { ok: false, why: 'short' }, `n = ${n}, ${tLen} B`);
        const sLen = 8 + (cut % (SELL_MIN_BYTES - 8));
        assert.deepEqual(decodeSwapSellEvent(buildSellEvent().slice(0, sLen)), { ok: false, why: 'short' }, `${sLen} B`);
      }),
    );
  });
});
