// safety/probe-tx.ts (step 3f-2, PHASE3_DESIGN s.19.1 and s.19.3; VERIFIED_FACTS s.18): buildSellTx and probeKeys, the
// unsigned v0 sells the probe simulates. Written by the test-engineer from s.19's text before the code existed and
// without reading it (D14). The expected transactions come from tests/unit/safety/probe-tx-fixtures.ts, an encoder
// written from s.19.3's tables (its sizes and headers equal the live ones of VERIFIED_FACTS s.18: 692 B [1, 0, 9],
// 989 B, 940 B). Every mint, seller, recipient, creator, pool and vault is synthetic (D13). Each test names the
// s.19.17 planted bug it is aimed at ("P: ...").
//
// Readings where s.19 is silent or ambiguous (for the main session to confirm):
// - R1, CurveSell gains `curve: Address` (ctx request.pool): s.19.3 row 5 takes bonding_curve from it and refuses
//   'input' unless it equals curvePda(mint), but s.19.1's CurveSell has no such field.
// - R2, CurveSell and SwapSell gain `mayhem: boolean` (the pre-read's flag): true is {refused: 'mayhem'} (s.19.3's
//   refusal list; s.19.1 has no field for it).
// - R3, both gain `expectedCreator: Address` (ctx creator), for "a zero or differing creator" ('creator'): sell_v2's
//   `creator` and SwapSell's `coinCreator` must be non-zero and equal to it. On sell_v3 (no creator account) nothing
//   about the creator is pinned. sell_v2 with `creator` or `feeRecipient` null is 'input' ("a missing recipient or
//   creator for the form").
// - R4, a field of the wrong type (a non-bigint amount, a tokenProgram or kind outside the union, a non-boolean
//   cashback or mayhem), an input that is not an object, and a throwing getter or proxy are 'input' (no export throws).
// - R5, each input field is read at most once: a getter answering a valid value first and another after gives the
//   first answer's transaction (as mint.ts and program-data.ts, R4 there).
// - R6, "first-appearance order" is a key's first appearance in any use (as @solana/web3.js compiles): a key used
//   readonly first and writable later is writable, at the place of its first (readonly) use within the writable group.
// - R7, "a program id" is a top-level instruction's program (pump.fun, PumpSwap, ATA, SPL Token): any of them merged
//   writable is 'program-writable'. Which refusal wins when an input has two faults is not pinned (one fault per test).
// - R8, `cu16` is exported for its test: s.19.3 asks for both forms "built and tested at 127 and 128", and no count in
//   any sell reaches 128, so the builder alone cannot show the two-byte form. Outside 0..16,383 it is not pinned.
// - R9, the order of `watched` is not pinned (compared sorted); sell_v2's watched is the accumulator only (s.19.3: row
//   19 "in watched", row 20 not).
// - R10, 'signer' and 'size' cannot be reached from any input (only the payer is ever a signer; the largest form, the
//   26-account cashback sell, is 26 keys and 1,006 B): a second signer is caught by the header and golden tests, and the
//   byte limit is pinned in the source text (1,232). A frozen exported limit would make that a value test.
// - R11, probeKeys on an unknown venue, token program or a bad key is a TypeError, as venues/pda.ts's helpers are (3f-1's
//   R6); its answer is frozen with exactly the four s.19.1 keys.
// - R12, the builder does not check that `pool` is the canonical pool or that the vaults are the pool's: s.19.3 names no
//   such refusal (the vet's canonical pool and the pre-read's vaults are taken as given). Not pinned either way.
// - R13, calls.simulate (chain/rpc.ts checkedUnsigned) also accepts a legacy message, so it cannot catch a missing v0
//   prefix: the prefix byte is pinned on its own (and by the golden bytes).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_SIM_TX_BYTES, calls } from '../../../src/chain/rpc.ts';
import { base58Of, base64Strict } from '../../../src/core/encode.ts';
import { slot, type Address } from '../../../src/core/solana.ts';
import type { TokenUnits } from '../../../src/core/units.ts';
import { buildSellTx, cu16, probeKeys, type BuildRefusal, type CurveSell, type ProbeTx, type SwapSell } from '../../../src/safety/probe-tx.ts';
import { ataPda, creatorVaultPda, curvePda, userVolumeAccumulatorPda } from '../../../src/venues/pda.ts';
import { show } from '../venues/layouts.ts';
import {
  AMOUNT,
  ATA_PROGRAM,
  DISC,
  FORMS,
  GLOBAL_CONFIG,
  K,
  PROGRAM,
  U64_MAX,
  WSOL,
  ZERO_KEY,
  ataCreateIx,
  closeIx,
  curveIn,
  decodeTx,
  expected,
  expectedIxs,
  formIn,
  handOrder,
  isSignerAt,
  isWritableAt,
  sellData,
  sellIx,
  swapIn,
  tokenProgramId,
  withSwapped,
  wsolAta,
  type CurveIn,
  type Decoded,
  type FormName,
  type SellIn,
  type SwapIn,
} from './probe-tx-fixtures.ts';

const TOKEN_PROGRAMS = ['token-2022', 'spl'] as const;

/** buildSellTx's answer, a throw reported as a failure naming its kind (never its message). */
function answer(input: unknown, what: string): unknown {
  try {
    return buildSellTx(input as CurveSell);
  } catch (e) {
    return assert.fail(`${what}: buildSellTx threw ${e instanceof Error ? e.name : typeof e} (P: a refusal thrown)`);
  }
}

/** A built transaction, or a failure naming the refusal. */
function built(input: SellIn, what: string): ProbeTx {
  const r = answer(input, what) as ProbeTx | { refused: BuildRefusal };
  assert.ok(typeof r === 'object' && r !== null && !('refused' in r), `${what}: expected a transaction, got ${show(r)}`);
  return r;
}

/** Exactly {refused: want}, frozen, never a transaction. */
function refusedAs(input: unknown, want: BuildRefusal, what: string): void {
  const r = answer(input, what);
  const seen = typeof r === 'object' && r !== null && 'bytes' in r ? 'a built transaction (P: a refusal built anyway)' : show(r);
  assert.deepEqual(r, { refused: want }, `${what}: expected {refused: '${want}'}, got ${seen}`);
  assert.ok(Object.isFrozen(r), `${what}: the refusal is frozen`);
}

/** Byte equality with the first difference named. */
function assertBytes(got: Uint8Array, want: Uint8Array, what: string): void {
  assert.ok(got instanceof Uint8Array, `${what}: bytes are a Uint8Array`);
  let at = 0;
  while (at < got.length && at < want.length && got[at] === want[at]) {
    at += 1;
  }
  if (at < got.length || at < want.length) {
    assert.fail(`${what}: first difference at byte ${at} (expected ${String(want[at])}, got ${String(got[at])}); lengths ${want.length} expected, ${got.length} got`);
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const sorted = (xs: readonly number[]): number[] => [...xs].sort((a, b) => a - b);
const keyAt = (d: Decoded, i: number | undefined): Address => d.keys[i ?? -1] ?? assert.fail(`no key at ${String(i)}`);
const ixAt = (d: Decoded, n: number): Decoded['ixs'][number] => d.ixs[n] ?? assert.fail(`no instruction ${n}`);
const indexOf = (d: Decoded, k: Address): number => {
  const n = d.keys.indexOf(k);
  assert.ok(n >= 0, 'the key is listed');
  return n;
};

// ---------------------------------------------------------------- golden bytes

describe("golden bytes: each form equals the transaction written from s.19.3's tables", () => {
  for (const tp of TOKEN_PROGRAMS) {
    for (const f of FORMS) {
      it(`${f} (${tp}): the whole unsigned transaction, byte for byte`, () => {
        const i = formIn(f, tp);
        assertBytes(built(i, f).bytes, expected(i).bytes, `${f} (${tp})`);
      });
    }
  }

  it("the sizes, key counts and headers are VERIFIED_FACTS s.18's live ones (Token-2022 coins) and s.19.3's 1,006 B", () => {
    const want: Readonly<Record<FormName, readonly [number, number, readonly [number, number, number]]>> = {
      sell_v3: [692, 17, [1, 0, 9]],
      sell_v2: [989, 26, [1, 0, 12]],
      'swap 24': [940, 24, [1, 0, 15]],
      'swap 26': [1_006, 26, [1, 0, 15]],
    };
    for (const f of FORMS) {
      const tx = built(formIn(f), f);
      const d = decodeTx(tx.bytes);
      const [bytes, keys, header] = want[f];
      assert.equal(tx.bytes.length, bytes, `${f}: bytes`);
      assert.equal(tx.keys.length, keys, `${f}: keys`);
      assert.deepEqual(d.header, header, `${f}: header`);
    }
  });

  it('the fixture itself: its key rule reproduces the hand-written orders of the four Token-2022 forms', () => {
    for (const f of FORMS) {
      assert.deepEqual(expected(formIn(f)).compiled.names, handOrder(f), f);
    }
  });
});

// ---------------------------------------------------------------- every account in its place

describe('every account in its s.19.3 row (P: any two adjacent accounts swapped, for every pair)', () => {
  for (const f of FORMS) {
    it(`${f}: each sell account names the table's key, the program index the venue`, () => {
      const i = formIn(f);
      const tx = built(i, f);
      const d = decodeTx(tx.bytes);
      const want = sellIx(i);
      const ix = ixAt(d, tx.sellIndex);
      assert.equal(ix.accounts.length, want.accounts.length, `${f}: the sell's account count`);
      want.accounts.forEach((row, n) => assert.equal(keyAt(d, ix.accounts[n]), row.key, `${f}: account #${n} ${row.name}`));
      assert.equal(keyAt(d, ix.programIndex), want.program, `${f}: the sell's program`);
    });

    it(`${f}: no pair of adjacent sell accounts swapped (each pair checked against its own mutant)`, () => {
      const i = formIn(f);
      const got = built(i, f).bytes;
      const golden = expected(i).bytes;
      const rows = sellIx(i).accounts;
      const ixIndex = i.kind === 'swap-sell' ? 1 : 0;
      for (let a = 0; a + 1 < rows.length; a += 1) {
        const mutant = withSwapped(i, ixIndex, a);
        const pair = `#${a} ${rows[a]?.name ?? ''} and #${a + 1} ${rows[a + 1]?.name ?? ''}`;
        assert.ok(!sameBytes(mutant, golden), `the fixture tells ${pair} swapped from the table (Token-2022: every account a different key)`);
        assert.ok(!sameBytes(got, mutant), `${f}: P: ${pair} swapped`);
      }
    });
  }

  it("the helper's adjacent pairs: the ATA create's five and the close's first (the close's last two are both the payer)", () => {
    const i = swapIn(false);
    const got = built(i, 'swap').bytes;
    const golden = expected(i).bytes;
    for (const [ixIndex, rows] of [[0, ataCreateIx(i.seller).accounts], [2, closeIx(i.seller).accounts]] as const) {
      for (let a = 0; a + 1 < rows.length; a += 1) {
        if (rows[a]?.key === rows[a + 1]?.key) {
          continue; // the same key twice: a swap changes nothing
        }
        const mutant = withSwapped(i, ixIndex, a);
        assert.ok(!sameBytes(mutant, golden), 'the fixture tells the swap');
        assert.ok(!sameBytes(got, mutant), `P: instruction ${ixIndex}'s #${a} ${rows[a]?.name ?? ''} and #${a + 1} ${rows[a + 1]?.name ?? ''} swapped`);
      }
    }
  });

  it("the cashback pair in the SDK's order: #21 the accumulator's WSOL ATA, #22 the accumulator (P: the cashback pair swapped)", () => {
    const i = swapIn(true);
    const tx = built(i, 'swap 26');
    const d = decodeTx(tx.bytes);
    const ix = ixAt(d, 1);
    const acc = userVolumeAccumulatorPda('pumpswap', i.seller);
    assert.equal(keyAt(d, ix.accounts[21]), wsolAta(acc), '#21 the accumulator WSOL ATA');
    assert.equal(keyAt(d, ix.accounts[22]), acc, '#22 the PumpSwap user volume accumulator');
    assert.notEqual(acc, userVolumeAccumulatorPda('pump', i.seller), "PumpSwap's own accumulator, not pump.fun's");
  });

  it('pool_v2 comes after fee_program (and the cashback pair), then the buyback recipient and its WSOL ATA last (P: pool_v2 after the buyback pair)', () => {
    for (const cashback of [false, true]) {
      const i = swapIn(cashback);
      const d = decodeTx(built(i, `cashback ${cashback}`).bytes);
      const ix = ixAt(d, 1);
      const at = cashback ? 23 : 21;
      assert.equal(ix.accounts.length, cashback ? 26 : 24, 'the account count');
      assert.equal(keyAt(d, ix.accounts[20]), PROGRAM.pumpFees, '#20 fee_program');
      assert.equal(keyAt(d, ix.accounts[at]), sellIx(i).accounts[at]?.key, `#${at} pool_v2`);
      assert.equal(keyAt(d, ix.accounts[at + 1]), i.buybackRecipient, `#${at + 1} the buyback recipient`);
      assert.equal(keyAt(d, ix.accounts[at + 2]), wsolAta(i.buybackRecipient), `#${at + 2} its WSOL ATA`);
    }
  });
});

// ---------------------------------------------------------------- flags and header

describe('writable and signer flags, header counts', () => {
  for (const tp of TOKEN_PROGRAMS) {
    for (const f of FORMS) {
      it(`${f} (${tp}): every writable account is writable and every readonly one readonly (P: each writable dropped)`, () => {
        const i = formIn(f, tp);
        const tx = built(i, f);
        const d = decodeTx(tx.bytes);
        const merged = expected(i).compiled;
        expectedIxs(i).forEach((ix, n) => {
          const got = ixAt(d, n);
          ix.accounts.forEach((row, a) => {
            const k = got.accounts[a] ?? -1;
            const want = merged.writable[merged.keys.indexOf(row.key)] ?? assert.fail('a listed key');
            if (row.w) {
              assert.ok(isWritableAt(d, k), `${f}: ${ix.name} #${a} ${row.name} is writable`);
            }
            assert.equal(isWritableAt(d, k), want, `${f}: ${ix.name} #${a} ${row.name} writable ${String(want)} (merged by OR)`);
          });
          assert.ok(!isWritableAt(d, got.programIndex), `${f}: ${ix.name}'s program id is readonly`);
        });
      });

      it(`${f} (${tp}): the payer is key 0, writable, and the only signer; every signer use is key 0 (P: the payer not a signer, a second signer)`, () => {
        const i = formIn(f, tp);
        const tx = built(i, f);
        const d = decodeTx(tx.bytes);
        assert.equal(tx.keys[0], i.seller, 'key 0 is the seller');
        assert.equal(d.header[0], 1, 'one required signature');
        assert.equal(d.header[1], 0, 'no readonly signer');
        assert.ok(isSignerAt(d, 0) && isWritableAt(d, 0), 'the payer is a writable signer');
        expectedIxs(i).forEach((ix, n) => {
          ix.accounts.forEach((row, a) => {
            if (row.s) {
              assert.equal(ixAt(d, n).accounts[a], 0, `${f}: ${ix.name} #${a} ${row.name} (a signer use) is key 0`);
            }
          });
        });
      });
    }
  }

  it('header [1, 0, R]: R the readonly non-signers, 9 / 12 / 15 / 15 on Token-2022 and 8 / 11 / 14 / 14 on SPL Token (P: readonly count off by one)', () => {
    const want: Readonly<Record<FormName, readonly [number, number]>> = { sell_v3: [9, 8], sell_v2: [12, 11], 'swap 24': [15, 14], 'swap 26': [15, 14] };
    for (const f of FORMS) {
      TOKEN_PROGRAMS.forEach((tp, n) => {
        const d = decodeTx(built(formIn(f, tp), f).bytes);
        assert.deepEqual(d.header, [1, 0, want[f][n]], `${f} (${tp})`);
        const readonly = d.keys.filter((_k, k) => !isWritableAt(d, k) && !isSignerAt(d, k)).length;
        assert.equal(readonly, d.header[2], `${f} (${tp}): the count is of the keys it names`);
      });
    }
  });
});

// ---------------------------------------------------------------- key order and dedupe

describe('key order: the payer, writable non-signers, readonly non-signers, each in first-appearance order; deduplicated, flags merged by OR', () => {
  for (const f of FORMS) {
    it(`${f}: the keys are the hand-written order (each instruction's program id after its accounts)`, () => {
      const i = formIn(f);
      const tx = built(i, f);
      const e = expected(i);
      handOrder(f).forEach((name, n) => assert.equal(tx.keys[n], e.keys[n], `${f}: key ${n} is ${name}`));
      assert.equal(tx.keys.length, handOrder(f).length, `${f}: the key count`);
      assert.deepEqual(decodeTx(tx.bytes).keys, [...tx.keys], `${f}: ProbeTx.keys are the message's keys`);
    });
  }

  it('a key used twice takes its first appearance: on PumpSwap the WSOL ATA is the first writable (the create names it), WSOL, System, SPL Token and the ATA program come before global_config (P: last appearance)', () => {
    const i = swapIn(false);
    const d = decodeTx(built(i, 'swap').bytes);
    assert.equal(indexOf(d, wsolAta(i.seller)), 1, "the seller's WSOL ATA is key 1 (its last use is the close)");
    const order = [WSOL, PROGRAM.system, PROGRAM.splToken, ATA_PROGRAM, GLOBAL_CONFIG].map((k) => indexOf(d, k));
    assert.deepEqual(order, [9, 10, 11, 12, 13], 'WSOL, System, SPL Token (the close program last uses it), the ATA program, global_config');
    assert.ok(indexOf(d, PROGRAM.splToken) < indexOf(d, PROGRAM.pumpswap), 'SPL Token before PumpSwap');
  });

  it('a key used writable and readonly is one writable key at its first place (P: flags merged by AND; last appearance): PumpSwap buyback recipient = the base vault, protocol fee recipient = the quote vault', () => {
    const cases: readonly (readonly [string, SwapIn, Address, number])[] = [
      ['buyback recipient = base vault', swapIn(false, { buybackRecipient: K.baseVault }), K.baseVault, 4],
      ['protocol fee recipient = quote vault', swapIn(false, { protocolFeeRecipient: K.quoteVault }), K.quoteVault, 5],
    ];
    for (const [what, i, key, at] of cases) {
      const tx = built(i, what);
      const d = decodeTx(tx.bytes);
      assert.equal(tx.keys.length, 23, `${what}: one key fewer`);
      assert.equal(tx.keys.filter((k: Address) => k === key).length, 1, `${what}: listed once`);
      assert.equal(indexOf(d, key), at, `${what}: at the vault's (first) place`);
      assert.ok(isWritableAt(d, at), `${what}: writable (OR)`);
      assert.equal(d.header[2], 14, `${what}: one readonly key fewer`);
      assertBytes(tx.bytes, expected(i).bytes, what);
    }
  });

  it('R6: a key used readonly first and writable later (sell_v3, buyback recipient = the mint) is writable, first in the writable group', () => {
    const i = curveIn('sell-v3', { buybackRecipient: K.mint });
    const tx = built(i, 'buyback = mint');
    const d = decodeTx(tx.bytes);
    assert.equal(indexOf(d, K.mint), 1, 'its first use (#1 base_mint) comes before bonding_curve (#5)');
    assert.ok(isWritableAt(d, 1), 'writable');
    assert.deepEqual(d.header, [1, 0, 8], 'one readonly key fewer');
    assertBytes(tx.bytes, expected(i).bytes, 'buyback = mint');
  });

  it('each key once: the payer once though named by 1 to 5 uses, the instruction indexes pointing at it', () => {
    for (const f of FORMS) {
      const tx = built(formIn(f), f);
      assert.equal(new Set(tx.keys).size, tx.keys.length, `${f}: no key twice`);
      assert.equal(tx.keys.indexOf(K.seller), 0, `${f}: the seller once, at 0`);
    }
  });

  it('the same wallet in two recipient roles is listed once (sell_v2 fee = buyback recipient; PumpSwap protocol fee = buyback recipient)', () => {
    const v2 = curveIn('sell-v2', { feeRecipient: K.buyback });
    const t2 = built(v2, 'sell_v2');
    const d2 = decodeTx(t2.bytes);
    assert.equal(t2.keys.length, 24, 'sell_v2: two keys fewer (the wallet and its WSOL ATA)');
    const s2 = ixAt(d2, 0);
    assert.equal(s2.accounts[6], s2.accounts[8], '#6 and #8 the same key');
    assert.equal(s2.accounts[7], s2.accounts[9], '#7 and #9 the same WSOL ATA');
    assertBytes(t2.bytes, expected(v2).bytes, 'sell_v2');
    const sw = swapIn(false, { protocolFeeRecipient: K.buyback });
    const ts = built(sw, 'swap');
    const ds = decodeTx(ts.bytes);
    const s1 = ixAt(ds, 1);
    assert.equal(ts.keys.length, 22, 'swap: two keys fewer');
    assert.equal(s1.accounts[9], s1.accounts[22], '#9 and the buyback recipient the same key');
    assert.equal(s1.accounts[10], s1.accounts[23], 'their WSOL ATAs the same key');
    assert.ok(isWritableAt(ds, s1.accounts[10] ?? -1) && !isWritableAt(ds, s1.accounts[9] ?? -1), 'the wallet readonly, its ATA writable');
    assertBytes(ts.bytes, expected(sw).bytes, 'swap');
  });
});

// ---------------------------------------------------------------- instruction data

describe('instruction data (s.19.3 table)', () => {
  const others = (kind: SellIn['kind']): string[] => Object.entries(DISC).filter(([k]) => k !== kind).map(([, v]) => v);
  const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

  for (const f of FORMS) {
    it(`${f}: discriminator ++ u64le(amount) ++ u64le(1), 24 bytes (P: a discriminator from another sell, min out 0)`, () => {
      const i = formIn(f);
      const tx = built(i, f);
      const data = ixAt(decodeTx(tx.bytes), tx.sellIndex).data;
      assert.equal(data.length, 24, 'exactly 24 bytes');
      assert.equal(hex(data.slice(0, 8)), DISC[i.kind], 'its own discriminator');
      for (const o of others(i.kind)) {
        assert.notEqual(hex(data.slice(0, 8)), o, 'not another sell');
      }
      assert.deepEqual([...data.slice(16)], [1, 0, 0, 0, 0, 0, 0, 0], 'minimum out 1, little-endian');
      assertBytes(data, sellData(i.kind, AMOUNT), f);
    });

    it(`${f}: the amount little-endian: 1, 0x0102030405060708 and 2^64 - 1 (P: amount big-endian)`, () => {
      const cases: readonly (readonly [bigint, readonly number[]])[] = [
        [1n, [1, 0, 0, 0, 0, 0, 0, 0]],
        [AMOUNT, [8, 7, 6, 5, 4, 3, 2, 1]],
        [U64_MAX, [255, 255, 255, 255, 255, 255, 255, 255]],
      ];
      for (const [amount, bytes] of cases) {
        const i = f === 'sell_v3' || f === 'sell_v2' ? curveIn(f === 'sell_v3' ? 'sell-v3' : 'sell-v2', { amount: amount as TokenUnits }) : swapIn(f === 'swap 26', { amount: amount as TokenUnits });
        const tx = built(i, `${f} ${amount}`);
        assert.deepEqual([...ixAt(decodeTx(tx.bytes), tx.sellIndex).data.slice(8, 16)], bytes, `${f}: ${amount}`);
      }
    });
  }

  it('ATA CreateIdempotent is the one byte 01, CloseAccount the one byte 09 (P: ATA 00, close 0a)', () => {
    for (const cashback of [false, true]) {
      const d = decodeTx(built(swapIn(cashback), 'swap').bytes);
      assert.deepEqual([...ixAt(d, 0).data], [0x01], 'create: 01');
      assert.deepEqual([...ixAt(d, 2).data], [0x09], 'close: 09');
    }
  });

  it('the helper: create [payer, WSOL ATA, payer, WSOL, System, SPL Token] under the ATA program; close [WSOL ATA, payer, payer] under SPL Token (P: destination the ATA)', () => {
    const i = swapIn(false);
    const tx = built(i, 'swap');
    const d = decodeTx(tx.bytes);
    const helper = tx.helperIndex ?? assert.fail('a helper index');
    assert.equal(keyAt(d, helper), wsolAta(i.seller), "helperIndex is the seller's WSOL ATA");
    const create = ixAt(d, 0);
    assert.deepEqual(create.accounts, [0, helper, 0, indexOf(d, WSOL), indexOf(d, PROGRAM.system), indexOf(d, PROGRAM.splToken)], 'the create accounts');
    assert.equal(keyAt(d, create.programIndex), ATA_PROGRAM, 'the create program');
    const close = ixAt(d, 2);
    assert.deepEqual(close.accounts, [helper, 0, 0], 'close: the ATA, destination the payer, owner the payer');
    assert.equal(keyAt(d, close.programIndex), PROGRAM.splToken, 'the close program');
    assert.ok(isWritableAt(d, helper), 'the WSOL ATA is writable');
    assert.equal(ixAt(d, 1).accounts[6], helper, "the sell's user_quote_token_account (#6) is the same key");
    assert.equal(d.ixs.length, 3, 'three instructions: create, sell, close');
  });

  it('curves: one instruction, no helper (pump.fun pays native SOL, VERIFIED_FACTS s.18)', () => {
    for (const kind of ['sell-v3', 'sell-v2'] as const) {
      const d = decodeTx(built(curveIn(kind), kind).bytes);
      assert.equal(d.ixs.length, 1, kind);
      assert.ok(!d.keys.includes(ATA_PROGRAM) || kind === 'sell-v2', `${kind}: the ATA program only as sell_v2's #5`);
    }
  });
});

// ---------------------------------------------------------------- the envelope

describe("the envelope: one zero signature, the v0 prefix, a zero blockhash, cu16 counts, the lookup count", () => {
  for (const f of FORMS) {
    it(`${f}: one signature of 64 zero bytes (P: a non-zero byte)`, () => {
      const tx = built(formIn(f), f);
      assert.equal(tx.bytes[0], 1, 'one signature');
      assert.ok(tx.bytes.slice(1, 65).every((b: number) => b === 0), 'all 64 signature bytes zero');
    });

    it(`${f}: the message starts with the v0 prefix 0x80 at byte 65 (P: v0 prefix missing; R13)`, () => {
      const tx = built(formIn(f), f);
      assert.equal(tx.bytes[65], 0x80);
      assert.deepEqual([...tx.bytes.slice(66, 69)], [...decodeTx(tx.bytes).header], 'then the header');
    });

    it(`${f}: a zero blockhash of 32 bytes right after the keys (P: a non-zero byte)`, () => {
      const tx = built(formIn(f), f);
      const d = decodeTx(tx.bytes);
      assert.equal(d.blockhashAt, 65 + 1 + 3 + 1 + 32 * tx.keys.length, 'its place');
      assert.ok(d.blockhash.every((b) => b === 0), 'all zero');
    });

    it(`${f}: the address-table-lookup count is present and 0, the last byte (P: omitted)`, () => {
      const tx = built(formIn(f), f);
      const d = decodeTx(tx.bytes);
      assert.equal(d.lookupCount, 0);
      assert.equal(tx.bytes[tx.bytes.length - 1], 0, 'the last byte');
    });

    it(`${f}: every count is in the one-byte cu16 form (all under 128)`, () => {
      const d = decodeTx(built(formIn(f), f).bytes);
      assert.ok(d.counts.every((c) => c.bytes === 1 && c.value < 128), show(d.counts));
    });
  }

  it('cu16: one byte below 128, two from 128 (R8; P: the one-byte form at 128)', () => {
    const cases: readonly (readonly [number, readonly number[]])[] = [
      [0, [0x00]],
      [1, [0x01]],
      [26, [0x1a]],
      [127, [0x7f]],
      [128, [0x80, 0x01]],
      [129, [0x81, 0x01]],
      [255, [0xff, 0x01]],
      [256, [0x80, 0x02]],
      [16_383, [0xff, 0x7f]],
    ];
    for (const [n, bytes] of cases) {
      assert.deepEqual([...cu16(n)], bytes, `cu16(${n})`);
    }
  });

  it("calls.simulate (chain/rpc.ts's local check) takes every built transaction, and sends exactly its bytes", () => {
    for (const tp of TOKEN_PROGRAMS) {
      for (const f of FORMS) {
        const tx = built(formIn(f, tp), f);
        assert.ok(tx.bytes.length <= MAX_SIM_TX_BYTES, `${f}: at most 1,232 bytes`);
        let call: ReturnType<typeof calls.simulate> | undefined;
        assert.doesNotThrow(() => {
          call = calls.simulate(tx.bytes, slot(1n));
        }, `${f} (${tp}): accepted`);
        const text = call?.params[0];
        assert.equal(typeof text, 'string');
        assertBytes(base64Strict(text as string, MAX_SIM_TX_BYTES) ?? new Uint8Array(), tx.bytes, `${f}: the bytes sent`);
      }
    }
  });
});

// ---------------------------------------------------------------- refusals

describe('refusals: returned as a frozen {refused}, never thrown, never built anyway', () => {
  const curveKinds = ['sell-v3', 'sell-v2'] as const;
  const all = (over: (i: SellIn) => Record<string, unknown>): readonly (readonly [string, unknown])[] =>
    FORMS.map((f) => {
      const i = formIn(f);
      return [f, { ...i, ...over(i) }] as const;
    });

  it("'input': an amount of 0, 2^64, 2^64 + 5 or -1 (P: a refusal built anyway)", () => {
    for (const amount of [0n, 1n << 64n, (1n << 64n) + 5n, -1n]) {
      for (const [f, i] of all(() => ({ amount }))) {
        refusedAs(i, 'input', `${f}, amount ${amount}`);
      }
    }
  });

  it("the edges 1 and 2^64 - 1 are built", () => {
    for (const amount of [1n, U64_MAX]) {
      for (const f of FORMS) {
        const i = { ...formIn(f), amount: amount as TokenUnits } as SellIn;
        assertBytes(built(i, `${f} ${amount}`).bytes, expected(i).bytes, `${f}, amount ${amount}`);
      }
    }
  });

  it("'input' (R4): an amount that is no bigint (a number, a string, null, undefined)", () => {
    for (const amount of [5, '5', null, undefined, 1.5]) {
      for (const [f, i] of all(() => ({ amount }))) {
        refusedAs(i, 'input', `${f}, amount ${show(amount)}`);
      }
    }
  });

  it("'input': a holder account that is not the seller's ATA of this mint under this token program", () => {
    for (const f of FORMS) {
      const i = formIn(f);
      const wrong: readonly (readonly [string, Address])[] = [
        ['an unrelated key', K.other],
        ['the ATA under the other token program', ataPda(i.seller, PROGRAM.splToken, i.mint)],
        ["the seller's WSOL ATA", wsolAta(i.seller)],
        ['the wallet itself', i.seller],
        ['the ATA of another mint', ataPda(i.seller, tokenProgramId(i.tokenProgram), K.otherMint)],
        ["another wallet's ATA of this mint", ataPda(K.other, tokenProgramId(i.tokenProgram), i.mint)],
      ];
      for (const [what, account] of wrong) {
        refusedAs({ ...i, sellerTokenAccount: account }, 'input', `${f}: ${what}`);
      }
    }
  });

  it("'input' (R1): a curve that is not the mint's curve PDA", () => {
    for (const kind of curveKinds) {
      for (const [what, curve] of [['an unrelated key', K.other], ["another mint's curve", curvePda(K.otherMint)], ['the pool key', K.pool]] as const) {
        refusedAs({ ...curveIn(kind), curve }, 'input', `${kind}: ${what}`);
      }
    }
  });

  it("'input': an address field that is no address (a short or long base58, a padded text, a number, null, bytes)", () => {
    const short = base58Of(new Uint8Array(31).fill(7)); // base58 of 31 bytes
    const long = base58Of(new Uint8Array(33).fill(7)); // and of 33
    const bad: readonly unknown[] = ['not-an-address', short, long, `${K.other} `, ` ${K.other}`, 42, null, undefined, new Uint8Array(32)];
    const fields: Readonly<Record<FormName, readonly string[]>> = {
      sell_v3: ['mint', 'curve', 'seller', 'sellerTokenAccount', 'buybackRecipient'],
      sell_v2: ['mint', 'curve', 'seller', 'sellerTokenAccount', 'buybackRecipient', 'feeRecipient', 'creator', 'expectedCreator'],
      'swap 24': ['pool', 'mint', 'seller', 'sellerTokenAccount', 'baseVault', 'quoteVault', 'coinCreator', 'expectedCreator', 'protocolFeeRecipient', 'buybackRecipient'],
      'swap 26': ['pool', 'mint', 'seller', 'sellerTokenAccount', 'baseVault', 'quoteVault', 'coinCreator', 'expectedCreator', 'protocolFeeRecipient', 'buybackRecipient'],
    };
    for (const f of FORMS) {
      for (const field of fields[f]) {
        for (const v of bad) {
          refusedAs({ ...formIn(f), [field]: v }, 'input', `${f}: ${field} = ${show(v)}`);
        }
      }
    }
  });

  it("'input' (R3): sell_v2 without its fee recipient or its creator", () => {
    refusedAs({ ...curveIn('sell-v2'), feeRecipient: null }, 'input', 'sell_v2: no fee recipient');
    refusedAs({ ...curveIn('sell-v2'), creator: null }, 'input', 'sell_v2: no creator');
  });

  it("'input' (R4): a kind, token program, cashback or mayhem outside its type; an input that is no object; a throwing getter or proxy", () => {
    for (const f of FORMS) {
      for (const kind of ['sell', 'sell_v3', 'SELL-V3', 'swap', '', undefined]) {
        refusedAs({ ...formIn(f), kind }, 'input', `${f}: kind ${show(kind)}`);
      }
      for (const tokenProgram of ['spl-token', 'Token-2022', '', undefined, PROGRAM.splToken]) {
        refusedAs({ ...formIn(f), tokenProgram }, 'input', `${f}: tokenProgram ${show(tokenProgram)}`);
      }
      for (const mayhem of [0, 1, 'false', null, undefined]) {
        refusedAs({ ...formIn(f), mayhem }, 'input', `${f}: mayhem ${show(mayhem)}`);
      }
      // sell_v3 names no fee recipient and no creator (R3): a getter it never reads is not pinned
      const unread = f === 'sell_v3' ? ['feeRecipient', 'creator', 'expectedCreator'] : [];
      for (const field of Object.keys(formIn(f)).filter((k) => !unread.includes(k))) {
        const o: Record<string, unknown> = { ...formIn(f) };
        Object.defineProperty(o, field, {
          enumerable: true,
          get(): never {
            throw new Error('a hostile getter');
          },
        });
        refusedAs(o, 'input', `${f}: a throwing ${field} getter`);
      }
    }
    for (const cashback of [0, 1, 'true', null, undefined]) {
      refusedAs({ ...swapIn(false), cashback }, 'input', `cashback ${show(cashback)}`);
    }
    for (const v of [null, undefined, 42, 'sell', [], new Proxy({}, { get: (): never => assert.fail('never') })]) {
      refusedAs(v, 'input', `the input ${Array.isArray(v) ? 'an array' : typeof v}`);
    }
    const hostile = new Proxy(curveIn('sell-v3'), {
      get(): never {
        throw new Error('a hostile proxy');
      },
    });
    refusedAs(hostile, 'input', 'a throwing proxy');
  });

  it("'mayhem' (R2): the pre-read's mayhem flag set, each form", () => {
    for (const [f, i] of all(() => ({ mayhem: true }))) {
      refusedAs(i, 'mayhem', f);
    }
  });

  it("'creator' (R3): a zero creator, even when the context's is zero too; a creator other than the context's", () => {
    const cases: readonly (readonly [string, unknown])[] = [
      ['sell_v2: creator zero', { ...curveIn('sell-v2'), creator: ZERO_KEY }],
      ['sell_v2: creator and context both zero', { ...curveIn('sell-v2'), creator: ZERO_KEY, expectedCreator: ZERO_KEY }],
      ['sell_v2: creator differing', { ...curveIn('sell-v2'), creator: K.other }],
      ['swap: coin creator zero', { ...swapIn(false), coinCreator: ZERO_KEY }],
      ['swap: coin creator and context both zero', { ...swapIn(false), coinCreator: ZERO_KEY, expectedCreator: ZERO_KEY }],
      ['swap: coin creator differing', { ...swapIn(false), coinCreator: K.other }],
      ['swap 26: coin creator differing', { ...swapIn(true), coinCreator: K.other }],
    ];
    for (const [what, i] of cases) {
      refusedAs(i, 'creator', what);
    }
  });

  it("'program-writable' (R7): a recipient, the pool or a vault that is an instruction's program id", () => {
    const cases: readonly (readonly [string, unknown])[] = [
      ['sell_v3: buyback recipient = pump.fun', { ...curveIn('sell-v3'), buybackRecipient: PROGRAM.pump }],
      ['sell_v2: buyback recipient = pump.fun', { ...curveIn('sell-v2'), buybackRecipient: PROGRAM.pump }],
      ['sell_v2: fee recipient = pump.fun', { ...curveIn('sell-v2'), feeRecipient: PROGRAM.pump }],
      ['swap: pool = PumpSwap', { ...swapIn(false), pool: PROGRAM.pumpswap }],
      ["swap: base vault = the ATA program (the create's program)", { ...swapIn(false), baseVault: ATA_PROGRAM }],
      ["swap: quote vault = SPL Token (the close's program)", { ...swapIn(false), quoteVault: PROGRAM.splToken }],
      ['swap 26: base vault = PumpSwap', { ...swapIn(true), baseVault: PROGRAM.pumpswap }],
    ];
    for (const [what, i] of cases) {
      refusedAs(i, 'program-writable', what);
    }
  });

  it("'size' (R10): the byte limit 1,232 is in the source; the largest forms are far under it and under 64 keys", () => {
    const text = readFileSync(new URL('../../../src/safety/probe-tx.ts', import.meta.url), 'utf8');
    assert.match(text, /\b1_?232\b/, 'the 1,232-byte limit');
    for (const f of FORMS) {
      const tx = built(formIn(f), f);
      assert.ok(tx.keys.length <= 64 && tx.bytes.length <= 1_232, `${f}: ${tx.keys.length} keys, ${tx.bytes.length} B`);
    }
  });
});

// ---------------------------------------------------------------- R5: each field read at most once

describe('R5: each input field is read at most once (a getter that changes its answer)', () => {
  /** A copy of `base` whose `field` answers `first` on the first read and `after` on every later one. */
  function changing(base: SellIn, field: string, first: unknown, after: unknown): { readonly input: unknown; reads: () => number } {
    let n = 0;
    const o: Record<string, unknown> = { ...base };
    Object.defineProperty(o, field, {
      enumerable: true,
      get(): unknown {
        n += 1;
        return n === 1 ? first : after;
      },
    });
    return { input: o, reads: () => n };
  }

  it('the amount: the first answer is the one written (never a validated 5 and a written 0)', () => {
    for (const f of FORMS) {
      const c = changing(formIn(f), 'amount', 5n, 0n);
      const tx = built(c.input as SellIn, f);
      assert.deepEqual([...ixAt(decodeTx(tx.bytes), tx.sellIndex).data.slice(8, 16)], [5, 0, 0, 0, 0, 0, 0, 0], f);
      assert.equal(c.reads(), 1, `${f}: read once`);
    }
  });

  it("the holder account, the mayhem flag and sell_v2's creator: the first (valid) answer's transaction", () => {
    for (const f of FORMS) {
      const i = formIn(f);
      const c = changing(i, 'sellerTokenAccount', i.sellerTokenAccount, K.other);
      const tx = built(c.input as SellIn, f);
      assert.equal(tx.keys[tx.sellerTokenIndex], i.sellerTokenAccount, f);
      assert.ok(!tx.keys.includes(K.other), `${f}: the later answer never written`);
      const mayhem = changing(i, 'mayhem', false, true);
      assertBytes(built(mayhem.input as SellIn, f).bytes, expected(i).bytes, `${f}: mayhem false, then true`);
    }
    const v2 = curveIn('sell-v2');
    const c = changing(v2, 'creator', K.creator, K.other);
    const tx = built(c.input as SellIn, 'sell_v2');
    assert.ok(tx.keys.includes(creatorVaultPda(K.creator)) && !tx.keys.includes(creatorVaultPda(K.other)), 'the first creator vault');
  });
});

// ---------------------------------------------------------------- ProbeTx

describe("ProbeTx's fields (s.19.1)", () => {
  const want: Readonly<Record<FormName, { sellIndex: 0 | 1; sellerTokenIndex: number; helperIndex: number | null; watched: number[]; venueProgram: string; kind: string }>> = {
    sell_v3: { sellIndex: 0, sellerTokenIndex: 4, helperIndex: null, watched: [6], venueProgram: 'pump', kind: 'sell-v3' },
    sell_v2: { sellIndex: 0, sellerTokenIndex: 8, helperIndex: null, watched: [12], venueProgram: 'pump', kind: 'sell-v2' },
    'swap 24': { sellIndex: 1, sellerTokenIndex: 3, helperIndex: 1, watched: [], venueProgram: 'pumpswap', kind: 'swap-sell' },
    'swap 26': { sellIndex: 1, sellerTokenIndex: 3, helperIndex: 1, watched: [8, 9], venueProgram: 'pumpswap', kind: 'swap-sell' },
  };

  for (const f of FORMS) {
    it(`${f}: sellIndex, sellerTokenIndex, helperIndex, watched (R9), venueProgram and kind`, () => {
      const i = formIn(f);
      const tx = built(i, f);
      const w = want[f];
      assert.equal(tx.sellIndex, w.sellIndex, 'sellIndex');
      assert.equal(tx.sellerTokenIndex, w.sellerTokenIndex, 'sellerTokenIndex');
      assert.equal(tx.helperIndex, w.helperIndex, 'helperIndex');
      assert.deepEqual(sorted(tx.watched), w.watched, 'watched');
      assert.equal(tx.venueProgram, w.venueProgram, 'venueProgram');
      assert.equal(tx.kind, w.kind, 'kind');
      const e = expected(i);
      assert.deepEqual([...tx.keys], [...e.keys], 'keys');
      assert.equal(tx.keys[tx.sellerTokenIndex], i.sellerTokenAccount, "the seller's token account");
      const acc = userVolumeAccumulatorPda(i.kind === 'swap-sell' ? 'pumpswap' : 'pump', i.seller);
      if (i.kind === 'swap-sell') {
        assert.equal(tx.keys[tx.helperIndex ?? -1], wsolAta(i.seller), "the seller's WSOL ATA");
        assert.deepEqual(sorted(tx.watched).map((n) => tx.keys[n]), i.cashback ? [wsolAta(acc), acc] : [], 'the cashback pair, or nothing');
      } else {
        assert.deepEqual(tx.watched.map((n: number) => tx.keys[n]), [acc], "pump.fun's accumulator");
      }
    });

    it(`${f}: TokenProgram 'spl' moves the indexes with the one key fewer`, () => {
      const i = formIn(f, 'spl');
      const tx = built(i, f);
      const e = expected(i);
      assert.equal(tx.sellerTokenIndex, e.sellerTokenIndex);
      assert.equal(tx.helperIndex, e.helperIndex);
      assert.deepEqual(sorted(tx.watched), e.watched);
      assert.deepEqual([...tx.keys], [...e.keys]);
    });
  }

  it('frozen: the object, keys and watched; `bytes` a fresh copy on every read', () => {
    for (const f of FORMS) {
      const tx = built(formIn(f), f);
      assert.ok(Object.isFrozen(tx) && Object.isFrozen(tx.keys) && Object.isFrozen(tx.watched), `${f}: frozen`);
      const a = tx.bytes;
      const b = tx.bytes;
      assert.notEqual(a, b, `${f}: two reads, two arrays`);
      assert.notEqual(a.buffer, b.buffer, `${f}: not views of one buffer`);
      assertBytes(a, b, f);
      a.fill(0xee);
      assertBytes(tx.bytes, expected(formIn(f)).bytes, `${f}: writing into a copy changes nothing`);
    }
  });

  it('the input is never changed; the same input gives the same bytes; a frozen input is taken', () => {
    for (const f of FORMS) {
      const i = formIn(f);
      const before = show(i);
      const one = built(i, f).bytes;
      const two = built(i, f).bytes;
      assert.equal(show(i), before, `${f}: input unchanged`);
      assertBytes(one, two, `${f}: deterministic`);
      assert.ok(Object.isFrozen(i), 'the fixture input is frozen');
    }
  });
});

// ---------------------------------------------------------------- probeKeys

describe('probeKeys: the pre-read keys from the same derivations as the builder', () => {
  for (const tp of TOKEN_PROGRAMS) {
    it(`both venues (${tp}): the ATA, the seller's WSOL ATA, the venue's accumulator and its WSOL ATA`, () => {
      for (const [venue, program] of [['pump-curve', 'pump'], ['pumpswap', 'pumpswap']] as const) {
        const pk = probeKeys(venue, K.seller, K.mint, tp);
        const acc = userVolumeAccumulatorPda(program, K.seller);
        assert.deepEqual(
          { ...pk },
          { tokenAccount: ataPda(K.seller, tokenProgramId(tp), K.mint), sellerWsol: wsolAta(K.seller), accumulator: acc, accumulatorWsol: wsolAta(acc) },
          `${venue} (${tp})`,
        );
        assert.ok(Object.isFrozen(pk), 'frozen');
        assert.deepEqual(Object.keys(pk).sort(), ['accumulator', 'accumulatorWsol', 'sellerWsol', 'tokenAccount'], 'exactly the four keys (R11)');
      }
    });
  }

  it('equal to the keys the builder uses, each form', () => {
    for (const f of FORMS) {
      const i = formIn(f);
      const tx = built(i, f);
      const pk = probeKeys(i.kind === 'swap-sell' ? 'pumpswap' : 'pump-curve', i.seller, i.mint, i.tokenProgram);
      const d = decodeTx(tx.bytes);
      const sell = ixAt(d, tx.sellIndex);
      const named = (row: string): Address => keyAt(d, sell.accounts[sellIx(i).accounts.findIndex((r) => r.name === row)]);
      assert.equal(tx.keys[tx.sellerTokenIndex], pk.tokenAccount, `${f}: tokenAccount`);
      if (i.kind === 'swap-sell') {
        assert.equal(tx.keys[tx.helperIndex ?? -1], pk.sellerWsol, `${f}: sellerWsol`);
        assert.deepEqual(sorted(tx.watched).map((n) => tx.keys[n]), i.cashback ? [pk.accumulatorWsol, pk.accumulator] : [], `${f}: the cashback pair`);
        assert.equal(tx.keys.includes(pk.accumulator), i.cashback, `${f}: the accumulator only on a cashback pool`);
      } else {
        assert.equal(named('associated_quote_user'), pk.sellerWsol, `${f}: sellerWsol`);
        assert.equal(named('user_volume_accumulator'), pk.accumulator, `${f}: accumulator`);
        assert.deepEqual(tx.watched.map((n: number) => tx.keys[n]), [pk.accumulator], `${f}: watched`);
        if (i.kind === 'sell-v2') {
          assert.equal(named('associated_user_volume_accumulator'), pk.accumulatorWsol, `${f}: accumulatorWsol`);
        }
      }
    }
  });

  it('R11: an unknown venue or token program, or a key that is no address, is a TypeError', () => {
    const cases: readonly (readonly [string, () => unknown])[] = [
      ["venue 'pump'", () => probeKeys('pump' as 'pumpswap', K.seller, K.mint, 'spl')],
      ['venue empty', () => probeKeys('' as 'pumpswap', K.seller, K.mint, 'spl')],
      ["token program 'spl-token'", () => probeKeys('pumpswap', K.seller, K.mint, 'spl-token' as 'spl')],
      ['seller not an address', () => probeKeys('pumpswap', 'x' as Address, K.mint, 'spl')],
      ['mint not an address', () => probeKeys('pump-curve', K.seller, 'x' as Address, 'token-2022')],
    ];
    for (const [what, f] of cases) {
      assert.throws(f, TypeError, what);
    }
  });
});

describe("the fixtures' inputs are the module's own input types (readings R1 to R3, checked by the type checker)", () => {
  it('a CurveIn is a CurveSell and a SwapIn a SwapSell, each built as given', () => {
    const curve: CurveSell = curveIn('sell-v2');
    const swap: SwapSell = swapIn(true);
    for (const r of [buildSellTx(curve), buildSellTx(swap)]) {
      assert.ok(!('refused' in r), show(r));
    }
  });
});
