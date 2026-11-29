// The step 7h-2 call builders (docs/CHAIN_DESIGN.md s.30.3): getTransaction always asks for version 1
// in base64 and never sends minContextSlot (4.4 only, and the endpoint mixes versions, s.30.4b);
// simulateTransaction always sends sigVerify false, replaceRecentBlockhash true and innerInstructions
// false, never `accounts`, and only an unsigned legacy or v0 transaction passes the local check: 1 to
// 1,232 bytes, a signature count of 1 to 127 that the message header repeats, every signature byte
// zero (R10). Written before the builders.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { calls, encodeRequest, MAX_SIM_TX_BYTES, type RpcCall } from '../../../src/chain/rpc.ts';
import { base58Of, base64Of } from '../../../src/core/encode.ts';
import { signature, slot, type Signature } from '../../../src/core/solana.ts';

const S = slot(385_000_000n);
const wire = (c: RpcCall): string => encodeRequest(1n, c.method, c.params);
const sig = (n: number): Signature => {
  const b = new Uint8Array(64);
  b[0] = 9;
  b[63] = n & 255;
  return signature(base58Of(b));
};

/**
 * A synthetic unsigned transaction: n zero signatures, then a legacy message (header [signers, 0, 1]) or a
 * v0 one (0x80 first), with `keys` synthetic account keys, a zero blockhash and no instructions.
 */
function unsigned(n: number, o: { v0?: boolean; signers?: number; keys?: number } = {}): Uint8Array {
  const keys = o.keys ?? Math.max(n, 1) + 1;
  const header = [o.signers ?? n, 0, 1];
  const message = [...(o.v0 === true ? [0x80] : []), ...header, keys];
  for (let k = 0; k < keys; k += 1) {
    message.push(7, ...new Array<number>(30).fill(0), k);
  }
  message.push(...new Array<number>(32).fill(0), 0); // the blockhash, no instructions
  if (o.v0 === true) {
    message.push(0); // no address table lookups
  }
  return Uint8Array.from([n, ...new Array<number>(64 * n).fill(0), ...message]);
}

describe('calls.transaction: getTransaction, version 1 and base64, no minContextSlot (s.30.3, s.30.4b)', () => {
  it('writes exactly the signature and {commitment, encoding, maxSupportedTransactionVersion: 1} (P)', () => {
    assert.equal(
      wire(calls.transaction(sig(1))),
      `{"jsonrpc":"2.0","id":1,"method":"getTransaction","params":["${sig(1)}",{"commitment":"confirmed","encoding":"base64","maxSupportedTransactionVersion":1}]}`,
    );
    assert.ok(!wire(calls.transaction(sig(1))).includes('minContextSlot'));
    const c = calls.transaction(sig(2));
    assert.deepEqual(c.params[1], { commitment: 'confirmed', encoding: 'base64', maxSupportedTransactionVersion: 1n }, 'the builder writes version 1 itself, not only the encoder');
    assert.ok(Object.isFrozen(c) && Object.isFrozen(c.params) && Object.isFrozen(c.params[1]));
  });

  it('refuses anything that is not a signature', () => {
    for (const bad of ['x', base58Of(new Uint8Array(32).fill(7)), 5, null] as unknown[]) {
      assert.throws(() => calls.transaction(bad as Signature), TypeError);
    }
  });
});

describe('calls.simulate: an unsigned legacy or v0 transaction only, checked before anything is sent (s.30.3, R10)', () => {
  it('writes the base64 bytes and exactly {encoding, commitment, sigVerify false, replaceRecentBlockhash true, innerInstructions false, minContextSlot}; never accounts (P)', () => {
    for (const tx of [unsigned(1), unsigned(2, { v0: true })]) {
      assert.equal(
        wire(calls.simulate(tx, S)),
        `{"jsonrpc":"2.0","id":1,"method":"simulateTransaction","params":["${base64Of(tx)}",{"encoding":"base64","commitment":"confirmed","sigVerify":false,"replaceRecentBlockhash":true,"innerInstructions":false,"minContextSlot":385000000}]}`,
      );
    }
    const c = calls.simulate(unsigned(1), S);
    assert.ok(Object.isFrozen(c) && Object.isFrozen(c.params) && Object.isFrozen(c.params[1]));
    assert.ok(!wire(c).includes('"accounts"'));
  });

  it('refuses a non-zero byte in any signature, at the first, a middle and the last position (P)', () => {
    const tx = unsigned(3);
    for (const at of [1, 64, 65, 100, 128, 129, 192]) {
      const bad = tx.slice();
      bad[at] = 1;
      assert.throws(() => calls.simulate(bad, S), TypeError, String(at));
    }
  });

  it('refuses a signature count unequal to the header, 0, 128 or more, and a count with no message after it (P)', () => {
    assert.throws(() => calls.simulate(unsigned(2, { signers: 1 }), S), TypeError, 'two signatures, one signer');
    assert.throws(() => calls.simulate(unsigned(1, { signers: 2 }), S), TypeError, 'one signature, two signers');
    assert.throws(() => calls.simulate(unsigned(2, { v0: true, signers: 3 }), S), TypeError, 'v0 header');
    assert.throws(() => calls.simulate(Uint8Array.from([0, 1, 0, 1, 0]), S), TypeError, 'no signature');
    const zeros = new Uint8Array(1 + 64);
    zeros[0] = 1;
    assert.throws(() => calls.simulate(zeros, S), TypeError, 'a signature and no message');
    const big = unsigned(1);
    big[0] = 0x80;
    assert.throws(() => calls.simulate(big, S), TypeError, '128 or more is a two-byte count');
  });

  it('refuses a version 1 transaction (0x81 first), an unknown message version, more than 1,232 bytes, nothing, and what is not bytes (P)', () => {
    const v1 = unsigned(1);
    v1[0] = 0x81;
    assert.throws(() => calls.simulate(v1, S), TypeError, '0x81: a v1 transaction');
    const unknown = unsigned(1, { v0: true });
    unknown[1 + 64] = 0x81; // a message version 1 prefix after the signatures
    assert.throws(() => calls.simulate(unknown, S), TypeError, 'a message prefix other than legacy or 0x80');
    assert.equal(MAX_SIM_TX_BYTES, 1_232);
    const largest = unsigned(1, { keys: Math.floor((1_232 - 1 - 64 - 4 - 33) / 32) });
    const padded = Uint8Array.from([...largest, ...new Array<number>(1_232 - largest.length).fill(0)]);
    assert.equal(padded.length, 1_232);
    assert.doesNotThrow(() => calls.simulate(padded, S), 'exactly 1,232 bytes');
    assert.throws(() => calls.simulate(Uint8Array.from([...padded, 0]), S), TypeError, '1,233 bytes');
    for (const bad of [new Uint8Array(0), [1, 0], base64Of(unsigned(1)), null, new Uint16Array(70)] as unknown[]) {
      assert.throws(() => calls.simulate(bad as Uint8Array, S), TypeError);
    }
    assert.throws(() => calls.simulate(unsigned(1), -1n as typeof S), TypeError);
  });

  it('a single flipped bit anywhere in the signatures or the count is refused, 1,000 random cases', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4 }), fc.nat(), fc.integer({ min: 0, max: 7 }), (n, pick, bit) => {
        const tx = unsigned(n);
        const at = pick % (1 + 64 * n);
        const bad = tx.slice();
        bad[at] = (bad[at] ?? 0) ^ (1 << bit);
        assert.throws(() => calls.simulate(bad, S), TypeError);
      }),
      { numRuns: 1_000 },
    );
  });

  it('encodeRequest checks a simulateTransaction call again: a hand-built one cannot skip the local check (review AD, security 4) (P)', () => {
    const good = calls.simulate(unsigned(1), S);
    assert.equal(encodeRequest(1n, good.method, good.params), wire(good), 'the builder\'s own call passes');
    // what is sent is what was checked: a value that changes between reads cannot slip through (the re-check)
    const flipping = { ...(good.params[1] as Record<string, unknown>) };
    let reads = 0;
    Object.defineProperty(flipping, 'sigVerify', { enumerable: true, get: () => reads++ > 0 });
    assert.ok(encodeRequest(1n, 'simulateTransaction', [good.params[0], flipping] as never).includes('"sigVerify":false'), 'the checked config is sent');
    const signedText = base64Of(Uint8Array.from([...unsigned(1)].map((b, i) => (i === 5 ? 1 : b))));
    const swapping: unknown[] = [undefined, good.params[1]];
    let textReads = 0;
    Object.defineProperty(swapping, 0, { enumerable: true, get: () => (textReads++ === 0 ? good.params[0] : signedText) });
    const sentText = encodeRequest(1n, 'simulateTransaction', swapping as never);
    assert.ok(sentText.includes(`"${String(good.params[0])}"`) && !sentText.includes(signedText), 'the checked bytes are sent');
    const signed = unsigned(1);
    signed[10] = 1;
    const config = good.params[1] as Record<string, unknown>;
    const cases: readonly (readonly unknown[])[] = [
      [base64Of(signed), config],
      [base64Of(unsigned(1)), { ...config, sigVerify: true }],
      [base64Of(unsigned(1)), { ...config, replaceRecentBlockhash: false }],
      [base64Of(unsigned(1)), { ...config, innerInstructions: true }],
      [base64Of(unsigned(1)), { ...config, encoding: 'base58' }],
      [base64Of(unsigned(1)), { ...config, commitment: 'processed' }],
      [base64Of(unsigned(1)), { ...config, accounts: { addresses: [], encoding: 'base64' } }],
      [base64Of(unsigned(1)), { ...config, minContextSlot: -1n }],
      [base64Of(unsigned(1))],
      [base64Of(unsigned(1)), config, 1],
      [`${base64Of(unsigned(1))}=`, config],
      [`${base64Of(unsigned(1, { keys: 3 }))}=`, config], // 198 bytes: the text without the '=' would be canonical
      [unsigned(1), config],
    ];
    for (const params of cases) {
      assert.throws(() => encodeRequest(1n, 'simulateTransaction', params as never), TypeError, JSON.stringify(params, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)).slice(0, 80));
    }
    const { minContextSlot: _m, ...noSlot } = config;
    void _m;
    assert.throws(() => encodeRequest(1n, 'simulateTransaction', [base64Of(unsigned(1)), noSlot] as never), TypeError, 'no minContextSlot');
  });

  it('the bytes sent are a copy: changing the caller\'s array afterwards changes nothing', () => {
    const tx = unsigned(1);
    const c = calls.simulate(tx, S);
    const before = wire(c);
    tx[1] = 1;
    assert.equal(wire(c), before);
  });
});
