// The note reader (PHASE3_DESIGN s.20.2, s.20.5, s.20.7; C25, C28, C30): from one drain of the stream to legs, first
// sightings and gaps. Pure; every dependency is injected; 3h calls tick every 250 ms. The one caller of parseLogs for
// notes, of tradeOf, and of the first-seen book's `see` (A14).
//
// One tick: the ledger first (s.20.3); then each note in its own try/catch (C30: a throw is `note-unreadable` and the
// next note goes on): its number, its signature as a tag, the slot judgement, dedupe by tag (never by lines, C28), the
// log parser, the trade; then its legs out; last, every gap that opened, closed or was counted goes to the flow book.
// - Slot judgement, F the feed's slot and H the highest accepted slot of this generation: above F + 150 (F unknown:
//   H + 150) is `ahead`, below the newer of F and H minus 150 is `stale`: both dropped, each a gap. Below the highest
//   accepted slot minus 10 is `late`: kept.
// - `counted` (what the stream audit reads as seen): parsed, unbroken, untruncated, every event known (P146), its legs
//   handed out.
// - A PumpSwap leg waits, at its own note's time, until its pool's mints are known (learnPools); after 60 s, or on a
//   pool that cannot be read, it is dropped with a `pool-unresolved` gap. Only a coin's canonical pool counts: a leg of any
//   other goes nowhere (P148; anyone can open a pool and trade with themselves in it).
// - Work has a limit (P147): once a tick built 200 legs, or parsed 800,000 characters, its other notes are not parsed, and
//   a note with more than 32 trades gives none: each an `over-limit` gap, uncounted. A leg no window may count is told to
//   the flow book as left out (P149).
// - A tick that throws (a bug, or a bad number in the stats) drops its notes; the next one counts them unreadable and
//   opens their gap from the last good drain (P106).
// D13: a signature lives inside one call; tags, pools and mints stay in memory; the counts are numbers only.
import type { LogsNote, StreamStats } from '../chain/ws.ts';
import { base58Exact } from '../core/encode.ts';
import type { Address, Slot } from '../core/solana.ts';
import type { Tag, Tagger } from '../core/tags.ts';
import type { Lamports } from '../core/units.ts';
import type { FirstSeenBook } from '../fomo/first-seen.ts';
import type { FlowSink } from '../fomo/flow.ts';
import { tradeOf, type FomoLeg, type FomoTrade, type Router } from '../fomo/trades.ts';
import { poolAuthorityPda } from '../venues/pda.ts';
import { decodeSwapPool, type SwapPool } from '../venues/pumpswap.ts';
import { WSOL } from '../venues/programs.ts';
import { createGapLedger, type GapCode, type GapEvent, type GapLedger } from './gaps.ts';
import { logChars, parseLogs } from './logs.ts';

export const NOTE_RULES = Object.freeze({
  /** What 3h drains per tick (drainLogs), 400 a second (the most seen in one was 33): more waiting is no loss. */
  maxPerDrain: 100,
  /** Legs a tick may build before its other notes are left unread (P147). */
  legsPerTick: 200,
  /** Characters of log text a tick may parse before its other notes are left unread: 100 real notes have about 700,000. */
  charsPerTick: 800_000,
  aheadSlots: 150,
  staleSlots: 150,
  lateSlots: 10,
  dedupeMax: 20_000,
  dedupeTtlMs: 900_000,
  poolCacheMax: 1_024,
  /** Pools a read may ask for: each answer costs an address derivation (P153). */
  poolBatchMax: 25,
  pendingMaxMs: 60_000,
  /** Legs waiting for their pool, at most (P109; live about 150 a minute if every read failed). */
  pendingMax: 5_000,
});

export interface IngestDeps {
  readonly tagger: Tagger;
  readonly firstSeen: Pick<FirstSeenBook, 'see'>;
  readonly flow: FlowSink;
}

/** Numbers only (3h's health inputs), for one call of tick or learnPools. */
export interface IngestCounts {
  readonly notes: number;
  /** Past the slot judgement and dedupe, and read to a trade. */
  readonly accepted: number;
  readonly duplicates: number;
  readonly ahead: number;
  readonly stale: number;
  readonly late: number;
  readonly unreadable: number;
  /** Notes left unread by a limit (P147): too many trades in one, or in its tick. */
  readonly overLimit: number;
  readonly broken: number;
  readonly truncated: number;
  readonly failed: number;
  readonly failedWithEvents: number;
  /** Accepted notes of the first subscription (fomo/addresses.ts STREAM_LOGS: the marker). */
  readonly markerNotes: number;
  readonly family: Readonly<Record<FomoTrade['family'], number>>;
  readonly router: Readonly<Record<Router, number>>;
  readonly legs: {
    readonly total: number;
    readonly multi: number;
    readonly zeroFee: number;
    readonly noUserRouter: number;
    readonly noUserPda: number;
    readonly nonSol: number;
    readonly pending: number;
    readonly resolved: number;
    readonly unresolved: number;
    readonly sizeIncomplete: number;
    /** Of pools that are no coin's canonical one (P148). */
    readonly foreign: number;
  };
  readonly decode: { readonly legs: number; readonly decoded: number };
  readonly venue: FomoTrade['venue'];
  readonly oddData: number;
}

export interface PoolAnswer {
  readonly pool: Address;
  readonly owner: Address | null;
  readonly data: Uint8Array | null;
}

export interface IngestTick {
  readonly notes: readonly LogsNote[];
  readonly stats: StreamStats;
  readonly asked: number;
  readonly feedSlot: Slot | null;
  readonly monoMs: number;
}

export interface Ingest {
  tick(i: IngestTick): IngestCounts;
  /** At most 100 distinct pools, the longest waiting first. */
  pendingPools(): readonly Address[];
  /** The accounts of pendingPools, or 'failed' (shed, denied, timed out): the legs then keep waiting. */
  learnPools(answer: readonly PoolAnswer[] | 'failed', monoMs: number): IngestCounts;
  /** The receive time of the longest waiting leg, or null: no window that ends after it is complete (s.20.9). */
  oldestPendingMono(): number | null;
  /** The stream audit's lookup, over every generation of the last 15 minutes. */
  delivered(t: Tag): 'counted' | 'uncounted' | null;
  ledger(): GapLedger;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends number ? number : Mutable<T[K]> };
type Counts = Mutable<IngestCounts>;

const newCounts = (): Counts => ({
  notes: 0,
  accepted: 0,
  duplicates: 0,
  ahead: 0,
  stale: 0,
  late: 0,
  unreadable: 0,
  overLimit: 0,
  broken: 0,
  truncated: 0,
  failed: 0,
  failedWithEvents: 0,
  markerNotes: 0,
  family: { pump: 0, other: 0, unknown: 0 },
  router: { dflow: 0, 'okx-router': 0, 'jupiter-v6': 0, direct: 0, other: 0 },
  legs: { total: 0, multi: 0, zeroFee: 0, noUserRouter: 0, noUserPda: 0, nonSol: 0, pending: 0, resolved: 0, unresolved: 0, sizeIncomplete: 0, foreign: 0 },
  decode: { legs: 0, decoded: 0 },
  venue: { unknown: { pump: 0, pumpswap: 0 }, newer: { pump: 0, pumpswap: 0 }, known: 0 },
  oddData: 0,
});

function frozenCounts(c: Counts): IngestCounts {
  for (const part of [c.family, c.router, c.legs, c.decode, c.venue.unknown, c.venue.newer, c.venue]) {
    Object.freeze(part);
  }
  return Object.freeze(c);
}

/** A note's fields, each read once; the slot first, so that a gap can hold it whatever the rest is (P104). */
interface Read {
  /** null: none that is a slot. */
  readonly slot: Slot | null;
  /** null: a foreign note (a getter that throws). */
  readonly rest: Omit<LogsNote, 'slot'> | null;
  /** Its signature's bytes and tag; null when either is refused. */
  readonly sig: { readonly bytes: Uint8Array; readonly tag: Tag } | null;
}

const isSlot = (v: unknown): v is Slot => typeof v === 'bigint' && v >= 0n && v < 1n << 63n;

function readNote(n: LogsNote, tagger: Tagger): Read {
  let slot: Slot | null = null;
  let rest: Read['rest'] = null;
  try {
    const own: unknown = n.slot;
    slot = isSlot(own) ? own : null;
    const { sub, seq, round, generation, signature, err, logs } = n;
    rest = { sub, seq, round, generation, signature, err, logs };
    const bytes = base58Exact(signature, 64);
    return { slot, rest, sig: bytes === null ? null : { bytes, tag: tagger.tag('sig', bytes) } };
  } catch {
    return { slot, rest, sig: null };
  }
}

/** Adds every number of `from` to `to`. */
function addCounts(to: Counts, from: Counts): void {
  const add = (a: Record<string, unknown>, b: Record<string, unknown>): void => {
    for (const [k, v] of Object.entries(b)) {
      if (typeof v === 'number') {
        a[k] = (a[k] as number) + v;
      } else {
        add(a[k] as Record<string, unknown>, v as Record<string, unknown>);
      }
    }
  };
  add(to as unknown as Record<string, unknown>, from as unknown as Record<string, unknown>);
}

interface Entry {
  readonly slot: Slot;
  readonly monoMs: number;
  counted: boolean;
}

interface When {
  readonly monoMs: number;
  readonly slot: Slot;
  readonly late: boolean;
}

interface Waiting extends When {
  readonly pool: Address;
  readonly leg: FomoLeg;
}

interface Pool {
  readonly mint: Address;
  readonly quote: 'sol' | 'other';
}

/** The pool a finished curve moved to: number 0 of the coin's own authority account, which only pump.fun can sign for. WSOL is no coin. */
const isCanonical = (p: SwapPool): boolean =>
  p.baseMint !== WSOL && p.index === 0 && p.creator !== null && p.creator === poolAuthorityPda(p.baseMint);

const AHEAD = BigInt(NOTE_RULES.aheadSlots);
const STALE = BigInt(NOTE_RULES.staleSlots);
const LATE = BigInt(NOTE_RULES.lateSlots);
const newer = (a: Slot | null, b: Slot | null): Slot | null => (a === null ? b : b === null || a >= b ? a : b);

/** The slot judgement: F the feed's slot, H the highest accepted slot of the note's generation. */
function placeOf(slot: Slot, feedSlot: Slot | null, highest: Slot | null): 'in' | 'ahead' | 'stale' {
  const top = feedSlot ?? highest; // the feed alone when it is known, so accepted notes never raise the bound (P98)
  if (top !== null && slot > top + AHEAD) {
    return 'ahead';
  }
  const tip = newer(feedSlot, highest);
  return tip !== null && slot < tip - STALE ? 'stale' : 'in';
}

export function createIngest(d: IngestDeps): Ingest {
  const { tagger, firstSeen, flow } = d;
  const ledger = createGapLedger();
  /** By tag, oldest receive time first (the ledger refuses a clock that goes back). */
  const seen = new Map<Tag, Entry>();
  /** Least recently used first. */
  const pools = new Map<Address, Pool | 'foreign'>();
  /** In receive order. */
  let waiting: Waiting[] = [];
  /** The highest accepted slot: overall, and of the current generation. */
  let watermark: Slot | null = null;
  let highest: Slot | null = null;
  let generation: number | null = null;
  /** The last drain that ended well. */
  let lastDrain: number | null = null;
  /** Notes of ticks that threw since then: those no gap holds yet, and those no answer counted yet. */
  let missed = 0;
  let owed = 0;
  /** Gaps on their way to the flow book: one leaves only once the book took it. */
  const outbox: GapEvent[] = [];

  /** Hands a gap on; the same code over the same interval adds to its count (a flood stays one event per drain). */
  const gapOut = (g: GapEvent): void => {
    const at = g.toMono === null ? -1 : outbox.findIndex((o) => o.code === g.code && o.fromMono === g.fromMono && o.toMono === g.toMono);
    const same = at < 0 ? undefined : outbox[at];
    if (same === undefined) {
      outbox.push(g);
      return;
    }
    const low = same.fromSlot === null || g.fromSlot === null ? null : same.fromSlot < g.fromSlot ? same.fromSlot : g.fromSlot;
    outbox[at] = Object.freeze({ ...same, count: same.count + g.count, fromSlot: low, toSlot: same.toSlot === null || g.toSlot === null ? null : newer(same.toSlot, g.toSlot) });
  };
  const flush = (): void => {
    for (let g = outbox[0]; g !== undefined; g = outbox[0]) {
      flow.gap(g);
      outbox.shift();
    }
  };

  /** A leg whose mint is known: the first-seen book always, a window only for a single-hop, fee-paying, sized leg. */
  const legOut = (leg: FomoLeg, mint: Address, quote: 'sol' | 'other', at: When, c: Counts): void => {
    firstSeen.see(mint);
    if (quote === 'other') {
      c.legs.nonSol += 1;
    }
    const unsized = !leg.sizeComplete || leg.tokens === null;
    if (leg.tokens === null || unsized || leg.hop !== 'single' || leg.zeroFee) {
      flow.leftOut(Object.freeze({ mint, monoMs: at.monoMs, why: unsized ? 'unsized' : 'other' }));
      return;
    }
    flow.add(
      Object.freeze({
        mint,
        monoMs: at.monoMs,
        slot: at.slot,
        late: at.late,
        venue: leg.venue,
        side: leg.side,
        userTag: leg.userTag,
        tokens: leg.tokens,
        lamports: quote === 'sol' ? (leg.quote === 'pending' ? (leg.quoteAmount as Lamports | null) : leg.lamports) : null, // a pool leg's amount is SOL now
        quote,
      }),
    );
  };

  const poolOf = (pool: Address): Pool | 'foreign' | null => {
    const known = pools.get(pool);
    if (known === undefined) {
      return null;
    }
    pools.delete(pool); // read last: evicted last
    pools.set(pool, known);
    return known;
  };

  const placeLeg = (leg: FomoLeg, at: When, c: Counts): void => {
    c.legs.total += 1;
    c.legs.multi += leg.hop === 'multi' ? 1 : 0;
    c.legs.zeroFee += leg.zeroFee ? 1 : 0;
    c.legs.noUserRouter += leg.noUser === 'router' ? 1 : 0;
    c.legs.noUserPda += leg.noUser === 'pda' ? 1 : 0;
    c.legs.sizeIncomplete += leg.sizeComplete ? 0 : 1;
    if (leg.pool === null) {
      if (leg.mint === null || leg.quote === 'pending') {
        throw new TypeError('a curve leg names its mint and quote'); // fomo/trades.ts always does
      }
      legOut(leg, leg.mint, leg.quote, at, c);
      return;
    }
    const known = poolOf(leg.pool);
    if (known === 'foreign') {
      c.legs.foreign += 1;
      return;
    }
    if (known !== null) {
      legOut(leg, known.mint, known.quote, at, c);
      return;
    }
    waiting.push({ ...at, pool: leg.pool, leg });
    c.legs.pending += 1;
  };

  /** Drops these waiting legs (all of one pool) with one hard gap from the oldest one's note to now. */
  const unresolved = (legs: readonly Waiting[], monoMs: number, c: Counts): void => {
    const oldest = legs[0];
    if (oldest !== undefined) {
      c.legs.unresolved += legs.length;
      gapOut(ledger.point('pool-unresolved', legs.length, oldest.monoMs, monoMs));
    }
  };

  /** Legs that waited over 60 s, or past the most that may wait, leave. */
  const expireWaiting = (monoMs: number, c: Counts): void => {
    let n = Math.max(0, waiting.length - NOTE_RULES.pendingMax);
    while (n < waiting.length && monoMs - (waiting[n]?.monoMs ?? monoMs) > NOTE_RULES.pendingMaxMs) {
      n += 1;
    }
    if (n === 0) {
      return;
    }
    const byPool = new Map<Address, Waiting[]>();
    for (const w of waiting.slice(0, n)) {
      const list = byPool.get(w.pool);
      if (list === undefined) {
        byPool.set(w.pool, [w]);
      } else {
        list.push(w);
      }
    }
    waiting = waiting.slice(n);
    for (const legs of byPool.values()) {
      unresolved(legs, monoMs, c);
    }
  };

  const remember = (tag: Tag, entry: Entry, feedSlot: Slot | null, since: number): void => {
    seen.set(tag, entry);
    while (seen.size > NOTE_RULES.dedupeMax) {
      const first = seen.entries().next();
      if (first.done === true) {
        break;
      }
      const [oldTag, old] = first.value;
      seen.delete(oldTag);
      const tip = feedSlot ?? watermark;
      if (tip !== null && old.slot >= tip - STALE) {
        gapOut(ledger.point('dedupe-overflow', 1, since, entry.monoMs)); // not stale yet: its note could be counted twice
      }
    }
  };

  /**
   * The slots this drain's notes give the ledger, before any is read (P103, P120): `tip`, the newest of F, W and the
   * notes that will pass the slot judgement and are no copies (null with F unknown and no such note: an old W would cut
   * the gap that ends here short); `named`, the highest any note names.
   */
  const slotsIn = (reads: readonly Read[], feedSlot: Slot | null, monoMs: number): { readonly tip: Slot | null; readonly named: Slot | null } => {
    let tip = feedSlot;
    let named: Slot | null = null;
    let gen = generation;
    let high = highest;
    const good = new Set<Tag>();
    for (const { slot, rest, sig } of reads) {
      named = newer(named, slot);
      if (slot === null || rest === null || sig === null) {
        continue;
      }
      if (rest.generation !== gen) {
        gen = rest.generation;
        high = null;
      }
      const old = seen.get(sig.tag);
      const copy = good.has(sig.tag) || (old !== undefined && monoMs - old.monoMs <= NOTE_RULES.dedupeTtlMs);
      if (!copy && placeOf(slot, feedSlot, high) === 'in') {
        good.add(sig.tag);
        high = newer(high, slot);
        tip = newer(tip, slot);
      }
    }
    return { tip: tip === null ? null : newer(tip, watermark), named };
  };

  /** `work`: what the tick has done so far; with none left the note is not parsed (P147). */
  const readOne = ({ slot, rest, sig }: Read, feedSlot: Slot | null, since: number, monoMs: number, c: Counts, work: { legs: number; chars: number }): void => {
    if (rest === null) {
      throw new TypeError('a foreign note');
    }
    const step = ledger.note({ seq: rest.seq, round: rest.round, generation: rest.generation }, monoMs);
    step.events.forEach(gapOut);
    if (!step.keep) {
      return;
    }
    if (slot === null || sig === null || rest.err === undefined) {
      throw new TypeError('a note has a slot, a signature of 64 bytes and an err field');
    }
    const lost = (code: GapCode): void => gapOut(ledger.point(code, 1, since, monoMs, slot));
    if (rest.generation !== generation) {
      generation = rest.generation;
      highest = null;
    }
    const place = placeOf(slot, feedSlot, highest);
    if (place !== 'in') {
      c[place] += 1;
      lost(place === 'ahead' ? 'ahead-note' : 'stale-note');
      return;
    }
    if (seen.has(sig.tag)) {
      c.duplicates += 1;
      return;
    }
    const late = watermark !== null && slot < watermark - LATE;
    highest = newer(highest, slot);
    watermark = newer(watermark, slot);
    const entry: Entry = { slot, monoMs, counted: false };
    remember(sig.tag, entry, feedSlot, since);
    if (work.legs >= NOTE_RULES.legsPerTick || work.chars >= NOTE_RULES.charsPerTick) {
      c.overLimit += 1;
      lost('over-limit');
      return;
    }
    work.chars += logChars(rest.logs);
    const parsed = parseLogs(rest.logs);
    const trade = tradeOf({ slot, monoMs, late, failed: rest.err !== null, signatureBytes: sig.bytes }, parsed, tagger);
    c.accepted += 1;
    c.markerNotes += rest.sub === 0 ? 1 : 0;
    c.late += late ? 1 : 0;
    c.failed += trade.failed ? 1 : 0;
    c.failedWithEvents += trade.failed && trade.family === 'pump' ? 1 : 0;
    c.family[trade.family] += 1;
    c.router[trade.router] += 1;
    c.decode.legs += trade.decode.legs;
    c.decode.decoded += trade.decode.decoded;
    c.venue.known += trade.venue.known;
    for (const venue of ['pump', 'pumpswap'] as const) {
      c.venue.unknown[venue] += trade.venue.unknown[venue];
      c.venue.newer[venue] += trade.venue.newer[venue];
    }
    for (const f of parsed.frames) {
      c.oddData += f.oddData;
    }
    if (parsed.broken) {
      c.broken += 1;
      lost('note-broken');
    }
    if (parsed.truncated) {
      c.truncated += 1;
      lost('note-truncated');
    }
    if (trade.overLimit) {
      c.overLimit += 1;
      lost('over-limit');
    }
    // a trade was there and was not read, or may have been (P146): a point gap, and the audit reads the note as unseen
    const unknown = trade.undecodedLegs + trade.venue.unknown.pump + trade.venue.unknown.pumpswap > 0;
    const undecoded = unknown && !trade.failed && !parsed.broken && !parsed.truncated && !trade.overLimit;
    if (undecoded) {
      lost('note-undecoded');
    }
    for (const leg of trade.legs) {
      placeLeg(leg, { monoMs, slot, late }, c); // a failed note has none
    }
    entry.counted = !parsed.broken && !parsed.truncated && !undecoded && !trade.overLimit;
    work.legs += trade.legs.length;
  };

  const drain = (i: IngestTick): IngestCounts => {
    const { notes, stats, asked, feedSlot, monoMs } = i;
    if (!Array.isArray(notes)) {
      throw new TypeError('a tick takes a list of notes');
    }
    if (feedSlot !== null && !isSlot(feedSlot)) {
      throw new TypeError('the feed slot is a slot or null');
    }
    const c = newCounts();
    const reads = Array.from(notes as readonly LogsNote[], (n) => readNote(n, tagger));
    const { tip, named } = slotsIn(reads, feedSlot, monoMs);
    ledger.observe({ monoMs, stats, asked, watermark: tip, named }).forEach(gapOut);
    const since = lastDrain ?? monoMs;
    if (missed > 0) {
      gapOut(ledger.point('note-unreadable', missed, since, monoMs));
      missed = 0;
    }
    c.unreadable += owed;
    c.notes = reads.length;
    for (const [tag, e] of seen) {
      if (monoMs - e.monoMs <= NOTE_RULES.dedupeTtlMs) {
        break;
      }
      seen.delete(tag);
    }
    const work = { legs: 0, chars: 0 };
    for (const n of reads) {
      const one = newCounts();
      try {
        readOne(n, feedSlot, since, monoMs, one, work);
        addCounts(c, one); // a note that throws half way counts as unreadable and as nothing else
      } catch {
        c.unreadable += 1;
        gapOut(ledger.point('note-unreadable', 1, since, monoMs, n.slot ?? undefined));
      }
    }
    expireWaiting(monoMs, c);
    flush();
    flow.expire(monoMs); // with no note too: other people's tags leave on time (D13, P110)
    lastDrain = monoMs;
    owed = 0;
    return frozenCounts(c);
  };

  const tick = (i: IngestTick): IngestCounts => {
    try {
      return drain(i);
    } catch (e) {
      const n = Array.isArray(i.notes) ? Math.max(1, i.notes.length) : 1;
      missed += n;
      owed += n;
      throw e;
    }
  };

  const learnPools = (answer: readonly PoolAnswer[] | 'failed', monoMs: number): IngestCounts => {
    const c = newCounts();
    if (typeof monoMs !== 'number' || !Number.isFinite(monoMs)) {
      throw new TypeError('a monotonic time is a finite number');
    }
    if (answer === 'failed') {
      return frozenCounts(c);
    }
    for (const { pool, owner, data } of answer) {
      const read = owner === null || data === null ? null : decodeSwapPool(owner, data);
      const legs = waiting.filter((w) => w.pool === pool);
      if (read === null || read === 'newer') {
        unresolved(legs, monoMs, c);
        waiting = waiting.filter((w) => w.pool !== pool);
        continue;
      }
      const known: Pool | 'foreign' = isCanonical(read) ? Object.freeze({ mint: read.baseMint, quote: read.quoteMint === WSOL ? 'sol' : 'other' }) : 'foreign';
      pools.delete(pool);
      pools.set(pool, known);
      for (const oldest of pools.keys()) {
        if (pools.size <= NOTE_RULES.poolCacheMax) {
          break;
        }
        pools.delete(oldest);
      }
      for (const w of legs) {
        if (known === 'foreign') {
          c.legs.foreign += 1;
        } else {
          legOut(w.leg, known.mint, known.quote, w, c); // at its own note's time
          c.legs.resolved += 1;
        }
        waiting.splice(waiting.indexOf(w), 1); // only once it is out: a throw leaves it waiting, never lost
      }
    }
    flush();
    return frozenCounts(c);
  };

  return Object.freeze({
    tick,
    pendingPools: () => {
      const out = new Set<Address>();
      for (const w of waiting) {
        if (out.size >= NOTE_RULES.poolBatchMax) {
          break;
        }
        out.add(w.pool);
      }
      return Object.freeze([...out]);
    },
    learnPools,
    oldestPendingMono: () => waiting[0]?.monoMs ?? null,
    delivered: (t: Tag) => {
      const e = seen.get(t);
      return e === undefined ? null : e.counted ? 'counted' : 'uncounted';
    },
    ledger: () => ledger,
  });
}
