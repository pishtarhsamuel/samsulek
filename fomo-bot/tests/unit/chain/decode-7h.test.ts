// The step 7h-1 decoders (docs/CHAIN_DESIGN.md s.30.2 and s.30.3; VERIFIED_FACTS s.10): the shared
// TransactionError, getSignaturesForAddress (each entry exactly its 7 keys, memo text never returned,
// newest first with distinct signatures) and getProgramAccounts with withContext (each account must match
// the query: owner, size, slice, and the memcmp bytes the slice can see). A refusal is 'shape' or 'count',
// never a default or a partial value. Synthetic fixtures in the recorded shapes (no real account or
// signature: the fixture scan), parsed from text as the client does. Written before the decoders.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseLossless, type Json } from '../../../src/core/json.ts';
import { base58Of, base64Of } from '../../../src/core/encode.ts';
import { decodeProgramAccounts, decodeRent, decodeSignatures, decodeTxError, IX_ERROR_NAMES, rentFormula, TX_ERROR_NAMES, type Decoded } from '../../../src/chain/decode.ts';
import { MAX_SIGNATURES, type ProgramQuery } from '../../../src/chain/rpc.ts';
import { address, signature } from '../../../src/core/solana.ts';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const I63_MAX = 9_223_372_036_854_775_807n;
const SAFE_MAX = 9_007_199_254_740_991;

const refusedAs = <T>(d: Decoded<T>, code: 'shape' | 'count', what = ''): void => {
  assert.deepEqual(d, { ok: false, code }, what);
  assert.ok(Object.isFrozen(d));
};
const valueOf = <T>(d: Decoded<T>): T => {
  assert.ok(d.ok, `expected a value, got ${d.ok ? '' : d.code}`);
  return d.value;
};

/** Synthetic bytes and their base58: never a real account or signature. */
const keyBytes = (n: number): Uint8Array => {
  const b = new Uint8Array(32);
  b[0] = 7;
  b[31] = n & 255;
  return b;
};
const key = (n: number): string => base58Of(keyBytes(n));
const sig = (n: number): string => {
  const b = new Uint8Array(64);
  b[0] = 9;
  b[62] = (n >> 8) & 255;
  b[63] = n & 255;
  return base58Of(b);
};

describe('decodeTxError: the shared TransactionError (s.30.3; serde externally tagged)', () => {
  it('a unit variant is its name; an InstructionError is its index and a name or a custom code', () => {
    assert.deepEqual(valueOf(decodeTxError('InvalidAccountForFee')), { kind: 'unit', name: 'InvalidAccountForFee' });
    assert.deepEqual(valueOf(decodeTxError('AccountNotFound')), { kind: 'unit', name: 'AccountNotFound' });
    assert.deepEqual(valueOf(decodeTxError(parseLossless('{"InstructionError":[0,"InvalidArgument"]}'))), { kind: 'instruction', index: 0, custom: null, name: 'InvalidArgument' });
    assert.deepEqual(valueOf(decodeTxError(parseLossless('{"InstructionError":[255,{"Custom":4294967295}]}'))), { kind: 'instruction', index: 255, custom: 4_294_967_295, name: null });
    assert.deepEqual(valueOf(decodeTxError(parseLossless('{"InstructionError":[1,{"BorshIoError":"x"}]}'))), { kind: 'instruction', index: 1, custom: null, name: 'BorshIoError' }, 'the old form reads as its name');
    const e = valueOf(decodeTxError(parseLossless('{"InstructionError":[2,{"Custom":6001}]}')));
    assert.ok(Object.isFrozen(e));
  });

  it('any other one-key object is "other", named by its key, its value unread (account_index variants, unknown ones)', () => {
    assert.deepEqual(valueOf(decodeTxError(parseLossless('{"InsufficientFundsForRent":{"account_index":2}}'))), { kind: 'other', name: 'InsufficientFundsForRent' });
    assert.deepEqual(valueOf(decodeTxError(parseLossless('{"DuplicateInstruction":3}'))), { kind: 'other', name: 'DuplicateInstruction' });
    assert.deepEqual(valueOf(decodeTxError(parseLossless('{"SomeFutureVariant":null}'))), { kind: 'other', name: 'unknown' }, 'not on the list');
  });

  it('names come only from the recorded lists; any other identifier is "unknown", so a node cannot plant an address or a message (review AD, security 1)', () => {
    assert.equal(TX_ERROR_NAMES.length, 40, 'solana-transaction-error 4.0.0');
    assert.equal(IX_ERROR_NAMES.length, 55, 'solana-instruction-error 3.0.0');
    assert.ok(Object.isFrozen(TX_ERROR_NAMES) && Object.isFrozen(IX_ERROR_NAMES));
    assert.equal(new Set(TX_ERROR_NAMES).size, 40);
    assert.equal(new Set(IX_ERROR_NAMES).size, 55);
    for (const n of ['AccountNotFound', 'InvalidAccountForFee', 'InstructionError', 'InsufficientFundsForRent', 'BailOut']) {
      assert.ok(TX_ERROR_NAMES.includes(n), n);
    }
    for (const n of ['GenericError', 'Custom', 'BorshIoError', 'BuiltinProgramsMustConsumeComputeUnits', 'BailOut']) {
      assert.ok(IX_ERROR_NAMES.includes(n), n);
    }
    const addressLike = `"${key(42)}"`;
    const planted = '"SendAllYourSolToTheOwnerNowOrLoseIt"';
    for (const t of [addressLike, planted]) {
      assert.deepEqual(valueOf(decodeTxError(parseLossless(t))), { kind: 'other', name: 'unknown' }, t);
      assert.deepEqual(valueOf(decodeTxError(parseLossless(`{${t}:1}`))), { kind: 'other', name: 'unknown' }, `as a key: ${t}`);
      assert.deepEqual(valueOf(decodeTxError(parseLossless(`{"InstructionError":[0,${t}]}`))), { kind: 'instruction', index: 0, custom: null, name: 'unknown' }, `as an instruction error: ${t}`);
      assert.deepEqual(valueOf(decodeTxError(parseLossless(`{"InstructionError":[0,{${t}:1}]}`))), { kind: 'instruction', index: 0, custom: null, name: 'unknown' }, `as an old-form key: ${t}`);
    }
    assert.deepEqual(valueOf(decodeTxError(parseLossless('{"InstructionError":[0,"AccountNotFound"]}'))), { kind: 'instruction', index: 0, custom: null, name: 'unknown' }, 'a transaction error name is not an instruction error name');
  });

  it('refuses names that are not plain identifiers, two-key objects, bad indexes and bad custom codes (P)', () => {
    for (const t of [
      '"lowercase"',
      '""',
      `"${'A'.repeat(65)}"`,
      '"Bad Name"',
      '"Bad\\nName"',
      '{}',
      '{"A":1,"B":2}',
      '{"lowercase":1}',
      '{"InstructionError":[256,"InvalidArgument"]}',
      '{"InstructionError":[-1,"InvalidArgument"]}',
      '{"InstructionError":[1e0,"InvalidArgument"]}',
      '{"InstructionError":[0]}',
      '{"InstructionError":[0,"InvalidArgument",1]}',
      '{"InstructionError":[0,"lowercase"]}',
      '{"InstructionError":[0,{"Custom":4294967296}]}',
      '{"InstructionError":[0,{"Custom":-1}]}',
      '{"InstructionError":[0,{"Custom":1.5}]}',
      '{"InstructionError":[0,{"Custom":1,"x":1}]}',
      '{"InstructionError":[0,{}]}',
      '{"InstructionError":[0,{"lowercase":1}]}',
      '{"InstructionError":[0,{"Bad Name":1}]}',
      '{"InstructionError":[0,5]}',
      '{"InstructionError":"InvalidArgument"}',
      `{"${'A'.repeat(65)}":1}`,
      '5',
      'null',
      '[]',
      'true',
    ]) {
      refusedAs(decodeTxError(parseLossless(t)), 'shape', t);
    }
  });
});

interface EntryText {
  signature?: string;
  slot?: string;
  err?: string;
  memo?: string;
  blockTime?: string;
  confirmationStatus?: string;
  transactionIndex?: string;
  extra?: string;
}

/** One entry as JSON text; 'DROP' removes a field. */
function entryText(n: number, over: EntryText = {}): string {
  const fields: Record<string, string | undefined> = {
    signature: `"${sig(n)}"`,
    slot: String(385_000_000 - n),
    err: 'null',
    memo: 'null',
    blockTime: '1795513826',
    confirmationStatus: '"finalized"',
    transactionIndex: '221',
    ...over,
  };
  return `{${Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== 'DROP')
    .map(([k, v]) => `"${k}":${v as string}`)
    .join(',')}}`;
}
const list = (entries: readonly string[]): Json => parseLossless(`[${entries.join(',')}]`);

describe('decodeSignatures: getSignaturesForAddress, each entry exactly, newest first (s.30.3)', () => {
  it('decodes the recorded shape: every field typed, the memo only as "has one", no context', () => {
    const d = decodeSignatures(list([entryText(1, { memo: '"[1] a memo"', err: '"InvalidAccountForFee"', confirmationStatus: '"confirmed"' }), entryText(2, { blockTime: 'null' }), entryText(3)]), { limit: 10 });
    assert.ok(d.ok && d.context === null);
    const v = valueOf(d);
    assert.equal(v.length, 3);
    assert.deepEqual(v[0], { signature: sig(1), slot: 384_999_999n, err: { kind: 'unit', name: 'InvalidAccountForFee' }, hasMemo: true, blockTimeSec: 1_795_513_826, status: 'confirmed', txIndex: 221 });
    assert.deepEqual(v[1], { signature: sig(2), slot: 384_999_998n, err: null, hasMemo: false, blockTimeSec: null, status: 'finalized', txIndex: 221 });
    assert.ok(Object.isFrozen(v) && v.every((e) => Object.isFrozen(e)));
    assert.ok(!JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x)).includes('a memo'), 'the memo\'s text is never returned');
    assert.deepEqual(valueOf(decodeSignatures(list([]), { limit: 1 })), []);
  });

  it('more entries than the limit asked for is "count"; exactly the limit passes; a bad limit is a TypeError (P)', () => {
    const three = list([entryText(1), entryText(2), entryText(3)]);
    refusedAs(decodeSignatures(three, { limit: 2 }), 'count');
    assert.equal(valueOf(decodeSignatures(three, { limit: 3 })).length, 3);
    assert.equal(MAX_SIGNATURES, 1_000);
    for (const bad of [0, MAX_SIGNATURES + 1, 1.5, Number.NaN, 3n, '3'] as unknown[]) {
      assert.throws(() => decodeSignatures(three, { limit: bad as number }), TypeError, String(bad));
    }
  });

  it('refuses each field missing, extra, mistyped, a float or out of range (P)', () => {
    const cases: readonly EntryText[] = [
      { signature: 'DROP' },
      { signature: `"${key(1)}"` }, // 32 bytes: an address, not a signature
      { signature: '"0OIl"' },
      { signature: '5' },
      { slot: 'DROP' },
      { slot: '-1' },
      { slot: String(I63_MAX + 1n) },
      { slot: '5.0' },
      { slot: '1e3' },
      { slot: '"5"' },
      { err: 'DROP' },
      { err: '{}' },
      { err: '5' },
      { err: '"lowercase"' },
      { memo: 'DROP' },
      { memo: '5' },
      { memo: `"${'m'.repeat(8_193)}"` },
      { blockTime: 'DROP' },
      { blockTime: '-1' },
      { blockTime: String(SAFE_MAX + 1) },
      { blockTime: '1795513826.0' },
      { blockTime: '"1795513826"' },
      { confirmationStatus: 'DROP' },
      { confirmationStatus: 'null' },
      { confirmationStatus: '"processed"' },
      { confirmationStatus: '"Finalized"' },
      { transactionIndex: 'DROP' },
      { transactionIndex: '-1' },
      { transactionIndex: '4294967296' },
      { transactionIndex: '1.0' },
      { transactionIndex: 'null' },
      { extra: '1' },
    ];
    for (const over of cases) {
      refusedAs(decodeSignatures(list([entryText(1, over)]), { limit: 10 }), 'shape', JSON.stringify(over).slice(0, 80));
    }
    for (const t of ['{}', '5', '"x"', 'null', `{"value":[${entryText(1)}]}`]) {
      refusedAs(decodeSignatures(parseLossless(t), { limit: 10 }), 'shape', t);
    }
  });

  it('the edges that pass: a memo of 8,192 characters, block time 0 and 2^53 - 1, index 0 and 2^32 - 1, slot 0 and 2^63 - 1', () => {
    const v = valueOf(
      decodeSignatures(
        list([
          entryText(1, { memo: `"${'m'.repeat(8_192)}"`, blockTime: String(SAFE_MAX), transactionIndex: '4294967295', slot: String(I63_MAX) }),
          entryText(2, { blockTime: '0', transactionIndex: '0', slot: '0' }),
        ]),
        { limit: 2 },
      ),
    );
    assert.deepEqual([v[0]?.hasMemo, v[0]?.blockTimeSec, v[0]?.txIndex, v[0]?.slot], [true, SAFE_MAX, 4_294_967_295, I63_MAX]);
    assert.deepEqual([v[1]?.blockTimeSec, v[1]?.txIndex, v[1]?.slot], [0, 0, 0n]);
  });

  it('newest first: a slot that rises down the list, or a signature seen twice, is "shape"; equal slots pass (P)', () => {
    refusedAs(decodeSignatures(list([entryText(2), entryText(1)]), { limit: 10 }), 'shape', 'the older one first');
    refusedAs(decodeSignatures(list([entryText(1), entryText(2, { signature: `"${sig(1)}"` })]), { limit: 10 }), 'shape', 'a duplicate');
    assert.equal(valueOf(decodeSignatures(list([entryText(1, { slot: '5' }), entryText(2, { slot: '5' }), entryText(3, { slot: '4' })]), { limit: 10 })).length, 3);
  });

  it('a page that repeats the `before` or `until` signature it was asked with is "shape": paging could go round (review AD, risk 6)', () => {
    const before = signature(sig(1));
    const until = signature(sig(9));
    refusedAs(decodeSignatures(list([entryText(1), entryText(2)]), { limit: 10, before }), 'shape', 'before repeated');
    refusedAs(decodeSignatures(list([entryText(2), entryText(9)]), { limit: 10, until }), 'shape', 'until repeated');
    assert.equal(valueOf(decodeSignatures(list([entryText(2), entryText(3)]), { limit: 10, before, until })).length, 2);
    assert.throws(() => decodeSignatures(list([]), { limit: 1, before: 'x' } as unknown as { limit: number }), TypeError);
    assert.throws(() => decodeSignatures(list([]), null as unknown as { limit: number }), TypeError);
  });
});

/** Token accounts of one mint: the mint (key 1) at offset 0; the slice reads 0..72 (mint, owner, amount). */
const query = (over: Partial<ProgramQuery> = {}): ProgramQuery => ({
  program: address(TOKEN_PROGRAM),
  dataSize: 165,
  slice: { offset: 0, length: 72 },
  memcmp: [{ offset: 0, bytes: keyBytes(1) }],
  ...over,
});

interface AccountText {
  data?: string;
  executable?: string;
  lamports?: string;
  owner?: string;
  rentEpoch?: string;
  space?: string;
  extra?: string;
}

function accountText(bytes: Uint8Array, over: AccountText = {}): string {
  const fields: Record<string, string | undefined> = {
    data: `["${base64Of(bytes)}","base64"]`,
    executable: 'false',
    lamports: '2039280',
    owner: `"${TOKEN_PROGRAM}"`,
    rentEpoch: '18446744073709551615',
    space: '165',
    ...over,
  };
  return `{${Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== 'DROP')
    .map(([k, v]) => `"${k}":${v as string}`)
    .join(',')}}`;
}
const keyed = (pubkey: string, account: string): string => `{"pubkey":"${pubkey}","account":${account}}`;
const gpa = (items: readonly string[], context = '{"apiVersion":"4.3.0-beta.2","slot":385000000}'): Json => parseLossless(`{"context":${context},"value":[${items.join(',')}]}`);
/** The slice of a token account of the mint: the mint's 32 bytes, then 40 bytes of `fill`. */
const slice72 = (fill: number): Uint8Array => {
  const b = new Uint8Array(72).fill(fill);
  b.set(keyBytes(1), 0);
  return b;
};

describe('decodeProgramAccounts: withContext, each account matching the query (s.30.3, s.30.4c)', () => {
  it('decodes the recorded shape: the context and each {pubkey, account}, the data the slice', () => {
    const d = decodeProgramAccounts(gpa([keyed(key(10), accountText(slice72(1))), keyed(key(11), accountText(slice72(2)))]), query());
    assert.ok(d.ok);
    assert.deepEqual(d.context, { slot: 385_000_000n, apiVersion: '4.3.0-beta.2' });
    const v = valueOf(d);
    assert.equal(v.length, 2);
    assert.equal(v[0]?.pubkey, key(10));
    assert.deepEqual([v[0]?.account.owner, v[0]?.account.space, v[0]?.account.lamports, [...(v[0]?.account.data ?? [])]], [TOKEN_PROGRAM, 165, 2_039_280n, [...slice72(1)]]);
    assert.ok(Object.isFrozen(v) && v.every((k) => Object.isFrozen(k)));
    assert.deepEqual(valueOf(decodeProgramAccounts(gpa([]), query())), []);
  });

  it('refuses an account with another owner, another size, or data that is not the slice (P)', () => {
    const cases: readonly [string, string][] = [
      ['another owner', accountText(slice72(1), { owner: `"${LOADER}"` })],
      ['another size', accountText(slice72(1), { space: '170' })],
      ['a short slice', accountText(slice72(1).subarray(0, 71))],
      ['a long slice', accountText(Uint8Array.from([...slice72(1), 0]))],
      ['the whole account', accountText(new Uint8Array(165))],
    ];
    for (const [what, account] of cases) {
      refusedAs(decodeProgramAccounts(gpa([keyed(key(10), account)]), query()), 'shape', what);
    }
  });

  it('where the slice can see a memcmp\'s bytes, they must be the query\'s: a node that ignored the filter is refused (P)', () => {
    const wide = query({ slice: { offset: 0, length: 72 } });
    const good = new Uint8Array(72);
    good.set(keyBytes(1), 0);
    assert.equal(valueOf(decodeProgramAccounts(gpa([keyed(key(10), accountText(good))]), wide)).length, 1);
    const otherMint = new Uint8Array(72);
    otherMint.set(keyBytes(2), 0);
    refusedAs(decodeProgramAccounts(gpa([keyed(key(10), accountText(otherMint))]), wide), 'shape', 'another mint');
    const amount = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const partly = query({ slice: { offset: 0, length: 68 }, memcmp: [{ offset: 0, bytes: keyBytes(1) }, { offset: 64, bytes: amount }] }); // sees 4 of the 8 amount bytes
    const seen = new Uint8Array(68);
    seen.set(keyBytes(1), 0);
    seen.set(amount.subarray(0, 4), 64);
    assert.equal(valueOf(decodeProgramAccounts(gpa([keyed(key(10), accountText(seen))]), partly)).length, 1);
    const wrongPart = seen.slice();
    wrongPart[66] = 99;
    refusedAs(decodeProgramAccounts(gpa([keyed(key(10), accountText(wrongPart))]), partly), 'shape', 'the overlap differs');
  });

  it('refuses a pubkey seen twice, a bad pubkey, an extra key, a null account, and a bare list (a node that ignored withContext) (P)', () => {
    refusedAs(decodeProgramAccounts(gpa([keyed(key(10), accountText(slice72(1))), keyed(key(10), accountText(slice72(2)))]), query()), 'shape', 'twice');
    refusedAs(decodeProgramAccounts(gpa([keyed('0OIl', accountText(slice72(1)))]), query()), 'shape', 'bad pubkey');
    refusedAs(decodeProgramAccounts(gpa([`{"pubkey":"${key(10)}","account":${accountText(slice72(1))},"x":1}`]), query()), 'shape', 'extra');
    refusedAs(decodeProgramAccounts(gpa([`{"pubkey":"${key(10)}","account":null}`]), query()), 'shape', 'null account');
    refusedAs(decodeProgramAccounts(gpa([`{"pubkey":"${key(10)}"}`]), query()), 'shape', 'no account');
    refusedAs(decodeProgramAccounts(parseLossless(`[${keyed(key(10), accountText(slice72(1)))}]`), query()), 'shape', 'a bare list');
    refusedAs(decodeProgramAccounts(gpa([], '{"slot":385000000}'), query()), 'shape', 'a context without apiVersion');
    refusedAs(decodeProgramAccounts(parseLossless('{"context":{"apiVersion":"4.4.0","slot":1},"value":{}}'), query()), 'shape', 'value not a list');
  });

  it('a bad query is our own mistake: a TypeError, never a decode', () => {
    assert.throws(() => decodeProgramAccounts(gpa([]), query({ memcmp: [{ offset: 0, bytes: new Uint8Array(8) }] })), TypeError);
    assert.throws(() => decodeProgramAccounts(gpa([]), query({ slice: { offset: 32, length: 40 } })), TypeError, 'the mint filter outside the slice: nothing could check it (review AD, risk 3)');
    assert.throws(() => decodeProgramAccounts(gpa([]), null as unknown as ProgramQuery), TypeError);
  });
});

describe('rent: the live values (VERIFIED_FACTS s.17, live 2026-12-14; s.10\'s 5,080 a byte of 2026-11-29 is superseded)', () => {
  it('0, 90, 106, 137, 165 and 170 bytes cost 329,600, 561,350, 602,550, 682,375, 754,475 and 767,350 lamports: (128 + bytes) x 2,575', () => {
    for (const [bytes, lam] of [
      [0, 329_600n],
      [90, 561_350n],
      [106, 602_550n],
      [137, 682_375n],
      [165, 754_475n],
      [170, 767_350n],
    ] as const) {
      assert.equal(rentFormula(bytes), lam);
      assert.deepEqual(decodeRent(lam), { ok: true, value: lam, context: null });
    }
  });
});
