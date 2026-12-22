// One FOMO note as a trade (PHASE3_DESIGN s.20.1, s.20.4, s.20.5, s.20.10; U22, C63, C74): its family, its router,
// its legs with their completeness flags, and the counts DECODE and VENUE_CHANGED (b) read. Pure; tags through the
// injected Tagger. Runtime imports (A12): venues/events.ts, venues/pda.ts (isOnCurve only), core/encode.ts.
// ingest/notes.ts is its caller.
//
// The rules, in order:
// - C63: a broken note is read first: family 'unknown', router 'other', no legs, one undecoded leg for DECODE.
// - The family: a pump.fun or PumpSwap frame (by program, at any depth) holding a trade discriminator, decoded or
//   not, is 'pump'; else a discriminator outside that venue's IDL list is 'unknown'; else a truncated note is
//   'unknown' (legs may be after the cut); else 'other'.
// - The router: the first depth-1 frame that is DFlow, the OKX-labelled router, Jupiter v6, pump.fun or PumpSwap (the
//   two venues give 'direct'); none gives 'other'.
// - L1: one trade event = one leg (a frame is not a leg). L2: every leg is 'multi' when any decoded TradeEvent or
//   BuyEvent names "multi_hop_swap", a PumpSwap frame holds two or more trade events, or a pump.fun frame has a
//   PumpSwap frame among its callers. L3: a failed note hands out no legs. L4: an OKX-routed note's legs carry no user
//   ('router'). L5: a user off the ed25519 curve (a program-owned account) carries no user ('pda'). L6: a pump.fun
//   frame that also holds CompleteEvent or PostCompleteBuyEvent makes its legs size-incomplete. L7: a curve leg quoted
//   in another token has no lamports; a PumpSwap leg's quote is 'pending' until its pool is known. L8: a single-hop
//   curve leg with no fee and no creator fee is zero-fee. L11: the user is tagged at once and never kept.
// - Limit (P147): a note with more than 32 decoded trades hands out no leg and none of its users is looked at (one curve
//   test takes 0.36 ms, and a node could send a hundred trades a message).
// D13: the user's address lives only inside this call; the answer holds tags, the legs' mint and pool, and numbers.
import { base58Exact } from '../core/encode.ts';
import type { Address, Slot } from '../core/solana.ts';
import type { Tag, Tagger } from '../core/tags.ts';
import type { Lamports, TokenUnits } from '../core/units.ts';
import type { Frame, ParsedLogs, RouterLabel } from '../ingest/logs.ts';
import { FLOW_EVENT_RULES, classifyEvent, type CurveTradeLeg, type SwapBuyLeg, type SwapSellLeg } from '../venues/events.ts';
import { isOnCurve } from '../venues/pda.ts';

export const TRADE_RULES = Object.freeze({
  /** Decoded trades a note may hold. */
  maxLegs: 32,
});

export type Router = RouterLabel | 'jupiter-v6' | 'direct' | 'other';
/** Why a leg carries no user tag: an OKX-routed note (L4) or a program-owned trader (L5). */
export type NoUser = 'router' | 'pda';

export interface FomoLeg {
  readonly venue: 'pump-curve' | 'pumpswap';
  readonly side: 'buy' | 'sell';
  /** A curve leg's mint; null for a PumpSwap leg until its pool is known (s.20.7). */
  readonly mint: Address | null;
  /** PumpSwap only. */
  readonly pool: Address | null;
  readonly userTag: Tag | null;
  readonly noUser: NoUser | null;
  readonly tokens: TokenUnits | null;
  /** A SOL curve leg's sol_amount (a venue part); null on every other leg. */
  readonly lamports: Lamports | null;
  /** In the quote token: a non-SOL curve leg's amount, a pool buy's quote_amount_in, a pool sell's user_quote_amount_out. */
  readonly quoteAmount: bigint | null;
  readonly quote: 'sol' | 'other' | 'pending';
  readonly hop: 'single' | 'multi';
  readonly zeroFee: boolean;
  readonly sizeComplete: boolean;
  readonly newer: boolean;
}

export interface FomoTrade {
  readonly sigTag: Tag;
  readonly slot: Slot;
  readonly monoMs: number;
  readonly late: boolean;
  readonly failed: boolean;
  readonly family: 'pump' | 'other' | 'unknown';
  readonly router: Router;
  readonly truncated: boolean;
  /** None for a broken or failed note. */
  readonly legs: readonly FomoLeg[];
  /** Trade discriminators in venue frames that did not decode. */
  readonly undecodedLegs: number;
  /** A successful note with more trades than TRADE_RULES.maxLegs: it has no legs. */
  readonly overLimit: boolean;
  readonly venue: {
    readonly unknown: { readonly pump: number; readonly pumpswap: number };
    readonly newer: { readonly pump: number; readonly pumpswap: number };
    readonly known: number;
  };
  /** DECODE's denominator and numerator for this note (s.20.10). */
  readonly decode: { readonly legs: number; readonly decoded: number };
}

export interface NoteMeta {
  readonly slot: Slot;
  readonly monoMs: number;
  readonly late: boolean;
  readonly failed: boolean;
  /** The note's 64 signature bytes: tagged in 'sig' at once, never kept. */
  readonly signatureBytes: Uint8Array;
}

const ROUTERS: ReadonlySet<string> = new Set(['dflow', 'okx-router', 'jupiter-v6']);
const SIZE_INCOMPLETE: ReadonlySet<string> = new Set<string>(FLOW_EVENT_RULES.sizeIncompleteWith);

type Raw =
  | { readonly kind: 'curve'; readonly frame: number; readonly leg: CurveTradeLeg }
  | { readonly kind: 'buy'; readonly frame: number; readonly leg: SwapBuyLeg }
  | { readonly kind: 'sell'; readonly frame: number; readonly leg: SwapSellLeg };

const isVenue = (f: Frame): f is Frame & { readonly program: 'pump' | 'pumpswap' } => f.program === 'pump' || f.program === 'pumpswap';

/** The router: the first depth-1 frame that is a router or a venue. */
function routerOf(frames: readonly Frame[]): Router {
  for (const f of frames) {
    if (f.depth !== 1) {
      continue;
    }
    if (ROUTERS.has(f.program)) {
      return f.program as Router;
    }
    if (isVenue(f)) {
      return 'direct';
    }
  }
  return 'other';
}

/** A PumpSwap frame among the callers of frames[i] (parents only point back; the walk is bounded). */
function insidePumpSwap(frames: readonly Frame[], i: number): boolean {
  let at = frames[i]?.parent ?? null;
  for (let steps = 0; at !== null && steps < frames.length; steps += 1) {
    if (!Number.isInteger(at) || at < 0 || at >= i) {
      return false;
    }
    const f = frames[at];
    if (f === undefined) {
      return false;
    }
    if (f.program === 'pumpswap') {
      return true;
    }
    at = f.parent;
  }
  return false;
}

/** L4, L5, L11: the user's tag, or why there is none. */
function userOf(user: Address, router: Router, tagger: Tagger): { readonly userTag: Tag | null; readonly noUser: NoUser | null } {
  if (router === 'okx-router') {
    return { userTag: null, noUser: 'router' };
  }
  const bytes = base58Exact(user, 32);
  if (bytes === null) {
    throw new TypeError('an event user is a 32-byte key'); // a decoder's key() always is: never reached
  }
  if (!isOnCurve(bytes)) {
    return { userTag: null, noUser: 'pda' };
  }
  return { userTag: tagger.tag('user', bytes), noUser: null };
}

function legOf(raw: Raw, multi: boolean, incomplete: ReadonlySet<number>, router: Router, tagger: Tagger): FomoLeg {
  const sizeComplete = !incomplete.has(raw.frame);
  const hop = multi ? 'multi' : 'single';
  const { userTag, noUser } = userOf(raw.leg.user, router, tagger);
  if (raw.kind === 'curve') {
    const l = raw.leg;
    const sol = l.quoteMint === null;
    return Object.freeze({
      venue: 'pump-curve',
      side: l.isBuy ? 'buy' : 'sell',
      mint: l.mint,
      pool: null,
      userTag,
      noUser,
      tokens: sizeComplete ? l.tokens : null,
      lamports: sizeComplete && sol ? l.solAmount : null,
      quoteAmount: sizeComplete && !sol ? l.quoteAmount : null,
      quote: sol ? 'sol' : 'other',
      hop,
      zeroFee: !multi && l.fee === 0n && l.creatorFee === 0n,
      sizeComplete,
      newer: l.newer,
    });
  }
  const buy = raw.kind === 'buy';
  return Object.freeze({
    venue: 'pumpswap',
    side: buy ? 'buy' : 'sell',
    mint: null,
    pool: raw.leg.pool,
    userTag,
    noUser,
    tokens: buy ? raw.leg.baseOut : raw.leg.baseIn,
    lamports: null, // nobody reads it as SOL before the pool's quote is known (the reader moves it then)
    quoteAmount: buy ? raw.leg.quoteIn : raw.leg.quoteOut,
    quote: 'pending',
    hop,
    zeroFee: false, // pool legs are not judged for zero fees (U45)
    sizeComplete: true,
    newer: raw.leg.newer,
  });
}

/** L10: side, mint (or pending), size and user (or a known no-user reason). */
const decodedLeg = (l: FomoLeg): boolean =>
  l.sizeComplete && l.tokens !== null && (l.lamports !== null || l.quoteAmount !== null) && (l.userTag !== null || l.noUser !== null);

/** One note as a trade. Throws only what the tagger throws (a TypeError the reader turns into note-unreadable). */
export function tradeOf(note: NoteMeta, parsed: ParsedLogs, tagger: Tagger): FomoTrade {
  const sigTag = tagger.tag('sig', note.signatureBytes);
  const base = { sigTag, slot: note.slot, monoMs: note.monoMs, late: note.late, failed: note.failed, truncated: parsed.truncated };
  const venue = { unknown: { pump: 0, pumpswap: 0 }, newer: { pump: 0, pumpswap: 0 }, known: 0 };
  if (parsed.broken) {
    // C63: read first; its frames were never kept
    return freezeTrade({ ...base, family: 'unknown', router: 'other', legs: [], undecodedLegs: 0, overLimit: false, venue, decode: { legs: note.failed ? 0 : 1, decoded: 0 } });
  }
  const frames = parsed.frames;
  const router = routerOf(frames);
  const raws: Raw[] = [];
  const incomplete = new Set<number>();
  let tradeDiscs = 0;
  let undecodedLegs = 0;
  let multi = false;
  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i] as Frame;
    if (!isVenue(f)) {
      continue;
    }
    if (f.program === 'pump' && insidePumpSwap(frames, i)) {
      multi = true;
    }
    let trades = 0;
    let completes = false;
    for (const payload of f.data) {
      const c = classifyEvent(f.program, payload);
      if (c.kind === 'unknown') {
        venue.unknown[f.program] += 1;
        continue;
      }
      if (c.kind === 'known') {
        venue.known += 1;
        completes ||= f.program === 'pump' && SIZE_INCOMPLETE.has(c.name);
        continue;
      }
      trades += 1;
      tradeDiscs += 1;
      if (!c.leg.ok) {
        undecodedLegs += 1;
        continue;
      }
      const event = c.leg.event;
      if (event.newer) {
        venue.newer[f.program] += 1;
      }
      if ('mint' in event) {
        multi ||= event.multiHop;
        raws.push({ kind: 'curve', frame: i, leg: event });
      } else if ('baseOut' in event) {
        multi ||= event.multiHop;
        raws.push({ kind: 'buy', frame: i, leg: event });
      } else {
        raws.push({ kind: 'sell', frame: i, leg: event });
      }
    }
    if (f.program === 'pumpswap' && trades >= 2) {
      multi = true;
    }
    if (completes) {
      incomplete.add(i);
    }
  }
  const unknowns = venue.unknown.pump + venue.unknown.pumpswap;
  const family = tradeDiscs > 0 ? 'pump' : unknowns > 0 || parsed.truncated ? 'unknown' : 'other';
  const overLimit = !note.failed && raws.length > TRADE_RULES.maxLegs;
  const legs = note.failed || overLimit ? [] : raws.map((r) => legOf(r, multi, incomplete, router, tagger));
  const decode = note.failed
    ? { legs: 0, decoded: 0 }
    : family === 'pump' && !overLimit
      ? { legs: legs.length + undecodedLegs, decoded: legs.filter(decodedLeg).length }
      : family === 'unknown' || overLimit
        ? { legs: 1, decoded: 0 }
        : { legs: 0, decoded: 0 };
  return freezeTrade({ ...base, family, router, legs, undecodedLegs, overLimit, venue, decode });
}

function freezeTrade(t: Omit<FomoTrade, 'legs' | 'venue' | 'decode'> & {
  readonly legs: readonly FomoLeg[];
  readonly venue: { unknown: { pump: number; pumpswap: number }; newer: { pump: number; pumpswap: number }; known: number };
  readonly decode: { legs: number; decoded: number };
}): FomoTrade {
  return Object.freeze({
    ...t,
    legs: Object.freeze([...t.legs]),
    venue: Object.freeze({
      unknown: Object.freeze({ ...t.venue.unknown }),
      newer: Object.freeze({ ...t.venue.newer }),
      known: t.venue.known,
    }),
    decode: Object.freeze({ ...t.decode }),
  });
}
