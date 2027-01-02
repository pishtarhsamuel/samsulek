// `.\fomo report` (PHASE3_DESIGN s.24.34, step 3k-12): the bot's own log summed up in a few lines the owner can paste. The sums
// (tests/tools/report.ts) over written lines, and the program itself over a throw-away folder: it reads, and changes nothing.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootLine, feedLines, healthLine, reconcileLine, type FeedReport } from '../../../src/app/decisions.ts';
import type { DecisionInput } from '../../../src/ops/decision-log.ts';
import { reportOf } from '../../tools/report.ts';

const T0 = Date.UTC(2026, 11, 28, 19, 2, 0);
const MIN = 60_000;
const line = (d: DecisionInput): string => JSON.stringify({ v: 1, seq: 1, ...d });
const boot = (at: number): string =>
  line(bootLine({ schemaVersion: 5, killOn: false, abandoned: [], openingsWithOrders: [], warnings: [], halts: [] } as unknown as Parameters<typeof bootLine>[0], { restarts: 0, futureDays: 0 }, at));
type To = 'open' | 'quiet' | 'closed';
const turn = (at: number, to: To, why: string, breaker: 'DATA_STALE' | 'RPC_ERRORS' | 'RESOURCES' = 'DATA_STALE'): string => line(healthLine({ breaker, venue: null, to, why }, at));
const beat = (at: number, problems = 0): string => line(reconcileLine(['reconcile:ok'], { restarted: 0, problems }, at));
/** The table's row of a block, its columns apart. */
const row = (out: readonly string[], name: string): readonly string[] | undefined =>
  out.find((l) => l.startsWith(`${name} `))?.split(/ {2,}/);

/** On for 6 minutes, off, on again at 30 for 6 minutes, off to the end at 60. */
const HOUR = [
  boot(T0),
  turn(T0, 'open', 'start'),
  turn(T0 + MIN, 'quiet', 'start'),
  turn(T0 + 6 * MIN, 'closed', 'start'),
  beat(T0 + 10 * MIN),
  turn(T0 + 30 * MIN, 'open', 'stream-down'),
  turn(T0 + 31 * MIN, 'quiet', 'stream-down'),
  turn(T0 + 36 * MIN, 'closed', 'stream-down'),
  beat(T0 + 58 * MIN),
];

describe('the sums', () => {
  it('a block: when it was first off, how much of the time since, how often on again and why; quiet minutes count as on, buys wait in them', () => {
    const out = reportOf(HOUR, T0 + 60 * MIN);
    assert.deepEqual(row(out, 'data-stale'), ['data-stale', 'off', '6.0', '88.9%', '1', '12.0']);
    assert.ok(out.some((l) => /^ {2}19:32:00 +data-stale +6\.0 min +stream-down$/.test(l)), out.join('\n'));
    assert.ok(out.some((l) => l.includes('from 2026-12-28 19:02') && l.includes('60 min') && l.includes('running')));
    assert.ok(out.some((l) => l.includes('2 looks') && l.includes('0 problems')));
  });

  it('never off, and one that came on later and stays on', () => {
    const out = reportOf([boot(T0), turn(T0, 'open', 'start'), turn(T0 + 20 * MIN, 'open', 'errors', 'RPC_ERRORS'), beat(T0 + 39 * MIN)], T0 + 40 * MIN);
    assert.deepEqual(row(out, 'data-stale'), ['data-stale', 'ON', 'never', '-', '0', '40.0']);
    assert.deepEqual(row(out, 'rpc-errors'), ['rpc-errors', 'ON', '0.0', '50.0%', '1', '20.0'], 'off from the start: no line told it before');
    assert.ok(out.some((l) => l.includes('rpc-errors') && l.includes('still on') && l.includes('errors')));
  });

  it('open again out of its quiet minutes is the same time on, and each reason is named once', () => {
    const out = reportOf([...HOUR.slice(0, 7), turn(T0 + 33 * MIN, 'open', 'slot-unknown'), turn(T0 + 34 * MIN, 'quiet', 'slot-unknown'), turn(T0 + 34.5 * MIN, 'open', 'stream-down'), turn(T0 + 35 * MIN, 'quiet', 'stream-down'), turn(T0 + 40 * MIN, 'closed', 'slot-unknown'), beat(T0 + 59 * MIN)], T0 + 60 * MIN);
    assert.equal(row(out, 'data-stale')?.[4], '1');
    assert.ok(out.some((l) => /data-stale +10\.0 min +stream-down, slot-unknown$/.test(l)), out.join('\n'));
  });

  it('only the last run is summed; the others are counted', () => {
    const later = HOUR.map((l) => l.replace(/"at":(\d+)/, (_m, at: string) => `"at":${String(Number(at) + 24 * 60 * MIN)}`));
    const out = reportOf([...HOUR, ...later], T0 + 25 * 60 * MIN);
    assert.ok(out.some((l) => l.includes('from 2026-12-29 19:02')) && out.some((l) => l.includes('Runs in these files: 2')), out.join('\n'));
    assert.equal(row(out, 'data-stale')?.[4], '1');
  });

  it('how it ended: stopped by its own word; else running while the last line is under 6 minutes old, else cut off at that line', () => {
    const stopped = reportOf([...HOUR, turn(T0 + 59 * MIN, 'open', 'stopped', 'RESOURCES')], T0 + 300 * MIN);
    assert.ok(stopped.some((l) => l.includes('59 min') && l.includes('stopped by itself or by Ctrl+C')), stopped.join('\n'));
    assert.equal(row(stopped, 'resources'), undefined, 'the stop is no block');
    assert.ok(reportOf(HOUR, T0 + 58 * MIN + 359_000).some((l) => l.includes('running')));
    const cut = reportOf(HOUR, T0 + 58 * MIN + 361_000);
    assert.ok(cut.some((l) => l.includes('58 min') && l.includes('no line since')), cut.join('\n'));
  });

  it('half a line, an unknown one and one with odd words are counted and never shown', () => {
    const odd = JSON.stringify({ v: 1, seq: 9, at: T0 + 2 * MIN, kind: 'health', mode: 'paper', ref: {}, codes: ['breaker:data-stale', 'to:open', 'why:Ab Cd<x>'], nums: {} });
    const out = reportOf([...HOUR.slice(0, 5), '{"at":17', 'null', '[]', odd, '', beat(T0 + 11 * MIN)], T0 + 12 * MIN);
    assert.ok(out.some((l) => l.includes('Lines not read: 4')), out.join('\n'));
    assert.ok(!out.join('\n').includes('Ab Cd'));
  });

  it('a run over midnight names the day of each opening', () => {
    const late = T0 + 5 * 60 * MIN;
    const out = reportOf([...HOUR, turn(late, 'open', 'slot-unknown'), turn(late + 6 * MIN, 'closed', 'slot-unknown'), beat(late + 7 * MIN)], late + 8 * MIN);
    assert.ok(out.some((l) => l.startsWith('  12-28 19:32:00  data-stale')) && out.some((l) => l.startsWith('  12-29 00:02:00  data-stale')), out.join('\n'));
  });

  it('a block told a moment after the first line was on from the start; one told later came on', () => {
    const at = (ms: number): readonly string[] | undefined => row(reportOf([boot(T0), turn(T0 + ms, 'open', 'start'), turn(T0 + 6 * MIN, 'closed', 'start')], T0 + 10 * MIN), 'data-stale');
    assert.deepEqual([at(1_999)?.[2], at(1_999)?.[4]], ['6.0', '0']);
    assert.deepEqual([at(2_000)?.[2], at(2_000)?.[4]], ['0.0', '1']);
  });

  it('no run at all is said', () => {
    assert.deepEqual(reportOf([], T0), ['There is no run in the log yet. Start the bot with .\\fomo start first.']);
  });

  it('many openings: the last 20 of them, and how many more; every line plain ASCII, short enough for a window of 80', () => {
    const many = [boot(T0), turn(T0, 'open', 'start'), turn(T0 + MIN, 'closed', 'start')];
    for (let i = 0; i < 25; i += 1) {
      many.push(turn(T0 + (2 + 2 * i) * MIN, 'open', 'stream-down'), turn(T0 + (3 + 2 * i) * MIN, 'closed', 'stream-down'));
    }
    const out = reportOf(many, T0 + 54 * MIN);
    assert.equal(out.filter((l) => /^ {2}\d\d:/.test(l)).length, 20);
    assert.ok(out.some((l) => l.includes('5 earlier')));
    assert.deepEqual([out.some((l) => l.startsWith('  19:12:00')), out.some((l) => l.startsWith('  19:52:00'))], [false, true], 'the last ones');
    assert.equal(row(out, 'data-stale')?.[4], '25');
    for (const l of [...out, ...reportOf(HOUR, T0 + 60 * MIN)]) {
      assert.match(l, /^[\x20-\x7e]{0,79}$/);
    }
  });
});

describe('the live feed and the reads (C188)', () => {
  const fed = (at: number, n: number): readonly string[] =>
    feedLines(
      {
        runMs: at - T0,
        health: { events: { 'chain-ws-down': 5 * n, 'chain-ws-stall': n, 'chain-ws-recycle': n, 'chain-ws-share-recycle': n } },
        feed: { live: 990 * n, down: 10 * n, unknown: 0, feed: { to10: 900 * n, to50: 80 * n, to150: 10 * n, over: 0, most: 118 }, trades: { to10: 0, to50: 0, to150: 0, over: 0, most: null } },
        reads: { answered: 980 * n, failed: { 'rate-limited': 5 * n, denied: 15 * n } },
        tip: { answered: 1_000 * n, failed: {}, events: {} },
      } as unknown as FeedReport,
      at,
    ).map(line);
  const at = (out: readonly string[], begin: string): string => out.find((l) => l.startsWith(begin)) ?? out.join('\n');

  it('the last counts of the run, as shares and most slots behind, each provider\'s failures with the most frequent first (P: the lines summed; the first ones; the two nodes swapped)', () => {
    const out = reportOf([...HOUR.slice(0, 5), ...fed(T0 + 10 * MIN, 1), ...fed(T0 + 20 * MIN, 2)], T0 + 21 * MIN);
    assert.equal(at(out, 'Live feed'), 'Live feed: down 1.0% of 20.0 min. Cut by the other side 4, silent 2,');
    assert.ok(out.includes('  renewed by the bot 4.'), out.join('\n'));
    assert.deepEqual(at(out, '  the feed').trim().split(/ {2,}/), ['the feed', '90.9%', '8.1%', '1.0%', '0.0%', '118']);
    assert.deepEqual(at(out, '  the trades').trim().split(/ {2,}/), ['the trades', 'none']);
    assert.deepEqual(at(out, '  solana.com').trim().split(/ {2,}/), ['solana.com', '40 of 2000: denied 30, rateLimited 10']);
    assert.deepEqual(at(out, '  PublicNode').trim().split(/ {2,}/), ['PublicNode', '0 of 2000']);
    for (const l of out) {
      assert.match(l, /^[\x20-\x7e]{0,79}$/);
    }
  });

  it('none yet, none of this run, and only looks of a start: said in words', () => {
    const none = 'Live feed: nothing counted yet (every 10 minutes, and at the stop).';
    for (const lines of [HOUR, [boot(T0), ...fed(T0 + 10 * MIN, 1), ...HOUR.slice(0, 2)], [boot(T0), ...fed(T0, 0)]]) {
      assert.ok(reportOf(lines, T0 + 60 * MIN).includes(none));
    }
  });

  it('odd numbers and names are never shown, and one line too long is cut at the window\'s edge', () => {
    const odd = (codes: readonly string[], nums: Readonly<Record<string, unknown>>): string => JSON.stringify({ v: 1, seq: 1, at: T0 + MIN, kind: 'feed', mode: 'paper', ref: {}, codes, nums });
    const out = reportOf([boot(T0), odd(['feed:stream'], { live: 10, down: 'Ab Cd', runS: -5, cut: 1.5 }), odd(['feed:reads', 'node:first'], { answered: 5, 'Ab Cd<x>': 7, aVeryLongNameForAFailure: 3, aaaaaaaaaaaaaaaaaaa: 1, bbbbbbbbbbbbbbbbbbb: 2, ccccccccccccccccccc: 3, ddddddddddddddddddd: 4 })], T0 + 2 * MIN);
    assert.equal(at(out, 'Live feed'), 'Live feed: down 0.0% of 0.0 min. Cut by the other side 0, silent 0,');
    assert.ok(at(out, '  solana.com').includes('10 of 15: ddddddddddddddddddd 4') && at(out, '  solana.com').length === 79, at(out, '  solana.com'));
    assert.ok(at(out, '  PublicNode').endsWith('not counted'));
    assert.ok(!/Ab Cd|aVery/.test(out.join()));
  });
});

describe('the program', () => {
  const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const FLAGS = ['--frozen-intrinsics', '--disallow-code-generation-from-strings', '--disable-sigusr1'];
  const run = (...args: readonly string[]): { readonly code: number | null; readonly out: string } => {
    const r = spawnSync(process.execPath, [...FLAGS, path.join(ROOT, 'tests/tools/pc-report.ts'), ...args], { encoding: 'latin1', timeout: 30_000 });
    const said = r.stderr.split('\n').filter((l) => !l.includes('ExperimentalWarning') && !l.startsWith('(Use `node')); // node's own two lines about its flag
    return { code: r.status, out: r.stdout + said.join('\n') };
  };

  it('reads back to the day the last run began, in order, and changes nothing', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fomo-report-'));
    try {
      const logs = path.join(dir, 'logs');
      mkdirSync(logs);
      const [night, end] = [Date.UTC(2026, 10, 27, 23, 50), Date.UTC(2026, 10, 30, 0, 20)];
      writeFileSync(path.join(logs, 'decisions-2026-11-26.jsonl'), `${boot(night - 24 * 60 * MIN)}\n`);
      writeFileSync(path.join(logs, 'decisions-2026-11-27.jsonl'), `${[boot(night), turn(night, 'open', 'start')].join('\n')}\n`);
      writeFileSync(path.join(logs, 'decisions-2026-11-28.jsonl'), `${turn(night + 15 * MIN, 'closed', 'start')}\n`);
      writeFileSync(path.join(logs, 'decisions-2026-11-29.jsonl'), `${beat(night + 25 * 60 * MIN)}\n`);
      writeFileSync(path.join(logs, 'decisions-2026-11-30.jsonl'), `${beat(end)}\n`);
      writeFileSync(path.join(logs, 'other.txt'), 'not a day');
      const look = (): string => readdirSync(logs).map((f) => `${f} ${String(statSync(path.join(logs, f)).mtimeMs)} ${readFileSync(path.join(logs, f), 'latin1')}`).join('\n');
      const before = look();
      const { code, out } = run('--data', dir);
      assert.equal(code, 0, out);
      assert.match(out, /from 2026-11-27 23:50, 2910 min, no line since 00:20/);
      assert.match(out, /Runs in these files: 1\b/);
      assert.match(out, /^data-stale {2,}off {2,}15\.0/m);
      assert.equal(look(), before);
      assert.deepEqual(readdirSync(dir), ['logs']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('no folder, and a wrong call: said in words, never with a path or a stack', () => {
    const none = run('--data', path.join(tmpdir(), 'fomo-report-none'));
    assert.equal(none.code, 1);
    assert.match(none.out, /^There is no run in the log yet/);
    for (const args of [[], ['--data'], ['--data', 'relative'], ['x']]) {
      const r = run(...args);
      assert.equal(r.code, 2);
      assert.equal(r.out.trim(), 'Use: .\\fomo report');
    }
  });
});
