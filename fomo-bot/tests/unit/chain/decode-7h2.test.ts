// The step 7h-2 decoders (docs/CHAIN_DESIGN.md s.30.2 and s.30.3; VERIFIED_FACTS s.10): getTransaction
// (null is "not found", an answer and never a failure; the transaction's version agrees with its first
// bytes; meta's always-present keys required, its optional ones absent or set but never null, other keys
// ignored; token amounts exact digits, uiAmount checked but never returned) and simulateTransaction (the
// 14 value keys required, `accounts` and `innerInstructions` null since we ask for neither, and
// `executed` false when the run proves nothing, as in the live error answer). Synthetic fixtures in the
// recorded shapes (the fixture scan), parsed from text as the client does. Written before the decoders.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseLossless, type Json } from '../../../src/core/json.ts';
import { base58Of, base64Of } from '../../../src/core/encode.ts';
import { decodeLogsValue, decodeSimulation, decodeTransaction, MAX_INNER_TEXT, untrustedText, type Decoded, type TxLookup, type UntrustedText } from '../../../src/chain/decode.ts';
import { signature, type Signature } from '../../../src/core/solana.ts';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const U64_MAX = 18_446_744_073_709_551_615n;

const refusedAs = <T>(d: Decoded<T>, code: 'shape' | 'count', what = ''): void => {
  assert.deepEqual(d, { ok: false, code }, what);
  assert.ok(Object.isFrozen(d));
};
const valueOf = <T>(d: Decoded<T>): T => {
  assert.ok(d.ok, `expected a value, got ${d.ok ? '' : d.code}`);
  return d.value;
};
const key = (n: number): string => {
  const b = new Uint8Array(32);
  b[0] = 7;
  b[31] = n & 255;
  return base58Of(b);
};

/** The synthetic signature the fixtures' transactions carry first (never a real one). */
const SIG_BYTES = Uint8Array.from({ length: 64 }, (_v, i) => (i * 7 + 3) & 255);
const SIG: Signature = signature(base58Of(SIG_BYTES));

/**
 * Wire bytes whose first bytes say legacy, v0 or v1 (the rest is filler: the decoder reads only the version
 * and the first signature, which is SIG unless `first` is given).
 */
function txBytes(version: 'legacy' | 0 | 1, n = 1, first: Uint8Array = SIG_BYTES): Uint8Array {
  if (version === 1) {
    return Uint8Array.from([0x81, 1, 0, 1, 2, ...new Array<number>(40).fill(3)]);
  }
  const message = version === 0 ? [0x80, n, 0, 1] : [n, 0, 1];
  return Uint8Array.from([n, ...first, ...new Array<number>(64 * (n - 1)).fill(0), ...message, ...new Array<number>(40).fill(3)]);
}

type Fields = Record<string, string | undefined>;
const obj = (fields: Fields): string =>
  `{${Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== 'DROP')
    .map(([k, v]) => `"${k}":${v as string}`)
    .join(',')}}`;

const tokenText = (over: Fields = {}, ui: Fields = {}): string =>
  obj({
    accountIndex: '1',
    mint: `"${key(1)}"`,
    uiTokenAmount: obj({ amount: '"1000000"', decimals: '6', uiAmount: '1.0', uiAmountString: '"1"', ...ui }),
    owner: `"${key(2)}"`,
    programId: `"${TOKEN_PROGRAM}"`,
    ...over,
  });

const metaText = (over: Fields = {}): string =>
  obj({
    err: 'null',
    status: '{"Ok":null}',
    fee: '5037',
    preBalances: '[1000000,2039280]',
    postBalances: '[994963,2039280]',
    innerInstructions: '[]',
    logMessages: '["Program log: one","Program log: two"]',
    preTokenBalances: `[${tokenText()}]`,
    postTokenBalances: `[${tokenText({}, { amount: '"0"', uiAmount: 'null', uiAmountString: '"0"' })}]`,
    rewards: '[]',
    loadedAddresses: '{"writable":[],"readonly":[]}',
    computeUnitsConsumed: '23195',
    costUnits: '42272',
    ...over,
  });

const txText = (over: Fields = {}, meta: Fields = {}, bytes: Uint8Array = txBytes('legacy')): string =>
  obj({ slot: '385000000', transaction: `["${base64Of(bytes)}","base64"]`, meta: metaText(meta), blockTime: '1795513826', version: '"legacy"', transactionIndex: '221', ...over });

const tx = (t: string): Decoded<TxLookup> => decodeTransaction(parseLossless(t), SIG);
const found = (t: string): Extract<TxLookup, { found: true }> => {
  const v = valueOf(tx(t));
  assert.ok(v.found);
  return v;
};

describe('decodeTransaction: null, the outer shape and the version (s.30.3)', () => {
  it('null is "not found": an answer, never a failure and never "did not land" (P)', () => {
    assert.deepEqual(decodeTransaction(null, SIG), { ok: true, value: { found: false }, context: null });
    assert.ok(Object.isFrozen(valueOf(decodeTransaction(null, SIG))));
    for (const bad of ['x', base58Of(new Uint8Array(32).fill(7)), null] as unknown[]) {
      assert.throws(() => decodeTransaction(null, bad as Signature), TypeError, 'the signature asked for is ours to give right');
    }
  });

  it('decodes the recorded shape: slot, bytes, version, index, block time and the meta', () => {
    const v = found(txText());
    assert.deepEqual([v.slot, v.version, v.txIndex, v.blockTimeSec, [...v.bytes]], [385_000_000n, 'legacy', 221, 1_795_513_826, [...txBytes('legacy')]]);
    assert.equal(v.meta.fee, 5_037n);
    assert.deepEqual(v.meta.balances, { pre: [1_000_000n, 2_039_280n], post: [994_963n, 2_039_280n] });
    assert.deepEqual(v.meta.logs?.map(untrustedText), ['Program log: one', 'Program log: two']);
    assert.equal(JSON.stringify(v.meta.logs), '[{},{}]', 'log lines are untrusted text: they print as nothing (review AD, security 5)');
    assert.ok(v.meta.logs?.every((l) => Object.isFrozen(l) && typeof l === 'object'));
    // @ts-expect-error: untrusted text is not a string, so no event or log writer takes it by type
    const asText: string = v.meta.logs?.[0] as UntrustedText;
    assert.equal(typeof asText, 'object');
    assert.deepEqual([v.meta.computeUnits, v.meta.costUnits, v.meta.returnData, v.meta.err], [23_195n, 42_272n, null, null]);
    assert.deepEqual(v.meta.inner, []);
    assert.deepEqual(v.meta.loaded, { writable: [], readonly: [] });
    assert.ok(Object.isFrozen(v) && Object.isFrozen(v.meta) && Object.isFrozen(v.meta.balances) && Object.isFrozen(v.meta.tokens));
  });

  it('the transaction is the one asked for: its first signature is the signature asked with (review AD, risk 2) (P)', () => {
    const other = SIG_BYTES.slice();
    other[63] = (other[63] ?? 0) ^ 1;
    refusedAs(tx(txText({}, {}, txBytes('legacy', 1, other))), 'shape', 'another transaction (last byte)');
    const first = SIG_BYTES.slice();
    first[0] = (first[0] ?? 0) ^ 1;
    refusedAs(tx(txText({ version: '0' }, {}, txBytes(0, 2, first))), 'shape', 'another transaction (first byte, v0)');
    assert.equal(found(txText({ version: '0' }, {}, txBytes(0, 2))).version, 0, 'the first of two signatures is the one');
  });

  it('a version 1 transaction is refused until its signature layout is recorded (U18): nothing ties it to the signature asked for (P)', () => {
    refusedAs(tx(txText({ version: '1' }, {}, txBytes(1))), 'shape', 'v1');
  });

  it('a legacy or v0 transaction is at most 1,232 bytes', () => {
    const base = txBytes('legacy');
    const max = Uint8Array.from([...base, ...new Array<number>(1_232 - base.length).fill(3)]);
    assert.equal(found(txText({}, {}, max)).bytes.length, 1_232);
    refusedAs(tx(txText({}, {}, Uint8Array.from([...max, 3]))), 'shape', '1,233 bytes');
  });

  it('the version agrees with the first bytes: 0x81 is version 1; else legacy or 0 by the message prefix (P)', () => {
    assert.equal(found(txText({ version: '"legacy"' }, {}, txBytes('legacy'))).version, 'legacy');
    assert.equal(found(txText({ version: '0' }, {}, txBytes(0))).version, 0);
    assert.equal(found(txText({ version: '0' }, {}, txBytes(0, 2))).version, 0, 'two signatures');
    for (const [version, bytes] of [
      ['1', txBytes('legacy')],
      ['1', txBytes(0)],
      ['0', txBytes(1)],
      ['"legacy"', txBytes(0)],
      ['0', txBytes('legacy')],
      ['"legacy"', txBytes(1)],
      ['2', txBytes(1)],
      ['"1"', txBytes(1)],
      ['null', txBytes(1)],
      ['DROP', txBytes(1)],
    ] as const) {
      refusedAs(tx(txText({ version }, {}, bytes)), 'shape', `${version} on ${bytes[0]}`);
    }
    const unknownPrefix = txBytes(0);
    unknownPrefix[1 + 64] = 0x82;
    refusedAs(tx(txText({ version: '0' }, {}, unknownPrefix)), 'shape', 'a message prefix above 0x80');
    refusedAs(tx(txText({ version: '"legacy"' }, {}, unknownPrefix)), 'shape', 'a message prefix above 0x80 is not legacy either');
    for (const [version, firstByte] of [['"legacy"', 0], ['0', 0], ['1', 0x82], ['"legacy"', 0x90]] as const) {
      const odd = txBytes('legacy');
      odd[0] = firstByte;
      refusedAs(tx(txText({ version }, {}, odd)), 'shape', `first byte ${firstByte}: no signature count and not 0x81`);
    }
    const cut = txBytes('legacy').slice(0, 1 + 64);
    refusedAs(tx(txText({ version: '"legacy"' }, {}, cut)), 'shape', 'no message after the signatures');
  });

  it('refuses a bad outer field: slot, transaction, meta null, block time, index, an extra key (P)', () => {
    for (const over of [
      { slot: '-1' },
      { slot: 'DROP' },
      { transaction: `"${base64Of(txBytes(1))}"` },
      { transaction: `["${base64Of(txBytes(1))}","base58"]` },
      { transaction: '["","base64"]' },
      { transaction: `["${base64Of(new Uint8Array(4_097).fill(0x81))}","base64"]` },
      { meta: 'null' },
      { meta: 'DROP' },
      { blockTime: '-1' },
      { blockTime: '1.5' },
      { transactionIndex: '-1' },
      { transactionIndex: '4294967296' },
      { extra: '1' },
    ] as Fields[]) {
      refusedAs(tx(txText(over)), 'shape', JSON.stringify(over).slice(0, 60));
    }
    assert.equal(found(txText({ transactionIndex: 'DROP' })).txIndex, null, 'transactionIndex may be absent (before 4.0)');
    assert.equal(found(txText({ blockTime: 'null' })).blockTimeSec, null);
    for (const t of ['5', '"x"', '[]', '{}']) {
      refusedAs(tx(t), 'shape', t);
    }
  });
});

describe('decodeTransaction: the meta (s.30.3)', () => {
  it('each always-present key is required (P)', () => {
    for (const k of ['err', 'status', 'fee', 'preBalances', 'postBalances', 'innerInstructions', 'logMessages', 'preTokenBalances', 'postTokenBalances', 'rewards', 'loadedAddresses']) {
      refusedAs(tx(txText({}, { [k]: 'DROP' })), 'shape', k);
    }
  });

  it('the optional ones are absent or set, never null; unknown keys are ignored', () => {
    const v = found(txText({}, { computeUnitsConsumed: 'DROP', costUnits: 'DROP' }));
    assert.deepEqual([v.meta.computeUnits, v.meta.costUnits, v.meta.returnData], [null, null, null]);
    for (const k of ['computeUnitsConsumed', 'costUnits', 'returnData']) {
      refusedAs(tx(txText({}, { [k]: 'null' })), 'shape', `${k} null`);
    }
    assert.equal(found(txText({}, { somethingNew: '{"a":1}' })).meta.fee, 5_037n, 'an unknown key is ignored (R7)');
    const r = found(txText({}, { returnData: `{"programId":"${TOKEN_PROGRAM}","data":["${base64Of(Uint8Array.from([1, 2, 3]))}","base64"]}` }));
    assert.deepEqual([r.meta.returnData?.programId, [...(r.meta.returnData?.data ?? [])]], [TOKEN_PROGRAM, [1, 2, 3]]);
    refusedAs(tx(txText({}, { returnData: `{"programId":"${TOKEN_PROGRAM}","data":["${base64Of(new Uint8Array(1_025))}","base64"]}` })), 'shape', 'return data over 1,024 bytes');
  });

  it('err and status agree; a failed transaction is an answer carrying its err', () => {
    const failed = found(txText({}, { err: '{"InstructionError":[2,{"Custom":6001}]}', status: '{"Err":{"InstructionError":[2,{"Custom":6001}]}}' }));
    assert.deepEqual(failed.meta.err, { kind: 'instruction', index: 2, custom: 6_001, name: null });
    for (const [err, status] of [
      ['null', '{"Err":"AccountNotFound"}'],
      ['"AccountNotFound"', '{"Ok":null}'],
      ['"AccountNotFound"', '{"Err":"BlockhashNotFound"}'],
      ['null', '{"Ok":null,"Err":null}'],
      ['null', '{"Ok":1}'],
      ['"lowercase"', '{"Err":"lowercase"}'],
      ['"AccountNotFound"', '{"Err":5}'],
    ] as const) {
      refusedAs(tx(txText({}, { err, status })), 'shape', `${err} / ${status}`);
    }
  });

  it('balances are u64 lists of equal length, 1 to 256; fee u64 (P)', () => {
    for (const over of [
      { fee: '-1' },
      { fee: '1.5' },
      { preBalances: '[1]' },
      { preBalances: '[]', postBalances: '[]' },
      { preBalances: '[-1,2039280]' },
      { preBalances: `[${U64_MAX + 1n},2039280]` },
      { preBalances: `[${new Array(257).fill('1').join(',')}]`, postBalances: `[${new Array(257).fill('1').join(',')}]` },
    ] as Fields[]) {
      refusedAs(tx(txText({}, over)), 'shape', JSON.stringify(over).slice(0, 60));
    }
    assert.equal(found(txText({}, { fee: String(U64_MAX) })).meta.fee, U64_MAX);
  });

  it('token amounts are exact digits up to 2^64 - 1; `01`, 21 digits, 2^64 and `1e3` are refused; uiAmount is checked but never returned (P)', () => {
    const t = found(txText());
    assert.deepEqual(t.meta.tokens.pre, [{ accountIndex: 1, mint: key(1), amount: 1_000_000n, decimals: 6, owner: key(2), programId: TOKEN_PROGRAM }]);
    assert.ok(!('uiAmount' in (t.meta.tokens.pre?.[0] ?? {})) && !('uiAmountString' in (t.meta.tokens.pre?.[0] ?? {})));
    assert.equal(found(txText({}, { preTokenBalances: `[${tokenText({}, { amount: `"${U64_MAX}"` })}]` })).meta.tokens.pre?.[0]?.amount, U64_MAX);
    for (const ui of [
      { amount: '"01"' },
      { amount: `"${'1'.repeat(21)}"` },
      { amount: `"${U64_MAX + 1n}"` },
      { amount: '"1e3"' },
      { amount: '"-1"' },
      { amount: '""' },
      { amount: '1000000' },
      { decimals: '256' },
      { decimals: '"6"' },
      { uiAmount: '"1"' },
      { uiAmountString: '1' },
      { uiAmountString: 'DROP' },
      { extra: '1' },
    ] as Fields[]) {
      refusedAs(tx(txText({}, { preTokenBalances: `[${tokenText({}, ui)}]` })), 'shape', JSON.stringify(ui));
    }
    for (const item of ['5', 'null', '[]', '"x"']) {
      refusedAs(tx(txText({}, { postTokenBalances: `[${item}]` })), 'shape', `a token balance that is ${item}`);
    }
    for (const over of [{ accountIndex: '256' }, { mint: '"x"' }, { owner: 'null' }, { programId: '"x"' }, { extra: '1' }] as Fields[]) {
      refusedAs(tx(txText({}, { preTokenBalances: `[${tokenText(over)}]` })), 'shape', JSON.stringify(over));
    }
    refusedAs(tx(txText({}, { postTokenBalances: `[${tokenText()},${tokenText({}, { amount: '"100"' })}]` })), 'shape', 'one account twice in a list (review AD, risk 1)');
    refusedAs(tx(txText({}, { postTokenBalances: `[${tokenText({ accountIndex: '2' })}]` })), 'shape', 'an index past the 2 account keys');
    assert.equal(found(txText({}, { postTokenBalances: `[${tokenText({ accountIndex: '0' })},${tokenText()}]` })).meta.tokens.post?.length, 2);
    refusedAs(tx(txText({}, { postTokenBalances: 'null' })), 'shape', 'a pre list with no post list');
    refusedAs(tx(txText({}, { preTokenBalances: 'null' })), 'shape', 'a post list with no pre list');
    const noOwner = found(txText({}, { preTokenBalances: `[${tokenText({ owner: 'DROP', programId: 'DROP' })}]` }));
    assert.deepEqual([noOwner.meta.tokens.pre?.[0]?.owner, noOwner.meta.tokens.pre?.[0]?.programId], [null, null], 'owner and programId omitted when unknown');
    assert.deepEqual(found(txText({}, { preTokenBalances: 'null', postTokenBalances: 'null' })).meta.tokens, { pre: null, post: null });
  });

  it('inner instructions in their compiled form, exactly; logs, rewards and loaded addresses checked', () => {
    const data = base58Of(Uint8Array.from([2, 0, 0, 0, 64, 66, 15, 0, 0, 0, 0, 0]));
    const inner = found(txText({}, { innerInstructions: `[{"index":0,"instructions":[{"programIdIndex":3,"accounts":[0,1,2],"data":"${data}","stackHeight":2},{"programIdIndex":4,"accounts":[],"data":"","stackHeight":null}]}]` }));
    assert.deepEqual(
      inner.meta.inner?.map((s) => ({ index: s.index, instructions: s.instructions.map((i) => ({ p: i.programIdIndex, a: [...i.accounts], d: [...i.data], h: i.stackHeight })) })),
      [{ index: 0, instructions: [{ p: 3, a: [0, 1, 2], d: [2, 0, 0, 0, 64, 66, 15, 0, 0, 0, 0, 0], h: 2 }, { p: 4, a: [], d: [], h: null }] }],
    );
    assert.equal(found(txText({}, { innerInstructions: 'null' })).meta.inner, null);
    const ix = (data: string): string => `{"programIdIndex":3,"accounts":[0],"data":"${data}","stackHeight":null}`;
    const big = '2'.repeat(4_000);
    assert.equal(MAX_INNER_TEXT, 22_400);
    const fits = Math.floor(MAX_INNER_TEXT / big.length);
    const rest = '2'.repeat(MAX_INNER_TEXT - fits * big.length);
    assert.equal(found(txText({}, { innerInstructions: `[{"index":0,"instructions":[${[...new Array<string>(fits).fill(ix(big)), ix(rest)].join(',')}]}]` })).meta.inner?.[0]?.instructions.length, fits + 1, 'exactly the total passes');
    refusedAs(tx(txText({}, { innerInstructions: `[{"index":0,"instructions":[${[...new Array<string>(fits).fill(ix(big)), ix(`${rest}2`)].join(',')}]}]` })), 'shape', 'one character over the total');
    const started = performance.now();
    assert.equal(found(txText({}, { innerInstructions: `[{"index":0,"instructions":[${new Array<string>(fits).fill(ix(big)).join(',')}]}]` })).meta.inner?.[0]?.instructions.length, fits);
    assert.ok(performance.now() - started < 1_000, 'the most inner data a transaction may carry decodes quickly');
    refusedAs(tx(txText({}, { innerInstructions: `[{"index":0,"instructions":[${new Array<string>(fits + 1).fill(ix(big)).join(',')}]},{"index":1,"instructions":[]}]` })), 'shape', 'over the total, in one set');
    const half = new Array<string>(Math.ceil((fits + 1) / 2)).fill(ix(big)).join(',');
    refusedAs(tx(txText({}, { innerInstructions: `[{"index":0,"instructions":[${half}]},{"index":1,"instructions":[${half}]}]` })), 'shape', 'over the total, across sets');
    for (const innerText of [
      '[{"index":256,"instructions":[]}]',
      '[{"index":0}]',
      '[{"index":0,"instructions":[],"x":1}]',
      '[{"index":0,"instructions":[{"programIdIndex":3,"accounts":[0],"data":"0OIl","stackHeight":null}]}]',
      '[{"index":0,"instructions":[{"programIdIndex":3,"accounts":[0],"data":5,"stackHeight":null}]}]',
      '[{"index":0,"instructions":[{"programIdIndex":256,"accounts":[0],"data":"","stackHeight":null}]}]',
      '[{"index":0,"instructions":[{"programIdIndex":3,"accounts":[256],"data":"","stackHeight":null}]}]',
      '[{"index":0,"instructions":[{"programIdIndex":3,"accounts":[0],"data":""}]}]',
      '[{"index":0,"instructions":[{"programIdIndex":3,"accounts":[0],"data":"","stackHeight":-1}]}]',
      '[{"index":0,"instructions":[{"programIdIndex":3,"accounts":[0],"data":"","stackHeight":null,"x":1}]}]',
    ]) {
      refusedAs(tx(txText({}, { innerInstructions: innerText })), 'shape', innerText);
    }
    assert.equal(found(txText({}, { logMessages: 'null' })).meta.logs, null);
    for (const over of [{ logMessages: '[1]' }, { logMessages: '"x"' }, { rewards: '{}' }, { loadedAddresses: '{"writable":[]}' }, { loadedAddresses: '{"writable":["x"],"readonly":[]}' }] as Fields[]) {
      refusedAs(tx(txText({}, over)), 'shape', JSON.stringify(over));
    }
    assert.equal(found(txText({}, { rewards: 'null' })).meta.fee, 5_037n);
    const loaded = found(txText({}, { loadedAddresses: `{"writable":["${key(5)}"],"readonly":["${key(6)}"]}` }));
    assert.deepEqual(loaded.meta.loaded, { writable: [key(5)], readonly: [key(6)] });
  });
});

/** The simulation value, as in the live error answer (VERIFIED_FACTS s.10), each field replaceable. */
const simValue = (over: Fields = {}): string =>
  obj({
    accounts: 'null',
    err: '"InvalidAccountForFee"',
    fee: 'null',
    innerInstructions: 'null',
    loadedAccountsDataSize: '0',
    loadedAddresses: '{"readonly":[],"writable":[]}',
    logs: '[]',
    postBalances: '[1]',
    postTokenBalances: '[]',
    preBalances: '[1]',
    preTokenBalances: '[]',
    replacementBlockhash: `{"blockhash":"${key(9)}","lastValidBlockHeight":453316175}`,
    returnData: 'null',
    unitsConsumed: '0',
    ...over,
  });
const sim = (value: string, context = '{"apiVersion":"4.4.2","slot":385000000}'): Json => parseLossless(`{"context":${context},"value":${value}}`);

describe('decodeSimulation: the 14 value keys, nothing we did not ask for, and whether it ran (s.30.3)', () => {
  it('the live error shape: err, not executed (fee null, no units, no logs), its context (P)', () => {
    const d = decodeSimulation(sim(simValue()));
    assert.ok(d.ok);
    assert.deepEqual(d.context, { slot: 385_000_000n, apiVersion: '4.4.2' });
    assert.deepEqual(d.value, { err: { kind: 'unit', name: 'InvalidAccountForFee' }, executed: false, logs: [], unitsConsumed: 0n, fee: null, balances: { pre: [1n], post: [1n] }, tokens: { pre: [], post: [] }, returnData: null });
    assert.ok(Object.isFrozen(d.value));
  });

  it('a run that executed: fee set and units or logs; a fee with no units and no logs did not (P)', () => {
    const ran = valueOf(decodeSimulation(sim(simValue({ err: 'null', fee: '5000', unitsConsumed: '23195', logs: '["Program log: x"]', preBalances: '[1000000,2039280]', postBalances: '[995000,2039280]' }))));
    assert.deepEqual([ran.err, ran.executed, ran.fee, ran.unitsConsumed], [null, true, 5_000n, 23_195n]);
    assert.deepEqual(ran.logs.map(untrustedText), ['Program log: x']);
    assert.equal(JSON.stringify(ran.logs), '[{}]');
    assert.equal(valueOf(decodeSimulation(sim(simValue({ err: 'null', fee: '5000', unitsConsumed: '0', logs: '["Program log: x"]' })))).executed, true, 'logs are enough');
    assert.equal(valueOf(decodeSimulation(sim(simValue({ err: 'null', fee: '5000', unitsConsumed: '1', logs: '[]' })))).executed, true, 'units are enough');
    assert.equal(valueOf(decodeSimulation(sim(simValue({ err: 'null', fee: '5000', unitsConsumed: '0', logs: '[]' })))).executed, false, 'neither: it never ran');
    assert.equal(valueOf(decodeSimulation(sim(simValue({ err: 'null', fee: 'null', unitsConsumed: '23195', logs: '["x"]' })))).executed, false, 'no fee: the payer was refused');
  });

  it('each of the 14 keys is required; others are ignored (P)', () => {
    for (const k of ['accounts', 'err', 'fee', 'innerInstructions', 'loadedAccountsDataSize', 'loadedAddresses', 'logs', 'postBalances', 'postTokenBalances', 'preBalances', 'preTokenBalances', 'replacementBlockhash', 'returnData', 'unitsConsumed']) {
      assert.equal(decodeSimulation(sim(simValue({ [k]: 'DROP' }))).ok, false, k);
    }
    assert.equal(valueOf(decodeSimulation(sim(simValue({ somethingNew: '1' })))).executed, false);
  });

  it('accounts and innerInstructions must be null: we ask for neither (P)', () => {
    refusedAs(decodeSimulation(sim(simValue({ accounts: '[null]' }))), 'shape', 'accounts');
    refusedAs(decodeSimulation(sim(simValue({ innerInstructions: '[]' }))), 'shape', 'innerInstructions');
  });

  it('refuses bad values: err, fee, units, data size, balances, blockhash, return data, logs, the context', () => {
    for (const over of [
      { err: '"lowercase"' },
      { fee: '-1' },
      { unitsConsumed: '-1' },
      { unitsConsumed: 'null' },
      { loadedAccountsDataSize: '4294967296' },
      { preBalances: 'null' },
      { preBalances: '[1,2]' },
      { preBalances: '[]', postBalances: '[]' },
      { replacementBlockhash: '{"blockhash":"x","lastValidBlockHeight":1}' },
      { replacementBlockhash: `{"blockhash":"${key(9)}"}` },
      { returnData: '{}' },
      { logs: 'null' },
      { logs: '[1]' },
      { preTokenBalances: '{}' },
      { loadedAddresses: '{"readonly":[]}' },
    ] as Fields[]) {
      refusedAs(decodeSimulation(sim(simValue(over))), 'shape', JSON.stringify(over).slice(0, 60));
    }
    const noBalances = valueOf(decodeSimulation(sim(simValue({ preBalances: 'null', postBalances: 'null', replacementBlockhash: 'null' }))));
    assert.equal(noBalances.balances, null, 'both null: no balances');
    const token = '{"accountIndex":1,"mint":"' + key(1) + '","uiTokenAmount":{"amount":"5","decimals":0,"uiAmount":5.0,"uiAmountString":"5"}}';
    refusedAs(decodeSimulation(sim(simValue({ postTokenBalances: `[${token}]` }))), 'shape', 'a token index past the one account key (review AD, risk 1)');
    assert.equal(valueOf(decodeSimulation(sim(simValue({ preBalances: '[1,2]', postBalances: '[1,2]', preTokenBalances: `[${token}]`, postTokenBalances: `[${token}]` })))).tokens.post?.length, 1);
    assert.equal(valueOf(decodeSimulation(sim(simValue({ preBalances: 'null', postBalances: 'null', postTokenBalances: `[${token}]`, preTokenBalances: `[${token}]` })))).tokens.pre?.length, 1, 'no balances: no key count to check against');
    refusedAs(decodeSimulation(sim(simValue({ preTokenBalances: 'null' }))), 'shape', 'one token list null, the other a list');
    refusedAs(decodeSimulation(sim(simValue({ preBalances: '[1,2]', postBalances: '[1,2]', postTokenBalances: `[${token},${token}]` }))), 'shape', 'one account twice');
    refusedAs(decodeSimulation(parseLossless(`{"value":${simValue()}}`)), 'shape', 'no context');
    refusedAs(decodeSimulation(sim(simValue(), '{"slot":385000000}')), 'shape', 'a context without apiVersion');
    refusedAs(decodeSimulation(parseLossless(simValue())), 'shape', 'a bare value');
    refusedAs(decodeSimulation(sim('null')), 'shape', 'value null');
  });
});

// step 7h-4 (CHAIN_DESIGN.md s.35): a logsNotification's value, read by chain/ws.ts
describe('decodeLogsValue', () => {
  const logsValue = (sig = `"${SIG}"`, err = 'null', logs = '["Program log: one"]'): Json => parseLossless(`{"signature":${sig},"err":${err},"logs":${logs}}`);

  it('decodes {signature, err, logs} exactly, frozen, the lines untrusted text', () => {
    const v = valueOf(decodeLogsValue(logsValue()));
    assert.equal(v.signature, SIG);
    assert.equal(v.err, null);
    assert.deepEqual(v.logs.map(untrustedText), ['Program log: one']);
    assert.ok(Object.isFrozen(v) && Object.isFrozen(v.logs));
    assert.deepEqual(valueOf(decodeLogsValue(logsValue(undefined, '{"InstructionError":[0,"InvalidArgument"]}', '[]'))).err, { kind: 'instruction', index: 0, custom: null, name: 'InvalidArgument' });
    for (const [what, bad] of [
      ['an extra key', parseLossless(`{"signature":"${SIG}","err":null,"logs":[],"x":1}`)],
      ['no logs', parseLossless(`{"signature":"${SIG}","err":null}`)],
      ['a 32-byte signature', logsValue(`"${key(1)}"`)],
      ['a bad error', logsValue(undefined, '"lower"')],
      ['logs null', logsValue(undefined, undefined, 'null')],
      ['a line that is not text', logsValue(undefined, undefined, '[1]')],
      ['a list', parseLossless('[]')],
    ] as const) {
      refusedAs(decodeLogsValue(bad), 'shape', what);
    }
  });
});
