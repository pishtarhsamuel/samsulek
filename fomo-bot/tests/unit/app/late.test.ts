// What comes before the queue and the log exist (docs/PHASE3_DESIGN.md s.24.26, P258 and 4.1; step 3k-7b, test 22; written before
// src/app/late.ts). Readings:
// - R686: "at the end" of the lost alerts' own message: after the 200 kept ones. Whether one that came during `bind` stands
//   before or after it is free.
// - R687: a throw of `also` (the console) is swallowed as one of the target is: the alert is kept or handed on all the same.
// - R688: `also` hears each alert it is given once, at once, the lost ones too; no test asks for the message about the lost.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Alert } from '../../../src/app/faults.ts';
import type { HealthLog } from '../../../src/app/health.ts';
import { LATE_MAX, lateAlerts, lateHealthLog } from '../../../src/app/late.ts';

type Change = Parameters<HealthLog['change']>[0];
const alert = (n: number): Alert => ({ code: `early-${n}`, severity: 'warn', codes: [`n:${n}`] });
const change = (n: number): Change => ({ breaker: 'RESOURCES', venue: null, to: 'open', why: `n-${n}` });
const upTo = (n: number): number[] => Array.from({ length: n }, (_v, i) => i + 1);
const OVERFLOW = 'alert-queue-overflow';
const recorder = (): { seen: Alert[]; codes: () => string[]; alert: (a: Alert) => void } => {
  const seen: Alert[] = [];
  return { seen, codes: () => seen.map((a) => a.code), alert: (a) => void seen.push(a) };
};

describe('app/late.ts: the alerts', () => {
  it('22: 201 early ones: the first 200 in order, then alert-queue-overflow (P: the newest kept); after that straight through', () => {
    assert.equal(LATE_MAX, 200);
    const late = lateAlerts(null);
    upTo(201).forEach((n) => {
      late.alert(alert(n));
    });
    const to = recorder();
    late.bind(to);
    assert.deepEqual(to.seen.slice(0, 200), upTo(200).map(alert), 'whole, not only their codes');
    assert.deepEqual(to.seen.slice(200).map((a) => [a.code, a.severity]), [[OVERFLOW, 'warn']]);
    late.alert(alert(202));
    assert.equal(to.codes().at(-1), 'early-202');
    assert.equal(to.seen.length, 202);
  });

  it('22: 200 early ones, or none: no overflow; 1,000: one', () => {
    for (const [n, want] of [[0, 0], [200, 0], [1_000, 1]] as const) {
      const late = lateAlerts(null);
      upTo(n).forEach((i) => {
        late.alert(alert(i));
      });
      const to = recorder();
      late.bind(to);
      assert.equal(to.codes().filter((c) => c === OVERFLOW).length, want, `${n}`);
      assert.equal(to.seen.length, Math.min(n, 200) + want);
    }
  });

  it('22: one that comes during bind goes after the kept ones', () => {
    const late = lateAlerts(null);
    upTo(3).forEach((n) => {
      late.alert(alert(n));
    });
    const seen: string[] = [];
    late.bind({
      alert: (a) => {
        seen.push(a.code);
        if (a.code === 'early-1' || a.code === 'early-3') {
          late.alert({ code: `during-${a.code}`, severity: 'warn' });
        }
      },
    });
    assert.deepEqual(seen, ['early-1', 'early-2', 'early-3', 'during-early-1', 'during-early-3']);
  });

  it('22: a target that throws loses that one only, during bind and after it', () => {
    const late = lateAlerts(null);
    upTo(4).forEach((n) => {
      late.alert(alert(n));
    });
    const seen: string[] = [];
    assert.doesNotThrow(() => {
      late.bind({
        alert: (a) => {
          if (a.code === 'early-2' || a.code === 'early-5') {
            throw new Error('full');
          }
          seen.push(a.code);
        },
      });
      late.alert(alert(5));
      late.alert(alert(6));
    });
    assert.deepEqual(seen, ['early-1', 'early-3', 'early-4', 'early-6']);
  });

  it('22: `also` gets every alert at once, before and after bind, the 201st too; a throw of it loses nothing (R687)', () => {
    const console = recorder();
    const late = lateAlerts(console);
    upTo(201).forEach((n) => {
      late.alert(alert(n));
      assert.equal(console.codes().at(-1), `early-${n}`);
    });
    const to = recorder();
    late.bind(to);
    late.alert(alert(202));
    assert.deepEqual(console.codes().filter((c) => c !== OVERFLOW), upTo(202).map((n) => `early-${n}`), 'each once: bind says none again');
    const broken = lateAlerts({
      alert: () => {
        throw new Error('no console');
      },
    });
    assert.doesNotThrow(() => {
      broken.alert(alert(1));
    });
    const kept = recorder();
    broken.bind(kept);
    broken.alert(alert(2));
    assert.deepEqual(kept.codes(), ['early-1', 'early-2']);
  });

  it('22: a second bind: TypeError, and the first target stays', () => {
    const late = lateAlerts(null);
    const first = recorder();
    const second = recorder();
    late.bind(first);
    assert.throws(() => {
      late.bind(second);
    }, TypeError);
    late.alert(alert(1));
    assert.deepEqual([first.codes(), second.codes()], [['early-1'], []]);
  });
});

describe('app/late.ts: the changes of the breakers', () => {
  it('22: 200 in order, no more; one that comes during bind is last; a throw loses one; then straight through', () => {
    const late = lateHealthLog();
    upTo(230).forEach((n) => {
      late.change(change(n));
    });
    const seen: Change[] = [];
    late.bind({
      change: (c) => {
        if (c.why === 'n-1') {
          late.change(change(1_000));
        }
        if (c.why === 'n-7') {
          throw new Error('the log is gone');
        }
        seen.push(c);
      },
    });
    assert.deepEqual(seen, [...upTo(200).filter((n) => n !== 7), 1_000].map(change));
    late.change(change(1_001));
    assert.equal(seen.at(-1)?.why, 'n-1001');
    assert.throws(() => {
      late.bind({ change: () => undefined });
    }, TypeError);
  });
});
