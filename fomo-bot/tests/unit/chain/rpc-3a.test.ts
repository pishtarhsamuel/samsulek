// Step 3a: the one program query without dataSize (PHASE3_DESIGN s.5.6; VERIFIED_FACTS s.11): Token-2022 holders
// whose accounts carry extensions have no fixed size, so the second of the two holder queries asks for the mint at 0
// and AccountType::Account ([2]) at byte 165, with no dataSize (mints and accounts under 166 bytes cannot match). It
// is allowed for the Token-2022 program and exactly that shape only; every other query keeps dataSize. Each answer
// is still checked: the owner, at least 166 bytes, the slice's length, and the mint inside the slice. Synthetic keys
// only (the fixture scan). Written before the change to src/chain/rpc.ts and decode.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeProgramAccounts } from '../../../src/chain/decode.ts';
import { calls, checkProgramQuery, encodeRequest, TOKEN_2022_PROGRAM, type ProgramQuery } from '../../../src/chain/rpc.ts';
import { base58Of, base64Of } from '../../../src/core/encode.ts';
import { parseLossless, type Json } from '../../../src/core/json.ts';
import { address, slot, type Address } from '../../../src/core/solana.ts';

const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const S = slot(385_000_000n);

/** Synthetic: 32 bytes, never a real account. */
const keyBytes = (n: number): Uint8Array => {
  const b = new Uint8Array(32);
  b[0] = 7;
  b[31] = n & 255;
  return b;
};
const key = (n: number): Address => address(base58Of(keyBytes(n)));

/** The extended-accounts query of the mint key(1), exactly as safety/holders.ts will send it. */
const extended = (over: Record<string, unknown> = {}): ProgramQuery =>
  ({
    program: TOKEN_2022_PROGRAM,
    minBytes: 166,
    slice: { offset: 0, length: 72 },
    memcmp: [
      { offset: 0, bytes: keyBytes(1) },
      { offset: 165, bytes: Uint8Array.of(2) },
    ],
    ...over,
  }) as ProgramQuery;

describe('the extended Token-2022 accounts query (step 3a)', () => {
  it('is the Token-2022 program (VERIFIED_FACTS, the token programs row)', () => {
    assert.equal(TOKEN_2022_PROGRAM, 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
  });

  it('goes on the wire as its two memcmps, no dataSize, the slice, withContext and minContextSlot (P)', () => {
    const c = calls.programAccounts(extended(), S);
    assert.equal(
      encodeRequest(1n, c.method, c.params),
      `{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","params":["${TOKEN_2022_PROGRAM}",{"commitment":"confirmed","encoding":"base64","filters":[{"memcmp":{"offset":0,"bytes":"${base64Of(keyBytes(1))}","encoding":"base64"}},{"memcmp":{"offset":165,"bytes":"Ag==","encoding":"base64"}}],"dataSlice":{"offset":0,"length":72},"withContext":true,"minContextSlot":385000000}]}`,
    );
    const q = checkProgramQuery(extended());
    assert.ok(Object.isFrozen(q) && Object.isFrozen(q.memcmp) && Object.isFrozen(q.slice));
    // a copy: changing the bytes given later changes nothing sent
    const mint = keyBytes(1);
    const copied = checkProgramQuery(extended({ memcmp: [{ offset: 0, bytes: mint }, { offset: 165, bytes: Uint8Array.of(2) }] }));
    mint[5] = 99;
    assert.equal(copied.memcmp[0]?.bytes[5], 0);
  });

  it('is refused in every other shape, so no other query can drop dataSize (P)', () => {
    const two = Uint8Array.of(2);
    const bad: [string, Record<string, unknown>][] = [
      ['another program', { program: TOKEN_PROGRAM }],
      ['minBytes 165', { minBytes: 165 }],
      ['minBytes 167', { minBytes: 167 }],
      ['minBytes as text', { minBytes: '166' }],
      ['a longer slice', { slice: { offset: 0, length: 73 } }],
      ['a shorter slice', { slice: { offset: 0, length: 71 } }],
      ['a moved slice', { slice: { offset: 1, length: 72 } }],
      ['dataSize too', { dataSize: 170 }],
      ['the type byte elsewhere', { memcmp: [{ offset: 0, bytes: keyBytes(1) }, { offset: 164, bytes: two }] }],
      ['another type byte', { memcmp: [{ offset: 0, bytes: keyBytes(1) }, { offset: 165, bytes: Uint8Array.of(1) }] }],
      ['two type bytes', { memcmp: [{ offset: 0, bytes: keyBytes(1) }, { offset: 165, bytes: Uint8Array.of(2, 0) }] }],
      ['a short mint', { memcmp: [{ offset: 0, bytes: keyBytes(1).subarray(0, 31) }, { offset: 165, bytes: two }] }],
      ['a moved mint', { memcmp: [{ offset: 1, bytes: keyBytes(1) }, { offset: 165, bytes: two }] }],
      ['the two swapped', { memcmp: [{ offset: 165, bytes: two }, { offset: 0, bytes: keyBytes(1) }] }],
      ['no type byte', { memcmp: [{ offset: 0, bytes: keyBytes(1) }] }],
      ['a third memcmp', { memcmp: [{ offset: 0, bytes: keyBytes(1) }, { offset: 165, bytes: two }, { offset: 32, bytes: keyBytes(2) }] }],
      ['a memcmp with an extra key', { memcmp: [{ offset: 0, bytes: keyBytes(1), encoding: 'base64' }, { offset: 165, bytes: two }] }],
      ['bytes as a list', { memcmp: [{ offset: 0, bytes: [...keyBytes(1)] }, { offset: 165, bytes: two }] }],
      ['an extra key', { extra: 1 }],
    ];
    for (const [what, over] of bad) {
      assert.throws(() => calls.programAccounts(extended(over), S), TypeError, what);
    }
    // and the sized form is as before: still dataSize, never minBytes
    const sized = { program: TOKEN_PROGRAM, dataSize: 165, slice: { offset: 0, length: 72 }, memcmp: [{ offset: 0, bytes: keyBytes(1) }] };
    assert.doesNotThrow(() => checkProgramQuery(sized as unknown as ProgramQuery));
    assert.throws(() => checkProgramQuery({ ...sized, minBytes: 166 } as unknown as ProgramQuery), TypeError);
    assert.throws(() => checkProgramQuery({ program: TOKEN_PROGRAM, slice: sized.slice, memcmp: sized.memcmp } as unknown as ProgramQuery), TypeError, 'neither dataSize nor minBytes');
  });
});

describe('decodeProgramAccounts for the extended query (step 3a)', () => {
  const slice72 = (mint = 1, fill = 9): Uint8Array => {
    const b = new Uint8Array(72).fill(fill);
    b.set(keyBytes(mint), 0);
    return b;
  };
  const account = (data: Uint8Array, space: number, owner: string = TOKEN_2022_PROGRAM): string =>
    `{"data":["${base64Of(data)}","base64"],"executable":false,"lamports":2108880,"owner":"${owner}","rentEpoch":18446744073709551615,"space":${space}}`;
  const answer = (items: readonly string[]): Json =>
    parseLossless(`{"context":{"apiVersion":"4.3.0","slot":385000000},"value":[${items.map((a, i) => `{"pubkey":"${key(20 + i)}","account":${a}}`).join(',')}]}`);

  it('takes accounts of 166 bytes and more, owned by Token-2022, whose slice holds the mint (P)', () => {
    const d = decodeProgramAccounts(answer([account(slice72(), 170), account(slice72(), 166), account(slice72(), 302)]), extended());
    assert.ok(d.ok);
    assert.deepEqual(
      d.value.map((k) => [k.pubkey, k.account.space]),
      [
        [key(20), 170],
        [key(21), 166],
        [key(22), 302],
      ],
    );
  });

  it('refuses the whole answer for one account that could not match: 165 bytes, another owner, another mint, a wrong slice length (P)', () => {
    for (const [what, a] of [
      ['165 bytes: a plain account, the other query\'s', account(slice72(), 165)],
      ['an account of the SPL Token program', account(slice72(), 170, TOKEN_PROGRAM)],
      ['another mint', account(slice72(2), 170)],
      ['a slice of 71 bytes', account(slice72().subarray(0, 71), 170)],
    ] as const) {
      assert.deepEqual(decodeProgramAccounts(answer([account(slice72(), 170), a]), extended()), { ok: false, code: 'shape' }, what);
    }
  });
});
