// Crowd flow per coin (PHASE3_DESIGN s.20.8, s.20.9; P85, P90, P107, P108, P110, P111, P114): the legs of the last 15
// minutes and 10 seconds, and per coin the 1, 5 and 15 minute windows with their sybil metrics, each judged complete or
// not. Pure. Runtime import: fomo/audit.ts. ingest/notes.ts writes (add, gap, expire); 3h reads snapshots every 5 s.
//
// - A window ends 10 s before now (settleMs), so a leg that waited for its pool is in place before it is judged, and is
//   [end - minutes, end) by receive time: a decision at t uses only legs received by t.
// - Every leg counts in the counts; the lamport metrics cover legs quoted in SOL only, and `solLegShareBps` says how many
//   that is (P90). Users are counted over legs with a tag. Shares that look like a sybil pump round up, acceleration
//   (which invites an entry) rounds down.
// - At most 2,000 coins: the one traded longest ago leaves with a hard `mint-evicted` gap of its own. At most 20,000 legs over
//   all of them: the coin that holds the most leaves the same way. Past 500 such gaps they become one that touches every
//   coin (P147: a flood must fill neither the memory nor the list of its own gaps). Past 200 gaps of one code the two oldest
//   become one that covers what lay between them too (P152): stricter, and the newest stay exact.
// - A window also says how many of its coin's legs it could not count (P149): those without a size, and those of several
//   hops or without fees. A top buyer may hide in them.
// D13: tags live here for 910 s at most and leave with their legs (expire, every tick); a minute record holds numbers,
// codes and its own mint.
import type { Address, Slot } from '../core/solana.ts';
import type { Tag } from '../core/tags.ts';
import type { Bps, Lamports, SignedLamports, TokenUnits } from '../core/units.ts';
import type { GapCode, GapEvent, SlotRing } from '../ingest/gaps.ts';
import { touches, windowCompleteness, type AuditSegment, type Completeness, type CompletenessWhy } from './audit.ts';

export const FLOW_RULES = Object.freeze({
  settleMs: 10_000,
  /** s.5.3's pace for a reader of the snapshots. None exists yet: they are taken on demand and in the minute sample (P133). */
  everyMs: 5_000,
  maxMints: 2_000,
  /** Over all coins, the left-out ones too (live about 2,200 in 15 minutes). */
  maxLegs: 20_000,
  /** `mint-evicted` gaps kept by coin. */
  maxEvictedGaps: 500,
  /** Closed gaps of one code that stand for themselves (P152). */
  maxGapsOfCode: 200,
  /** 15 minutes and the settle: a leg this old is the first one of the longest window; one older is gone. */
  tagTtlMs: 910_000,
  /** A tag with this many legs in 15 minutes may be a shared account: an alert only (P102). */
  sharedLegs: 100,
});

/** One single-hop, fee-paying, sized trade of a coin, at its note's receive time. */
export interface FlowLeg {
  readonly mint: Address;
  readonly monoMs: number;
  readonly slot: Slot;
  readonly late: boolean;
  readonly venue: 'pump-curve' | 'pumpswap';
  readonly side: 'buy' | 'sell';
  /** null: no user can be told (s.20.5 L4, L5). */
  readonly userTag: Tag | null;
  readonly tokens: TokenUnits;
  /** null unless quoted in SOL (a venue part, never the user's whole trade). */
  readonly lamports: Lamports | null;
  readonly quote: 'sol' | 'other';
}

/** A trade of a coin that no window may count, at its note's receive time. */
export interface LeftOut {
  readonly mint: Address;
  readonly monoMs: number;
  /** 'unsized': its size is not known; 'other': one of several hops, or without fees. */
  readonly why: 'unsized' | 'other';
}

/** What the reader writes to: every leg that may enter a window, every one that may not, and every gap once per change. */
export interface FlowSink {
  add(l: FlowLeg): void;
  leftOut(l: LeftOut): void;
  /** An open gap (`toMono` null) comes again, closed, with the same code and fromMono. */
  gap(g: GapEvent): void;
  /** Every tick: what is over 910 s old leaves, tags and all (P110). */
  expire(monoMs: number): void;
}

export interface FlowWindow {
  readonly minutes: 1 | 5 | 15;
  readonly fromMono: number;
  readonly toMono: number;
  readonly complete: boolean;
  /** The strict answer: no gap at all. */
  readonly gapFree: boolean;
  readonly why: CompletenessWhy;
  readonly coverageBps: Bps | null;
  /** The codes of the gaps that touch it, each once, in name order. */
  readonly gaps: readonly GapCode[];
  readonly legs: number;
  readonly buys: number;
  readonly sells: number;
  readonly lateTrades: number;
  readonly legsWithUser: number;
  readonly noUserLegs: number;
  readonly distinctBuyers: number;
  readonly distinctSellers: number;
  /** Of the legs left out, those of unknown size. */
  readonly unsizedLegs: number;
  /** Every leg left out of this window's numbers, the unsized ones too (P149, R350). */
  readonly leftOutLegs: number;
  readonly solLegs: number;
  readonly solLegShareBps: Bps;
  readonly buyLamports: Lamports;
  readonly sellLamports: Lamports;
  readonly netLamports: SignedLamports;
  readonly medianBuyLamports: Lamports | null;
  readonly topBuyerShareBps: Bps | null;
  readonly sameSlotBuyShareBps: Bps | null;
  readonly identicalSizeShareBps: Bps | null;
}

export interface FlowEvidence {
  readonly fomoSignalOpen: boolean;
  readonly baselineReady: boolean;
  readonly auditAgeMs: number | null;
  /** Of the newest audit that has one (C114 asks for 95%). */
  readonly auditCoverageBps: Bps | null;
}

export interface CrowdFlowSnapshot {
  readonly mint: Address;
  readonly atMono: number;
  readonly watermarkSlot: Slot | null;
  readonly firstSeenMono: number | null;
  readonly windows: readonly FlowWindow[];
  /** Distinct buyers of the last minute against the minute average of the five before, in bps; null: not judged. */
  readonly accelerationBps: number | null;
  readonly evidence: FlowEvidence;
}

/** What the book cannot know itself (P111): 3h hands it over at each snapshot. */
export interface SnapshotContext {
  readonly ring: SlotRing;
  readonly segments: readonly AuditSegment[];
  /** ingest/notes.ts oldestPendingMono (P108). */
  readonly pendingSince: number | null;
  /** The first-seen book's answer for this mint. */
  readonly firstSeenMono: number | null;
  readonly evidence: FlowEvidence;
}

/** One window of a stored minute: numbers and codes only. */
export type FlowMinuteWindow = Omit<FlowWindow, 'fromMono' | 'toMono'>;

/** What 3i stores per coin and minute (C112): its own mint, numbers and codes; no tag, no slot, no gap's mint. */
export interface FlowMinuteRecord {
  readonly mint: Address;
  readonly atMono: number;
  readonly accelerationBps: number | null;
  readonly windows: readonly FlowMinuteWindow[];
}

export interface FlowBook extends FlowSink {
  /** null: no leg of this coin in the last 910 s. */
  snapshot(mint: Address, nowMono: number, c: SnapshotContext): CrowdFlowSnapshot | null;
  mints(): readonly Address[];
  /** Tags with 100 legs or more in the last 15 minutes, over every coin (P102: an alert, no tag is changed). */
  sharedSuspects(nowMono: number): number;
  /** Distinct tags held. */
  tagCount(): number;
}

const MINUTE = 60_000;
const WINDOWS = Object.freeze([1, 5, 15] as const);

const floorBps = (part: number, whole: number): Bps => Math.floor((part * 10_000) / whole) as Bps;
const ceilBps = (part: number, whole: number): Bps => Math.ceil((part * 10_000) / whole) as Bps;
const ceilBpsOf = (part: bigint, whole: bigint): Bps => Number((part * 10_000n + whole - 1n) / whole) as Bps;

/** How many of these share their key with another one. */
function sharing<K>(keys: readonly K[]): number {
  const count = new Map<K, number>();
  for (const k of keys) {
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  let n = 0;
  for (const c of count.values()) {
    n += c > 1 ? c : 0;
  }
  return n;
}

const tagsOf = (legs: readonly FlowLeg[]): number => new Set(legs.flatMap((l) => (l.userTag === null ? [] : [l.userTag]))).size;

/** The numbers of one window (its legs in any order give the same). */
function metrics(legs: readonly FlowLeg[]): Omit<FlowWindow, 'minutes' | 'fromMono' | 'toMono' | 'gaps' | 'unsizedLegs' | 'leftOutLegs' | keyof Completeness> {
  const buys = legs.filter((l) => l.side === 'buy');
  const sells = legs.filter((l) => l.side === 'sell');
  const withUser = legs.filter((l) => l.userTag !== null).length;
  const inSol = (from: readonly FlowLeg[]): readonly { readonly tag: Tag | null; readonly lamports: bigint }[] =>
    from.flatMap((l) => (l.quote !== 'sol' || l.lamports === null ? [] : [{ tag: l.userTag, lamports: l.lamports }]));
  const solLegs = inSol(legs).length;
  const solBuys = inSol(buys);
  const buyLamports = solBuys.reduce((a, l) => a + l.lamports, 0n);
  const sellLamports = inSol(sells).reduce((a, l) => a + l.lamports, 0n);
  const byTag = new Map<Tag, bigint>();
  let tagged = 0n;
  for (const l of solBuys) {
    if (l.tag !== null) {
      byTag.set(l.tag, (byTag.get(l.tag) ?? 0n) + l.lamports);
      tagged += l.lamports;
    }
  }
  const top = [...byTag.values()].reduce((a, b) => (b > a ? b : a), 0n);
  const sizes = solBuys.map((l) => l.lamports).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    legs: legs.length,
    buys: buys.length,
    sells: sells.length,
    lateTrades: legs.filter((l) => l.late).length,
    legsWithUser: withUser,
    noUserLegs: legs.length - withUser,
    distinctBuyers: tagsOf(buys),
    distinctSellers: tagsOf(sells),
    solLegs,
    solLegShareBps: legs.length === 0 ? (0 as Bps) : floorBps(solLegs, legs.length),
    buyLamports: buyLamports as Lamports,
    sellLamports: sellLamports as Lamports,
    netLamports: (buyLamports - sellLamports) as SignedLamports,
    medianBuyLamports: (sizes[Math.floor((sizes.length - 1) / 2)] ?? null) as Lamports | null,
    topBuyerShareBps: tagged === 0n ? null : ceilBpsOf(top, tagged),
    sameSlotBuyShareBps: buys.length === 0 ? null : ceilBps(sharing(buys.map((l) => l.slot)), buys.length),
    identicalSizeShareBps: sizes.length === 0 ? null : ceilBps(sharing(sizes), sizes.length),
  };
}

interface Coin {
  /** By receive time. */
  legs: FlowLeg[];
  /** By receive time. */
  out: LeftOut[];
}

const held = (c: Coin): number => c.legs.length + c.out.length;
const NEVER = Number.NEGATIVE_INFINITY;
const lastOf = (c: Coin): number => Math.max(c.legs.at(-1)?.monoMs ?? NEVER, c.out.at(-1)?.monoMs ?? NEVER);

/** After every one that is not newer, found by halves: one that waited for its pool goes where its note was. */
function place<T extends { readonly monoMs: number }>(list: T[], item: T): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((list[mid]?.monoMs ?? 0) <= item.monoMs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  list.splice(lo, 0, item);
}

/** Two closed gaps of one code (and mint) that touch or overlap are one: nothing between them was good. */
const joins = (a: GapEvent, b: GapEvent): boolean =>
  a.code === b.code && a.mint === b.mint && a.toMono !== null && b.toMono !== null && b.fromMono <= a.toMono && b.toMono >= a.fromMono;
const lower = (a: Slot | null, b: Slot | null): Slot | null => (a === null || b === null ? null : a < b ? a : b);
const higher = (a: Slot | null, b: Slot | null): Slot | null => (a === null || b === null ? null : a > b ? a : b);
/** One gap that covers both and all between them; open when either is. */
const union = (a: GapEvent, b: GapEvent): GapEvent =>
  Object.freeze({
    ...a,
    fromMono: Math.min(a.fromMono, b.fromMono),
    toMono: a.toMono === null || b.toMono === null ? null : Math.max(a.toMono, b.toMono),
    count: a.count + b.count,
    fromSlot: lower(a.fromSlot, b.fromSlot),
    toSlot: higher(a.toSlot, b.toSlot),
  });

/** What one span is to every coin without a hole of its own: the judgement, and the codes that touch it. */
interface SpanAnswer {
  readonly judged: Completeness;
  readonly codes: readonly GapCode[];
}
/** An address no coin has: such a span is touched by what touches every coin. */
const NO_COIN = '' as Address;

export function createFlowBook(): FlowBook {
  const coins = new Map<Address, Coin>();
  /** Legs and left-out ones over all coins. */
  let total = 0;
  /** The gaps that touch every coin. */
  let gaps: GapEvent[] = [];
  /** The hole in its history of each coin that was evicted: one closed, and any still open (the book itself makes none). */
  const evicted = new Map<Address, readonly GapEvent[]>();
  /** The newest time a leg or a tick brought. */
  let latest = Number.NEGATIVE_INFINITY;
  /** Answers for one moment: every coin's windows are the same spans (s.20.9 judges a span, not a coin). */
  let memo: (Pick<SnapshotContext, 'ring' | 'segments' | 'pendingSince'> & { readonly nowMono: number; readonly answers: Map<string, SpanAnswer> }) | null = null;

  /** One closed gap too many of a code: the two that ended first become one. */
  const limit = (code: GapCode): void => {
    const closed = gaps.filter((o) => o.code === code && o.toMono !== null);
    if (closed.length > FLOW_RULES.maxGapsOfCode) {
      const [a, b] = closed.sort((x, y) => (x.toMono ?? 0) - (y.toMono ?? 0)) as [GapEvent, GapEvent];
      gaps = gaps.filter((o) => o !== a && o !== b);
      gaps.push(union(a, b));
    }
  };

  const gap = (g: GapEvent): void => {
    if (g.code === 'mint-evicted' && g.mint !== null) {
      const was = evicted.get(g.mint) ?? [];
      const others = g.toMono === null ? was : was.filter((o) => o.toMono !== null || o.fromMono !== g.fromMono); // its end replaces it
      const done = g.toMono === null ? undefined : others.find((o) => o.toMono !== null);
      evicted.set(g.mint, done === undefined ? [...others, g] : [...others.filter((o) => o !== done), union(done, g)]);
      return;
    }
    memo = null;
    const open = g.toMono === null ? -1 : gaps.findIndex((o) => o.toMono === null && o.code === g.code && o.fromMono === g.fromMono);
    if (open >= 0) {
      gaps[open] = g;
      limit(g.code); // it stands among the closed ones now
      return;
    }
    const at = g.toMono === null ? -1 : gaps.findLastIndex((o) => joins(o, g));
    const same = at < 0 ? undefined : gaps[at];
    if (same !== undefined) {
      gaps[at] = union(same, g);
      return;
    }
    gaps.push(g);
    limit(g.code);
  };

  const expire = (monoMs: number): void => {
    latest = Math.max(latest, monoMs);
    const first = latest - FLOW_RULES.tagTtlMs;
    for (const [mint, coin] of coins) {
      if ((coin.legs[0]?.monoMs ?? first) >= first && (coin.out[0]?.monoMs ?? first) >= first) {
        continue;
      }
      total -= held(coin);
      coin.legs = coin.legs.filter((l) => l.monoMs >= first);
      coin.out = coin.out.filter((l) => l.monoMs >= first);
      total += held(coin);
      if (held(coin) === 0) {
        coins.delete(mint);
      }
    }
    if (gaps.some((g) => g.toMono !== null && g.toMono < first)) {
      memo = null;
      gaps = gaps.filter((g) => g.toMono === null || g.toMono >= first);
    }
    for (const [mint, holes] of evicted) {
      if (holes.every((g) => g.toMono !== null && g.toMono < first)) {
        evicted.delete(mint);
      }
    }
  };

  /** The coin with the highest rank leaves, the first of equals; its history then has a hole no audit excuses. */
  const evict = (rank: (c: Coin) => number): void => {
    let most: { readonly mint: Address; readonly coin: Coin; readonly rank: number } | null = null;
    for (const [mint, coin] of coins) {
      const r = rank(coin);
      if (most === null || r > most.rank) {
        most = { mint, coin, rank: r };
      }
    }
    if (most === null) {
      return;
    }
    coins.delete(most.mint);
    total -= held(most.coin);
    gap(Object.freeze({ code: 'mint-evicted', fromMono: latest - FLOW_RULES.tagTtlMs, toMono: latest, count: 1, fromSlot: null, toSlot: null, mint: most.mint }));
    if (evicted.size > FLOW_RULES.maxEvictedGaps) {
      const all = [...evicted.values()].flat().reduce(union);
      evicted.clear();
      gap(Object.freeze({ ...all, toMono: latest, mint: null }));
    }
  };

  /** The coin a leg or a left-out one of this moment goes to; null: it is in no window. */
  const coinAt = (mint: Address, monoMs: number): Coin | null => {
    if (!Number.isFinite(monoMs)) {
      return null; // its tag would never leave
    }
    latest = Math.max(latest, monoMs);
    if (monoMs < latest - FLOW_RULES.tagTtlMs) {
      return null; // older than any window
    }
    const coin = coins.get(mint) ?? { legs: [], out: [] };
    coins.set(mint, coin);
    return coin;
  };
  /** One more is in. */
  const bound = (): void => {
    total += 1;
    if (coins.size > FLOW_RULES.maxMints) {
      evict((c) => -lastOf(c));
    }
    if (total > FLOW_RULES.maxLegs) {
      evict(held);
    }
  };
  const add = (l: FlowLeg): void => {
    const coin = coinAt(l.mint, l.monoMs);
    if (coin !== null) {
      place(coin.legs, l);
      bound();
    }
  };
  const leftOut = (l: LeftOut): void => {
    const coin = coinAt(l.mint, l.monoMs);
    if (coin !== null) {
      place(coin.out, l);
      bound();
    }
  };

  /** The answer for a coin and a span. The gaps are gone through once per span and moment, not once per coin (P152). */
  const judge = (mint: Address, nowMono: number, fromMono: number, toMono: number, c: SnapshotContext): SpanAnswer => {
    if (memo === null || memo.nowMono !== nowMono || memo.ring !== c.ring || memo.segments !== c.segments || memo.pendingSince !== c.pendingSince) {
      memo = { nowMono, ring: c.ring, segments: c.segments, pendingSince: c.pendingSince, answers: new Map() };
    }
    const span = `${String(fromMono)} ${String(toMono)}`;
    const pending = c.pendingSince !== null && c.pendingSince < toMono;
    let known = memo.answers.get(span);
    if (known === undefined) {
      const every = { fromMono, toMono, mint: NO_COIN };
      known = { judged: windowCompleteness(every, gaps, pending, c.ring, c.segments), codes: Object.freeze([...new Set(gaps.filter((g) => touches(g, every)).map((g) => g.code))].sort()) };
      memo.answers.set(span, known);
    }
    const its = { fromMono, toMono, mint };
    const own = (evicted.get(mint) ?? []).filter((g) => touches(g, its));
    if (own.length === 0) {
      return known;
    }
    // its own history has a hole here, which no audit excuses: no other coin's answer is its
    return { judged: windowCompleteness(its, own, pending, c.ring, c.segments), codes: Object.freeze([...new Set([...known.codes, ...own.map((g) => g.code)])].sort()) };
  };

  const snapshot = (mint: Address, nowMono: number, c: SnapshotContext): CrowdFlowSnapshot | null => {
    const coin = coins.get(mint);
    if (coin === undefined || !coin.legs.some((l) => l.monoMs >= nowMono - FLOW_RULES.tagTtlMs)) {
      return null;
    }
    const end = nowMono - FLOW_RULES.settleMs;
    const between = (fromMono: number, toMono: number): readonly FlowLeg[] => coin.legs.filter((l) => l.monoMs >= fromMono && l.monoMs < toMono);
    const windows = WINDOWS.map((minutes): FlowWindow => {
      const fromMono = end - minutes * MINUTE;
      const answer = judge(mint, nowMono, fromMono, end, c);
      const out = coin.out.filter((l) => l.monoMs >= fromMono && l.monoMs < end);
      return Object.freeze({
        minutes,
        fromMono,
        toMono: end,
        ...answer.judged,
        gaps: answer.codes,
        ...metrics(between(fromMono, end)),
        unsizedLegs: out.filter((l) => l.why === 'unsized').length,
        leftOutLegs: out.length,
      });
    });
    const onTime = (fromMono: number, toMono: number): number => tagsOf(between(fromMono, toMono).filter((l) => l.side === 'buy' && !l.late));
    const last = end - MINUTE;
    const prior = end - 6 * MINUTE;
    const before = onTime(prior, last);
    const judged = before > 0 && judge(mint, nowMono, last, end, c).judged.complete && judge(mint, nowMono, prior, last, c).judged.complete;
    return Object.freeze({
      mint,
      atMono: nowMono,
      watermarkSlot: c.ring.watermarkAt(nowMono),
      firstSeenMono: c.firstSeenMono,
      windows: Object.freeze(windows),
      accelerationBps: judged ? Math.floor((onTime(last, end) * 5 * 10_000) / before) : null,
      evidence: Object.freeze({ ...c.evidence }),
    });
  };

  return Object.freeze({
    add,
    leftOut,
    gap,
    expire,
    snapshot,
    mints: () => Object.freeze([...coins].flatMap(([mint, c]) => (c.legs.length === 0 ? [] : [mint]))),
    sharedSuspects: (nowMono: number) => {
      const legs = new Map<Tag, number>();
      for (const coin of coins.values()) {
        for (const l of coin.legs) {
          if (l.userTag !== null && l.monoMs >= nowMono - 15 * MINUTE && l.monoMs < nowMono) {
            legs.set(l.userTag, (legs.get(l.userTag) ?? 0) + 1);
          }
        }
      }
      return [...legs.values()].filter((n) => n >= FLOW_RULES.sharedLegs).length;
    },
    tagCount: () => new Set([...coins.values()].flatMap((c) => c.legs.flatMap((l) => (l.userTag === null ? [] : [l.userTag])))).size,
  });
}

/** 3i's row of a snapshot (C112): these fields and no other, whatever the object it is handed holds. */
export function minuteRecordOf(s: CrowdFlowSnapshot): FlowMinuteRecord {
  return Object.freeze({
    mint: s.mint,
    atMono: s.atMono,
    accelerationBps: s.accelerationBps,
    windows: Object.freeze(
      s.windows.map(
        (w): FlowMinuteWindow =>
          Object.freeze({
            minutes: w.minutes,
            complete: w.complete,
            gapFree: w.gapFree,
            why: w.why,
            coverageBps: w.coverageBps,
            gaps: Object.freeze([...w.gaps]),
            legs: w.legs,
            buys: w.buys,
            sells: w.sells,
            lateTrades: w.lateTrades,
            legsWithUser: w.legsWithUser,
            noUserLegs: w.noUserLegs,
            distinctBuyers: w.distinctBuyers,
            distinctSellers: w.distinctSellers,
            unsizedLegs: w.unsizedLegs,
            leftOutLegs: w.leftOutLegs,
            solLegs: w.solLegs,
            solLegShareBps: w.solLegShareBps,
            buyLamports: w.buyLamports,
            sellLamports: w.sellLamports,
            netLamports: w.netLamports,
            medianBuyLamports: w.medianBuyLamports,
            topBuyerShareBps: w.topBuyerShareBps,
            sameSlotBuyShareBps: w.sameSlotBuyShareBps,
            identicalSizeShareBps: w.identicalSizeShareBps,
          }),
      ),
    ),
  });
}
