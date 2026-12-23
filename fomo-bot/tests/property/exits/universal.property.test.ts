// exits/universal.ts as properties (docs/PHASE3_DESIGN.md s.24.22, step 3k-4). A position that is worse off in one way alone (worth
// less, less SOL in its pool, longer without a mark, held longer) is never sold less urgently, for known values; the urgency is
// what the table says by a second, plain writing of its seven lines; and nothing a caller can hand in makes it throw or answer
// anything but the seven frozen constants. Written before src/exits/universal.ts. Reading:
// - R585: "less urgent" is emergency over protective over normal over none; the reason may change. A value that becomes unknown
//   is not "more loss": a hard stop may then turn into nothing (rule 4 is quiet), which is why the property is for known values.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { exitCall, liquidityDropped, type ExitCall, type ExitSettings, type HeldFacts } from '../../../src/exits/universal.ts';

const T = Date.UTC(2026, 11, 20, 12);
const RANK = { none: 0, normal: 1, protective: 2, emergency: 3 } as const;
const rank = (c: ExitCall | null): number => RANK[c === null ? 'none' : (c.urgency as keyof typeof RANK)];

const settingsArb: fc.Arbitrary<ExitSettings> = fc.record({
  hardStopBps: fc.integer({ min: 1_000, max: 4_000 }),
  timeStopMin: fc.integer({ min: 5, max: 240 }),
  timeStopMinGainBps: fc.integer({ min: 0, max: 2_000 }),
});
/** Amounts near each other (so the edges are met) and very large ones. */
const amountArb = fc.oneof({ weight: 4, arbitrary: fc.bigInt({ min: 0n, max: 20_000n }) }, { weight: 1, arbitrary: fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }) });
const unmarkedArb = fc.oneof(fc.integer({ min: 0, max: 120_000 }), fc.integer({ min: 59_998, max: 60_003 }));
const heldArb = fc.integer({ min: 0, max: 20_000_000 });
const factsArb: fc.Arbitrary<HeldFacts & { readonly value: bigint; readonly now: number }> = fc.record({
  status: fc.constantFrom('open' as const, 'open' as const, 'open' as const, 'exiting' as const),
  costBasis: amountArb,
  openedAt: heldArb.map((ms) => T - ms),
  now: fc.constant(T),
  watchedMs: heldArb,
  value: amountArb,
  unmarkedMs: unmarkedArb,
  reserveNow: fc.option(amountArb, { freq: 4 }),
  reserveHigh60s: fc.option(amountArb, { freq: 4 }),
  owner: fc.oneof({ weight: 6, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom('panic' as const, 'sell' as const), requestId: fc.integer({ min: 1 }) }) }),
});

/** The table of s.24.22, written out a second time for well-formed facts: no shared code, whole numbers only. */
function table(f: HeldFacts & { readonly now: number }, t: ExitSettings): string | null {
  const held = Math.max(f.now - f.openedAt, f.watchedMs);
  const lines: readonly (readonly [boolean, string])[] = [
    [f.owner?.kind === 'panic', 'emergency owner-panic'],
    [f.owner?.kind === 'sell', 'protective owner-sell'],
    [f.status === 'exiting', 'normal close-rest'],
    [f.reserveNow !== null && f.reserveHigh60s !== null && 10n * f.reserveNow < 7n * f.reserveHigh60s, 'emergency liquidity-drop'],
    [f.value !== null && (f.costBasis - f.value) * 10_000n >= f.costBasis * BigInt(t.hardStopBps), 'protective hard-stop'],
    [f.unmarkedMs > 60_000, 'protective marks-stale'],
    [held >= t.timeStopMin * 60_000 && (f.value === null || (f.value - f.costBasis) * 10_000n < f.costBasis * BigInt(t.timeStopMinGainBps)), 'normal time-stop'],
  ];
  return lines.find(([holds]) => holds)?.[1] ?? null;
}
const said = (c: ExitCall | null): string | null => (c === null ? null : `${c.urgency} ${c.reason}`);

describe('exit rule properties (s.24.22)', () => {
  it('the answer is the first line of the table that holds, for known and unknown values', () => {
    fc.assert(
      fc.property(factsArb, fc.boolean(), settingsArb, (f, known, t) => {
        const facts = known ? f : { ...f, value: null };
        assert.equal(said(exitCall(facts, t)), table(facts, t));
      }),
      { numRuns: 5_000 },
    );
  });

  it('worse in one way alone is never less urgent: more loss, less SOL in the pool, longer without a mark, held longer', () => {
    fc.assert(
      fc.property(factsArb, settingsArb, fc.constantFrom('value', 'reserveNow', 'unmarkedMs', 'now', 'watchedMs'), amountArb, heldArb, (f, t, what, less, more) => {
        const lower = (v: bigint | null): bigint | null => (v === null ? null : v > less ? v - less : 0n);
        const worse: HeldFacts =
          what === 'value' || what === 'reserveNow' ? { ...f, [what]: lower(f[what]) } : { ...f, [what]: f[what as 'unmarkedMs' | 'now' | 'watchedMs'] + more };
        const [before, after] = [exitCall(f, t), exitCall(worse, t)];
        assert.ok(rank(after) >= rank(before), `${what}: ${said(before)} became ${said(after)}`);
      }),
      { numRuns: 5_000 },
    );
  });

  it('a drop is seen by the exact comparison, and a lower reserve under a drop is still one', () => {
    fc.assert(
      fc.property(amountArb, amountArb, amountArb, (now, high, less) => {
        assert.equal(liquidityDropped(now, high), 10n * now < 7n * high);
        if (liquidityDropped(now, high) && less <= now) {
          assert.ok(liquidityDropped(now - less, high));
        }
      }),
      { numRuns: 3_000 },
    );
  });

  it('whatever the fields hold, it never throws and answers null or one of seven frozen constants', () => {
    const junk = fc.oneof(
      fc.constantFrom<unknown>(null, undefined, NaN, Infinity, -Infinity, -1, -0, 0.5, 2 ** 60, -1n, 0n, 1n << 70n, '', '5', 'open', 'exiting', true, 'panic', Symbol('x')),
      fc.record({ kind: fc.constantFrom<unknown>('panic', 'sell', 'x', null, 5) }),
      fc.integer(),
      fc.bigInt(),
      fc.array(fc.integer(), { maxLength: 2 }),
    );
    const keys = ['status', 'costBasis', 'openedAt', 'now', 'watchedMs', 'value', 'unmarkedMs', 'reserveNow', 'reserveHigh60s', 'owner'] as const;
    const constants = new Set<ExitCall>();
    fc.assert(
      fc.property(
        factsArb,
        fc.dictionary(fc.constantFrom(...keys), junk),
        settingsArb,
        fc.dictionary(fc.constantFrom('hardStopBps', 'timeStopMin', 'timeStopMinGainBps'), junk),
        (f, bad, t, badSettings) => {
          const got = exitCall({ ...f, ...bad } as HeldFacts, { ...t, ...badSettings } as ExitSettings);
          if (got !== null) {
            assert.ok(Object.isFrozen(got));
            constants.add(got);
          }
        },
      ),
      { numRuns: 5_000 },
    );
    assert.ok(constants.size <= 7, `${constants.size} different answers`);
  });
});
