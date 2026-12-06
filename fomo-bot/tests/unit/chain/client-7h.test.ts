// The read client's step 7h-3 methods (docs/CHAIN_DESIGN.md s.30.2, s.30.3, s.30.4b and s.33): signatures,
// transaction, simulate and programAccounts. What each sends, the budget asked and settled, the slot feed:
// simulate and program accounts judged and reported (their mark raised as far as the feed accepts),
// signatures and transaction never reported and never moving the mark, a transaction far above the feed
// refused. A builder's refusal is the `our-bug` result before anything is sent (review AD, risk 5).
// getProgramAccounts is never P0. apiVersion fires once per new version, at most 8 in a process. No
// address reaches an event. A fake transport answers from synthetic fixtures; the real budget governor
// runs on a hand clock. Written before the client methods.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBudgetGovernor } from '../../../src/chain/budget.ts';
import { API_VERSION_EVENTS, AHEAD_SLOTS, createReadClient, STALE_SLOTS, type CallOpts, type ReadClient } from '../../../src/chain/client.ts';
import { untrustedText, type SimResult } from '../../../src/chain/decode.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import type { HttpOutcome, HttpRequest, HttpTransport } from '../../../src/chain/http.ts';
import type { ReadMethod } from '../../../src/chain/limits.ts';
import { MAINNET_GENESIS_HASH, PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import type { ChainFailure, ChainResult, ProgramQuery, SizedQuery } from '../../../src/chain/rpc.ts';
import { base58Exact, base58Of, base64Of } from '../../../src/core/encode.ts';
import { parseLossless, stringifyLossless, type Json } from '../../../src/core/json.ts';
import { address, signature, type Address, type Signature } from '../../../src/core/solana.ts';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const FEED = 385_000_000n;
const NO_RATE = Object.freeze({ methodLimit: null, methodRemaining: null, retryAfterSec: null });
const P1: CallOpts & { readonly priority: 'P1' } = Object.freeze({ priority: 'P1', feature: 'safety' });
const P3: CallOpts = Object.freeze({ priority: 'P3', feature: 'audit' });

// synthetic keys and signatures from bytes (the fixture scan allows no literal addresses)
const keyBytes = (n: number): Uint8Array => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n;
  return b;
};
const key = (n: number): Address => address(base58Of(keyBytes(n)));
const sig = (n: number): Signature => {
  const b = new Uint8Array(64);
  b[0] = 5;
  b[63] = n;
  return signature(base58Of(b));
};

interface Sent {
  readonly id: bigint;
  readonly method: ReadMethod;
  readonly params: readonly Json[];
}

interface World {
  client: ReadClient;
  sent: Sent[];
  events: ChainEvent[];
  reports: [string, unknown][];
  feed: bigint | null;
  contextSlot: bigint;
  txSlot: bigint;
  apiVersion: string;
  /** The payer's address planted in a simulation's token owner and logs (the D13 test). */
  plant: Address | null;
  answer: ((s: Sent, w: World) => HttpOutcome) | null;
  usage(bucket: string): number | undefined;
  codes(): string[];
}

const ok200 = (bodyText: string): HttpOutcome => ({ kind: 'response', status: 200, rate: NO_RATE, bodyText, bytes: bodyText.length });
const result = (s: Sent, r: Json): HttpOutcome => ok200(`{"jsonrpc":"2.0","result":${stringifyLossless(r)},"id":${s.id}}`);

/** A legacy transaction whose first signature is `asked` (the rest is filler the decoder does not read). */
const legacyTx = (asked: Uint8Array): Uint8Array => Uint8Array.from([1, ...asked, 1, 0, 1, ...new Array<number>(40).fill(3)]);

const tokenBalance = (owner: Address): Json => ({ accountIndex: 1n, mint: key(1), uiTokenAmount: { amount: '5', decimals: 0n, uiAmount: 5, uiAmountString: '5' }, owner, programId: TOKEN_PROGRAM });

const fixtures = (s: Sent, w: World): HttpOutcome => {
  switch (s.method) {
    case 'getGenesisHash':
      return result(s, MAINNET_GENESIS_HASH);
    case 'getMultipleAccounts':
      return result(s, { context: { apiVersion: w.apiVersion, slot: w.contextSlot }, value: [null] });
    case 'getSignaturesForAddress':
      return result(s, [
        { signature: sig(1), slot: w.txSlot, err: null, memo: null, blockTime: 1_795_513_826n, confirmationStatus: 'finalized', transactionIndex: 7n },
        { signature: sig(2), slot: w.txSlot - 1n, err: 'InvalidAccountForFee', memo: 'm', blockTime: null, confirmationStatus: 'confirmed', transactionIndex: 3n },
      ]);
    case 'getTransaction': {
      const asked = base58Exact(s.params[0] as string, 64) as Uint8Array;
      const meta = {
        err: null,
        status: { Ok: null },
        fee: 5_000n,
        preBalances: [1_000_000n, 2_039_280n],
        postBalances: [995_000n, 2_039_280n],
        innerInstructions: [],
        logMessages: ['Program log: x'],
        preTokenBalances: [],
        postTokenBalances: [],
        rewards: [],
        loadedAddresses: { writable: [], readonly: [] },
      };
      return result(s, { slot: w.txSlot, transaction: [base64Of(legacyTx(asked)), 'base64'], meta, blockTime: 1_795_513_826n, version: 'legacy', transactionIndex: 7n });
    }
    case 'simulateTransaction': {
      const planted = w.plant;
      const value = {
        accounts: null,
        err: null,
        fee: 5_000n,
        innerInstructions: null,
        loadedAccountsDataSize: 0n,
        loadedAddresses: { readonly: [], writable: [] },
        logs: planted === null ? ['Program log: sell'] : [`Program data: ${planted}`, `Program log: payer ${planted}`],
        postBalances: [1n, 2n],
        postTokenBalances: planted === null ? [] : [tokenBalance(planted)],
        preBalances: [1n, 2n],
        preTokenBalances: planted === null ? [] : [tokenBalance(planted)],
        replacementBlockhash: null,
        returnData: null,
        unitsConsumed: 23_195n,
      };
      return result(s, { context: { apiVersion: w.apiVersion, slot: w.contextSlot }, value });
    }
    case 'getProgramAccounts': {
      const data = new Uint8Array(72).fill(2);
      data.set(keyBytes(1), 0);
      const account = { data: [base64Of(data), 'base64'], executable: false, lamports: 2_039_280n, owner: TOKEN_PROGRAM, rentEpoch: (1n << 64n) - 1n, space: 165n };
      return result(s, { context: { apiVersion: w.apiVersion, slot: w.contextSlot }, value: [{ pubkey: key(20), account }] });
    }
    default:
      throw new Error(`no fixture for ${s.method}`);
  }
};

async function verified(verify = true): Promise<World> {
  const w = { sent: [] as Sent[], events: [] as ChainEvent[], reports: [] as [string, unknown][], feed: FEED as bigint | null, contextSlot: FEED, txSlot: FEED - 3n, apiVersion: '4.4.2', plant: null, answer: null } as World;
  const sink = { event: (e: ChainEvent): void => void w.events.push(e) };
  let now = 1_000_000;
  const mono = { nowMs: (): number => now };
  const budget = createBudgetGovernor({ provider: 'public-mainnet', mono, events: sink });
  const transport: HttpTransport = {
    post: (r: HttpRequest) => {
      const body = parseLossless(r.bodyText) as { readonly id: bigint; readonly method: ReadMethod; readonly params: readonly Json[] };
      const s: Sent = { id: body.id, method: body.method, params: body.params };
      w.sent.push(s);
      now += 10_000; // each request takes the per-method windows past their 10 s
      return Promise.resolve((w.answer ?? fixtures)(s, w));
    },
  };
  w.client = createReadClient({
    endpoint: PUBLIC_MAINNET,
    transport,
    budget,
    mono,
    slots: { report: (channel, s) => w.reports.push([channel, s]), currentSlot: () => w.feed },
    wall: { now: () => 1_795_513_830_000 },
    stream: { recycle: () => undefined },
    events: sink,
  });
  w.usage = (bucket) => budget.usage().find((u) => u.bucket === bucket)?.used;
  w.codes = () => w.events.map((e) => e.code);
  if (verify) {
    assert.ok((await w.client.verifyCluster()).ok);
  }
  w.sent.length = 0;
  w.reports.length = 0;
  return w;
}

const failed = <T>(r: ChainResult<T>): ChainFailure => {
  assert.ok(!r.ok, 'expected a failure');
  return r.failure;
};
const value = <T>(r: ChainResult<T>): T => {
  assert.ok(r.ok, `expected a value, got ${r.ok ? '' : JSON.stringify(r.failure, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))}`);
  return r.value;
};

/** Token accounts of the mint key(1): the mint at 0, the slice 0..72. */
const holders = (): SizedQuery => ({ program: address(TOKEN_PROGRAM), dataSize: 165, slice: { offset: 0, length: 72 }, memcmp: [{ offset: 0, bytes: keyBytes(1) }] });

/** A synthetic unsigned legacy transaction: one zero signature, header [1, 0, 1], two keys, no instructions. */
const unsigned = (): Uint8Array => Uint8Array.from([1, ...new Array<number>(64).fill(0), 1, 0, 1, 2, ...keyBytes(3), ...keyBytes(4), ...new Array<number>(32).fill(0), 0]);

describe('recentSignatures and transaction: sent as built, decoded, never reported, never moving the mark (s.30.3) (P)', () => {
  it('recentSignatures: the builder\'s request sent once, the entries decoded, no report and no mark', async () => {
    const w = await verified();
    const v = value(await w.client.recentSignatures(key(7), { limit: 5, before: sig(9) }, P3));
    assert.deepEqual(v.map((e) => [e.signature, e.slot, e.err?.name ?? null, e.hasMemo, e.status]), [
      [sig(1), FEED - 3n, null, false, 'finalized'],
      [sig(2), FEED - 4n, 'InvalidAccountForFee', true, 'confirmed'],
    ]);
    assert.deepEqual(w.sent.map((s) => s.method), ['getSignaturesForAddress']);
    assert.deepEqual(w.sent[0]?.params, [key(7), { commitment: 'confirmed', limit: 5n, minContextSlot: 0n, before: sig(9) }]);
    assert.deepEqual(w.reports, [], 'a transaction\'s slot is not a reading of the tip');
    await w.client.accounts([key(1)], P3); // raises the mark to the feed
    await w.client.recentSignatures(key(7), { limit: 5 }, P3);
    assert.equal((w.sent.at(-1)?.params[1] as { readonly minContextSlot: bigint }).minContextSlot, FEED, 'min(mark, feed) sent');
  });

  it('recentSignatures decodes with the query it sent: more entries than its limit, or its own `before`, is refused', async () => {
    const w = await verified();
    assert.deepEqual(failed(await w.client.recentSignatures(key(7), { limit: 1 }, P3)), { kind: 'bad-response', code: 'count' });
    assert.deepEqual(failed(await w.client.recentSignatures(key(7), { limit: 5, before: sig(1) }, P3)), { kind: 'bad-response', code: 'shape' });
  });

  it('the query is read once: the decoder checks the copy that was sent, never the caller\'s object again (review AE, risk 2 and security 4) (P)', async () => {
    const w = await verified();
    let limitReads = 0;
    const shifty = { before: sig(9) } as { limit: number; before: Signature };
    Object.defineProperty(shifty, 'limit', {
      enumerable: true,
      get: () => {
        limitReads += 1;
        return limitReads === 1 ? 5 : 0; // 5 when sent, 0 afterwards
      },
    });
    const r = await w.client.recentSignatures(key(7), shifty, P3); // a rejected promise would throw here
    assert.equal(value(r).length, 2, 'decoded with the limit sent');
    assert.equal((w.sent.at(-1)?.params[1] as { readonly limit: bigint }).limit, 5n);
    let beforeReads = 0;
    const repeat = { limit: 5 } as { limit: number; before: Signature };
    Object.defineProperty(repeat, 'before', {
      enumerable: true,
      get: () => {
        beforeReads += 1;
        return beforeReads === 1 ? sig(1) : sig(9); // sig(1) sent, then something else
      },
    });
    assert.deepEqual(failed(await w.client.recentSignatures(key(7), repeat, P3)), { kind: 'bad-response', code: 'shape' }, 'the page repeats the `before` that was sent');
    assert.equal((w.sent.at(-1)?.params[1] as { readonly before: string }).before, sig(1));
    const q = holders();
    const pending = w.client.programAccounts(q, P1); // built and sent before the first await
    (q.memcmp[0].bytes as Uint8Array)[31] = 99; // the caller's scratch bytes reused for another mint meanwhile
    assert.equal(value(await pending).length, 1, 'checked against the mint that was asked for');
    const filters = (w.sent.at(-1)?.params[1] as { readonly filters: readonly Json[] }).filters;
    assert.deepEqual(filters[1], { memcmp: { offset: 0n, bytes: base64Of(keyBytes(1)), encoding: 'base64' } });
    let sizeReads = 0;
    const sized = { ...holders() } as { dataSize: number };
    Object.defineProperty(sized, 'dataSize', {
      enumerable: true,
      get: () => {
        sizeReads += 1;
        return sizeReads === 1 ? 165 : 170;
      },
    });
    assert.equal(value(await w.client.programAccounts(sized as unknown as ProgramQuery, P1)).length, 1);
    assert.equal(sizeReads, 1, 'read once, for the request and the check');
    assert.deepEqual((w.sent.at(-1)?.params[1] as { readonly filters: readonly Json[] }).filters[0], { dataSize: 165n });
  });

  it('transaction: the builder\'s request, the lookup for the signature asked, no report and no mark; null is "not found"', async () => {
    const w = await verified();
    const v = value(await w.client.transaction(sig(4), P3));
    assert.ok(v.found);
    assert.deepEqual([v.slot, v.version, v.txIndex, v.meta.fee], [FEED - 3n, 'legacy', 7, 5_000n]);
    assert.deepEqual(w.sent[0]?.params, [sig(4), { commitment: 'confirmed', encoding: 'base64', maxSupportedTransactionVersion: 1n }]);
    assert.deepEqual(w.reports, []);
    w.answer = (s) => result(s, null);
    assert.deepEqual(value(await w.client.transaction(sig(4), P3)), { found: false });
    w.answer = (s) => fixtures({ ...s, params: [sig(5), ...s.params.slice(1)] }, w); // another transaction comes back
    assert.deepEqual(failed(await w.client.transaction(sig(4), P3)), { kind: 'bad-response', code: 'shape' });
  });

  it('a transaction more than 150 slots above the feed is refused as "ahead", unreported; exactly 150 passes (P)', async () => {
    const w = await verified();
    w.txSlot = FEED + AHEAD_SLOTS;
    assert.ok(value(await w.client.transaction(sig(4), P3)).found);
    w.txSlot = FEED + AHEAD_SLOTS + 1n;
    assert.deepEqual(failed(await w.client.transaction(sig(4), P3)), { kind: 'bad-response', code: 'ahead' });
    assert.ok(w.codes().includes('chain-stale'));
    assert.deepEqual(w.reports, [], 'never reported');
    w.feed = null;
    assert.ok(value(await w.client.transaction(sig(4), P3)).found, 'no feed slot: nothing to judge it against');
  });
});

describe('simulate and programAccounts: judged and reported, the mark raised as far as the feed accepts (s.30.3) (P)', () => {
  it('simulate: the builder\'s request with the mark, the result, reported on http, the mark raised', async () => {
    const w = await verified();
    const r: SimResult = value(await w.client.simulate(unsigned(), P1));
    assert.deepEqual([r.err, r.executed, r.fee, r.unitsConsumed], [null, true, 5_000n, 23_195n]);
    assert.deepEqual(w.sent[0]?.params, [base64Of(unsigned()), { encoding: 'base64', commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: true, innerInstructions: false, minContextSlot: 0n }]);
    assert.deepEqual(w.reports, [['http', FEED]]);
    await w.client.simulate(unsigned(), P1);
    assert.equal((w.sent.at(-1)?.params[1] as { readonly minContextSlot: bigint }).minContextSlot, FEED, 'the mark rose');
  });

  it('programAccounts: the builder\'s request, the accounts, reported on http', async () => {
    const w = await verified();
    const v = value(await w.client.programAccounts(holders(), P1));
    assert.deepEqual(v.map((k) => k.pubkey), [key(20)]);
    assert.equal((w.sent[0]?.params[1] as { readonly withContext: boolean }).withContext, true);
    assert.deepEqual(w.reports, [['http', FEED]]);
  });

  it('both judged: below the minContextSlot sent is "went-back", 151 behind the feed "stale", neither reported', async () => {
    const w = await verified();
    await w.client.accounts([key(1)], P3); // the mark is now the feed
    w.reports.length = 0;
    w.contextSlot = FEED - 1n;
    assert.deepEqual(failed(await w.client.simulate(unsigned(), P1)), { kind: 'bad-response', code: 'went-back' });
    assert.deepEqual(failed(await w.client.programAccounts(holders(), P1)), { kind: 'bad-response', code: 'went-back' });
    const v = await verified();
    v.contextSlot = FEED - STALE_SLOTS - 1n;
    assert.deepEqual(failed(await v.client.simulate(unsigned(), P1)), { kind: 'stale', contextSlot: FEED - STALE_SLOTS - 1n });
    assert.deepEqual(failed(await v.client.programAccounts(holders(), P1)), { kind: 'stale', contextSlot: FEED - STALE_SLOTS - 1n });
    assert.deepEqual([...w.reports, ...v.reports], []);
  });

  it('getProgramAccounts is never P0: refused by type and by the governor, nothing sent', async () => {
    const w = await verified();
    // @ts-expect-error: getProgramAccounts takes P1 to P4
    const r = await w.client.programAccounts(holders(), { priority: 'P0', feature: 'safety' });
    assert.equal(failed(r).kind, 'denied');
    assert.deepEqual(w.sent, []);
  });
});

describe('a builder\'s refusal is our bug: the result, one event, nothing sent, the budget untouched (review AD, risk 5) (P)', () => {
  it('simulate of a signed transaction, a query that is not narrow, a limit of 0, and a non-signature', async () => {
    const w = await verified();
    const signed = unsigned();
    signed[10] = 1;
    const cases: readonly [string, () => Promise<ChainResult<unknown>>][] = [
      ['simulateTransaction', () => w.client.simulate(signed, P1)],
      ['getProgramAccounts', () => w.client.programAccounts({ ...holders(), memcmp: [{ offset: 0, bytes: new Uint8Array(8) }] }, P1)],
      ['getSignaturesForAddress', () => w.client.recentSignatures(key(7), { limit: 0 }, P3)],
      ['getTransaction', () => w.client.transaction('x' as Signature, P3)],
    ];
    const total = w.usage('total');
    for (const [method, call] of cases) {
      const before = w.events.length;
      const r = await call();
      assert.deepEqual(failed(r), { kind: 'our-bug', code: 0 }, method);
      assert.deepEqual(w.events.slice(before), [{ code: 'chain-our-bug', provider: 'public-mainnet', method }]);
    }
    assert.deepEqual(w.sent, []);
    assert.equal(w.usage('total'), total, 'not even the budget was asked');
  });
});

describe('before the genesis check, and a builder that fails otherwise', () => {
  it('every 7h read is `unverified` and sends nothing until the genesis hash is mainnet-beta', async () => {
    const w = await verified(false);
    const results: ChainResult<unknown>[] = [await w.client.recentSignatures(key(7), { limit: 5 }, P3), await w.client.transaction(sig(4), P3), await w.client.simulate(unsigned(), P1), await w.client.programAccounts(holders(), P1)];
    for (const r of results) {
      assert.deepEqual(failed(r), { kind: 'unverified' });
    }
    assert.deepEqual(w.sent, []);
  });

  it('only a TypeError is our bug: anything else a builder throws reaches the caller', async () => {
    const w = await verified();
    const q = { ...holders() } as Record<string, unknown>;
    Object.defineProperty(q, 'dataSize', { enumerable: true, get: () => { throw new RangeError('not ours to hide'); } });
    await assert.rejects(w.client.programAccounts(q as unknown as ProgramQuery, P1), RangeError);
    assert.deepEqual(w.sent, []);
  });
});

describe('apiVersion: one event per new version, at most 8 in a process (s.30.4b) (P)', () => {
  it('the first version is kept; alternating versions give one event each; a ninth new one none', async () => {
    const w = await verified();
    const versionEvents = (): number => w.codes().filter((c) => c === 'chain-api-version').length;
    await w.client.simulate(unsigned(), P1); // 4.4.2: the first, kept
    for (const v of ['4.3.0-beta.2', '4.4.2', '4.3.0-beta.2', '4.4.2']) {
      w.apiVersion = v;
      await w.client.simulate(unsigned(), P1);
    }
    assert.equal(versionEvents(), 1, 'a mixed pool flaps no more');
    assert.equal(API_VERSION_EVENTS, 8);
    for (let i = 0; i < 10; i += 1) {
      w.apiVersion = `4.${5 + i}.0`;
      await w.client.simulate(unsigned(), P1);
    }
    assert.equal(versionEvents(), API_VERSION_EVENTS);
  });
});

describe('no address reaches an event: a simulation whose token balances and logs carry the payer (review AD, security 6)', () => {
  it('the result carries the address inside (tokens, untrusted logs), and no event does', async () => {
    const w = await verified();
    w.plant = key(42);
    w.contextSlot = FEED - STALE_SLOTS - 1n; // a stale one too: an event fires
    failed(await w.client.simulate(unsigned(), P1));
    w.contextSlot = FEED;
    const r = value(await w.client.simulate(unsigned(), P1));
    assert.equal(r.tokens.pre?.[0]?.owner, key(42));
    assert.ok(r.logs.some((l) => untrustedText(l).includes(key(42))));
    assert.equal(JSON.stringify(r.logs), '[{},{}]', 'untrusted text prints as nothing');
    w.answer = (s) => result(s, { context: { apiVersion: `4.9.9 ${key(42)}`, slot: FEED }, value: null });
    failed(await w.client.simulate(unsigned(), P1));
    assert.ok(w.events.length > 0);
    const text = JSON.stringify(w.events);
    const candidates = text.match(/[1-9A-HJ-NP-Za-km-z]{32,88}/g) ?? [];
    assert.deepEqual(candidates.filter((c) => base58Exact(c, 32) !== null || base58Exact(c, 64) !== null), []);
  });
});

describe('the type still has no way to send (s.3)', () => {
  it('the four new members read; none sends, signs or is a generic door', async () => {
    const w = await verified();
    assert.deepEqual(Object.keys(w.client).sort(), [
      'accounts',
      'blockHeight',
      'chainTime',
      'finalizedBlockHeight',
      'needsClusterCheck',
      'priorityFees',
      'programAccounts',
      'provider',
      'recentSignatures',
      'rentExemptMinimum',
      'simulate',
      'slot',
      'transaction',
      'verifyCluster',
    ]);
    type NoSendMember = Extract<keyof ReadClient, `send${string}` | `sign${string}` | 'rpc' | 'request'>;
    const none: [NoSendMember] extends [never] ? true : false = true;
    assert.ok(none && Object.isFrozen(w.client));
  });
});
