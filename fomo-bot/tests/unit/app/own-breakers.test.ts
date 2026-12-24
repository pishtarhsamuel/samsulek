// The two breakers of the process itself (docs/PHASE3_DESIGN.md s.24.26, P247 to P250 and part 3.1; step 3k-7a, tests 1 to 8;
// written before src/app/own-breakers.ts). Pure: a clock the test sets, and recorders. Readings:
// - R672: the quiet time after the start, and Telegram's, begin at the first step that finds nothing wrong.
// - R673: between two steps `breakers()` counts the lateness as a step at that moment would; a gap or an unknown disk is the
//   next step's to find, and no test asks for either in between.
// - R674: a clock that went back is bad until a step reads it going on; the ten minutes count from that step.
// - R675: an opening ends when its quiet time does: `breaker-clear:resources` comes then, once.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Alert } from '../../../src/app/faults.ts';
import type { HealthLog } from '../../../src/app/health.ts';
import { OWN_BREAKER_RULES, createOwnBreakers, type OwnBreakers, type TelegramState } from '../../../src/app/own-breakers.ts';

type Change = Parameters<HealthLog['change']>[0];
const START = 7_000_000;
const WALL = 1_700_000_000_000;
const QUIET = 300_000;
const NORMAL = 600_000;

interface Fakes {
  readonly own: OwnBreakers;
  readonly alerts: (Alert & { readonly at: number })[];
  readonly log: (Change & { readonly at: number })[];
  readonly tg: { ready: () => unknown; down: () => unknown };
  /** Both clocks go on by `ms`; the wall clock by `wall` when that is another number. */
  pass(ms: number, wall?: number): void;
  step(): void;
  /** Steps on time, one a second, until `at` (since the creation); the last one is at `at`. */
  until(at: number): void;
  clock: 'ok' | 'throw' | 'nan';
  at(): number;
  shown(): string;
  codes(): string[];
}
function made(o: { readonly restarts?: number | null; readonly telegram?: boolean; readonly clock?: Fakes['clock'] } = {}): Fakes {
  let mono = START;
  let wall = WALL;
  const alerts: Fakes['alerts'] = [];
  const log: Fakes['log'] = [];
  const tg: Fakes['tg'] = { ready: () => true, down: () => false };
  const f: { clock: Fakes['clock'] } = { clock: o.clock ?? 'ok' };
  const own = createOwnBreakers({
    mono: {
      nowMs: () => {
        if (f.clock === 'throw') {
          throw new Error('no clock');
        }
        return f.clock === 'nan' ? Number.NaN : mono;
      },
    },
    alerts: { alert: (a) => void alerts.push({ ...a, at: mono - START }) },
    log: { change: (c) => void log.push({ ...c, at: mono - START }) },
    restarts: o.restarts === undefined ? 0 : o.restarts,
  });
  if (o.telegram ?? true) {
    own.telegram({ ready: () => tg.ready(), down: () => tg.down() } as TelegramState);
  }
  const at = (): number => mono - START;
  const pass = (ms: number, w = ms): void => {
    mono += ms;
    wall += w;
  };
  const step = (): void => {
    own.step(wall);
  };
  return Object.assign(f, {
    own, alerts, log, tg, pass, step, at,
    until: (end: number): void => {
      while (at() < end) {
        pass(Math.min(1_000, end - at()));
        step();
      }
    },
    shown: () => own.breakers().map((b) => b.name).join(' '),
    codes: () => alerts.map((a) => a.code),
  });
}
/** Past the quiet time of the start: nothing is open. */
function closed(o: Parameters<typeof made>[0] = {}): Fakes {
  const f = made(o);
  f.step();
  f.until(QUIET);
  assert.equal(f.shown(), '');
  return f;
}
const resources = (f: Fakes): string[] => f.log.filter((c) => c.breaker === 'RESOURCES').map((c) => `${c.at} ${c.to} ${c.why}`);

describe('app/own-breakers.ts: RESOURCES', () => {
  it("the numbers are the design's", () => {
    assert.deepEqual(OWN_BREAKER_RULES, { everyMs: 1_000, lagMs: 5_000, lagForMs: 30_000, restartsMax: 3, normalMs: NORMAL, gapMs: 60_000, quietMs: QUIET });
    assert.ok(Object.isFrozen(OWN_BREAKER_RULES));
  });

  it('1: before the first step both are open and nothing is told; after it quiet for 300,000 ms, then gone (P: no quiet time)', () => {
    const f = made();
    const all = [
      { name: 'RESOURCES', scope: { kind: 'all' }, until: null },
      { name: 'TELEGRAM_DOWN', scope: { kind: 'all' }, until: null },
    ];
    f.pass(20_000);
    assert.deepEqual(f.own.breakers(), all);
    f.step();
    assert.deepEqual(f.own.breakers(), all, 'quiet, and shown as open (P248)');
    assert.ok(Object.isFrozen(f.own.breakers()));
    assert.notEqual(f.own.breakers(), f.own.breakers(), 'a new list each time');
    f.until(20_000 + QUIET - 1);
    assert.deepEqual(f.own.breakers(), all);
    f.until(20_000 + QUIET);
    assert.deepEqual(f.own.breakers(), []);
    assert.deepEqual(resources(f).slice(-2), ['20000 quiet normal', '320000 closed normal']);
    assert.ok(f.log.every((c) => c.venue === null));
    assert.deepEqual(f.alerts, [], 'no alert of the start, and none that it ended');
  });

  it('2: 5,000 ms late at every step for a minute never opens it (P: `>=` for `>`)', () => {
    const f = closed();
    for (let i = 0; i < 10; i += 1) {
      f.pass(6_000);
      assert.equal(f.shown(), '', 'just before the step');
      f.step();
      assert.equal(f.shown(), '');
    }
    assert.deepEqual(f.alerts, []);
  });

  it('2: 5,001 ms late at every step opens it at the first step 30,000 ms after the 5 seconds were over, for ten minutes', () => {
    const f = closed();
    for (let i = 1; i <= 5; i += 1) {
      f.pass(6_001);
      f.step();
      assert.equal(f.shown(), '', `step ${i}: ${i * 6_001 - 6_000} ms since then`);
    }
    f.pass(6_001);
    f.step(); // 36,006 ms after the last good begin
    const at = f.at();
    assert.equal(f.shown(), 'RESOURCES');
    assert.deepEqual(f.alerts.map((a) => [a.code, a.severity]), [['loop-late', 'warn']]);
    assert.equal(resources(f).at(-1), `${at} open lag`);
    f.until(at + NORMAL + QUIET - 1);
    assert.equal(f.shown(), 'RESOURCES');
    f.until(at + NORMAL + QUIET);
    assert.equal(f.shown(), '');
    assert.deepEqual(resources(f).slice(-2), [`${at + NORMAL} quiet normal`, `${at + NORMAL + QUIET} closed normal`]);
    assert.deepEqual(f.alerts.slice(1).map((a) => [a.code, a.severity, a.at]), [['breaker-clear:resources', 'info', at + NORMAL + QUIET]]);
  });

  it('2: one step in time starts the count again (P: the old begin kept)', () => {
    const f = closed();
    for (let round = 0; round < 4; round += 1) {
      for (let i = 0; i < 5; i += 1) {
        f.pass(6_001);
        f.step();
      }
      f.pass(1_000);
      f.step();
      assert.equal(f.shown(), '', `round ${round}`);
    }
    assert.deepEqual(f.alerts, []);
  });

  it('3: one block of 36,000 ms between two begins opens it, 35,999 ms does not; without any step breakers() says so too (P: judged only in the step)', () => {
    for (const [ms, want] of [[35_999, ''], [36_000, 'RESOURCES']] as const) {
      const f = closed();
      f.pass(ms);
      const lines = f.log.length;
      assert.equal(f.shown(), want, `${ms} ms, asked`);
      assert.deepEqual([f.alerts.length, f.log.length], [0, lines], 'asking tells nobody');
      f.step();
      assert.equal(f.shown(), want, `${ms} ms, after the step`);
      assert.deepEqual(f.codes(), want === '' ? [] : ['loop-late']);
    }
    const f = closed();
    f.pass(3_600_000);
    assert.equal(f.shown(), 'RESOURCES', 'a loop dead for an hour');
  });

  it('4: 3 restarts leave the quiet time of the start only; 4, or a count nobody can read, ten minutes from the creation (P: 3 for 4)', () => {
    const few = made({ restarts: 3 });
    few.step();
    few.until(QUIET);
    assert.equal(few.shown(), '');
    assert.deepEqual(few.alerts, []);
    for (const restarts of [4, 1_000, null]) {
      const f = made({ restarts });
      f.pass(7_000); // the creation counts, not the first step
      f.step();
      f.until(NORMAL + QUIET - 1);
      assert.equal(f.shown(), 'RESOURCES', String(restarts));
      assert.ok(resources(f).includes(`${NORMAL} quiet normal`), resources(f).join());
      f.until(NORMAL + QUIET);
      assert.equal(f.shown(), '');
      assert.deepEqual(f.alerts.map((a) => [a.code, a.severity]), [['restart-loop', 'warn'], ['breaker-clear:resources', 'info']]);
    }
  });

  it('4: a clock that cannot be read at the creation: the ten minutes count from the first step', () => {
    const f = made({ restarts: 4, clock: 'throw' });
    f.clock = 'ok';
    f.pass(5_000);
    f.step();
    f.until(5_000 + NORMAL + QUIET - 1);
    assert.equal(f.shown(), 'RESOURCES');
    f.until(5_000 + NORMAL + QUIET);
    assert.equal(f.shown(), '');
  });

  it('5: a gap of 60,000 ms on either clock is no sleep; 60,001 on the monotonic, or on the wall alone, is (P: one clock only)', () => {
    for (const [mono, wall, want] of [
      [60_000, 60_000, []],
      [1_000, 60_000, []],
      [60_001, 60_001, ['warn seconds:60']],
      [60_001, 1_000, ['warn seconds:60']],
      [1_000, 60_001, ['warn seconds:60']],
      [90_000, 3_600_000, ['warn seconds:3600']], // the larger of the two
    ] as const) {
      const f = closed();
      f.pass(mono, wall);
      f.step();
      assert.deepEqual(f.alerts.filter((a) => a.code === 'slept').map((a) => `${a.severity} ${(a.codes ?? []).join()}`), want, `${mono} and ${wall}`);
      if (mono === 1_000) {
        assert.equal(f.shown(), want.length === 0 ? '' : 'RESOURCES');
        assert.equal(resources(f).at(-1), want.length === 0 ? `${QUIET} closed normal` : `${f.at()} open slept`);
      }
    }
  });

  it('5: a second sleep is told again and starts the ten minutes again', () => {
    const f = closed();
    f.pass(1_000, 100_000);
    f.step();
    f.until(f.at() + 500_000);
    f.pass(1_000, 100_000);
    f.step();
    const second = f.at();
    assert.deepEqual(f.codes(), ['slept', 'slept']);
    f.until(second + NORMAL + QUIET - 1);
    assert.equal(f.shown(), 'RESOURCES');
    f.until(second + NORMAL + QUIET);
    assert.equal(f.shown(), '');
    assert.deepEqual(f.codes(), ['slept', 'slept', 'breaker-clear:resources']);
  });

  it('5: a wall clock nobody can read (null) is no gap', () => {
    const f = closed();
    for (let i = 0; i < 10; i += 1) {
      f.pass(1_000, 500_000);
      f.own.step(null);
    }
    assert.equal(f.shown(), '');
    assert.deepEqual(f.alerts, []);
  });

  it('6: the wall clock 10 minutes back changes nothing', () => {
    const f = closed();
    f.pass(1_000, -NORMAL);
    f.step();
    f.until(f.at() + 5_000);
    assert.equal(f.shown(), '');
    assert.deepEqual(f.alerts, []);
  });

  it('6: a monotonic clock that goes back, gives NaN or throws opens both; ten minutes more once it can be read', () => {
    for (const how of ['back', 'nan', 'throw'] as const) {
      const f = closed();
      if (how === 'back') {
        f.pass(-50_000, 0);
      } else {
        f.clock = how;
      }
      assert.equal(f.shown(), 'RESOURCES TELEGRAM_DOWN', `${how}: asked`);
      f.step();
      assert.equal(f.shown(), 'RESOURCES TELEGRAM_DOWN', `${how}: after the step`);
      assert.deepEqual(f.codes(), ['loop-late'], how);
      assert.ok(f.log.some((c) => c.breaker === 'RESOURCES' && c.to === 'open' && c.why === 'clock'), how);
      f.clock = 'ok';
      f.pass(1_000);
      f.step();
      const good = f.at();
      f.until(good + NORMAL + QUIET - 1);
      assert.equal(f.shown(), 'RESOURCES', how);
      f.until(good + NORMAL + QUIET);
      assert.equal(f.shown(), '', how);
      assert.deepEqual(f.codes(), ['loop-late', 'breaker-clear:resources'], how);
    }
  });

  it('the disk unknown keeps it open; ten minutes after the last such step it is quiet; told once', () => {
    const f = closed();
    f.own.disk(false);
    f.until(QUIET + 900_000);
    assert.equal(f.shown(), 'RESOURCES');
    assert.deepEqual(f.codes(), ['disk-unknown']);
    const last = f.at();
    f.own.disk(true);
    f.until(last + NORMAL + QUIET - 1);
    assert.equal(f.shown(), 'RESOURCES');
    f.until(last + NORMAL + QUIET);
    assert.equal(f.shown(), '');
    assert.deepEqual(resources(f).slice(-3), [`${QUIET + 1_000} open disk-unknown`, `${last + NORMAL} quiet normal`, `${last + NORMAL + QUIET} closed normal`]);
  });

  it('8: stop() is final: open for ever, whatever steps come after it', () => {
    const f = closed();
    f.own.stop();
    assert.equal(f.shown(), 'RESOURCES');
    f.until(QUIET + 2 * (NORMAL + QUIET));
    assert.equal(f.shown(), 'RESOURCES');
    assert.deepEqual(f.alerts, []);
  });
});

describe('app/own-breakers.ts: TELEGRAM_DOWN', () => {
  it('7: never bound: open for ever, and nobody is told', () => {
    const f = made({ telegram: false });
    f.step();
    f.until(3_600_000);
    assert.equal(f.shown(), 'TELEGRAM_DOWN');
    assert.deepEqual(f.alerts, []);
  });

  it('7: not ready, down, a throw, or an answer that is none: open at once; good again: quiet 300,000 ms, then closed (P each)', () => {
    const boom = (): never => {
      throw new Error('the loop has ended');
    };
    const cases: readonly (readonly [string, Partial<Fakes['tg']>, string | null])[] = [
      ['ready() false', { ready: () => false }, 'not-ready'],
      ['down() true', { down: () => true }, 'down'],
      ['ready() throws', { ready: boom }, 'unreadable'],
      ['down() throws', { down: boom }, 'unreadable'],
      ['ready() undefined', { ready: () => undefined }, null],
      ['ready() 1', { ready: () => 1 }, null],
      ['down() undefined', { down: () => undefined }, null],
      ['down() 1', { down: () => 1 }, null],
      ['down() 0', { down: () => 0 }, null],
    ];
    for (const [name, broken, why] of cases) {
      const f = closed();
      const good = { ...f.tg };
      Object.assign(f.tg, broken);
      assert.equal(f.shown(), 'TELEGRAM_DOWN', `${name}: asked between two steps`);
      f.until(f.at() + 10_000);
      assert.equal(f.shown(), 'TELEGRAM_DOWN', name);
      const opened = f.log.at(-1);
      assert.deepEqual([opened?.breaker, opened?.to, why === null ? null : opened?.why], ['TELEGRAM_DOWN', 'open', why], name);
      Object.assign(f.tg, good);
      f.until(f.at() + 1_000);
      const at = f.at();
      assert.equal(f.shown(), 'TELEGRAM_DOWN', `${name}: quiet`);
      f.until(at + QUIET - 1_001);
      assert.equal(f.shown(), 'TELEGRAM_DOWN', `${name}: still quiet`);
      f.until(at + QUIET);
      assert.equal(f.shown(), '', `${name}: closed`);
      assert.deepEqual(f.log.slice(-2).map((c) => `${c.breaker} ${c.to} ${c.why}`), ['TELEGRAM_DOWN quiet normal', 'TELEGRAM_DOWN closed normal'], name);
      assert.deepEqual(f.alerts, [], name);
    }
  });
});

describe('app/own-breakers.ts: what may not break it', () => {
  it('8: a sink or a log that throws is swallowed; it goes on', () => {
    let mono = START;
    const boom = (): never => {
      throw new Error('broken');
    };
    const own = createOwnBreakers({ mono: { nowMs: () => mono }, alerts: { alert: boom }, log: { change: boom }, restarts: 9 });
    own.telegram({ ready: () => true, down: () => false });
    for (let i = 0; i <= 900; i += 1) {
      mono = START + i * 1_000;
      own.step(WALL + i * 1_000);
    }
    assert.deepEqual(own.breakers(), []);
  });

  it('8: a second telegram(), a missing part or a count that is none: TypeError', () => {
    const f = made();
    assert.throws(() => {
      f.own.telegram({ ready: () => true, down: () => false });
    }, TypeError);
    for (const bad of [null, {}, { ready: () => true }, { down: () => false }, { ready: true, down: false }]) {
      const fresh = made({ telegram: false });
      assert.throws(() => {
        fresh.own.telegram(bad as never);
      }, TypeError);
    }
    const parts = { mono: { nowMs: () => START }, alerts: { alert: () => undefined }, log: { change: () => undefined }, restarts: 0 };
    assert.doesNotThrow(() => createOwnBreakers(parts));
    for (const name of ['mono', 'alerts', 'log', 'restarts'] as const) {
      assert.throws(() => createOwnBreakers({ ...parts, [name]: undefined } as never), TypeError, name);
    }
    for (const restarts of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '4', 4n]) {
      assert.throws(() => createOwnBreakers({ ...parts, restarts } as never), TypeError, String(restarts));
    }
  });
});
