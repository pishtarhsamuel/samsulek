// Property tests of venues/events.ts's flow decoders and classifyEvent (step 3g-1, PHASE3_DESIGN s.20.6, s.20.19;
// VERIFIED_FACTS s.19 and its C109 addendum). Written before the code (D14), on synthetic payloads from
// tests/unit/fomo/flow-fixtures.ts (synthetic keys only, D13). Properties:
// - never a throw, every answer a frozen refusal with one of the three whys or a frozen ok whose `bytes` is the length;
// - the refusal order (R4 of tests/unit/venues/flow-events.test.ts): not a Uint8Array 'malformed'; under 8 bytes
//   'short'; another discriminator 'discriminator' at any length from 8; the right one cut below the known end
//   'short' (whatever the cut leaves in is_buy); a whole payload with a bad bool or bound 'malformed';
// - round trips: random fields, n in 0..64, k in 0..16, random quote mints and extra bytes read back as the contract
//   maps them, newer exactly when longer than the known end;
// - P: the payload read in place, not copied: a Proxy of any valid payload is 'malformed', a view at any offset of a
//   larger buffer decodes as its own bytes, and the input is never changed;
// - classifyEvent: keyed by program (a trade discriminator of the other venue is unknown), every listed name known in
//   its own venue at any length and body, any other 8 bytes unknown, never a throw.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { classifyEvent, decodeCurveTradeLeg, decodeSwapBuyLeg, decodeSwapSellLeg } from '../../../src/venues/events.ts';
import {
  BUY_DISC,
  KNOWN_PUMP,
  KNOWN_PUMPSWAP,
  SELL_KNOWN,
  TRADE_NAMES,
  buyEvent,
  buyKnownEnd,
  expectCurveLeg,
  expectSwapBuyLeg,
  expectSwapSellLeg,
  knownEvent,
  listOf,
  sellEvent,
  tradeEvent,
  tradeKnownEnd,
  type BuySpec,
  type SellSpec,
  type TradeSpec,
  type Venue,
} from '../../unit/fomo/flow-fixtures.ts';
import { SELL_EVENT_DISC, TRADE_EVENT_DISC } from '../../unit/venues/event-layouts.ts';
import { I128_MAX, I128_MIN, U64_MAX, hexBytes, isDeepFrozen, show } from '../../unit/venues/layouts.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

type Decode = (p: Uint8Array) => unknown;
const DECODERS: readonly (readonly [string, Decode, string, () => Uint8Array])[] = [
  ['decodeCurveTradeLeg', decodeCurveTradeLeg as Decode, TRADE_EVENT_DISC, () => tradeEvent()],
  ['decodeSwapBuyLeg', decodeSwapBuyLeg as Decode, BUY_DISC, () => buyEvent()],
  ['decodeSwapSellLeg', decodeSwapSellLeg as Decode, SELL_EVENT_DISC, () => sellEvent()],
];
const WHYS = new Set(['discriminator', 'short', 'malformed']);

function answer(name: string, decode: Decode, p: unknown): unknown {
  try {
    return decode(p as Uint8Array);
  } catch (e) {
    assert.fail(`${name} threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
  }
}
function assertAllowed(name: string, a: unknown, len: number | null): void {
  assert.ok(typeof a === 'object' && a !== null && isDeepFrozen(a), `${name}: ${show(a)} is a deeply frozen object`);
  const r = a as { ok?: unknown; why?: unknown; event?: { bytes?: unknown; newer?: unknown } };
  if (r.ok === false) {
    assert.deepEqual(Object.keys(r).sort(), ['ok', 'why']);
    assert.ok(typeof r.why === 'string' && WHYS.has(r.why), `${name}: why ${String(r.why)}`);
    return;
  }
  assert.equal(r.ok, true, `${name}: ok is true or false`);
  assert.deepEqual(Object.keys(r).sort(), ['event', 'ok']);
  assert.ok(len !== null, `${name}: a non-Uint8Array input is never ok`);
  assert.equal(r.event?.bytes, len);
  assert.equal(typeof r.event?.newer, 'boolean');
}
const whyOf = (a: unknown): string => {
  const r = a as { ok?: unknown; why?: unknown };
  return r.ok === true ? 'ok' : String(r.why);
};

const u64 = fc.bigInt({ min: 0n, max: U64_MAX });
const key = fc.uint8Array({ minLength: 32, maxLength: 32 });
const quoteMint = fc.oneof(fc.constant(new Uint8Array(32)), key);
const extra = fc.oneof(fc.constant(new Uint8Array(0)), fc.uint8Array({ minLength: 1, maxLength: 200 }));
const shareholders = fc.array(fc.tuple(key, fc.integer({ min: 0, max: 65_535 })), { maxLength: 16 });

const tradeSpec: fc.Arbitrary<TradeSpec> = fc.record({
  mint: key,
  solAmount: u64,
  tokenAmount: u64,
  isBuy: fc.constantFrom(0, 1),
  user: key,
  timestamp: u64,
  virtualSolReserves: u64,
  feeRecipient: key,
  fee: u64,
  creator: key,
  creatorFee: u64,
  trackVolume: fc.integer({ min: 0, max: 255 }),
  ixName: fc.oneof(fc.uint8Array({ maxLength: 64 }), fc.constant('multi_hop_swap'), fc.constantFrom('buy', 'sell', 'buy_exact_quote_in', 'buy_exact_sol_in')),
  mayhemMode: fc.integer({ min: 0, max: 255 }),
  cashback: u64,
  shareholders,
  quoteMint,
  quoteAmount: u64,
  block0Fee: u64,
  extra,
});
const buySpec: fc.Arbitrary<BuySpec> = fc.record({
  timestamp: u64,
  baseAmountOut: u64,
  maxQuoteAmountIn: u64,
  quoteAmountIn: u64,
  userQuoteAmountIn: u64,
  pool: key,
  user: key,
  coinCreator: key,
  trackVolume: fc.integer({ min: 0, max: 255 }),
  minBaseAmountOut: u64,
  ixName: fc.oneof(fc.uint8Array({ maxLength: 64 }), fc.constant('multi_hop_swap'), fc.constantFrom('buy', 'buy_v2', 'buy_exact_quote_in', 'buy_exact_quote_in_v2')),
  virtualQuoteReserves: fc.bigInt({ min: I128_MIN, max: I128_MAX }),
  canBoost: fc.integer({ min: 0, max: 255 }),
  quoteTransferFee: u64,
  extra,
});
const sellSpec: fc.Arbitrary<SellSpec> = fc.record({
  baseAmountIn: u64,
  quoteAmountOut: u64,
  userQuoteAmountOut: u64,
  pool: key,
  user: key,
  virtualQuoteReserves: fc.bigInt({ min: I128_MIN, max: I128_MAX }),
  canBoost: fc.integer({ min: 0, max: 255 }),
  quoteTransferFee: u64,
  extra,
});

describe('the three flow decoders: never a throw, every answer allowed', () => {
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
    fc.assert(
      fc.property(fc.constantFrom(...DECODERS), fc.nat(), fc.integer({ min: 0, max: 255 }), ([name, decode, , build], at, v) => {
        const q = build().slice();
        q[at % q.length] = v;
        assertAllowed(name, answer(name, decode, q), q.length);
      }),
    );
  });

  it("what is no Uint8Array is 'malformed' (R4)", () => {
    const notBytes = fc.oneof(
      fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 600 }),
      fc.string(),
      fc.integer(),
      fc.bigInt(),
      fc.constant(undefined),
      fc.constant(null),
      fc.constant({ length: 500 }),
      fc.uint8Array({ maxLength: 600 }).map((u) => u.buffer),
      fc.uint8Array({ maxLength: 600 }).map((u) => new DataView(u.buffer)),
      fc.uint8Array({ minLength: 2, maxLength: 600 }).map((u) => new Uint16Array(u.buffer, 0, u.length >> 1)),
    );
    fc.assert(
      fc.property(notBytes, (v) => {
        for (const [name, decode] of DECODERS) {
          assert.deepEqual(answer(name, decode, v), { ok: false, why: 'malformed' }, `${name}: ${typeof v}`);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe('the refusal order (R4)', () => {
  it("under 8 bytes is 'short' whatever the bytes", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 7 }), (p) => {
        for (const [name, decode] of DECODERS) {
          assert.deepEqual(answer(name, decode, p), { ok: false, why: 'short' }, name);
        }
      }),
    );
  });

  it("another discriminator is 'discriminator' at any length from 8, whatever the body (a cut, a bad bool, a huge length)", () => {
    fc.assert(
      fc.property(fc.constantFrom(...DECODERS), fc.uint8Array({ minLength: 8, maxLength: 8 }), fc.nat(), ([name, decode, disc, build], other, cut) => {
        fc.pre(!hexBytes(disc).every((b, i) => b === other[i]));
        const p = build().slice();
        p.set(other, 0);
        const len = 8 + (cut % (p.length - 7));
        assert.deepEqual(answer(name, decode, p.slice(0, len)), { ok: false, why: 'discriminator' }, `${name} at ${len} B`);
      }),
    );
  });

  it("the right discriminator cut anywhere below the known end is 'short', even when is_buy holds no bool", () => {
    fc.assert(
      fc.property(tradeSpec, fc.integer({ min: 0, max: 255 }), fc.nat(), (spec, isBuy, cut) => {
        const full = tradeEvent({ ...spec, isBuy, extra: new Uint8Array(0) });
        const len = 8 + (cut % (full.length - 8));
        assert.deepEqual(decodeCurveTradeLeg(full.slice(0, len)), { ok: false, why: 'short' }, `${len} of ${full.length} B`);
      }),
    );
    fc.assert(
      fc.property(buySpec, fc.nat(), (spec, cut) => {
        const full = buyEvent({ ...spec, extra: new Uint8Array(0) });
        const len = 8 + (cut % (full.length - 8));
        assert.deepEqual(decodeSwapBuyLeg(full.slice(0, len)), { ok: false, why: 'short' }, `${len} of ${full.length} B`);
      }),
    );
    fc.assert(
      fc.property(fc.nat(), (cut) => {
        const len = 8 + (cut % (SELL_KNOWN - 8));
        assert.deepEqual(decodeSwapSellLeg(sellEvent().slice(0, len)), { ok: false, why: 'short' }, `${len} B`);
      }),
    );
  });

  it("a whole payload with is_buy 2..255, ix_name 65..400 or shareholders 17..40 is 'malformed'", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 255 }), fc.integer({ min: 65, max: 400 }), fc.integer({ min: 17, max: 40 }), (isBuy, n, k) => {
        assert.deepEqual(decodeCurveTradeLeg(tradeEvent({ isBuy })), { ok: false, why: 'malformed' }, `is_buy ${isBuy}`);
        assert.deepEqual(decodeCurveTradeLeg(tradeEvent({ ixName: new Uint8Array(n).fill(0x41) })), { ok: false, why: 'malformed' }, `n = ${n}`);
        const many = Array.from({ length: k }, () => [new Uint8Array(32).fill(7), 1] as const);
        assert.deepEqual(decodeCurveTradeLeg(tradeEvent({ shareholders: many })), { ok: false, why: 'malformed' }, `k = ${k}`);
        assert.deepEqual(decodeSwapBuyLeg(buyEvent({ ixName: new Uint8Array(n).fill(0x42) })), { ok: false, why: 'malformed' }, `BuyEvent n = ${n}`);
      }),
      { numRuns: 200 },
    );
  });

  it("a bad length cut short of its own claim is 'short' or 'malformed', never ok (R4)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 65, max: 2 ** 32 - 1 }), fc.integer({ min: 17, max: 2 ** 32 - 1 }), (n, k) => {
        assert.ok(['short', 'malformed'].includes(whyOf(decodeCurveTradeLeg(tradeEvent({ ixNameLength: n })))), `n = ${n}`);
        assert.ok(['short', 'malformed'].includes(whyOf(decodeCurveTradeLeg(tradeEvent({ shareholderCount: k })))), `k = ${k}`);
        assert.ok(['short', 'malformed'].includes(whyOf(decodeSwapBuyLeg(buyEvent({ ixNameLength: n })))), `BuyEvent n = ${n}`);
      }),
      { numRuns: 300 },
    );
  });
});

describe('round trips on synthetic payloads (R3, R6, R7)', () => {
  it('decodeCurveTradeLeg: any fields, n 0..64, k 0..16, any quote mint, any extra bytes', () => {
    fc.assert(
      fc.property(tradeSpec, (spec) => {
        const p = tradeEvent(spec);
        assert.deepEqual(decodeCurveTradeLeg(p), { ok: true, event: expectCurveLeg(spec, p.length) });
        const ixLen = typeof spec.ixName === 'string' ? new TextEncoder().encode(spec.ixName).length : (spec.ixName?.length ?? 4);
        assert.equal((decodeCurveTradeLeg(p) as { event: { newer: boolean } }).event.newer, p.length > tradeKnownEnd(ixLen, spec.shareholders?.length ?? 0));
      }),
    );
  });

  it('decodeSwapBuyLeg: any fields, n 0..64, the i128 over its range, any extra bytes', () => {
    fc.assert(
      fc.property(buySpec, (spec) => {
        const p = buyEvent(spec);
        assert.deepEqual(decodeSwapBuyLeg(p), { ok: true, event: expectSwapBuyLeg(spec, p.length) });
        const ixLen = typeof spec.ixName === 'string' ? new TextEncoder().encode(spec.ixName).length : (spec.ixName?.length ?? 6);
        assert.equal((decodeSwapBuyLeg(p) as { event: { newer: boolean } }).event.newer, p.length > buyKnownEnd(ixLen));
      }),
    );
  });

  it('decodeSwapSellLeg: any fields, any trailing bytes', () => {
    fc.assert(
      fc.property(sellSpec, (spec) => {
        const p = sellEvent(spec);
        assert.deepEqual(decodeSwapSellLeg(p), { ok: true, event: expectSwapSellLeg(spec, p.length) });
      }),
    );
  });
});

describe('P: the payload read in place, not copied', () => {
  it('a Proxy of any valid payload is malformed; a view at any offset of a larger buffer decodes as its own bytes; the input never changes', () => {
    fc.assert(
      fc.property(fc.constantFrom(...DECODERS), fc.integer({ min: 0, max: 64 }), fc.integer({ min: 0, max: 64 }), fc.integer({ min: 0, max: 255 }), ([name, decode, , build], before, after, fill) => {
        const p = build();
        assert.deepEqual(answer(name, decode, new Proxy(p.slice(), {})), { ok: false, why: 'malformed' }, `${name}: a Proxy`);
        const big = new Uint8Array(before + p.length + after).fill(fill);
        big.set(p, before);
        const copy = big.slice();
        assert.deepEqual(answer(name, decode, big.subarray(before, before + p.length)), answer(name, decode, p), `${name}: a view at ${before}`);
        assert.deepEqual(big, copy, `${name}: the input is not changed`);
      }),
      { numRuns: 300 },
    );
  });

  it('the answer does not follow the input: changing every byte after the decode leaves the answer as it was', () => {
    fc.assert(
      fc.property(tradeSpec, fc.integer({ min: 0, max: 255 }), (spec, v) => {
        const p = tradeEvent(spec);
        const a = decodeCurveTradeLeg(p);
        const shown = show(a);
        p.fill(v);
        assert.equal(show(a), shown);
      }),
      { numRuns: 200 },
    );
  });
});

describe('classifyEvent (R5)', () => {
  const allRows = (v: Venue): readonly (readonly [string, string, number])[] => listOf(v);

  it('a listed non-trade name is known in its own venue at any length from 8 and any body; never a throw', () => {
    const rows = [...KNOWN_PUMP.map((r) => ['pump', r] as const), ...KNOWN_PUMPSWAP.map((r) => ['pumpswap', r] as const)].filter(([v, [n]]) => !TRADE_NAMES[v].includes(n));
    fc.assert(
      fc.property(fc.constantFrom(...rows), fc.uint8Array({ maxLength: 600 }), ([v, [name, disc]], body) => {
        const p = new Uint8Array(8 + body.length);
        p.set(hexBytes(disc), 0);
        p.set(body, 8);
        assert.deepEqual(classifyEvent(v, p), { kind: 'known', name }, `${v} ${name}`);
        assert.ok(isDeepFrozen(classifyEvent(v, p)));
      }),
    );
  });

  it('any 8 bytes in neither list are unknown in both venues; in one list only, unknown in the other', () => {
    const pumpDiscs = new Set(KNOWN_PUMP.map(([, d]) => d));
    const swapDiscs = new Set(KNOWN_PUMPSWAP.map(([, d]) => d));
    const hex = (b: Uint8Array): string => [...b.subarray(0, 8)].map((x) => x.toString(16).padStart(2, '0')).join('');
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 8, maxLength: 600 }), (p) => {
        const d = hex(p);
        const inPump = pumpDiscs.has(d);
        const inSwap = swapDiscs.has(d);
        fc.pre(!inPump && !inSwap);
        assert.deepEqual(classifyEvent('pump', p), { kind: 'unknown' });
        assert.deepEqual(classifyEvent('pumpswap', p), { kind: 'unknown' });
      }),
    );
    for (const v of ['pump', 'pumpswap'] as const) {
      const other: Venue = v === 'pump' ? 'pumpswap' : 'pump';
      const otherDiscs = other === 'pump' ? pumpDiscs : swapDiscs;
      for (const [name, disc] of allRows(v)) {
        if (otherDiscs.has(disc) || TRADE_NAMES[v].includes(name)) {
          continue;
        }
        assert.deepEqual(classifyEvent(other, knownEvent(v, name)), { kind: 'unknown' }, `${v}-only ${name} read in ${other}`);
      }
    }
  });

  it('a trade discriminator gives that decoder\'s answer in its own venue and unknown in the other, for random bodies', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 700 }), (body) => {
        const at = (hexDisc: string): Uint8Array => {
          const p = new Uint8Array(8 + body.length);
          p.set(hexBytes(hexDisc), 0);
          p.set(body, 8);
          return p;
        };
        const t = at(TRADE_EVENT_DISC);
        const b = at(BUY_DISC);
        const s = at(SELL_EVENT_DISC);
        assert.deepEqual(classifyEvent('pump', t), { kind: 'trade', leg: decodeCurveTradeLeg(t) });
        assert.deepEqual(classifyEvent('pumpswap', b), { kind: 'trade', leg: decodeSwapBuyLeg(b) });
        assert.deepEqual(classifyEvent('pumpswap', s), { kind: 'trade', leg: decodeSwapSellLeg(s) });
        assert.deepEqual(classifyEvent('pumpswap', t), { kind: 'unknown' });
        assert.deepEqual(classifyEvent('pump', b), { kind: 'unknown' });
        assert.deepEqual(classifyEvent('pump', s), { kind: 'unknown' });
      }),
      { numRuns: 500 },
    );
  });

  it('random bytes never throw and always give one of the three kinds, frozen', () => {
    fc.assert(
      fc.property(fc.constantFrom<Venue>('pump', 'pumpswap'), fc.uint8Array({ maxLength: 2_000 }), (v, p) => {
        let a: unknown;
        try {
          a = classifyEvent(v, p);
        } catch (e) {
          assert.fail(`classifyEvent threw: ${String(e)}`);
        }
        assert.ok(isDeepFrozen(a));
        assert.ok(['trade', 'known', 'unknown'].includes((a as { kind: string }).kind), show(a));
      }),
    );
  });
});
