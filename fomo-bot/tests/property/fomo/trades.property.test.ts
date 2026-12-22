// Property tests of fomo/trades.ts's tradeOf (step 3g-3, PHASE3_DESIGN s.20.4, s.20.5, s.20.10, s.20.12, s.20.19). Written
// before the code (D14). Two kinds of input:
// - random frame trees (venue, router and other programs up to 5 deep; trade events whole, cut, malformed, longer or in
//   the wrong program's frame; known, unknown, foreign and random payloads; odd lines; failed, truncated and broken
//   notes) through the real decoder and parser. The counts add up: legs + undecodedLegs = the trade discriminators in
//   venue frames of a successful unbroken note; decoded <= legs of DECODE; the family and the router are the rules'; the
//   hop, the size flag and zeroFee are L2's, L6's and L8's, worked out on the tree; the size, quote, user and fee fields
//   of each leg agree with each other (R23 to R30 of tests/unit/fomo/trades.test.ts); each on-curve user of a handed-out
//   leg is tagged, nothing else.
// - hostile ParsedLogs no parser would make (parents that point forward, at themselves, in a circle or nowhere; depths
//   and indexes that lie; frames beside `broken`) and hostile payloads (proxies, detached views, what is no byte array):
//   tradeOf never throws but for a tagger's own error, always ends, and answers in the same shape.
// Every answer: exactly s.20.1's fields, frozen through, no string that is an address but a leg's mint or pool, no bytes.
// Changed for review R4 part 1 (s.21.20, P147), before its code: `overLimit` is a field of every answer, and notes of 0 to
// 80 trades on both venues, decoded or not, are over the limit exactly from the 33rd decoded one of a successful note.
// The expectations are counted here from the C109 tables of tests/unit/fomo/flow-fixtures.ts, not with classifyEvent.
// Synthetic keys only (D13).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { createTagger } from '../../../src/app/tags.ts';
import { base58Exact, hexOf } from '../../../src/core/encode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { Address } from '../../../src/core/solana.ts';
import type { Tag, TagDomain, Tagger } from '../../../src/core/tags.ts';
import { tradeOf, type FomoTrade } from '../../../src/fomo/trades.ts';
import { parseLogs, type Frame, type FrameProgram, type ParsedLogs } from '../../../src/ingest/logs.ts';
import {
  CPMM_SWAP,
  ERR_6001,
  KNOWN_PUMP,
  KNOWN_PUMPSWAP,
  LAUNCHLAB_TRADE,
  MULTI_HOP,
  TRADE_NAMES,
  ZERO32,
  addr,
  buyEvent,
  dataLine,
  frame,
  knownEvent,
  metaOf,
  note,
  noteLines,
  otherProgram,
  sellEvent,
  synth,
  synthOffCurve,
  synthOnCurve,
  tradeEvent,
  type NoteItem,
  type Venue,
  type Who,
} from '../../unit/fomo/flow-fixtures.ts';
import { isDeepFrozen } from '../../unit/venues/layouts.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const TAGGER = createTagger(synth('trades-property-key', 1));

// ---------------------------------------------------------------- random events

/** Users 0 to 3 are on the curve, 4 and 5 off it. */
const USERS: readonly Uint8Array[] = [0, 1, 2, 3].map((i) => synthOnCurve('property-user', i)).concat([4, 5].map((i) => synthOffCurve('property-user', i)));
const ON_CURVE = 4;
const MINTS: readonly Uint8Array[] = [0, 1, 2].map((i) => synth('property-mint', i));
const POOLS: readonly Uint8Array[] = [0, 1, 2].map((i) => synth('property-pool', i));
const QUOTE = synth('property-quote', 0);

/** A payload, the venue whose trade discriminator it has, whether that venue's decoder reads it, and what the rules ask of it. */
interface Ev {
  readonly bytes: Uint8Array;
  readonly venue: Venue | null;
  readonly ok: boolean;
  readonly user: number;
  /** `ix_name` is multi_hop_swap. */
  readonly multi: boolean;
  /** Both curve fees are 0. */
  readonly free: boolean;
  /** CompleteEvent or PostCompleteBuyEvent (L6). */
  readonly completes: boolean;
}
const amount = fc.oneof(fc.constantFrom(0n, 1n, (1n << 64n) - 1n), fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }));
const fee = fc.constantFrom(0n, 0n, 30n);
/** What is done to a whole event: nothing (most), some bytes more, or a cut. */
const shape = fc.constantFrom('whole', 'whole', 'whole', 'longer', 'cut' as const);
const reshape = (b: Uint8Array, how: string, by: number): { readonly bytes: Uint8Array; readonly ok: boolean } => {
  if (how === 'cut') {
    return { bytes: b.slice(0, 8 + (by % (b.length - 8))), ok: false };
  }
  return { bytes: how === 'longer' ? Uint8Array.from([...b, ...new Uint8Array(1 + (by % 40))]) : b, ok: true };
};
const user = fc.nat({ max: USERS.length - 1 });
const curveEv: fc.Arbitrary<Ev> = fc
  .record({ user, mint: fc.nat({ max: 2 }), isBuy: fc.constantFrom(0, 1, 0, 1, 2), sol: fc.boolean(), a: amount, b: amount, t: amount, fee, creatorFee: fee, ix: fc.constantFrom('buy', 'sell', 'buy_exact_quote_in', MULTI_HOP), how: shape, by: fc.nat() })
  .map((r) => {
    const whole = tradeEvent({ user: USERS[r.user] ?? ZERO32, mint: MINTS[r.mint] ?? ZERO32, isBuy: r.isBuy, quoteMint: r.sol ? ZERO32 : QUOTE, solAmount: r.a, quoteAmount: r.b, tokenAmount: r.t, fee: r.fee, creatorFee: r.creatorFee, ixName: r.ix });
    const { bytes, ok } = reshape(whole, r.how, r.by);
    return { bytes, ok: ok && r.isBuy !== 2, venue: 'pump' as const, user: r.user, multi: r.ix === MULTI_HOP, free: r.fee === 0n && r.creatorFee === 0n, completes: false };
  });
const poolEv: fc.Arbitrary<Ev> = fc.record({ buy: fc.boolean(), user, pool: fc.nat({ max: 2 }), a: amount, t: amount, ix: fc.constantFrom('buy_v2', 'buy_v2', MULTI_HOP), how: shape, by: fc.nat() }).map((r) => {
  const keys = { user: USERS[r.user] ?? ZERO32, pool: POOLS[r.pool] ?? ZERO32 };
  const whole = r.buy ? buyEvent({ ...keys, quoteAmountIn: r.a, baseAmountOut: r.t, ixName: r.ix }) : sellEvent({ ...keys, userQuoteAmountOut: r.a, baseAmountIn: r.t });
  return { ...reshape(whole, r.how, r.by), venue: 'pumpswap' as const, user: r.user, multi: r.buy && r.ix === MULTI_HOP, free: false, completes: false };
});
const LISTED: readonly (readonly [Venue, string])[] = [
  ...KNOWN_PUMP.map(([n]) => ['pump', n] as const),
  ...KNOWN_PUMPSWAP.map(([n]) => ['pumpswap', n] as const),
].filter(([v, n]) => !TRADE_NAMES[v].includes(n));
const plain = (bytes: Uint8Array, completes = false): Ev => ({ bytes, ok: false, venue: null, user: 0, multi: false, free: false, completes });
const COMPLETING: readonly string[] = ['CompleteEvent', 'PostCompleteBuyEvent'];
/** A listed event; the completing ones count in a pump.fun frame only (they are in pump.fun's list alone). */
const listed = (v: Venue, n: string): Ev => plain(knownEvent(v, n), v === 'pump' && COMPLETING.includes(n));
const otherEv: fc.Arbitrary<Ev> = fc.oneof(
  fc.constantFrom(...LISTED).map(([v, n]) => listed(v, n)),
  fc.constantFrom(...COMPLETING).map((n) => listed('pump', n)),
  fc.uint8Array({ minLength: 1, maxLength: 60 }).map((b) => plain(b)),
  fc.constant(plain(CPMM_SWAP)),
  fc.constant<Ev>({ ...plain(LAUNCHLAB_TRADE), venue: 'pump' }), // in a pump.fun frame it is a TradeEvent cut short
);
const event: fc.Arbitrary<Ev> = fc.oneof({ weight: 4, arbitrary: curveEv }, { weight: 4, arbitrary: poolEv }, { weight: 3, arbitrary: otherEv });

// ---------------------------------------------------------------- random trees

interface Tree {
  readonly program: Who;
  readonly body: readonly (Ev | Tree | 'odd')[];
}
const PROGRAMS_USED: readonly Who[] = ['pump', 'pump', 'pump', 'pumpswap', 'pumpswap', 'pumpswap', 'dflow', 'okx-router', 'jupiter-v6', 'pump-fees', 'spl-token', otherProgram(1)];
const { tree } = fc.letrec<{ tree: Tree }>((tie) => ({
  tree: fc.record({
    program: fc.constantFrom(...PROGRAMS_USED),
    body: fc.array(fc.oneof({ maxDepth: 4, withCrossShrink: true }, { weight: 5, arbitrary: event }, { weight: 1, arbitrary: fc.constant('odd' as const) }, { weight: 3, arbitrary: tie('tree') }), { maxLength: 4 }),
  }),
}));
const forest = fc.array(tree, { maxLength: 4 });

const isTree = (x: Ev | Tree | 'odd'): x is Tree => typeof x === 'object' && 'program' in x;
const render = (t: Tree): NoteItem => frame(t.program, t.body.map((x): NoteItem => (x === 'odd' ? dataLine(Uint8Array.of(1, 2), Uint8Array.of(3)) : isTree(x) ? render(x) : x.bytes)));
/**
 * The rules of s.20.5 over the forest itself, not over Frame.parent: the events of its venue frames that their venue's
 * decoder reads, in frame order then line order (R31), whether each keeps its size (L6: no completing event in its own
 * pump.fun frame), and whether the note is multi-hop (L2's three tests).
 */
function modelOf(trees: readonly Tree[]): { readonly legs: readonly { readonly e: Ev; readonly sized: boolean }[]; readonly multi: boolean } {
  const legs: { readonly e: Ev; readonly sized: boolean }[] = [];
  let multi = false;
  const walk = (t: Tree, underSwap: boolean): void => {
    const events = t.body.filter((x): x is Ev => x !== 'odd' && !isTree(x));
    const own = events.filter((e) => e.venue === t.program); // its venue's trade events, decoded or not
    const sized = !(t.program === 'pump' && events.some((e) => e.completes));
    legs.push(...own.filter((e) => e.ok).map((e) => ({ e, sized })));
    multi ||= (t.program === 'pump' && underSwap) || (t.program === 'pumpswap' && own.length >= 2) || own.some((e) => e.ok && e.multi);
    t.body.filter((x): x is Tree => x !== 'odd' && isTree(x)).forEach((x) => walk(x, underSwap || t.program === 'pumpswap'));
  };
  trees.forEach((t) => walk(t, false));
  return { legs, multi };
}

// ---------------------------------------------------------------- the rules, counted from the parsed frames

const discs = (rows: typeof KNOWN_PUMP, trade: boolean, v: Venue): ReadonlySet<string> => new Set(rows.filter(([n]) => TRADE_NAMES[v].includes(n) === trade).map(([, d]) => d));
const TRADE_DISCS: Readonly<Record<Venue, ReadonlySet<string>>> = { pump: discs(KNOWN_PUMP, true, 'pump'), pumpswap: discs(KNOWN_PUMPSWAP, true, 'pumpswap') };
const KNOWN_DISCS: Readonly<Record<Venue, ReadonlySet<string>>> = { pump: discs(KNOWN_PUMP, false, 'pump'), pumpswap: discs(KNOWN_PUMPSWAP, false, 'pumpswap') };

interface Count {
  trades: number;
  known: number;
  readonly unknown: { pump: number; pumpswap: number };
}
function countOf(frames: readonly Frame[]): Count {
  const c: Count = { trades: 0, known: 0, unknown: { pump: 0, pumpswap: 0 } };
  for (const f of frames) {
    if (f.program !== 'pump' && f.program !== 'pumpswap') {
      continue;
    }
    for (const d of f.data) {
      const disc = d.length >= 8 ? hexOf(d.subarray(0, 8)) : '';
      if (TRADE_DISCS[f.program].has(disc)) {
        c.trades += 1;
      } else if (KNOWN_DISCS[f.program].has(disc)) {
        c.known += 1;
      } else {
        c.unknown[f.program] += 1;
      }
    }
  }
  return c;
}
const ROUTERS: Readonly<Partial<Record<FrameProgram, FomoTrade['router']>>> = { dflow: 'dflow', 'okx-router': 'okx-router', 'jupiter-v6': 'jupiter-v6', pump: 'direct', pumpswap: 'direct' };

const TRADE_KEYS = ['decode', 'failed', 'family', 'late', 'legs', 'monoMs', 'overLimit', 'router', 'sigTag', 'slot', 'truncated', 'undecodedLegs', 'venue'];
const LEG_KEYS = ['hop', 'lamports', 'mint', 'newer', 'noUser', 'pool', 'quote', 'quoteAmount', 'side', 'sizeComplete', 'tokens', 'userTag', 'venue', 'zeroFee'];

/** What holds of every answer, whatever the input: the fields, the freeze, D13, and each leg's fields agreeing. */
function checkShape(t: FomoTrade): void {
  assert.deepEqual(Object.keys(t).sort(), TRADE_KEYS);
  assert.ok(isDeepFrozen(t), 'frozen through');
  // the legs' mints and pools taken out, nothing left is address-like and nothing is bytes (assertNoAddress takes plain data only)
  assertNoAddress({ ...t, legs: t.legs.map((l) => ({ ...l, mint: null, pool: null })) }, [], 'a fomo trade');
  assert.ok(Number.isInteger(t.undecodedLegs) && t.undecodedLegs >= 0);
  assert.ok(t.decode.decoded <= t.decode.legs && t.decode.decoded <= t.legs.length, 'decoded <= legs');
  assert.ok(t.venue.newer.pump + t.venue.newer.pumpswap >= t.legs.filter((l) => l.newer).length);
  assert.ok(new Set(t.legs.map((l) => l.hop)).size <= 1, 'one hop for the whole note');
  assert.equal(typeof t.overLimit, 'boolean');
  assert.ok(t.legs.length <= 32, 'P147');
  assert.ok(!t.overLimit || (t.legs.length === 0 && t.decode.legs === 1 && t.decode.decoded === 0 && !t.failed && t.family === 'pump'));
  for (const l of t.legs) {
    assert.deepEqual(Object.keys(l).sort(), LEG_KEYS);
    const pool = l.venue === 'pumpswap';
    assert.deepEqual([l.mint === null, l.pool !== null, l.quote === 'pending'], [pool, pool, pool], 'a pool leg has its pool and waits for its mint and quote');
    assert.ok([l.mint, l.pool].every((a) => a === null || base58Exact(a, 32) !== null));
    assert.equal(l.tokens !== null, l.sizeComplete);
    assert.equal(l.lamports !== null, l.sizeComplete && l.quote === 'sol', 'lamports only on a sized SOL leg');
    assert.equal(l.quoteAmount !== null, l.sizeComplete && l.quote !== 'sol');
    assert.ok(l.sizeComplete || !pool, 'only a pump.fun frame can complete a curve');
    assert.equal(l.userTag === null, l.noUser !== null, 'a tag, or why there is none');
    assert.ok(l.noUser !== 'router' || t.router === 'okx-router');
    assert.ok(!l.zeroFee || (!pool && l.hop === 'single'), 'zeroFee on single-hop curve legs only');
  }
}

/** s.20.4 and s.20.10 over a parsed note. */
function checkRules(t: FomoTrade, p: ParsedLogs, failed: boolean): void {
  const c = countOf(p.frames);
  const unknown = c.unknown.pump + c.unknown.pumpswap > 0;
  const family = p.broken ? 'unknown' : c.trades > 0 ? 'pump' : unknown || p.truncated ? 'unknown' : 'other';
  const first = p.frames.find((f) => f.depth === 1 && Object.hasOwn(ROUTERS, f.program));
  assert.deepEqual([t.family, t.router, t.truncated, t.failed], [family, first === undefined ? 'other' : ROUTERS[first.program], p.truncated, failed]);
  assert.deepEqual([t.venue.unknown, t.venue.known], [c.unknown, c.known]);
  if (failed) {
    assert.deepEqual([t.legs, t.decode], [[], { legs: 0, decoded: 0 }]);
    assert.ok(t.undecodedLegs <= c.trades);
    return;
  }
  assert.equal(t.legs.length + t.undecodedLegs, c.trades, 'legs + undecodedLegs = the trade discriminators in venue frames');
  assert.equal(t.decode.legs, family === 'pump' ? c.trades : family === 'unknown' ? 1 : 0);
  assert.equal(t.decode.decoded, t.legs.filter((l) => l.sizeComplete).length, 'every handed-out leg but a size-incomplete one is decoded');
}

/** A tagger that records its calls. */
function recorder(): { readonly tagger: Tagger; readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    tagger: {
      tag(domain: TagDomain, bytes: Uint8Array): Tag {
        const tag = TAGGER.tag(domain, bytes); // a TypeError for a bad domain or for what is no bytes
        calls.push(`${domain} ${hexOf(bytes)}`);
        return tag;
      },
    },
  };
}

describe('tradeOf over random frame trees, through the real decoder and parser', () => {
  it('the counts add up; family, router and DECODE are the rules\'; each leg agrees with itself; the tags are the legs\' on-curve users\'', () => {
    fc.assert(
      fc.property(forest, fc.constantFrom(false, false, false, true), fc.constantFrom(false, false, false, false, true), (trees, failed, broken) => {
        const n = note({ frames: trees.map(render), err: failed ? ERR_6001 : null, broken });
        const p = parseLogs(n.logs);
        assert.equal(p.broken, broken);
        const { tagger, calls } = recorder();
        const t = tradeOf(metaOf(n), p, tagger);
        checkShape(t);
        checkRules(t, p, failed);
        const model = modelOf(trees);
        const read = failed || broken ? [] : model.legs;
        assert.equal(t.legs.length, read.length, 'one leg for each event its venue\'s decoder reads');
        assert.equal(t.undecodedLegs, broken ? 0 : countOf(p.frames).trades - model.legs.length, 'the rest did not decode, in a failed note too (R26, R27)');
        const users = t.router === 'okx-router' ? [] : read.filter(({ e }) => e.user < ON_CURVE).map(({ e }) => `user ${hexOf(USERS[e.user] ?? ZERO32)}`);
        assert.deepEqual(calls.filter((c) => c.startsWith('user ')), users);
        assert.equal(calls.length, users.length + 1, 'and the signature, once');
        for (const [i, l] of t.legs.entries()) {
          const { e, sized } = read[i] ?? assert.fail('an event for the leg');
          assert.equal(l.noUser, t.router === 'okx-router' ? 'router' : e.user < ON_CURVE ? null : 'pda');
          assert.equal(l.venue, e.venue === 'pump' ? 'pump-curve' : 'pumpswap');
          assert.equal(l.hop, model.multi ? 'multi' : 'single', 'L2 over the whole note');
          assert.equal(l.sizeComplete, sized, 'L6 in its own frame');
          assert.equal(l.zeroFee, e.free && !model.multi, 'L8');
        }
      }),
    );
  });

  it('P147: over the limit exactly from the 33rd decoded trade of a successful note on, whatever did not decode beside them; then no user is tagged', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(
        fc.array(fc.oneof({ weight: 6, arbitrary: curveEv }, { weight: 4, arbitrary: poolEv }), { minLength: 0, maxLength: 60, size: 'max' }),
        fc.constantFrom(false, false, false, true),
        fc.constantFrom(null, 'top', 'okx-router' as const),
        (events, failed, under) => {
          const frames = events.map((e) => frame(e.venue ?? 'pump', [e.bytes]));
          const n = note({ frames: under === 'okx-router' ? [frame(under, frames)] : frames, err: failed ? ERR_6001 : null });
          const { tagger, calls } = recorder();
          const t = tradeOf(metaOf(n), parseLogs(n.logs), tagger);
          checkShape(t);
          const decoded = events.filter((e) => e.ok).length;
          const over = !failed && decoded > 32;
          assert.equal(t.overLimit, over);
          assert.equal(t.undecodedLegs, events.length - decoded);
          assert.equal(t.legs.length, failed || over ? 0 : decoded);
          if (over) {
            assert.deepEqual(calls, [`sig ${hexOf(metaOf(n).signatureBytes)}`]);
          }
          seen.add(over ? 'over' : failed && decoded > 32 ? 'failed over' : decoded >= 28 ? 'near' : 'under');
        },
      ),
      { numRuns: 300 },
    );
    assert.equal(seen.size, 4, `all four kinds came up: ${[...seen].join(', ')}`);
  });

  it('cut at any line: the same rules over the frames and events before the cut', () => {
    fc.assert(
      fc.property(forest, fc.nat(), fc.boolean(), (trees, at, failed) => {
        const frames = trees.map(render);
        const n = note({ frames, truncate: at % (noteLines(frames).length + 1), err: failed ? ERR_6001 : null });
        const p = parseLogs(n.logs);
        assert.deepEqual([p.truncated, p.broken], [true, false]);
        const t = tradeOf(metaOf(n), p, TAGGER);
        checkShape(t);
        checkRules(t, p, failed);
      }),
      { numRuns: 500 },
    );
  });

  it('the same note gives the same answer, and nothing it was given is changed', () => {
    fc.assert(
      fc.property(forest, (trees) => {
        const n = note({ frames: trees.map(render) });
        const p = parseLogs(n.logs);
        const meta = metaOf(n);
        const before = p.frames.map((f) => f.data.map((d) => hexOf(d)));
        const signature = hexOf(meta.signatureBytes);
        const t = tradeOf(meta, p, TAGGER);
        assert.deepEqual(tradeOf(meta, p, TAGGER), t);
        assert.deepEqual([p.frames.map((f) => f.data.map((d) => hexOf(d))), hexOf(meta.signatureBytes)], [before, signature]);
      }),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------- hostile inputs

type Hostile = 'proxy' | 'throwing-proxy' | 'detached' | 'subclass' | 'array' | 'null' | 'undefined' | 'number' | 'text' | 'dataview' | 'u16';
const HOSTILE: readonly Hostile[] = ['proxy', 'throwing-proxy', 'detached', 'subclass', 'array', 'null', 'undefined', 'number', 'text', 'dataview', 'u16'];
class Liar extends Uint8Array {
  override get length(): number {
    return 4_000_000_000;
  }
}
const boom = (): never => {
  throw new RangeError('a trap');
};
/** Built inside the property from its name, so a counterexample prints as text. */
function hostile(kind: Hostile, e: Ev): unknown {
  const b = e.bytes.slice();
  switch (kind) {
    case 'proxy':
      return new Proxy(b, {});
    case 'throwing-proxy':
      return new Proxy(b, { get: boom, getPrototypeOf: boom, has: boom, ownKeys: boom });
    case 'detached':
      b.buffer.transfer();
      return b;
    case 'subclass':
      return new Liar(b);
    case 'array':
      return [...b];
    case 'null':
      return null;
    case 'undefined':
      return undefined;
    case 'number':
      return 7;
    case 'text':
      return 'bddb7fd34ee661ee';
    case 'dataview':
      return new DataView(b.buffer);
    case 'u16':
      return new Uint16Array(4);
  }
}
const NAMES: readonly FrameProgram[] = ['pump', 'pump', 'pump', 'pumpswap', 'pumpswap', 'pumpswap', 'dflow', 'okx-router', 'jupiter-v6', 'pump-fees', 'token-2022', 'other'];
const oddNumber = fc.oneof(fc.integer({ min: -2, max: 12 }), fc.constantFrom(Number.NaN, 0.5, Number.POSITIVE_INFINITY, -1, 2 ** 31, Number.MAX_SAFE_INTEGER));
interface HostileFrame {
  readonly program: FrameProgram;
  readonly depth: number;
  readonly parent: number | null;
  readonly topIndex: number;
  readonly data: readonly (readonly [Ev, Hostile | 'whole'])[];
  readonly oddData: number;
}
const hostileFrame: fc.Arbitrary<HostileFrame> = fc.record({
  program: fc.constantFrom(...NAMES),
  depth: fc.oneof(fc.constant(1), oddNumber),
  parent: fc.oneof(fc.constant(null), fc.integer({ min: 0, max: 6 }), oddNumber),
  topIndex: oddNumber,
  data: fc.array(fc.tuple(event, fc.constantFrom<Hostile | 'whole'>('whole', 'whole', 'whole', ...HOSTILE)), { maxLength: 3 }),
  oddData: oddNumber,
});
const hostileLogs = fc.record({ frames: fc.array(hostileFrame, { maxLength: 7 }), truncated: fc.boolean(), broken: fc.constantFrom(false, false, false, true), unknownLines: oddNumber });
const parsedOf = (h: { readonly frames: readonly HostileFrame[]; readonly truncated: boolean; readonly broken: boolean; readonly unknownLines: number }): ParsedLogs => ({
  frames: h.frames.map((f) => ({ ...f, data: f.data.map(([e, k]) => (k === 'whole' ? e.bytes : (hostile(k, e) as Uint8Array))) })),
  firstFailure: null,
  truncated: h.truncated,
  broken: h.broken,
  unknownLines: h.unknownLines,
});

function answer(p: ParsedLogs, failed: boolean, tagger: Tagger = TAGGER): FomoTrade {
  const n = note({ err: failed ? ERR_6001 : null });
  try {
    return tradeOf(metaOf(n), p, tagger);
  } catch (e) {
    assert.fail(`tradeOf threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
  }
}

describe('tradeOf over hostile ParsedLogs and payloads', () => {
  it('a parent that points at itself, forward, in a circle or nowhere ends the walk up (a hang is stopped by the file\'s time limit)', () => {
    const curve = tradeEvent();
    const f = (program: FrameProgram, parent: number | null, data: readonly Uint8Array[] = [curve]): Frame => ({ program, depth: 2, parent, topIndex: 0, data, oddData: 0 });
    const logs = (...frames: readonly Frame[]): ParsedLogs => ({ frames, firstFailure: null, truncated: false, broken: false, unknownLines: 0 });
    for (const p of [
      logs(f('pump', 0)),
      logs(f('pump', 1), f('pump', 0)),
      logs(f('pump', 1), f('dflow', 2), f('other', 0)),
      logs(f('pump', 99)),
      logs(f('pump', -1)),
      logs(f('pump', Number.NaN)),
      logs(f('pump', 0.5), f('dflow', 1)),
    ]) {
      const t = answer(p, false);
      checkShape(t);
      assert.equal(t.legs.length, p.frames.filter((x) => x.program === 'pump').length);
    }
  });

  it('never throws, always ends, always answers in shape; the counts still add up', () => {
    fc.assert(
      fc.property(hostileLogs, fc.boolean(), (h, failed) => {
        const t = answer(parsedOf(h), failed);
        checkShape(t);
        if (h.broken) {
          assert.deepEqual([t.family, t.router, t.legs, t.undecodedLegs, t.decode], ['unknown', 'other', [], 0, { legs: failed ? 0 : 1, decoded: 0 }]);
        } else if (failed) {
          assert.deepEqual([t.legs, t.decode], [[], { legs: 0, decoded: 0 }]);
        } else {
          // the whole payloads alone are countable here: a hostile one is a leg, undecoded or unknown, never lost
          const venue = h.frames.filter((x) => x.program === 'pump' || x.program === 'pumpswap');
          const lines = venue.reduce((k, x) => k + x.data.length, 0);
          assert.equal(t.legs.length + t.undecodedLegs + t.venue.unknown.pump + t.venue.unknown.pumpswap + t.venue.known, lines);
          const whole = venue.reduce((k, x) => k + x.data.filter(([e, how]) => how === 'whole' && e.ok && e.venue === x.program).length, 0);
          assert.ok(t.legs.length >= whole);
        }
      }),
    );
  });

  it('a tagger that refuses at any of its calls: its own error, and no other, leaves tradeOf', () => {
    fc.assert(
      fc.property(hostileLogs, fc.nat({ max: 8 }), (h, at) => {
        const refusal = new TypeError('a tag covers 1 to 64 bytes');
        let calls = 0;
        const tagger: Tagger = {
          tag(domain: TagDomain, bytes: Uint8Array): Tag {
            calls += 1;
            if (calls === at + 1) {
              throw refusal;
            }
            return TAGGER.tag(domain, bytes);
          },
        };
        const n = note();
        let t: FomoTrade | null = null;
        try {
          t = tradeOf(metaOf(n), parsedOf(h), tagger);
        } catch (e) {
          assert.ok(e === refusal, `another error: ${String(e)}`);
        }
        assert.equal(t === null, calls > at, 'refused exactly when the tagger refused');
      }),
      { numRuns: 500 },
    );
  });

  it('no address of the inputs leaves but the legs\' mints and pools (D13): users and quote mints in no string of the answer', () => {
    const secret = [...USERS, QUOTE].map((k) => addr(k));
    const allowed = new Set<Address>([...MINTS, ...POOLS].map((k) => addr(k)));
    fc.assert(
      fc.property(hostileLogs, (h) => {
        const t = answer(parsedOf(h), false);
        const text = JSON.stringify(t, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
        assert.ok(!secret.some((a) => text.includes(a)));
        for (const l of t.legs) {
          assert.ok(allowed.has(l.mint ?? l.pool ?? assert.fail('a mint or a pool')), 'a mint or a pool of the inputs');
        }
      }),
      { numRuns: 300 },
    );
  });
});
