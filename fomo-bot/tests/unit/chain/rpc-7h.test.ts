// The step 7h-1 call builders (docs/CHAIN_DESIGN.md s.30.3 and s.30.4c): getSignaturesForAddress always
// carries `limit` (1 to 1,000, the node's own default and most: D24, step 3h-0; 1 to 100 before) and never
// `withContext` (the node ignores it); getProgramAccounts is always narrow: `dataSize` plus 1 to 3 memcmp (the node takes 4 filters at most),
// one of them 32 bytes or more, each within `dataSize`, and a slice within it too; and rent up to 10 MiB.
// The builders write every key themselves (R6), and what they build is frozen. Synthetic keys and
// signatures only (the fixture scan). Written before the builders.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calls, checkProgramQuery, checkSignaturesQuery, encodeRequest, MAX_ACCOUNT_BYTES, MAX_SIGNATURES, MEMCMP_MAX_BYTES, type Memcmp, type ProgramQuery, type RpcCall } from '../../../src/chain/rpc.ts';
import { base58Of, base64Of } from '../../../src/core/encode.ts';
import { address, signature, slot, type Address, type Signature } from '../../../src/core/solana.ts';

const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const S = slot(385_000_000n);
const wire = (c: RpcCall): string => encodeRequest(1n, c.method, c.params);

/** Synthetic: 32 bytes counting up, never a real account. */
const key = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = 7;
  b[31] = n & 255;
  return address(base58Of(b));
};
/** Synthetic: 64 bytes, never a real signature. */
const sig = (n: number): Signature => {
  const b = new Uint8Array(64);
  b[0] = 9;
  b[63] = n & 255;
  return signature(base58Of(b));
};
const bytesOf = (n: number, fill = 5): Uint8Array => new Uint8Array(n).fill(fill);

const MINT = key(1);
const mintBytes = (): Uint8Array => {
  const b = new Uint8Array(32);
  b[0] = 7;
  b[31] = 1;
  return b;
};
/** Token accounts of one mint: the mint at offset 0; mint, owner and amount read (0..72), so the decoder sees the mint. */
const holders = (over: Partial<ProgramQuery> = {}): ProgramQuery => ({
  program: TOKEN_PROGRAM,
  dataSize: 165,
  slice: { offset: 0, length: 72 },
  memcmp: [{ offset: 0, bytes: mintBytes() }],
  ...over,
});

describe('calls.signatures: getSignaturesForAddress, always with a limit (s.30.3)', () => {
  it('writes the address, commitment confirmed, the limit and the minContextSlot; before and until only when given (P)', () => {
    const a = key(2);
    assert.equal(
      wire(calls.signatures(a, { limit: 25 }, S)),
      `{"jsonrpc":"2.0","id":1,"method":"getSignaturesForAddress","params":["${a}",{"commitment":"confirmed","limit":25,"minContextSlot":385000000}]}`,
    );
    assert.equal(
      wire(calls.signatures(a, { limit: 1_000, before: sig(1), until: sig(2) }, S)),
      `{"jsonrpc":"2.0","id":1,"method":"getSignaturesForAddress","params":["${a}",{"commitment":"confirmed","limit":1000,"minContextSlot":385000000,"before":"${sig(1)}","until":"${sig(2)}"}]}`,
    );
    assert.ok(!wire(calls.signatures(a, { limit: 1 }, S)).includes('withContext'), 'never withContext: the node ignores it');
    assert.equal(MAX_SIGNATURES, 1_000);
  });

  it('refuses a limit outside 1 to 1,000, a bad address, a bad signature, extra keys and a bad slot (P)', () => {
    const a = key(2);
    for (const limit of [0, 1_001, -1, 1.5, Number.NaN, 25n, '25', undefined] as unknown[]) {
      assert.throws(() => calls.signatures(a, { limit } as { limit: number }, S), TypeError, String(limit));
    }
    assert.throws(() => calls.signatures('x' as Address, { limit: 1 }, S), TypeError);
    assert.throws(() => calls.signatures(a, { limit: 1, before: 'x' as Signature }, S), TypeError);
    assert.throws(() => calls.signatures(a, { limit: 1, until: a as unknown as Signature }, S), TypeError);
    assert.throws(() => calls.signatures(a, { limit: 1, withContext: true } as unknown as { limit: number }, S), TypeError);
    assert.throws(() => calls.signatures(a, null as unknown as { limit: number }, S), TypeError);
    assert.throws(() => calls.signatures(a, { limit: 1 }, -1n as typeof S), TypeError);
    const c = calls.signatures(a, { limit: 3, before: sig(1) }, S);
    assert.ok(Object.isFrozen(c) && Object.isFrozen(c.params) && Object.isFrozen(c.params[1]));
  });

  it('checkSignaturesQuery reads each field once and gives a frozen copy; the builder sends exactly that copy (review AE, risk 2) (P)', () => {
    const q = checkSignaturesQuery({ limit: 4, before: sig(1), until: sig(2) });
    assert.deepEqual(q, { limit: 4, before: sig(1), until: sig(2) });
    assert.ok(Object.isFrozen(q));
    assert.deepEqual(checkSignaturesQuery({ limit: 1 }), { limit: 1 });
    const reads = { limit: 0, before: 0, until: 0 };
    const shifty = {} as { limit: number; before: Signature; until: Signature };
    const field = <K extends keyof typeof reads>(k: K, first: unknown, then: unknown): void => {
      Object.defineProperty(shifty, k, {
        enumerable: true,
        get: () => {
          reads[k] += 1;
          return reads[k] === 1 ? first : then;
        },
      });
    };
    field('limit', 5, 0);
    field('before', sig(1), sig(8));
    field('until', sig(2), sig(9));
    const c = calls.signatures(key(2), shifty, S);
    assert.deepEqual(reads, { limit: 1, before: 1, until: 1 });
    assert.deepEqual(c.params[1], { commitment: 'confirmed', limit: 5, minContextSlot: S, before: sig(1), until: sig(2) }, 'the values of the first read, the checked ones');
  });
});

describe('calls.programAccounts: always narrow, at most 4 filters in all (s.30.4c)', () => {
  it('writes every key: commitment, base64, dataSize then the memcmps (base64), the slice, withContext, minContextSlot (P)', () => {
    const second: Memcmp = { offset: 64, bytes: Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0]) };
    assert.equal(
      wire(calls.programAccounts(holders({ memcmp: [{ offset: 0, bytes: mintBytes() }, second] }), S)),
      `{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","params":["${TOKEN_PROGRAM}",{"commitment":"confirmed","encoding":"base64","filters":[{"dataSize":165},{"memcmp":{"offset":0,"bytes":"${base64Of(mintBytes())}","encoding":"base64"}},{"memcmp":{"offset":64,"bytes":"${base64Of(second.bytes)}","encoding":"base64"}}],"dataSlice":{"offset":0,"length":72},"withContext":true,"minContextSlot":385000000}]}`,
    );
    const three = calls.programAccounts(holders({ memcmp: [{ offset: 0, bytes: mintBytes() }, second, { offset: 100, bytes: bytesOf(1) }] }), S);
    const filters = (three.params[1] as { readonly filters: readonly unknown[] }).filters;
    assert.equal(filters.length, 4, 'dataSize and three memcmps: the node\'s most');
    assert.ok(Object.isFrozen(three) && Object.isFrozen(three.params[1]) && Object.isFrozen(filters) && filters.every((f) => Object.isFrozen(f)));
  });

  it('refuses 0 or 4 memcmps, by type and at runtime (P)', () => {
    const m = { offset: 0, bytes: mintBytes() };
    // @ts-expect-error: no memcmp is not narrow
    const none: ProgramQuery = holders({ memcmp: [] });
    // @ts-expect-error: four memcmps and dataSize are five filters
    const four: ProgramQuery = holders({ memcmp: [m, m, m, m] });
    for (const q of [none, four]) {
      assert.throws(() => calls.programAccounts(q, S), TypeError);
    }
  });

  it('refuses a query that is not narrow: no memcmp of 32 bytes or more (P)', () => {
    assert.throws(() => calls.programAccounts(holders({ memcmp: [{ offset: 0, bytes: bytesOf(31) }] }), S), TypeError);
    assert.throws(() => calls.programAccounts(holders({ memcmp: [{ offset: 0, bytes: bytesOf(31) }, { offset: 40, bytes: bytesOf(8) }] }), S), TypeError);
    assert.doesNotThrow(() => calls.programAccounts(holders({ memcmp: [{ offset: 0, bytes: bytesOf(8) }, { offset: 40, bytes: bytesOf(32) }] }), S));
  });

  it('refuses a memcmp of 0 or 129 bytes, one past dataSize, and a slice past dataSize (P)', () => {
    assert.equal(MEMCMP_MAX_BYTES, 128);
    const big = { offset: 0, bytes: mintBytes() };
    for (const bad of [
      { offset: 40, bytes: new Uint8Array(0) },
      { offset: 0, bytes: bytesOf(MEMCMP_MAX_BYTES + 1) },
      { offset: 165 - 7, bytes: bytesOf(8) }, // 158 + 8 = 166 > 165
      { offset: -1, bytes: bytesOf(8) },
      { offset: 1.5, bytes: bytesOf(8) },
      { offset: 0, bytes: [1, 2, 3] },
      { offset: 0, bytes: base64Of(bytesOf(8)) },
      { offset: 0, bytes: bytesOf(8), encoding: 'base58' },
    ] as unknown[]) {
      assert.throws(() => calls.programAccounts(holders({ memcmp: [big, bad as Memcmp] }), S), TypeError, JSON.stringify(bad));
    }
    assert.doesNotThrow(() => calls.programAccounts(holders({ memcmp: [big, { offset: 165 - 8, bytes: bytesOf(8) }] }), S), 'ending exactly at dataSize');
    assert.doesNotThrow(() => calls.programAccounts(holders({ memcmp: [big, { offset: 0, bytes: bytesOf(MEMCMP_MAX_BYTES) }] }), S));
    for (const slice of [{ offset: 160, length: 6 }, { offset: 166, length: 0 }, { offset: -1, length: 8 }, { offset: 0, length: 1.5 }, { offset: 0 }, { offset: 0, length: 8, extra: 1 }] as unknown[]) {
      assert.throws(() => calls.programAccounts(holders({ slice: slice as ProgramQuery['slice'] }), S), TypeError, JSON.stringify(slice));
    }
    assert.throws(() => calls.programAccounts(holders({ slice: { offset: 165, length: 0 } }), S), TypeError, 'an empty slice sees no memcmp');
    assert.doesNotThrow(() => calls.programAccounts(holders({ slice: { offset: 0, length: 165 } }), S), 'the whole account');
  });

  it('a memcmp of 32 bytes or more lies wholly inside the slice, so the decoder can check every answer against it (review AD, risk 3) (P)', () => {
    assert.throws(() => calls.programAccounts(holders({ slice: { offset: 32, length: 40 } }), S), TypeError, 'the mint at 0..32, the slice 32..72');
    assert.throws(() => calls.programAccounts(holders({ slice: { offset: 0, length: 31 } }), S), TypeError, 'the slice ends inside the mint');
    assert.throws(() => calls.programAccounts(holders({ slice: { offset: 1, length: 71 } }), S), TypeError, 'the slice starts inside the mint');
    assert.doesNotThrow(() => calls.programAccounts(holders({ slice: { offset: 0, length: 32 } }), S), 'exactly the mint');
    assert.throws(() => calls.programAccounts(holders({ slice: { offset: 40, length: 32 }, memcmp: [{ offset: 0, bytes: mintBytes() }, { offset: 64, bytes: bytesOf(8) }] }), S), TypeError, 'the narrow one outside, a short one inside: not enough');
    const second = { offset: 64, bytes: bytesOf(32) };
    assert.doesNotThrow(() => calls.programAccounts(holders({ slice: { offset: 64, length: 32 }, memcmp: [{ offset: 0, bytes: mintBytes() }, second] }), S), 'another 32-byte memcmp inside the slice is enough');
  });

  it('refuses a bad program, a bad dataSize, extra or missing keys, and a bad slot', () => {
    for (const over of [
      { program: 'x' },
      { dataSize: -1 },
      { dataSize: 1.5 },
      { dataSize: MAX_ACCOUNT_BYTES + 1 },
      { dataSize: 165n },
      { dataSize: 20 }, // the 32-byte memcmp no longer fits
    ] as unknown[]) {
      assert.throws(() => calls.programAccounts(holders(over as Partial<ProgramQuery>), S), TypeError, JSON.stringify(over, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)));
    }
    assert.throws(() => calls.programAccounts({ ...holders(), sortResults: false } as unknown as ProgramQuery, S), TypeError);
    const noSlice = { program: TOKEN_PROGRAM, dataSize: 165, memcmp: [{ offset: 0, bytes: mintBytes() }] };
    assert.throws(() => calls.programAccounts(noSlice as unknown as ProgramQuery, S), TypeError);
    assert.throws(() => calls.programAccounts(null as unknown as ProgramQuery, S), TypeError);
    assert.throws(() => calls.programAccounts(holders(), -1n as typeof S), TypeError);
  });

  it('checkProgramQuery gives a frozen copy whose bytes cannot be changed through the caller\'s array', () => {
    const b = mintBytes();
    const q = checkProgramQuery(holders({ memcmp: [{ offset: 0, bytes: b }] }));
    assert.ok(Object.isFrozen(q) && Object.isFrozen(q.memcmp) && Object.isFrozen(q.memcmp[0]) && Object.isFrozen(q.slice));
    b[0] = 99;
    assert.equal(q.memcmp[0].bytes[0], 7, 'a copy');
    assert.equal(q.program, TOKEN_PROGRAM);
  });

  it('checkProgramQuery takes bytes only as a Uint8Array, never a plain array of numbers', () => {
    const arrayBytes = Array.from(mintBytes());
    assert.throws(() => checkProgramQuery(holders({ memcmp: [{ offset: 0, bytes: arrayBytes as unknown as Uint8Array }] })), TypeError);
  });

  it('the builder sends what was checked: a value that changes between reads cannot slip past the check', () => {
    const q = { ...holders() } as Record<string, unknown>;
    let reads = 0;
    Object.defineProperty(q, 'dataSize', { enumerable: true, get: () => (reads++ === 0 ? 165 : MAX_ACCOUNT_BYTES) });
    const sent = wire(calls.programAccounts(q as unknown as ProgramQuery, S));
    assert.ok(sent.includes('{"dataSize":165}'), 'the checked value, read once');
    assert.ok(!sent.includes(String(MAX_ACCOUNT_BYTES)));
  });
});

describe('rent: the U7 bound (s.30.3)', () => {
  it('a size of exactly 10 MiB is sent; one byte more is refused locally (P)', () => {
    assert.equal(wire(calls.rentExemptMinimum(MAX_ACCOUNT_BYTES)), '{"jsonrpc":"2.0","id":1,"method":"getMinimumBalanceForRentExemption","params":[10485760,{"commitment":"confirmed"}]}');
    assert.throws(() => calls.rentExemptMinimum(MAX_ACCOUNT_BYTES + 1), TypeError);
  });
});
