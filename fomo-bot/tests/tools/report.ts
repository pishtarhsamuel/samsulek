// The sums of `.\fomo report` (PHASE3_DESIGN s.24.34): the lines of the decision log in, a few plain lines out. Pure. It shows only
// times, counts and the bot's own fixed codes: never a ref, a coin or a text of anybody else, so the owner can paste it.

/** A block's change, as app/decisions.ts healthLine writes it. */
interface Turn {
  readonly at: number;
  readonly name: string;
  readonly to: 'open' | 'quiet' | 'closed';
  readonly why: string;
}
/** A time on: buys wait. Its quiet minutes are in it, and an opening out of them too. */
interface On {
  readonly from: number;
  to: number | null;
  readonly whys: string[];
}

const CODE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The bot reconciles every 5 minutes: a log silent for longer is no running bot's. */
const SILENT_MS = 360_000;
/** What is told this soon after the start was so from the start. */
const START_MS = 2_000;
const SHOWN = 20;
export const NO_RUN = 'There is no run in the log yet. Start the bot with .\\fomo start first.';

const minutes = (ms: number): string => (ms / 60_000).toFixed(1);
const iso = (at: number): string => new Date(at).toISOString();
const day = (at: number): string => `${iso(at).slice(0, 10)} ${iso(at).slice(11, 16)}`;

type Line = { readonly at: number; readonly kind: string; readonly codes: readonly string[]; readonly nums: Readonly<Record<string, unknown>> };

/** null: not a line of this log. */
function lineOf(text: string): Line | null {
  try {
    const v = JSON.parse(text) as Partial<Line> | null;
    const { at, kind, codes, nums } = v ?? {};
    const isFine = typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 && at < 4e12 && typeof kind === 'string' && Array.isArray(codes) && codes.every((c) => typeof c === 'string');
    return isFine ? { at, kind, codes, nums: typeof nums === 'object' && nums !== null ? nums : {} } : null;
  } catch {
    return null;
  }
}

/** A run's first line. */
export const isStart = (text: string): boolean => text.includes('"boot"') && lineOf(text)?.kind === 'boot';

/** null: a health line that is not a block's change in the bot's own words. */
function turnOf(l: Line): Turn | null {
  const said = (key: string): string => l.codes.find((c) => c.startsWith(`${key}:`))?.slice(key.length + 1) ?? '';
  const [name, to, why, venue] = [said('breaker'), said('to'), said('why'), said('venue')];
  if (!CODE.test(name) || !CODE.test(why) || (venue !== '' && !CODE.test(venue)) || (to !== 'open' && to !== 'quiet' && to !== 'closed')) {
    return null;
  }
  return { at: l.at, name: venue === '' ? name : `${name}/${venue}`, to, why };
}

/** The times on of one block, oldest first. */
function onsOf(turns: readonly Turn[], start: number): readonly On[] {
  const ons: On[] = [];
  for (const t of turns) {
    const last = ons.at(-1);
    if (last?.to === null) {
      last.to = t.to === 'closed' ? t.at : null;
      if (t.to === 'open' && !last.whys.includes(t.why)) {
        last.whys.push(t.why);
      }
    } else if (t.to !== 'closed') {
      ons.push({ from: t.at - start < START_MS ? start : t.at, to: null, whys: [t.why] });
    }
  }
  return ons;
}

const columns = (cells: readonly string[]): string =>
  [27, 5, 12, 12, 10].reduce((s, width, i) => s + (cells[i] ?? '').padEnd(width), '') + (cells[5] ?? '');

const KIND = /^[a-z][A-Za-z]{0,19}$/;
const shareOf = (n: number, all: number): string => `${((100 * n) / all).toFixed(1)}%`;

/** The live feed and the reads (app/decisions.ts feedLines): totals since the start, so the last lines of a run say it all. */
function feedOf(run: readonly Line[]): readonly string[] {
  const last = (...codes: readonly string[]): ((key: string) => number) | null => {
    const l = run.findLast((x) => x.kind === 'feed' && codes.every((c) => x.codes.includes(c)));
    const of = (key: string): number => {
      const n = l?.nums[key];
      return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0;
    };
    return l === undefined ? null : of;
  };
  const s = last('feed:stream');
  const looks = s === null ? 0 : s('live') + s('down');
  if (s === null || looks === 0) {
    return ['Live feed: nothing counted yet (every 10 minutes, and at the stop).'];
  }
  const late = (title: string, name: string): string => {
    const [near, mid, far, over] = [s(`${name}To10`), s(`${name}To50`), s(`${name}To150`), s(`${name}Over`)];
    const all = near + mid + far + over;
    const cells = all === 0 ? ['none'] : [...[near, mid, far, over].map((n) => shareOf(n, all)), String(s(`${name}Most`))];
    return `  ${title.padEnd(22)}${cells.map((c) => c.padEnd(9)).join('')}`.trimEnd();
  };
  const reads = (title: string, node: string): string => {
    const of = last('feed:reads', node);
    const l = run.findLast((x) => x.kind === 'feed' && x.codes.includes('feed:reads') && x.codes.includes(node));
    if (of === null || l === undefined) {
      return `  ${title.padEnd(22)}not counted`;
    }
    const failed = Object.keys(l.nums).filter((k) => k !== 'answered' && KIND.test(k) && of(k) > 0).sort((a, b) => of(b) - of(a));
    const sum = failed.reduce((n, k) => n + of(k), 0);
    return `  ${title.padEnd(22)}${String(sum)} of ${String(sum + of('answered'))}${sum === 0 ? '' : `: ${failed.map((k) => `${k} ${String(of(k))}`).join(', ')}`}`.slice(0, 79);
  };
  return [
    `Live feed: down ${shareOf(s('down'), looks)} of ${minutes(s('runS') * 1_000)} min. Cut by the other side ${String(s('cut'))}, silent ${String(s('silent'))},`.slice(0, 79),
    `  renewed by the bot ${String(s('renewed') + s('overShare'))}.`,
    `  ${'SLOTS BEHIND'.padEnd(22)}${['to 10', 'to 50', 'to 150', 'over', 'most'].map((c) => c.padEnd(9)).join('')}`.trimEnd(),
    late('the feed', 'feed'),
    late('the trades', 'trades'),
    'Reads that failed:',
    reads('solana.com', 'node:first'),
    reads('PublicNode', 'node:second'),
  ];
}

/** The report of the last run in `lines` (oldest first), `now` being the time of asking. */
export function reportOf(lines: readonly string[], now: number): readonly string[] {
  let unread = 0;
  const all: Line[] = [];
  for (const text of lines) {
    const l = text === '' ? null : lineOf(text);
    if (l !== null) {
      all.push(l);
    } else if (text !== '') {
      unread += 1;
    }
  }
  const first = all.findLastIndex((l) => l.kind === 'boot');
  const boot = all[first];
  if (boot === undefined) {
    return [NO_RUN];
  }
  const run = all.slice(first);
  const start = boot.at;
  const turns: Turn[] = [];
  let stoppedAt: number | null = null;
  for (const l of run.filter((x) => x.kind === 'health')) {
    const t = turnOf(l);
    if (t === null) {
      unread += 1;
    } else if (t.why === 'stopped') {
      stoppedAt = t.at;
    } else {
      turns.push(t);
    }
  }
  const lastAt = Math.max(...run.map((l) => l.at));
  const isSilent = now - lastAt > SILENT_MS;
  const end = Math.max(start, stoppedAt ?? (isSilent ? lastAt : now));
  const how = stoppedAt !== null ? 'stopped by itself or by Ctrl+C' : isSilent ? `no line since ${iso(lastAt).slice(11, 16)}: cut off?` : 'running';

  const out = [
    `fomo report of ${day(now)} UTC. No token, key or coin is in it.`,
    `Run from ${day(start)}, ${((end - start) / 60_000).toFixed(0)} min, ${how}.`,
    `Runs in these files: ${String(all.filter((l) => l.kind === 'boot').length)}. All times are UTC, all lengths in minutes.`,
    '',
    columns(['WHAT BLOCKS BUYS', 'NOW', 'FIRST OFF', 'OFF SINCE', 'ON AGAIN', 'TIME ON']),
  ];
  const again: { readonly name: string; readonly on: On }[] = [];
  for (const name of [...new Set(turns.map((t) => t.name))].sort()) {
    const ons = onsOf(turns.filter((t) => t.name === name), start);
    const length = (o: On): number => (o.to ?? end) - o.from;
    const total = ons.reduce((s, o) => s + length(o), 0);
    const fromStart = ons[0]?.from === start ? ons[0] : null;
    const later = fromStart === null ? ons : ons.slice(1);
    const offAt = fromStart === null ? start : fromStart.to;
    const share = offAt === null || end <= offAt ? '-' : `${((100 * (end - offAt - later.reduce((s, o) => s + length(o), 0))) / (end - offAt)).toFixed(1)}%`;
    out.push(columns([name, ons.at(-1)?.to === null ? 'ON' : 'off', offAt === null ? 'never' : minutes(offAt - start), share, String(later.length), minutes(total)]));
    again.push(...later.map((on) => ({ name, on })));
  }
  again.sort((a, b) => a.on.from - b.on.from);
  const when = (at: number): string => (day(start).slice(0, 10) === day(end).slice(0, 10) ? '' : `${iso(at).slice(5, 10)} `) + iso(at).slice(11, 19);
  out.push('', again.length === 0 ? 'None of them came on again.' : 'On again:');
  if (again.length > SHOWN) {
    out.push(`  (${String(again.length - SHOWN)} earlier ones are not shown)`);
  }
  for (const { name, on } of again.slice(-SHOWN)) {
    const long = on.to === null ? 'still on' : `${minutes(on.to - on.from)} min`;
    out.push(`  ${when(on.from)}  ${name.padEnd(20)}  ${long.padEnd(10)}  ${on.whys.join(', ')}`.slice(0, 79));
  }
  out.push('', ...feedOf(run));
  const looks = run.filter((l) => l.kind === 'reconcile' && !l.codes.includes('reconcile:boot'));
  const problems = looks.reduce((s, l) => s + (typeof l.nums['problems'] === 'number' ? l.nums['problems'] : 0), 0);
  out.push('', `Books against the chain: ${String(looks.length)} looks, ${String(problems)} problems. Lines not read: ${String(unread)}.`);
  return out;
}
