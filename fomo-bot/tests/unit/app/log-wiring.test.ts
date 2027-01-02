// The health and boot lines, the log's opening and the files of a wrong clock (docs/PHASE3_DESIGN.md s.24.26, 4.1; step 3k-7b,
// tests 20 and 21; written before src/app/log-wiring.ts). The real log on a temp folder. Every id and hash is made up here.
// Readings:
// - R683: `kill` in the boot line is the report's true or false; a number that is not known (null) is left out of the nums.
// - R684: the order of the boot line's codes is free after `boot:paper`; over 16 the builder cuts as every line does.
// - R685: a day file is counted by its name alone, as `rotate` sees it; a time that is no time counts nothing and never throws.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bootLine, healthLine } from '../../../src/app/decisions.ts';
import { createEntryLatch, type Alert, type EntryLatch } from '../../../src/app/faults.ts';
import type { HealthLog } from '../../../src/app/health.ts';
import { openLog, type LogWiring } from '../../../src/app/log-wiring.ts';
import type { BootReport } from '../../../src/app/storage-boot.ts';
import { futureDayFiles, nodeLogFs, type LogFs } from '../../../src/ops/decision-log.ts';
import { BREAKER_NAMES } from '../../../src/risk/blocks.ts';
import { removeDir, tempDir } from '../storage/helpers.ts';
import { guarded } from './guarded.ts';

type Change = Parameters<HealthLog['change']>[0];
const AT = Date.UTC(2026, 10, 30, 12, 0, 0);
const DAY = 86_400_000;
const POSITION = (n: number): string => `ps_${n.toString(16).padStart(32, '0')}`;
const HASH = 'ab'.repeat(32);
const REPORT: BootReport = Object.freeze({ schemaVersion: 7, auditNewestId: 41, auditNewestHash: HASH, killOn: false, halts: [], abandoned: [], openingsWithOrders: [], warnings: [] });
const change = (more: Partial<Change> = {}): Change => ({ breaker: 'RESOURCES', venue: null, to: 'open', why: 'lag', ...more });
const fileOf = (at: number): string => `decisions-${new Date(at).toISOString().slice(0, 10)}.jsonl`;

interface World {
  readonly dir: string;
  readonly alerts: Alert[];
  readonly faults: { readonly site: string; readonly code: string }[];
  readonly latch: EntryLatch;
  readonly time: { now: number; broken: boolean };
  open(fs?: LogFs): LogWiring;
  /** Every line there, oldest file first. */
  lines(): Record<string, unknown>[];
}
function withLog(fn: (w: World) => void): void {
  const base = tempDir('fomo-wiring-');
  const dir = path.join(base, 'logs');
  const alerts: Alert[] = [];
  const faults: World['faults'][number][] = [];
  const latch = createEntryLatch();
  const time = { now: AT, broken: false };
  const opened: LogWiring[] = [];
  const clock = guarded({
    now: () => {
      if (time.broken) {
        throw new Error('no wall clock');
      }
      return time.now;
    },
  });
  try {
    fn({
      dir, alerts, faults, latch, time,
      open: (fs) => {
        const parts = { dir, clock, latch, alerts: { alert: (a: Alert) => void alerts.push(a) }, faults: { report: (site: string, f: { readonly code: string }) => void faults.push({ site, code: f.code }) } };
        const log = openLog(fs === undefined ? parts : { ...parts, fs });
        opened.push(log);
        return log;
      },
      lines: () =>
        readdirSync(dir)
          .filter((n) => n.endsWith('.jsonl'))
          .sort()
          .flatMap((n) => readFileSync(path.join(dir, n), 'utf8').split('\n').filter((l) => l !== ''))
          .map((l) => JSON.parse(l) as Record<string, unknown>),
    });
  } finally {
    opened.forEach((l) => {
      l.close();
    });
    removeDir(base);
  }
}
const put = (dir: string, ...names: string[]): void => {
  mkdirSync(dir, { recursive: true });
  names.forEach((n) => {
    writeFileSync(path.join(dir, n), '');
  });
};

describe('app/decisions.ts: the health line', () => {
  it('20: exactly these codes, for every breaker, with a venue and without', () => {
    assert.deepEqual(healthLine(change(), AT), { at: AT, kind: 'health', mode: 'paper', ref: {}, codes: ['breaker:resources', 'to:open', 'why:lag'], nums: {} });
    for (const breaker of BREAKER_NAMES) {
      for (const [to, venue] of [['open', null], ['quiet', 'pumpswap'], ['closed', 'pump-curve']] as const) {
        const want = [`breaker:${breaker.toLowerCase().replaceAll('_', '-')}`, `to:${to}`, 'why:normal', ...(venue === null ? [] : [`venue:${venue}`])];
        assert.deepEqual(healthLine(change({ breaker, to, venue, why: 'normal' }), AT).codes, want);
      }
    }
  });

  it('20: a why that is no code: bad-code, and never its text', () => {
    for (const why of ['Not A Code', 'x y', '', 'z'.repeat(80), undefined as unknown as string]) {
      const line = healthLine(change({ why }), AT);
      if (why !== '' && why !== undefined) {
        assert.deepEqual(line.codes, ['breaker:resources', 'to:open', 'bad-code'], why);
      }
      assert.ok(line.codes.every((c) => /^[a-z0-9:._-]{1,64}$/.test(c)));
    }
  });
});

describe('app/decisions.ts: the boot line', () => {
  it('20: counts, never an id, a hash or an address (P: `abandoned` as ids)', () => {
    const line = bootLine(
      { ...REPORT, killOn: true, halts: ['disk-db', 'peak-halt:paper'], abandoned: [POSITION(1), POSITION(2)], openingsWithOrders: [POSITION(3)], warnings: ['no-audit-anchor', 'opening-with-order'] },
      { restarts: 2, futureDays: 1 },
      AT,
    );
    assert.equal(line.codes[0], 'boot:paper');
    assert.deepEqual([...line.codes].sort(), ['boot:paper', 'halt:disk-db', 'halt:peak-halt:paper', 'no-audit-anchor', 'opening-with-order']);
    assert.deepEqual({ ...line, codes: [] }, {
      at: AT, kind: 'boot', mode: 'paper', ref: {}, codes: [],
      nums: { schemaVersion: 7, kill: true, abandoned: 2, openingsWithOrders: 1, restarts: 2, futureDays: 1 },
    });
    assert.ok(!/ps_|[0-9a-f]{32}/.test(JSON.stringify(line)));
  });

  it('20: what nobody could count is said in a code, and has no number', () => {
    const line = bootLine(REPORT, { restarts: null, futureDays: null }, AT);
    assert.deepEqual([...line.codes].sort(), ['boot:paper', 'log-days-unknown', 'restarts-unknown']);
    assert.deepEqual(line.nums, { schemaVersion: 7, kill: false, abandoned: 0, openingsWithOrders: 0 });
    assert.deepEqual(bootLine(REPORT, { restarts: 0, futureDays: 0 }, AT).codes, ['boot:paper'], 'nought is a number');
  });
});

describe('ops/decision-log.ts: futureDayFiles', () => {
  it('21: today and tomorrow 0, two days ahead 1 (P: one day); by the UTC day of `at`', () => {
    withLog(({ dir }) => {
      put(dir, fileOf(AT - DAY), fileOf(AT), fileOf(AT + DAY));
      assert.equal(futureDayFiles(dir, AT), 0);
      put(dir, fileOf(AT + 2 * DAY));
      assert.equal(futureDayFiles(dir, AT), 1);
      const midnight = Date.UTC(2026, 11, 1);
      assert.equal(futureDayFiles(dir, midnight - 1), 1);
      assert.equal(futureDayFiles(dir, midnight), 0, 'a day later it is tomorrow');
      put(dir, 'decisions-2099-01-01.jsonl');
      assert.equal(futureDayFiles(dir, AT), 2);
    });
  });

  it('21: other names are not counted, and no file is touched', () => {
    withLog(({ dir }) => {
      const names = ['decisions-2099-01-01.jsonl.bak', 'decisions-2099-01-01.json', 'xdecisions-2099-01-01.jsonl', 'decisions-2099-02-30.jsonl', 'decisions-2099-13-01.jsonl', 'decisions-99-01-01.jsonl', 'Decisions-2098-01-01.jsonl', 'notes.txt'];
      put(dir, ...names);
      assert.equal(futureDayFiles(dir, AT), 0);
      assert.deepEqual(readdirSync(dir).sort(), [...names].sort());
    });
  });

  it('21: no folder 0; unreadable null; never a throw', () => {
    withLog(({ dir }) => {
      assert.equal(futureDayFiles(dir, AT), 0);
      put(dir, 'a-file');
      assert.equal(futureDayFiles(path.join(dir, 'a-file'), AT), null, 'a file is no folder that can be read');
      const list = (): never => {
        throw Object.assign(new Error('not allowed'), { code: 'EACCES' });
      };
      assert.equal(futureDayFiles(dir, AT, { ...nodeLogFs, list }), null);
      for (const at of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
        assert.doesNotThrow(() => futureDayFiles(dir, at));
      }
    });
  });
});

describe('app/log-wiring.ts', () => {
  it('20: each change is one line at the time of the clock; the decisions go through the same log', () => {
    withLog((w) => {
      const log = w.open();
      log.health.change(change());
      w.time.now += 5_000;
      log.health.change(change({ breaker: 'VENUE_CHANGED', venue: 'pumpswap', to: 'closed', why: 'normal' }));
      log.decisions.write([{ at: AT, kind: 'reconcile', mode: 'paper', ref: {}, codes: ['reconcile:ok'], nums: {} }]);
      log.boot(REPORT, 1);
      assert.deepEqual(w.lines().map((l) => [l['seq'], l['at'], l['kind'], l['codes']]), [
        [1, AT, 'health', ['breaker:resources', 'to:open', 'why:lag']],
        [2, AT + 5_000, 'health', ['breaker:venue-changed', 'to:closed', 'why:normal', 'venue:pumpswap']],
        [3, AT, 'reconcile', ['reconcile:ok']],
        [4, AT + 5_000, 'boot', ['boot:paper']],
      ]);
      assert.deepEqual(w.lines()[3]?.['nums'], { abandoned: 0, futureDays: 0, kill: false, openingsWithOrders: 0, restarts: 1, schemaVersion: 7 });
      assert.deepEqual([log.decisions.stubs(), w.alerts, w.faults, w.latch.blocked()], [{}, [], [], []]);
    });
  });

  it('the counts of the feed are three lines at the time of the clock (C188); a clock that throws loses them and nothing else', () => {
    withLog((w) => {
      const log = w.open();
      const late = { to10: 1, to50: 0, to150: 0, over: 0, most: 3 };
      const r = {
        runMs: 5_000, health: { events: { 'chain-ws-down': 0, 'chain-ws-stall': 0, 'chain-ws-recycle': 0, 'chain-ws-share-recycle': 0 } }, feed: { live: 4, down: 1, unknown: 0, feed: late, trades: late },
        reads: { answered: 7, failed: {} }, tip: { answered: 8, failed: {}, events: {} },
      } as unknown as Parameters<typeof log.feed>[0];
      log.feed(r);
      assert.deepEqual(w.lines().map((l) => [l['at'], l['kind'], l['codes']]), [[AT, 'feed', ['feed:stream']], [AT, 'feed', ['feed:reads', 'node:first']], [AT, 'feed', ['feed:reads', 'node:second']]]);
      assert.deepEqual([w.lines()[1]?.['nums'], w.lines()[2]?.['nums']], [{ answered: 7 }, { answered: 8 }]);
      assert.deepEqual([log.decisions.stubs(), w.faults], [{}, []]);
      w.time.broken = true;
      assert.doesNotThrow(() => {
        log.feed(r);
      });
      assert.deepEqual([w.lines().length, w.faults.length], [3, 1]);
    });
  });

  it('20: the longest boot is written whole, never as a stub', () => {
    withLog((w) => {
      const log = w.open();
      const halts = Array.from({ length: 30 }, (_v, i) => `halt-${i}:paper`);
      log.boot({ ...REPORT, halts, abandoned: [1, 2, 3, 4].map(POSITION), warnings: ['no-audit-anchor', 'clock-behind-audit', 'opening-with-order', 'anchor-write-failed'] }, null);
      assert.deepEqual(log.decisions.stubs(), {});
      const codes = w.lines()[0]?.['codes'] as string[];
      assert.ok(codes.length <= 16 && codes[0] === 'boot:paper', codes.join());
    });
  });

  it('21: a file of the future: one alert, the days in the line; none: no alert; unreadable: a code, no alert', () => {
    const boot = (names: readonly string[], fs?: LogFs): { alerts: Alert[]; line: Record<string, unknown> | undefined } => {
      let out: { alerts: Alert[]; line: Record<string, unknown> | undefined } | null = null;
      withLog((w) => {
        put(w.dir, ...names);
        const log = w.open(fs);
        log.boot(REPORT, 0);
        log.health.change(change());
        log.health.change(change({ to: 'quiet' }));
        out = { alerts: [...w.alerts], line: w.lines().find((l) => l['kind'] === 'boot') };
      });
      assert.ok(out !== null);
      return out;
    };
    const two = boot([fileOf(AT + 2 * DAY), fileOf(AT + 400 * DAY)]);
    assert.deepEqual(two.alerts.map((a) => [a.code, a.severity]), [['log-rotation-stopped', 'warn']]);
    assert.equal((two.line?.['nums'] as Record<string, unknown>)['futureDays'], 2);
    const none = boot([fileOf(AT - DAY), fileOf(AT + DAY)]);
    assert.deepEqual(none.alerts, []);
    assert.equal((none.line?.['nums'] as Record<string, unknown>)['futureDays'], 0);
    let first = true;
    const unreadable = boot([fileOf(AT + 2 * DAY)], {
      ...nodeLogFs,
      list: (d) => {
        if (first) {
          first = false;
          throw new Error('not now');
        }
        return nodeLogFs.list(d);
      },
    });
    assert.deepEqual(unreadable.alerts, []);
    assert.deepEqual([...(unreadable.line?.['codes'] as string[])].sort(), ['boot:paper', 'log-days-unknown']);
  });

  it('a clock that throws: a fault of the site run-loop, the line is lost, nothing is thrown, and the next one is written', () => {
    withLog((w) => {
      const log = w.open();
      w.time.broken = true;
      assert.doesNotThrow(() => {
        log.health.change(change());
        log.boot(REPORT, 0);
      });
      assert.deepEqual(w.faults.map((f) => f.site), ['run-loop', 'run-loop']);
      w.time.broken = false;
      log.health.change(change({ to: 'quiet' }));
      assert.deepEqual(w.lines().map((l) => l['codes']), [['breaker:resources', 'to:quiet', 'why:lag']]);
    });
  });

  it('a folder that cannot be written: entries latch and one alert, nothing is thrown', () => {
    withLog((w) => {
      writeFileSync(w.dir, 'a file where the folder should be');
      const log = w.open();
      assert.doesNotThrow(() => {
        log.boot(REPORT, 0);
        log.health.change(change());
        log.close();
        log.close();
      });
      assert.ok(w.latch.blocked().includes('decision-log'));
      assert.deepEqual(w.alerts.map((a) => a.code), ['decision-log-failed']);
    });
  });

  it('a missing part: TypeError', () => {
    const parts = { dir: 'x', clock: guarded({ now: () => AT }), latch: createEntryLatch(), alerts: { alert: () => undefined }, faults: { report: () => undefined } };
    assert.doesNotThrow(() => openLog(parts));
    for (const name of Object.keys(parts)) {
      assert.throws(() => openLog({ ...parts, [name]: undefined } as never), TypeError, name);
    }
    assert.throws(() => openLog({ ...parts, dir: '' }), TypeError);
  });
});
