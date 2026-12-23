// C61's property (step 3g-7; PHASE3_DESIGN s.20.12, last bullet): over random notes of every shape, nothing 3g hands on for
// writing or alerting holds a third party's address, signature or payload byte. Written before the code (D14).
// - The notes: random synthetic users, mints, pools, signatures and payload bytes; every router; failed, truncated,
//   broken, multi-hop and non-SOL shapes; zero-fee, completing, shared-account, newer, unknown, foreign and odd-data
//   ones; copies, notes far ahead and far behind, notes that cannot be read; lines and errors that name an address.
// - The objects: every IngestCounts (ticks and pool reads), every GapEvent handed to the flow book or still open (its
//   mint removed), minuteRecordOf of every snapshot (its mint removed, and with it allowed), StreamAudit, AuditSegment,
//   readings(), FomoSignal; and beside the list AnchorReading and Baselines, which 3h's health is to show.
// - Each passes assertNoAddress(x, [], ...), and tests/unit/ingest/leak-scan.ts finds nothing in it: no raw bytes, no
//   window of any secret in any of s.5.9's forms, no tag (a 22-character tag is under the address scan's 32), and every
//   string in it is one of the design's own codes.
// Planted bugs (s.20.19): a user tag or a mint in IngestCounts; a payload byte list in a gap; the signature in a segment.
// The canaries below show that the checker names each form.
//
// Readings, for the main session to answer:
// - R156 (leak-scan.ts) windows that read as a number under 39 digits are not searched as decimals.
// - R157 "numbers, codes and program-name labels only" (s.20.12) is taken at its word: every string value is one of the
//   codes and names s.20.1 lists, so a new code must be added here too, in the same reviewed change (3h-1 added
//   `note-undecoded`, made here by the shapes 'unknown-event' and 'cut-event'; s.21.20's P147 `over-limit`, made by 'many').
// Changed for review R4 part 1 (s.21.20), before its code: a note of 33 trades, a pool that is not its coin's canonical one,
// the windows' left-out counts, and good audits in the second hour, without which it gives no reading (P144).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { SigEntry } from '../../../src/chain/decode.ts';
import type { LogsNote } from '../../../src/chain/ws.ts';
import { AddressError, assertNoAddress } from '../../../src/core/redact.ts';
import type { Address, Slot } from '../../../src/core/solana.ts';
import { anchorOf, createBaselines, createFomoSignal, ratioBps, type AuditResult } from '../../../src/fomo/anchors.ts';
import { minuteRecordOf } from '../../../src/fomo/flow.ts';
import type { GapEvent } from '../../../src/ingest/gaps.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import {
  CPMM_SWAP,
  DFLOW_LINE,
  DFLOW_TWO_PART,
  ERR_6001,
  LAUNCHLAB_TRADE,
  MULTI_HOP,
  accInit,
  addr,
  buyEvent,
  concat,
  curveTrade,
  frame,
  knownEvent,
  logLine,
  note,
  otherProgram,
  poolTrade,
  sellEvent,
  synth,
  synthOffCurve,
  synthOnCurve,
  synthSig,
  topLevel,
  tradeEvent,
  venueFrame,
  type NoteItem,
} from '../../unit/fomo/flow-fixtures.ts';
import { leaksIn, stringsIn, written, type LeakForm, type Secret } from '../../unit/ingest/leak-scan.ts';
import { canonicalCreator } from '../../unit/ingest/notes-fixtures.ts';
import { Reader, SPAN, T0, TAGGER, slotAt, type PoolAnswer } from '../../unit/ingest/replay-fixtures.ts';
import { stats } from '../../unit/ingest/stream-fixtures.ts';
import { buildSwapPool } from '../../unit/venues/layouts.ts';

// ---------------------------------------------------------------- random notes

const ROUTERS = ['dflow', 'okx-router', 'jupiter-v6', 'direct', 'other'] as const;
const SHAPES = [
  'curve', 'curve-other-quote', 'curve-multi', 'curve-no-fee', 'curve-complete', 'curve-shared', 'curve-newer',
  'pool-buy', 'pool-sell', 'pool-multi', 'route', 'two-legs', 'unknown-event', 'cut-event', 'foreign', 'odd-data', 'no-venue', 'many',
] as const;
const FATES = ['ok', 'ok', 'ok', 'failed', 'truncated', 'broken', 'copy', 'ahead', 'stale', 'bad-signature', 'bad-lines'] as const;
/** What a pool's read answers: the pool, one quoted in another token, one that is not canonical, or what cannot be used. */
const POOLS = ['sol', 'other-quote', 'not-canonical', 'none', 'wrong-owner', 'newer', 'short'] as const;

interface Spec {
  readonly router: (typeof ROUTERS)[number];
  readonly shape: (typeof SHAPES)[number];
  readonly fate: (typeof FATES)[number];
  readonly coin: number;
  readonly user: number;
  readonly bytes: Uint8Array;
}
const specArb: fc.Arbitrary<Spec> = fc.record({
  router: fc.constantFrom(...ROUTERS),
  shape: fc.constantFrom(...SHAPES),
  fate: fc.constantFrom(...FATES),
  coin: fc.integer({ min: 0, max: 11 }),
  user: fc.integer({ min: 0, max: 30 }),
  bytes: fc.uint8Array({ minLength: 40, maxLength: 120 }),
});
/** Every router with every shape, then every fate: 122 notes, the same in every run. */
const EVERY: readonly Spec[] = [
  ...ROUTERS.flatMap((router, r) => SHAPES.map((shape, s): Spec => ({ router, shape, fate: 'ok', coin: (r + s) % 12, user: (3 * r + s) % 31, bytes: concat(synth('bytes', 40 * r + s), synth('bytes', 1_000 + s)) }))),
  ...FATES.slice(3).flatMap((fate, f) => (['curve', 'pool-buy', 'unknown-event', 'route'] as const).map((shape, s): Spec => ({ router: ROUTERS[(f + s) % 5] ?? 'direct', shape, fate, coin: f + s, user: f, bytes: synth('bytes', 2_000 + 10 * f + s) }))),
];

/** Turns specs into notes, and writes down every secret put into them. */
class Maker {
  readonly secrets: Secret[] = [];
  readonly tags = new Set<string>();
  readonly page: SigEntry[] = [];
  readonly pools = new Map<Address, PoolAnswer>();
  readonly #name: string;
  #n = 0;
  #seq = 0;
  #last: LogsNote | null = null;

  constructor(name: string) {
    this.#name = name;
  }
  #keep(what: Secret['what'], bytes: Uint8Array): Uint8Array {
    this.secrets.push({ what, bytes });
    if (what === 'user' || what === 'signature') {
      this.tags.add(TAGGER.tag(what === 'user' ? 'user' : 'sig', bytes));
    }
    return bytes;
  }
  #mint = (i: number): Uint8Array => this.#keep('mint', synth(`c61-${this.#name}-mint`, i));
  #user = (i: number): Uint8Array => this.#keep('user', synthOnCurve(`c61-${this.#name}-user`, i));
  #event = (b: Uint8Array): Uint8Array => this.#keep('payload', b);
  #pool(i: number): Uint8Array {
    const key = this.#keep('pool', synth(`c61-${this.#name}-pool`, i));
    const kind = POOLS[i % POOLS.length] ?? 'none';
    const quoteMint = kind === 'other-quote' ? this.#keep('mint', synth('c61-quote', i)) : undefined;
    const data = kind === 'none' ? null : buildSwapPool(kind === 'newer' ? 330 : kind === 'short' ? 100 : 301, { baseMint: this.#mint(i), index: kind === 'not-canonical' ? 1 : 0, creator: canonicalCreator(this.#mint(i)), ...(quoteMint === undefined ? {} : { quoteMint }) });
    this.pools.set(addr(key), { pool: addr(key), owner: kind === 'none' ? null : kind === 'wrong-owner' ? addr(synth('c61-owner', i)) : PROGRAMS.pumpswap, data });
    return key;
  }

  #venue(s: Spec): readonly NoteItem[] {
    const { coin, bytes } = s;
    const user = this.#user(s.user);
    const amount = 1n + BigInt(bytes[0] ?? 0) * 7_000_001n;
    const curve = (o: Parameters<typeof tradeEvent>[0] = {}): Uint8Array => this.#event(tradeEvent({ mint: this.#mint(coin), user, solAmount: amount, tokenAmount: amount * 3n, isBuy: (bytes[1] ?? 0) % 2, ...o }));
    const buy = (ixName: string, i = coin): Uint8Array => this.#event(buyEvent({ pool: this.#pool(i), user, quoteAmountIn: amount, baseAmountOut: amount * 5n, ixName }));
    const sell = (i = coin): Uint8Array => this.#event(sellEvent({ pool: this.#pool(i), user, baseAmountIn: amount, userQuoteAmountOut: amount }));
    switch (s.shape) {
      case 'curve':
        return [accInit('pump'), curveTrade(curve())];
      case 'curve-other-quote':
        return [curveTrade(curve({ solAmount: 0n, quoteMint: this.#keep('mint', synth('c61-quote', coin)), quoteAmount: amount }))];
      case 'curve-multi':
        return [curveTrade(curve({ ixName: MULTI_HOP }))];
      case 'curve-no-fee':
        return [curveTrade(curve({ fee: 0n, creatorFee: 0n }))];
      case 'curve-complete':
        return [curveTrade(curve({ isBuy: 1 }), this.#event(knownEvent('pump', 'CompleteEvent')))];
      case 'curve-shared':
        return [curveTrade(curve({ user: this.#keep('user', synthOffCurve('c61-shared', s.user)) }))];
      case 'curve-newer':
        return [curveTrade(this.#event(concat(curve(), bytes)))];
      case 'pool-buy':
        return [poolTrade(buy('buy_v2'))];
      case 'pool-sell':
        return [poolTrade(sell())];
      case 'pool-multi':
        return [poolTrade(buy(MULTI_HOP), buy(MULTI_HOP, coin + 1))];
      case 'route':
        return [poolTrade(sell(), curveTrade(curve({ isBuy: 1, ixName: MULTI_HOP })))];
      case 'two-legs':
        return [curveTrade(curve()), poolTrade(buy('buy'))];
      case 'unknown-event':
        return [venueFrame('pump', [this.#event(bytes)]), venueFrame('pumpswap', [this.#event(Uint8Array.from(bytes).reverse())])];
      case 'cut-event':
        return [curveTrade(this.#event(curve().slice(0, 150)))];
      case 'foreign':
        return [frame(otherProgram(coin), [this.#event(CPMM_SWAP), this.#event(LAUNCHLAB_TRADE), this.#event(bytes)])];
      case 'odd-data':
        return [frame('dflow', [DFLOW_LINE, DFLOW_TWO_PART, { data: [this.#event(bytes), user] }]), curveTrade(curve())];
      case 'no-venue':
        return [frame(otherProgram(coin), [this.#event(bytes)])];
      case 'many': {
        const event = curve();
        return Array.from({ length: 33 }, () => curveTrade(event)); // one more than is read (P147)
      }
    }
  }

  /** The note of a spec around `slot`; its lines also name the user and a mint in words. */
  make(s: Spec, slot: bigint): LogsNote {
    this.#seq += 1;
    if (s.fate === 'copy' && this.#last !== null) {
      return Object.freeze({ ...this.#last, seq: this.#seq });
    }
    this.#n += 1;
    const user = addr(this.#user(s.user));
    const inside = [logLine(`${user} trades ${addr(this.#mint(s.coin))}`), ...this.#venue(s)];
    const wrapped = s.router === 'direct' ? this.#venue(s) : [frame(s.router === 'other' ? otherProgram(50 + s.coin) : s.router, inside, s.fate === 'failed' ? { failed: `for ${user}` } : 'success')];
    this.#keep('program', synth('program', 50 + s.coin));
    const at = s.fate === 'ahead' ? slot + 400n : s.fate === 'stale' ? slot - 400n : slot;
    const signature = this.#keep('signature', synthSig(`c61-${this.#name}`, this.#n));
    const n = note({
      frames: topLevel(...wrapped),
      seq: this.#seq,
      slot: at,
      signature,
      err: s.fate === 'failed' ? ((s.bytes[2] ?? 0) % 2 === 0 ? ERR_6001 : { InstructionError: [1, { BorshIoError: user }] }) : null,
      broken: s.fate === 'broken',
      ...(s.fate === 'truncated' ? { truncate: 6 + ((s.bytes[3] ?? 0) % 8) } : {}),
    });
    this.page.unshift(Object.freeze({ signature: n.signature, slot: n.slot, err: n.err, hasMemo: true, blockTimeSec: 1_790_000_000 + 2 * this.#n, status: 'confirmed' as const, txIndex: 0 }));
    if (s.fate === 'bad-signature') {
      return Object.freeze({ ...n, signature: `${n.signature.slice(0, 60)}0` as LogsNote['signature'] });
    }
    if (s.fate === 'bad-lines') {
      return Object.freeze({ ...n, logs: Object.freeze([...n.logs, `Program data: ${user}`]) as unknown as LogsNote['logs'] });
    }
    this.#last = n;
    return n;
  }
}

// ---------------------------------------------------------------- the run

interface Out {
  readonly label: string;
  readonly x: unknown;
}
interface Run {
  readonly outs: readonly Out[];
  /** Each minute record as it is, with its own mint. */
  readonly records: readonly { readonly mint: Address; readonly x: unknown }[];
  readonly maker: Maker;
  readonly gapCodes: ReadonlySet<string>;
}
const HOUR = 3_600_000;
/** A whole UTC hour. */
const UTC0 = 497_300 * HOUR;
const noMint = ({ mint: _mint, ...rest }: GapEvent): unknown => rest;
/** An audit that saw all of 200 (P144: an hour is learned with three of them). */
const GOOD: AuditResult = Object.freeze({
  stream: Object.freeze({ monoMs: T0, fromSlot: slotAt(T0), toSlot: slotAt(T0 + SPAN), expected: 200, seen: 200, coverageBps: 10_000 as never, skipped: null }),
  signerRatioBps: 8_700 as never,
  feeRatioBps: 10_300 as never,
});

function run(name: string, specs: readonly Spec[]): Run {
  const maker = new Maker(name);
  const reader = new Reader();
  const outs: Out[] = [];
  const records: { mint: Address; x: unknown }[] = [];
  const baselines = createBaselines();
  const signal = createFomoSignal();
  const put = (label: string, x: unknown): void => {
    outs.push({ label, x });
  };
  const ticks = Math.ceil(specs.length / 4) + 16;
  for (let i = 0; i <= ticks; i += 1) {
    const m = T0 + i * SPAN;
    const notes = specs.slice(4 * i, 4 * i + 4).map((s: Spec) => maker.make(s, slotAt(m) - 3n));
    const down = i === 7;
    // drops, a refused frame, a lost subscription for 30 s and more, a dropped connection
    const s = stats({ state: down ? 'backoff' : 'live', logs: { sheds: i > 5 ? 2 : 0, dropped: i > 9 ? 40 : 0, late: i > 10 ? 1 : 0, live: down || (i > 11 && i < 20) ? 0 : 1 }, dropped: { oversize: i > 8 ? 1 : 0, malformed: i > 12 ? 3 : 0 } });
    const c = reader.tick(m, notes, s);
    reader.learn(m, i % 5 === 4 ? 'failed' : maker.pools);
    put('gaps open', reader.ingest.ledger().open().map(noMint));
    for (const mint of i % 3 === 0 || i === ticks ? reader.flow.mints() : []) {
      const snapshot = reader.snapshot(mint, m);
      assert.ok(snapshot !== null);
      const record = minuteRecordOf(snapshot);
      const { mint: own, ...rest } = record;
      assert.equal(own, mint);
      put('minute record', rest);
      records.push({ mint, x: record });
    }
    const minute = UTC0 + i * 60_000;
    baselines.minute(minute, { markerNotes: c.markerNotes, liveMs: 60_000, decode: c.decode, signalOpen: false });
    let audit: AuditResult | null = null;
    if (i % 4 === 3) {
      reader.audit(m, maker.page);
      const [marker, signer, fee] = (['marker', 'signer', 'fee-account'] as const).map((a) => anchorOf(a, maker.page, m));
      assert.ok(marker !== undefined && signer !== undefined && fee !== undefined);
      put('anchors', [marker, signer, fee]);
      audit = { signerRatioBps: ratioBps(signer, marker), feeRatioBps: ratioBps(fee, marker), stream: reader.audits.at(-1) as (typeof reader.audits)[number] };
      baselines.audit(minute, audit);
    }
    const open = reader.ingest.ledger().open().find((g: GapEvent) => g.code === 'logs-missing');
    const now = baselines.current(minute);
    put('baselines', now);
    put('fomo signal', signal.step({ monoMs: m, streamLive: !down, markerNotes: c.markerNotes, logsMissingSince: open?.fromMono ?? null, baselines: now, audit }));
  }
  for (let i = ticks + 1; i <= 130; i += 1) {
    baselines.minute(UTC0 + i * 60_000, { markerNotes: 200, liveMs: 60_000, decode: { legs: 100, decoded: 99 }, signalOpen: false });
    if (i % 5 === 0) {
      baselines.audit(UTC0 + i * 60_000, GOOD);
    }
  }
  put('readings', baselines.readings());
  reader.counts.forEach((c) => put('counts', c));
  reader.audits.forEach((a) => put('stream audit', a));
  reader.segments.forEach((s) => put('audit segment', s));
  reader.gaps.forEach((g: GapEvent) => put('gap event', noMint(g)));
  return { outs, records, maker, gapCodes: new Set(reader.gaps.map((g: GapEvent) => g.code)) };
}

/** Every code and name a 3g output may hold (s.20.1; R157). */
const CODES: ReadonlySet<string> = new Set([
  'seq-jump', 'new-round', 'new-generation', 'shed', 'malformed', 'late-id', 'queue-dropped', 'oversize', 'logs-missing', 'stream-down',
  'note-unreadable', 'stale-note', 'ahead-note', 'note-broken', 'note-truncated', 'note-undecoded', 'over-limit', 'dedupe-overflow', 'pool-unresolved', 'mint-evicted',
  'gap-free', 'audited', 'pending', 'hard-gap', 'open-gap', 'slot-unknown', 'unaudited', 'too-few', 'coverage-low',
  'feed-unknown', 'page-short', 'unread', 'marker', 'signer', 'fee-account',
  'marker-silent', 'rate-low', 'ratio-moved', 'rate-unproven', 'drops-unmeasured',
]);

function clean(r: Run): void {
  for (const { label, x } of r.outs) {
    assertNoAddress(x, [], label);
    assert.deepEqual(leaksIn(x, r.maker.secrets, r.maker.tags), [], label);
    assert.deepEqual(stringsIn(x).filter((s: string) => !CODES.has(s)), [], `${label}: codes only`);
  }
  for (const { mint, x } of r.records) {
    assertNoAddress(x, [mint], 'a minute record');
    assert.throws(() => assertNoAddress(x, [], 'a minute record'), AddressError, 'its mint is there, and only allowed');
    assert.deepEqual(leaksIn(x, r.maker.secrets, r.maker.tags, [mint]), [], 'a minute record with its mint');
  }
}

describe('C61: nothing 3g hands on holds an address, a signature or a payload (s.20.12)', () => {
  it('every router with every shape, and every fate: each kind of object is there, and clean (P: a user tag or a mint in IngestCounts; a payload byte list in a gap; the signature in a segment)', () => {
    const r = run('every', EVERY);
    clean(r);
    const labels = new Map<string, number>();
    r.outs.forEach((o: Out) => labels.set(o.label, (labels.get(o.label) ?? 0) + (Array.isArray(o.x) ? o.x.length : 1)));
    for (const l of ['counts', 'gap event', 'gaps open', 'minute record', 'stream audit', 'audit segment', 'anchors', 'baselines', 'fomo signal', 'readings']) {
      assert.ok((labels.get(l) ?? 0) > 0, `the run makes a ${l}`);
    }
    const sum = (of: (c: Reader['counts'][number]) => number): number => r.outs.filter((o: Out) => o.label === 'counts').reduce((n: number, o: Out) => n + of(o.x as Reader['counts'][number]), 0);
    const seen = {
      ...Object.fromEntries((['dflow', 'okx-router', 'jupiter-v6', 'direct', 'other'] as const).map((k) => [k, sum((c) => c.router[k])])),
      failed: sum((c) => c.failed), truncated: sum((c) => c.truncated), broken: sum((c) => c.broken), duplicates: sum((c) => c.duplicates), ahead: sum((c) => c.ahead), stale: sum((c) => c.stale), unreadable: sum((c) => c.unreadable),
      multi: sum((c) => c.legs.multi), nonSol: sum((c) => c.legs.nonSol), zeroFee: sum((c) => c.legs.zeroFee), pda: sum((c) => c.legs.noUserPda), shared: sum((c) => c.legs.noUserRouter), incomplete: sum((c) => c.legs.sizeIncomplete),
      resolved: sum((c) => c.legs.resolved), unresolved: sum((c) => c.legs.unresolved), oddData: sum((c) => c.oddData), unknown: sum((c) => c.venue.unknown.pump + c.venue.unknown.pumpswap), newer: sum((c) => c.venue.newer.pump + c.venue.newer.pumpswap),
      overLimit: sum((c) => c.overLimit), foreign: sum((c) => c.legs.foreign),
    };
    assert.deepEqual(Object.entries(seen).filter(([, n]) => !(n > 0)), [], 'every shape reached the reader');
    for (const code of ['shed', 'late-id', 'queue-dropped', 'oversize', 'malformed', 'logs-missing', 'stream-down', 'note-unreadable', 'stale-note', 'ahead-note', 'note-broken', 'note-truncated', 'note-undecoded', 'over-limit', 'pool-unresolved']) {
      assert.ok(r.gapCodes.has(code), `a ${code} gap`);
    }
    assert.ok(r.records.length > 20 && r.maker.tags.size > 100);
    const windows = r.records.flatMap((x) => (x.x as { readonly windows: readonly { readonly unsizedLegs: number; readonly leftOutLegs: number }[] }).windows);
    assert.ok(windows.some((w) => w.unsizedLegs > 0) && windows.some((w) => w.leftOutLegs > 0), 'a record with left-out legs (P149)');
    assert.ok(leaksIn(r.records[0]?.x, r.maker.secrets).includes('mint as base58'), 'not allowed, its mint is found');
  });

  it('random notes: every object is clean', () => {
    let i = 0;
    fc.assert(
      fc.property(fc.array(specArb, { minLength: 12, maxLength: 60, size: 'max' }), (specs: Spec[]) => {
        i += 1;
        clean(run(`random-${String(i)}`, specs));
      }),
      { numRuns: 25, endOnFailure: true }, // the seed says which; shrinking whole runs takes minutes
    );
  });
});

describe('the checker finds each form (canaries)', () => {
  const maker = new Maker('canary');
  for (const [i, shape] of (['curve', 'pool-buy', 'unknown-event'] as const).entries()) {
    maker.make({ router: 'dflow', shape, fate: 'ok', coin: i, user: i, bytes: concat(synth('canary-bytes', i), synth('canary-bytes', 9)) }, slotAt(T0) as bigint);
  }
  const { secrets, tags } = maker;
  const reader = new Reader();
  const counts = reader.tick(T0);
  const gap: GapEvent = { code: 'shed', fromMono: T0, toMono: T0 + 250, count: 1, fromSlot: slotAt(T0), toSlot: (slotAt(T0) + 300n) as Slot, mint: null };
  const segment = { monoMs: T0, lowerSlot: slotAt(T0), upperSlot: slotAt(T0), holeBefore: false, entries: [{ slot: slotAt(T0), seen: true }] };
  const FORMS: readonly LeakForm[] = ['base58', 'base64', 'base64url', 'hex', 'byte-list', 'decimal-be', 'decimal-le'];
  const first = (what: Secret['what']): Uint8Array => secrets.find((s: Secret) => s.what === what)?.bytes ?? assert.fail(what);
  /** A 32-byte part: the key, or a window inside a signature or payload whose bytes are not mostly zeros. */
  const part = (what: Secret['what']): Uint8Array => {
    const b = first(what);
    return b.length === 32 ? b : what === 'signature' ? b.subarray(17, 49) : b.subarray(8, 40);
  };

  it('clean objects are clean, amounts of any size a window can hold included', () => {
    const big = { a: 2n ** 64n - 1n, b: 30_000n * (2n ** 64n - 1n), c: -(2n ** 80n), d: [1, 2, 3], e: Array.from({ length: 31 }, () => 255), f: 'gap-free' };
    for (const x of [counts, gap, segment, big]) {
      assert.deepEqual(leaksIn(x, secrets, tags), []);
    }
  });

  for (const what of ['user', 'mint', 'pool', 'signature', 'payload'] as const) {
    it(`a ${what} is named in every form, as a value, inside a longer text, as a key, in upper-case hex and as bytes`, () => {
      const b = part(what);
      const has = (x: unknown, form: LeakForm): void => assert.ok(leaksIn(x, secrets, tags).includes(`${what} as ${form}`), `${what} as ${form}`);
      for (const form of FORMS) {
        const text = written(b, form);
        has({ ...counts, router: { ...counts.router, dflow: text } }, form);
        has({ ...gap, note: `x:${text}!` }, form);
        has({ ...segment, entries: [...segment.entries, { slot: slotAt(T0), [text]: true }] }, form);
      }
      has({ ...counts, x: written(b, 'hex').toUpperCase() }, 'hex');
      has({ ...gap, count: [...b] }, 'byte-list');
      has({ ...gap, count: { ...[...b] } }, 'byte-list');
      has({ ...gap, count: [...b].map(BigInt) }, 'byte-list');
      has({ ...gap, count: [7, ...b, 7, 'x'] }, 'byte-list');
      has({ ...gap, x: [...b].join(' ') }, 'byte-list');
      has({ ...segment, upperSlot: BigInt(written(b, 'decimal-be')) }, 'decimal-be');
      has({ ...segment, upperSlot: BigInt(written(b, 'decimal-le')) }, 'decimal-le');
      assert.deepEqual(leaksIn({ ...counts, x: b }, secrets, tags), ['raw bytes']);
      assert.deepEqual(leaksIn({ ...counts, x: b.slice().buffer }, secrets, tags), ['raw bytes']);
    });
  }

  it('a whole signature and a whole payload are named in every form', () => {
    for (const what of ['signature', 'payload'] as const) {
      for (const form of FORMS) {
        assert.ok(leaksIn({ ...counts, x: written(first(what), form) }, secrets, tags).includes(`${what} as ${form}`), `the whole ${what} as ${form}`);
      }
    }
  });

  it('a tag, an unknown run, a list of 32 bytes that is nobody\'s, and what is not plain data are named; the allowed mint is not', () => {
    const tag = TAGGER.tag('user', first('user'));
    assert.deepEqual(leaksIn({ ...counts, x: tag }, secrets, tags), ['tag']);
    assert.deepEqual(leaksIn({ ...counts, [tag]: 1 }, secrets, tags), ['tag']);
    assertNoAddress({ ...counts, x: tag }, [], 'a tag passes the address scan'); // why the tag check is here
    assert.deepEqual(leaksIn({ x: 'q'.repeat(32) }, secrets, tags), ['unexplained run']);
    assert.deepEqual(leaksIn({ x: Array.from({ length: 32 }, () => 1) }, secrets, tags), ['unexplained run']);
    assert.deepEqual(leaksIn({ x: 10n ** 38n }, secrets, tags), ['unexplained run']);
    assert.deepEqual(leaksIn({ x: new Map() }, secrets, tags), ['not plain data']);
    const mint = addr(first('mint'));
    assert.deepEqual(leaksIn({ mint }, secrets, tags, [mint]), []);
    assert.ok(leaksIn({ mint: `${mint} ` }, secrets, tags, [mint]).includes('mint as base58'), 'allowed as the whole value only');
    assert.ok(leaksIn({ mint: addr(first('pool')) }, secrets, tags, [mint]).includes('pool as base58'), 'another address is not');
    assert.deepEqual(stringsIn({ a: ['x', { b: 'y' }], c: 1n }), ['x', 'y']);
  });
});
