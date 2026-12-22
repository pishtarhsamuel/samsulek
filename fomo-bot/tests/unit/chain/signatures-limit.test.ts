// Step 3h-0 (PHASE3_DESIGN s.21.8 and s.21.12; owner's decision D24): getSignaturesForAddress may ask for 1 to 1,000
// entries, the node's own maximum, where it was 1 to 100. The builder, the client on the wire, the decoder and the
// unchanged METHOD_TABLE row. A fake transport and the real budget governor on a hand clock; synthetic keys and
// signatures only (D13). Written before the change (D14).
//
// Planted bugs, and the tests that catch them:
// - 100 left (in the constant, in the builder or in the decoder): "MAX_SIGNATURES is 1,000", "goes on the wire",
//   "exactly `limit` entries".
// - `<` for `<=` at the top (1,000 refused): the same three; at the bottom (1 refused): the first and the third.
// - 1,001 accepted: "a limit outside".
// - the refusal after the budget was asked, or after the request went out: "a bad limit is our-bug".
// - the decoder's count judged against MAX_SIGNATURES in place of the query's own limit: "exactly `limit` entries".
// - METHOD_TABLE raised with it (the byte cap, the timeout or the count): "the method's row".
//
// Readings:
// - R160 "1,001, 0 and 1.5 a TypeError before any request" is the builder's (checkSignaturesQuery, calls.signatures) and
//   the decoder's. At the client the same refusal is, as since 7h-3, the result {kind: 'our-bug', code: 0} with one
//   chain-our-bug event, nothing sent and nothing asked of the budget: recentSignatures does not reject.
// - R161 the row does not move, so a full page must fit its 262,144 bytes: shown here for 1,000 synthetic entries of the
//   live shape (VERIFIED_FACTS, "Page sizes at limit 1,000": 223.6 to 224.7 bytes an entry). A page over the cap (almost
//   every entry failed, or many memos) is 'too-large', as before: a failed audit, fail closed.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBudgetGovernor } from '../../../src/chain/budget.ts';
import { createReadClient, type CallOpts, type ReadClient } from '../../../src/chain/client.ts';
import { decodeSignatures } from '../../../src/chain/decode.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import type { HttpOutcome, HttpRequest } from '../../../src/chain/http.ts';
import { METHOD_TABLE } from '../../../src/chain/limits.ts';
import { MAINNET_GENESIS_HASH, PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { MAX_SIGNATURES, calls, checkSignaturesQuery, encodeRequest } from '../../../src/chain/rpc.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { parseLossless, type Json } from '../../../src/core/json.ts';
import { address, signature, slot, type Signature } from '../../../src/core/solana.ts';

const MOST = 1_000;
const FEED = 387_000_000n;
const AUDIT: CallOpts = Object.freeze({ priority: 'P3', feature: 'audit' });
/** What a limit is refused for: outside 1 to 1,000, or no whole number. */
const BAD: readonly unknown[] = [1_001, 0, 1.5, -1, 999.5, 1_000.5, 10_000, Number.MAX_SAFE_INTEGER, Number.NaN, Number.POSITIVE_INFINITY, 1_000n, '1000', null, undefined];

/** Synthetic: bytes counting up, never a real account or signature. */
const MARKER = address(base58Of(Uint8Array.from({ length: 32 }, (_, i) => i + 11)));
const sig = (n: number): Signature => {
  const b = new Uint8Array(64).fill(3);
  b[62] = n >> 8;
  b[63] = n & 255;
  return signature(base58Of(b));
};

/** `n` entries of the live shape (s.30.2), newest first, as the node's own text. */
const page = (n: number): string => {
  const entry = (i: number): string => `{"signature":"${sig(i)}","slot":${String(FEED - BigInt(i))},"err":null,"memo":null,"blockTime":1795513826,"confirmationStatus":"finalized","transactionIndex":221}`;
  return `[${Array.from({ length: n }, (_, i) => entry(i)).join(',')}]`;
};

interface World {
  readonly client: ReadClient;
  readonly sent: { readonly method: string; readonly params: readonly Json[] }[];
  readonly events: ChainEvent[];
  used(): number | undefined;
}
/** A verified client; every signatures request is answered with `entries` entries, whatever it asked for. */
async function world(entries: number): Promise<World> {
  const sent: World['sent'] = [];
  const events: ChainEvent[] = [];
  const sink = { event: (e: ChainEvent): void => void events.push(e) };
  let now = 1_000_000;
  const mono = { nowMs: (): number => now };
  const budget = createBudgetGovernor({ provider: 'public-mainnet', mono, events: sink });
  const client = createReadClient({
    endpoint: PUBLIC_MAINNET,
    transport: {
      post: (r: HttpRequest): Promise<HttpOutcome> => {
        const body = parseLossless(r.bodyText) as { readonly id: bigint; readonly method: string; readonly params: readonly Json[] };
        sent.push({ method: body.method, params: body.params });
        now += 10_000; // past the method's window
        const result = body.method === 'getGenesisHash' ? `"${MAINNET_GENESIS_HASH}"` : page(entries);
        const bodyText = `{"jsonrpc":"2.0","result":${result},"id":${String(body.id)}}`;
        return Promise.resolve({ kind: 'response', status: 200, rate: { methodLimit: null, methodRemaining: null, retryAfterSec: null }, bodyText, bytes: bodyText.length });
      },
    },
    budget,
    mono,
    slots: { report: () => undefined, currentSlot: () => FEED },
    wall: { now: () => 1_795_513_830_000 },
    stream: { recycle: () => undefined },
    events: sink,
  });
  assert.ok((await client.verifyCluster()).ok);
  sent.length = 0;
  return { client, sent, events, used: () => budget.usage().find((u) => u.bucket === 'getSignaturesForAddress')?.used };
}

describe('getSignaturesForAddress asks for up to 1,000 (3h-0, D24)', () => {
  it('MAX_SIGNATURES is 1,000; 1,000 is accepted, and so are 1, 100, 101 and 999 (P: 100 left; `<` for `<=`)', () => {
    assert.equal(MAX_SIGNATURES, MOST);
    for (const limit of [1, 100, 101, 999, MOST]) {
      assert.deepEqual({ ...checkSignaturesQuery({ limit }) }, { limit });
      const c = calls.signatures(MARKER, { limit }, slot(5n));
      assert.equal(encodeRequest(1n, c.method, c.params), `{"jsonrpc":"2.0","id":1,"method":"getSignaturesForAddress","params":["${MARKER}",{"commitment":"confirmed","limit":${String(limit)},"minContextSlot":5}]}`);
    }
  });

  it('a limit outside 1 to 1,000, or no whole number, is a TypeError in the check, the builder and the decoder (P: 1,001 accepted)', () => {
    const none = parseLossless('[]');
    for (const limit of BAD) {
      const q = { limit } as { limit: number };
      const what = `limit ${typeof limit} ${String(limit)}`;
      assert.throws(() => checkSignaturesQuery(q), TypeError, what);
      assert.throws(() => calls.signatures(MARKER, q, slot(5n)), TypeError, what);
      assert.throws(() => decodeSignatures(none, q), TypeError, what);
    }
  });

  it('the client: 1,000 goes on the wire as asked, once, and a full page of 1,000 comes back whole, in its order (P: 100 left)', async () => {
    const w = await world(MOST);
    const r = await w.client.recentSignatures(MARKER, { limit: MOST }, AUDIT);
    assert.deepEqual(w.sent, [{ method: 'getSignaturesForAddress', params: [MARKER, { commitment: 'confirmed', limit: 1_000n, minContextSlot: 0n }] }]);
    assert.ok(r.ok, `refused: ${r.ok ? '' : r.failure.kind}`);
    assert.equal(r.value.length, MOST);
    assert.deepEqual([r.value[0]?.signature, r.value[999]?.signature, r.value[999]?.slot], [sig(0), sig(999), FEED - 999n]);
    assert.deepEqual(w.events, []);
  });

  it('the client: a bad limit is our-bug (R160): nothing sent, nothing spent, one event (P: refused after the budget or the post)', async () => {
    const w = await world(MOST);
    const before = w.used();
    for (const [i, limit] of BAD.entries()) {
      const r = await w.client.recentSignatures(MARKER, { limit } as { limit: number }, AUDIT);
      assert.deepEqual(r, { ok: false, failure: { kind: 'our-bug', code: 0 } }, String(limit));
      assert.equal(w.events.length, i + 1);
      assert.equal(w.events.at(-1)?.code, 'chain-our-bug');
    }
    assert.deepEqual([w.sent, w.used()], [[], before]);
  });

  it('an answer of exactly `limit` entries decodes, one more is refused, at 1,000 and below it (P: the count judged against the maximum)', async () => {
    for (const limit of [1, 7, 100, 101, MOST]) {
      const full = decodeSignatures(parseLossless(page(limit)), { limit });
      assert.ok(full.ok && full.value.length === limit, `${String(limit)} of ${String(limit)}`);
      assert.deepEqual(decodeSignatures(parseLossless(page(limit + 1)), { limit }), { ok: false, code: 'count' }, `${String(limit + 1)} of ${String(limit)}`);
    }
    const w = await world(MOST + 1);
    const r = await w.client.recentSignatures(MARKER, { limit: MOST }, AUDIT);
    assert.deepEqual(r, { ok: false, failure: { kind: 'bad-response', code: 'count' } });
  });

  it('the method\'s row does not move with it: 3 per 10 s, 2 kept for P0, none for P1, 5,000 ms, 262,144 bytes; a live page fits (R161; P: the cap raised)', () => {
    assert.deepEqual({ ...METHOD_TABLE.getSignaturesForAddress }, { capPer10s: 3, p0Reserve: 2, p1Reserve: 0, timeoutMs: 5_000, maxResponseBytes: 262_144, mostUrgent: 'P0' });
    const bytes = new TextEncoder().encode(`{"jsonrpc":"2.0","result":${page(MOST)},"id":1}`).byteLength;
    assert.ok(bytes > 200_000 && bytes < 262_144, `a page of 1,000 is ${String(bytes)} bytes`);
  });
});
