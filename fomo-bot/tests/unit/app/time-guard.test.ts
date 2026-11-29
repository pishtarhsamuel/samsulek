// The time guard (docs/CHAIN_DESIGN.md s.3, s.8 and s.28, R9, R11; RISK_POLICY contract 8 and s.8's CLOCK
// row; decisions D16 and D18; step 7g): the bot's wall clock is trusted only while it agrees with the
// chain's block time (within 60 s; one reading further off turns entries off for 30 minutes, and a second
// one in those 30 minutes, at least 60 s after it and of a later block, is a halt) and with the computer's own
// steady timer since the last good reading (over 2 s: entries off, clearing itself after 5 minutes under
// 1 s; over 10 s: a halt). No reading yet, or one over 10 minutes old, keeps entries off. Halts latch
// until a restart (the observation stores them). The guarded clock is the raw clock branded, and it
// watches the drift on every reading. Hand clocks drive it. Written before src/app/time-guard.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CLOCK_HALTS } from '../../../src/app/day-tx.ts';
import { createTimeGuard, TIME_GUARD_RULES, VERDICT_ACTIONS, type GuardedClock, type TimeVerdict } from '../../../src/app/time-guard.ts';
import type { ChainTimeReading } from '../../../src/chain/time.ts';
import { slot, type Slot } from '../../../src/core/solana.ts';

const WALL0 = 1_795_513_830_000;
const MONO0 = 5_000;
const SLOT0 = 473_300_561n;

type TimeReading = Extract<ChainTimeReading, { kind: 'time' }>;

interface Hands {
  wall: number;
  mono: number;
  /** Both clocks move together: real time passing. */
  pass(ms: number): void;
  /** The wall clock alone jumps (an NTP step, a sleep, an owner's change). */
  step(ms: number): void;
  wallThrows: boolean;
  monoThrows: boolean;
}

function world(): { hands: Hands; g: ReturnType<typeof createTimeGuard>; reading(lagMs?: number): TimeReading; verdict(): TimeVerdict } {
  const hands: Hands = {
    wall: WALL0,
    mono: MONO0,
    wallThrows: false,
    monoThrows: false,
    pass(ms) {
      this.wall += ms;
      this.mono += ms;
    },
    step(ms) {
      this.wall += ms;
    },
  };
  const g = createTimeGuard({
    raw: {
      now: () => {
        if (hands.wallThrows) {
          throw new Error('the clock failed');
        }
        return hands.wall;
      },
    },
    mono: {
      nowMs: () => {
        if (hands.monoThrows) {
          throw new Error('the timer failed');
        }
        return hands.mono;
      },
    },
  });
  /** A reading now, its block time lagMs behind the wall clock (whole seconds, as the chain's), its slot one later per monotonic ms. */
  const reading = (lagMs = 3_000): TimeReading =>
    Object.freeze({ kind: 'time', slot: slot(SLOT0 + BigInt(hands.mono - MONO0)), blockTimeMs: Math.floor((hands.wall - lagMs) / 1_000) * 1_000, wallAtMs: hands.wall, monoAtMs: hands.mono });
  return { hands, g, reading, verdict: () => g.guard.verdict(g.clock.now()) };
}

const at = (blockTimeMs: number, wallAtMs: number, monoAtMs: number, of: Slot = slot(1n)): TimeReading => Object.freeze({ kind: 'time', slot: of, blockTimeMs, wallAtMs, monoAtMs });
/** Every kind of no reading (chain/time.ts, and the client's two of review AB). */
const NONES: readonly ChainTimeReading[] = [
  { kind: 'none', why: 'null-time' },
  { kind: 'none', why: 'not-readable' },
  { kind: 'none', why: 'implausible' },
  { kind: 'none', why: 'unjudged' },
  { kind: 'none', why: 'lagging' },
  { kind: 'none', why: 'failed', failure: { kind: 'timeout' } } as ChainTimeReading,
];

describe('the verdicts (CHAIN_DESIGN s.8; D16)', () => {
  it('no reading: entries off; a good reading: trusted, and trusted() says the same', () => {
    const w = world();
    assert.equal(w.verdict(), 'no-reading');
    assert.equal(w.g.guard.trusted(w.g.clock.now()), false);
    w.g.note(w.reading());
    assert.equal(w.verdict(), 'trusted');
    assert.equal(w.g.guard.trusted(w.g.clock.now()), true);
  });

  it('a reading over 10 minutes old (monotonic) is stale: entries off until the next one (P)', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.pass(TIME_GUARD_RULES.staleReadingMs);
    assert.equal(w.verdict(), 'trusted', 'exactly 10 minutes: still fresh');
    w.hands.pass(1);
    assert.equal(w.verdict(), 'stale-reading');
    w.g.note(w.reading());
    assert.equal(w.verdict(), 'trusted');
  });

  it('against block time: 60 s apart is trusted, one millisecond more turns entries off, either way (P; D18)', () => {
    for (const [skew, v] of [
      [60_000, 'trusted'],
      [-60_000, 'trusted'],
      [60_001, 'chain-suspect'],
      [-60_001, 'chain-suspect'],
    ] as const) {
      const w = world();
      w.g.note(at(w.hands.wall - skew, w.hands.wall, w.hands.mono));
      assert.equal(w.verdict(), v, String(skew));
    }
  });

  it('a chain skew is a halt that latches until a restart: a later good reading does not lift it, and a later wall step does not rename it', () => {
    const w = world();
    w.g.note(w.reading(61_000));
    w.hands.pass(TIME_GUARD_RULES.chainConfirmGapMs);
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-skew');
    w.hands.pass(300_000);
    w.g.note(w.reading());
    assert.equal(w.verdict(), 'chain-skew');
    w.hands.step(20_000);
    assert.equal(w.verdict(), 'chain-skew', 'the first halt seen stays');
  });

  it('wall against monotonic: over 2 s is entries off, over 10 s a halt, measured since the reading, either way (P)', () => {
    for (const [jump, v] of [
      [2_000, 'trusted'],
      [-2_000, 'trusted'],
      [2_001, 'wall-mono-drift'],
      [-2_001, 'wall-mono-drift'],
      [10_000, 'wall-mono-drift'],
      [-10_000, 'wall-mono-drift'],
      [10_001, 'wall-mono-skew'],
      [-10_001, 'wall-mono-skew'],
    ] as const) {
      const w = world();
      w.g.note(w.reading());
      w.hands.pass(30_000);
      w.hands.step(jump);
      assert.equal(w.verdict(), v, String(jump));
    }
  });

  it('the drift is measured before the first reading too, from the moment the guard was made', () => {
    const w = world();
    w.hands.pass(5_000);
    w.hands.step(2_500);
    assert.equal(w.verdict(), 'wall-mono-drift');
    const h = world();
    h.hands.step(-10_001);
    assert.equal(h.verdict(), 'wall-mono-skew');
  });

  it('the drift latch clears itself after 5 minutes under 1 s, never sooner; 1 s or more starts the 5 minutes again (P)', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.step(3_000);
    assert.equal(w.verdict(), 'wall-mono-drift');
    w.hands.pass(1_000);
    w.g.note(w.reading()); // the next reading re-anchors: drift 0 from here; it saw the 3 s last
    w.hands.pass(TIME_GUARD_RULES.driftClearForMs - 1);
    assert.equal(w.verdict(), 'wall-mono-drift', 'under 5 minutes since the drift was last seen');
    w.hands.pass(1);
    assert.equal(w.verdict(), 'trusted', 'exactly 5 minutes');
    const v = world();
    v.g.note(v.reading());
    v.hands.step(2_500);
    assert.equal(v.verdict(), 'wall-mono-drift');
    v.hands.step(-1_500); // back to 1 s off: still 1 s or more, so the 5 minutes start again
    v.hands.pass(200_000);
    assert.equal(v.verdict(), 'wall-mono-drift');
    v.hands.step(-1); // just under 1 s now
    v.hands.pass(TIME_GUARD_RULES.driftClearForMs - 1);
    assert.equal(v.verdict(), 'wall-mono-drift');
    v.hands.pass(1);
    assert.equal(v.verdict(), 'trusted');
  });

  it('a wall-mono skew latches until a restart, and outranks the drift and the chain skew that follow', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.step(11_000);
    assert.equal(w.verdict(), 'wall-mono-skew');
    w.hands.step(-11_000);
    w.hands.pass(600_000);
    w.g.note(w.reading(61_000));
    w.hands.pass(TIME_GUARD_RULES.chainConfirmGapMs);
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'wall-mono-skew');
  });

  it('the guarded clock watches every reading: a step seen only through clock.now() still counts', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.step(2_500);
    assert.equal(w.g.clock.now(), w.hands.wall, 'the raw time, unchanged');
    w.hands.step(-2_500); // stepped back before anyone asked for a verdict
    assert.equal(w.verdict(), 'wall-mono-drift');
    const h = world();
    h.hands.step(20_000);
    h.g.clock.now();
    h.hands.step(-20_000);
    assert.equal(h.verdict(), 'wall-mono-skew');
  });

  it('the drift up to a new reading is judged before the reading re-anchors it: a step is never lost', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.pass(60_000);
    w.hands.step(12_000); // nobody looked; the next reading carries the stepped wall time
    w.g.note(w.reading(15_000));
    assert.equal(w.verdict(), 'wall-mono-skew');
  });

  it('a clock that throws, or gives no usable number, is a halt (P)', () => {
    const a = world();
    a.hands.wallThrows = true;
    assert.throws(() => a.g.clock.now(), /the clock failed/, 'the error reaches the caller, as from the raw clock');
    a.hands.wallThrows = false;
    assert.equal(a.verdict(), 'wall-mono-skew');
    const b = world();
    b.g.note(b.reading());
    b.hands.monoThrows = true;
    assert.equal(b.verdict(), 'wall-mono-skew');
    const c = world();
    c.g.note(c.reading());
    c.hands.wallThrows = true;
    assert.equal(c.g.guard.verdict(WALL0), 'wall-mono-skew', 'the verdict reads the raw clock itself');
    const d = world();
    d.g.note(d.reading());
    d.hands.mono = Number.NaN;
    assert.equal(d.verdict(), 'wall-mono-skew');
  });

  it('a `now` that is not this clock\'s, just read (stale, foreign, no number), is not trusted and latches nothing (review AB, risk 2)', () => {
    const w = world();
    w.g.note(w.reading());
    const early = w.g.clock.now();
    w.hands.pass(11_000);
    assert.equal(w.g.guard.verdict(early), 'wall-mono-drift', 'a reading taken 11 s earlier');
    assert.equal(w.verdict(), 'trusted', 'nothing latched: a fresh reading is trusted at once');
    w.hands.pass(1_000);
    assert.equal(w.g.guard.verdict(w.g.clock.now() - 2_000), 'trusted', '2 s apart is still this reading');
    assert.equal(w.g.guard.verdict(w.g.clock.now() + 2_001), 'wall-mono-drift');
    for (const bad of [Number.NaN, 1.5, Number.POSITIVE_INFINITY, 0]) {
      assert.equal(w.g.guard.verdict(bad), 'wall-mono-drift', String(bad));
    }
    assert.equal(w.verdict(), 'trusted');
    assert.equal(w.g.guard.trusted(early), false);
    const v = world();
    v.g.note(v.reading());
    v.hands.step(20_000); // nobody read the guarded clock: the verdict's own reading of the raw clock sees it
    assert.equal(v.g.guard.verdict(v.hands.wall), 'wall-mono-skew');
  });

  it('no reading, a reading that is no number, or an older reading than the one held is ignored', () => {
    const w = world();
    for (const none of NONES) {
      w.g.note(none);
    }
    assert.equal(w.verdict(), 'no-reading');
    const notTime = { kind: 'none', why: 'failed', blockTimeMs: WALL0 - 61_000, wallAtMs: WALL0, monoAtMs: MONO0 }; // numbers, but no reading
    for (const bad of [at(Number.NaN, WALL0, MONO0), at(WALL0, Number.NaN, MONO0), at(WALL0, WALL0, Number.NaN), at(WALL0, 1.5, MONO0), null, undefined, { kind: 'time' }, notTime] as unknown[]) {
      w.g.note(bad as ChainTimeReading);
    }
    assert.equal(w.verdict(), 'no-reading', 'nothing usable was noted, and nothing latched');
    w.hands.pass(1_000);
    const r1 = w.reading();
    w.hands.pass(400_000);
    w.g.note(w.reading());
    w.g.note(r1); // an older one, arriving late
    w.hands.pass(300_000);
    assert.equal(w.verdict(), 'trusted', 'the newer reading is kept: 300 s old, not 700 s');
  });
});

describe('D18: a chain skew halts only when a second, separate reading confirms it (CHAIN_DESIGN s.28)', () => {
  const GAP = TIME_GUARD_RULES.chainConfirmGapMs;
  const SUSPECT_FOR = TIME_GUARD_RULES.chainSuspectForMs;

  it('one skewed reading turns entries off and latches nothing; a second at least 60 s later (monotonic), of a later slot, is the halt (P)', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.pass(30_000);
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-suspect');
    assert.equal(w.g.guard.trusted(w.g.clock.now()), false);
    w.hands.pass(GAP - 1);
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-suspect', '59.999 s after the first: too soon');
    w.hands.pass(1);
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-skew', 'exactly 60 s after the first (the reading too soon did not move it): the halt');
  });

  it('either way, and the two need not be skewed the same way', () => {
    for (const [a, b] of [
      [61_000, 61_000],
      [-61_000, -61_000],
      [61_000, -61_000],
      [-61_000, 61_000],
    ] as const) {
      const w = world();
      w.g.note(w.reading(a));
      assert.equal(w.verdict(), 'chain-suspect', `${a}`);
      w.hands.pass(GAP);
      w.g.note(w.reading(b));
      assert.equal(w.verdict(), 'chain-skew', `${a} then ${b}`);
    }
  });

  it('the 60 s between the two are monotonic time, never wall time', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.pass(1_000);
    w.g.note(w.reading(61_000));
    w.hands.pass(GAP - 1_000);
    w.hands.step(2_000); // 61 s of wall time, 59 s of monotonic time; a drift of 2 s, not over it
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-suspect', 'too soon by the monotonic clock');
    const v = world();
    v.g.note(v.reading());
    v.hands.pass(1_000);
    v.g.note(v.reading(61_000));
    v.hands.pass(GAP);
    v.hands.step(-2_000); // 58 s of wall time, 60 s of monotonic time
    v.g.note(v.reading(61_000));
    assert.equal(v.verdict(), 'chain-skew');
  });

  it('a separate block: a second skewed reading of the same or an older slot never confirms, however late (a stalled chain); a later slot does', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.pass(1_000);
    const first = w.reading(61_000);
    w.g.note(first);
    for (let i = 0; i < 12; i += 1) {
      w.hands.pass(300_000); // an hour of 5-minute readings of one block: the chain stands still
      w.g.note(at(first.blockTimeMs, w.hands.wall, w.hands.mono, first.slot));
    }
    assert.equal(w.verdict(), 'chain-suspect', 'entries off, never the halt');
    w.hands.pass(300_000);
    w.g.note(at(first.blockTimeMs, w.hands.wall, w.hands.mono, slot(first.slot - 1n)));
    assert.equal(w.verdict(), 'chain-suspect', 'an older block neither');
    w.g.note(w.reading()); // the chain moves again
    assert.equal(w.verdict(), 'chain-suspect', 'a good reading does not end the suspicion (review AC, risk 1)');
    w.hands.pass(SUSPECT_FOR);
    w.g.note(w.reading());
    assert.equal(w.verdict(), 'trusted', 'once its 30 minutes are over, a fresh good reading lets entries back');
    const v = world();
    const one = v.reading(61_000);
    v.g.note(one);
    v.hands.pass(GAP);
    v.g.note(at(one.blockTimeMs, v.hands.wall, v.hands.mono, slot(one.slot + 1n)));
    assert.equal(v.verdict(), 'chain-skew', 'the next slot is a separate block');
  });

  it('a reading too soon, of a much later slot, leaves the suspicion\'s slot as it was (review AC, security 6)', () => {
    const w = world();
    const S = 500_000_000n;
    w.g.note(at(w.hands.wall - 61_000, w.hands.wall, w.hands.mono, slot(S)));
    w.hands.pass(30_000);
    w.g.note(at(w.hands.wall - 61_000, w.hands.wall, w.hands.mono, slot(S + 1_000n))); // too soon
    w.hands.pass(GAP - 30_000);
    w.g.note(at(w.hands.wall - 61_000, w.hands.wall, w.hands.mono, slot(S + 500n)));
    assert.equal(w.verdict(), 'chain-skew', 'later than the first suspicion\'s slot: the halt');
  });

  it('a good reading does not end a suspicion: in its 30 minutes a second skewed reading confirms, good ones between or not (review AC, risk 1)', () => {
    const w = world();
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-suspect', 'the first reading ever, skewed: entries off, and said so');
    for (let i = 0; i < 5; i += 1) {
      w.hands.pass(300_000);
      w.g.note(w.reading());
      assert.equal(w.verdict(), 'chain-suspect', `good reading ${i}: entries stay off`);
    }
    w.hands.pass(300_000); // exactly 30 minutes after the first
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-skew', 'a clock that flips between skewed and good readings is a halt');
  });

  it('a suspicion lasts exactly 30 minutes (monotonic); then a skewed reading starts a new one, and entries come back only with a fresh good reading (P)', () => {
    const w = world();
    w.g.note(w.reading(61_000));
    w.hands.pass(SUSPECT_FOR);
    assert.equal(w.verdict(), 'chain-suspect', 'exactly 30 minutes: still on');
    w.hands.pass(1);
    assert.equal(w.verdict(), 'no-reading', 'over, and the skewed reading was never a good one');
    w.g.note(w.reading(61_000)); // 30 minutes and 1 ms after the first: a new suspicion, not the halt
    assert.equal(w.verdict(), 'chain-suspect');
    w.hands.pass(GAP);
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-skew', '60 s after the new suspicion');
    const v = world();
    v.g.note(v.reading());
    v.hands.pass(1_000);
    v.g.note(v.reading(61_000));
    v.hands.pass(SUSPECT_FOR + 1);
    assert.equal(v.verdict(), 'stale-reading', 'over, but the last good reading is 30 minutes old');
    v.g.note(v.reading());
    assert.equal(v.verdict(), 'trusted');
  });

  it('the 30 minutes are monotonic time, never wall time', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.pass(1_000);
    w.g.note(w.reading(61_000));
    w.hands.pass(SUSPECT_FOR - 1_000);
    w.hands.step(2_000); // 30 minutes and 1 s of wall time, 29 minutes 59 s of monotonic time; a drift of 2 s
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-skew', 'still inside the 30 minutes by the monotonic clock: the halt');
  });

  it('two readings taken at the same monotonic moment both count (two providers read at once)', () => {
    const w = world();
    w.g.note(w.reading());
    w.g.note(w.reading(61_000)); // same instant: not older than the newest one noted
    assert.equal(w.verdict(), 'chain-suspect');
  });

  it('no reading of any kind neither clears nor confirms a suspicion', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.pass(1_000);
    w.g.note(w.reading(61_000));
    for (const none of NONES) {
      w.hands.pass(20_000);
      w.g.note(none);
    }
    assert.equal(w.verdict(), 'chain-suspect', 'two minutes of no readings: still suspected, no halt');
    w.g.note(w.reading(61_000));
    assert.equal(w.verdict(), 'chain-skew');
  });

  it('order: a reading older (monotonic) than the newest one noted is ignored, good or skewed (review AC, risk 5)', () => {
    const w = world();
    w.hands.pass(1_000);
    const lateSkew = w.reading(61_000); // read now, noted after a newer good reading
    w.hands.pass(10_000);
    w.g.note(w.reading());
    w.g.note(lateSkew);
    assert.equal(w.verdict(), 'trusted', 'the older skewed reading starts no suspicion');
    const v = world();
    v.hands.pass(1_000);
    const lateGood = v.reading(); // read now, noted after a newer skewed reading
    v.hands.pass(10_000);
    v.g.note(v.reading(61_000)); // the first reading noted: skewed
    v.g.note(lateGood);
    v.hands.pass(SUSPECT_FOR + 1);
    assert.equal(v.verdict(), 'no-reading', 'the older good reading was not kept as a good one');
  });

  it('a skewed reading is not a good one: it does not re-anchor the drift (the drift up to it is still judged)', () => {
    const w = world();
    w.g.note(w.reading());
    w.hands.pass(10_000);
    w.hands.step(1_500);
    w.g.note(w.reading(61_000)); // 1.5 s of drift so far: under 2 s
    assert.equal(w.verdict(), 'chain-suspect');
    w.hands.pass(10_000);
    w.hands.step(1_500);
    assert.equal(w.verdict(), 'wall-mono-drift', '3 s since the last good reading: the skewed one was no anchor');
    const v = world();
    v.g.note(v.reading());
    v.hands.pass(10_000);
    v.hands.step(10_500); // nobody looked; the skewed reading carries the stepped wall time
    v.g.note(v.reading(71_000));
    v.hands.step(-10_500); // and stepped back before any verdict
    assert.equal(v.verdict(), 'wall-mono-skew', 'the drift up to a skewed reading is judged as for any reading');
  });

  it('what outranks a suspicion: a halt, a drift and a `now` that is not this clock\'s; and a suspicion outranks no or a stale reading', () => {
    const a = world();
    a.g.note(a.reading(61_000));
    a.hands.step(10_001);
    assert.equal(a.verdict(), 'wall-mono-skew');
    const b = world();
    b.g.note(b.reading(61_000));
    b.hands.step(2_001);
    assert.equal(b.verdict(), 'wall-mono-drift');
    const c = world();
    c.g.note(c.reading(61_000));
    const early = c.g.clock.now();
    c.hands.pass(3_000);
    assert.equal(c.g.guard.verdict(early), 'wall-mono-drift');
    assert.equal(c.verdict(), 'chain-suspect', 'and nothing latched by it');
    const d = world();
    d.g.note(d.reading());
    d.hands.pass(TIME_GUARD_RULES.staleReadingMs);
    d.g.note(d.reading(61_000));
    d.hands.pass(1);
    assert.equal(d.verdict(), 'chain-suspect', 'the last good reading is over 10 minutes old, and the suspicion says more');
  });

  it('a reading without a valid slot is no reading: it neither starts, clears nor confirms a suspicion', () => {
    const BAD_SLOTS: readonly unknown[] = [1, -1n, 1n << 63n, undefined, '473300561', null];
    const w = world();
    w.g.note(w.reading());
    w.hands.pass(1_000);
    for (const bad of BAD_SLOTS) {
      w.g.note({ ...w.reading(61_000), slot: bad } as unknown as ChainTimeReading);
    }
    assert.equal(w.verdict(), 'trusted', 'no suspicion from a reading without a slot');
    w.g.note(w.reading(61_000));
    w.hands.pass(GAP);
    for (const bad of BAD_SLOTS) {
      w.g.note({ ...w.reading(), slot: bad } as unknown as ChainTimeReading);
      w.g.note({ ...w.reading(61_000), slot: bad } as unknown as ChainTimeReading);
    }
    assert.equal(w.verdict(), 'chain-suspect', 'nor confirms one');
    w.g.note(at(w.hands.wall - 61_000, w.hands.wall, w.hands.mono, slot((1n << 63n) - 1n)));
    assert.equal(w.verdict(), 'chain-skew', 'the largest slot is a slot');
  });
});

describe('what each verdict means (RISK_POLICY s.8, the CLOCK row; D16 and D18)', () => {
  it('trusted() is true only for the verdict trusted', () => {
    const stale = world();
    stale.g.note(stale.reading());
    stale.hands.pass(600_001);
    const drift = world();
    drift.g.note(drift.reading());
    drift.hands.step(3_000);
    const suspect = world();
    suspect.g.note(suspect.reading(61_000));
    const skew = world();
    skew.g.note(skew.reading(61_000));
    skew.hands.pass(TIME_GUARD_RULES.chainConfirmGapMs);
    skew.g.note(skew.reading(61_000));
    for (const [w, v] of [
      [stale, 'stale-reading'],
      [drift, 'wall-mono-drift'],
      [suspect, 'chain-suspect'],
      [skew, 'chain-skew'],
    ] as const) {
      assert.equal(w.verdict(), v);
      assert.equal(w.g.guard.trusted(w.g.clock.now()), false, v);
    }
  });

  it('entries off for no, stale, drifting or one skewed chain reading; a halt for the two skews; each halt has its stored reason', () => {
    assert.deepEqual(VERDICT_ACTIONS, {
      trusted: 'none',
      'no-reading': 'entries-off',
      'stale-reading': 'entries-off',
      'wall-mono-drift': 'entries-off',
      'chain-suspect': 'entries-off',
      'wall-mono-skew': 'halt',
      'chain-skew': 'halt',
    });
    assert.deepEqual(CLOCK_HALTS, { 'wall-mono-skew': 'clock-wall-mono:paper', 'chain-skew': 'clock-chain:paper' });
    assert.deepEqual(TIME_GUARD_RULES, { staleReadingMs: 600_000, driftOffMs: 2_000, driftHaltMs: 10_000, driftClearMs: 1_000, driftClearForMs: 300_000, chainSkewMs: 60_000, chainConfirmGapMs: 60_000, chainSuspectForMs: 1_800_000 });
    for (const o of [VERDICT_ACTIONS, CLOCK_HALTS, TIME_GUARD_RULES]) {
      assert.ok(Object.isFrozen(o));
    }
  });

  it('the parts are frozen; the guard needs a wall clock and a monotonic clock that give numbers', () => {
    const w = world();
    assert.ok(Object.isFrozen(w.g) && Object.isFrozen(w.g.clock) && Object.isFrozen(w.g.guard));
    for (const bad of [
      { raw: null, mono: { nowMs: () => 1 } },
      { raw: { now: () => 1 }, mono: {} },
      { raw: { now: () => Number.NaN }, mono: { nowMs: () => 1 } },
      { raw: { now: () => 1 }, mono: { nowMs: () => Number.NaN } },
      { raw: { now: () => 1.5 }, mono: { nowMs: () => 1 } },
    ] as unknown[]) {
      assert.throws(() => createTimeGuard(bad as Parameters<typeof createTimeGuard>[0]), TypeError);
    }
  });

  it('a raw clock is not a guarded clock (R11): the brand is minted only in app/time-guard.ts', () => {
    const raw = { now: (): number => 1 };
    // @ts-expect-error: a plain clock lacks the brand
    const g: GuardedClock = raw;
    assert.equal(g.now(), 1);
  });
});
