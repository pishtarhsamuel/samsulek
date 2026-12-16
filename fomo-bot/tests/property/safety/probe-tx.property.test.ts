// Property tests of safety/probe-tx.ts (step 3f-2, PHASE3_DESIGN s.19.1, s.19.3 and s.19.17): on random synthetic keys
// (D13) every built sell equals the transaction tests/unit/safety/probe-tx-fixtures.ts writes from s.19.3's tables,
// ProbeTx's indexes included, and chain/rpc.ts's calls.simulate takes it; with fields that share keys (the dedupe: one
// key, flags merged by OR, first appearance) too; probeKeys equals the keys the builder itself uses; any amount outside
// [1, 2^64 - 1] is 'input'; and a hostile input never throws: it is refused exactly when the fixture's own reading of
// s.19.3's refusals finds a fault, else built as the fixture says. Readings R1 to R13 are in probe-tx.test.ts's header.
// Written before the code (D14).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { MAX_SIM_TX_BYTES, calls } from '../../../src/chain/rpc.ts';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { address, slot, type Address } from '../../../src/core/solana.ts';
import type { TokenUnits } from '../../../src/core/units.ts';
import { buildSellTx, probeKeys, type BuildRefusal, type CurveSell, type ProbeTx } from '../../../src/safety/probe-tx.ts';
import { ataPda, curvePda } from '../../../src/venues/pda.ts';
import type { TokenProgram } from '../../../src/venues/spl.ts';
import {
  ATA_PROGRAM,
  FORMS,
  PROGRAM,
  U64_MAX,
  ZERO_KEY,
  compile,
  curveIn,
  decodeTx,
  expected,
  expectedIxs,
  swapIn,
  tokenProgramId,
  wsolAta,
  type FormName,
  type SellIn,
} from '../../unit/safety/probe-tx-fixtures.ts';
import { show } from '../../unit/venues/layouts.ts';

// TEST_PLAN.md s.4 asks 1,000 cases per property; a build here derives 10 to 20 PDAs at about 1 ms each, and the
// fixture as many again, so the building properties run 150 to 300 cases each (this file's process only).
fc.configureGlobal({ numRuns: 1_000 });

const REFUSALS: readonly BuildRefusal[] = ['input', 'mayhem', 'creator', 'signer', 'program-writable', 'size'];
const bytes32 = fc.uint8Array({ minLength: 32, maxLength: 32 });
const aKey: fc.Arbitrary<Address> = bytes32.map((b) => address(base58Of(b)));
const aTokenProgram: fc.Arbitrary<TokenProgram> = fc.constantFrom('spl', 'token-2022');
const anAmount = fc.bigInt({ min: 1n, max: U64_MAX }).map((a) => a as TokenUnits);
const aForm = fc.constantFrom(...FORMS);

interface Cast {
  readonly mint: Address;
  readonly seller: Address;
  readonly buyback: Address;
  readonly fee: Address;
  readonly creator: Address;
  readonly pool: Address;
  readonly baseVault: Address;
  readonly quoteVault: Address;
  readonly protocolFee: Address;
}

function inputOf(form: FormName, tokenProgram: TokenProgram, amount: TokenUnits, c: Cast): SellIn {
  if (form === 'sell_v3' || form === 'sell_v2') {
    const v2 = form === 'sell_v2';
    return curveIn(v2 ? 'sell-v2' : 'sell-v3', {
      mint: c.mint,
      seller: c.seller,
      tokenProgram,
      buybackRecipient: c.buyback,
      feeRecipient: v2 ? c.fee : null,
      creator: v2 ? c.creator : null,
      expectedCreator: c.creator,
      amount,
    });
  }
  return swapIn(form === 'swap 26', {
    pool: c.pool,
    mint: c.mint,
    seller: c.seller,
    tokenProgram,
    baseVault: c.baseVault,
    quoteVault: c.quoteVault,
    coinCreator: c.creator,
    expectedCreator: c.creator,
    protocolFeeRecipient: c.protocolFee,
    buybackRecipient: c.buyback,
    amount,
  });
}

const distinctCast: fc.Arbitrary<Cast> = fc.record({
  mint: aKey,
  seller: aKey,
  buyback: aKey,
  fee: aKey,
  creator: aKey,
  pool: aKey,
  baseVault: aKey,
  quoteVault: aKey,
  protocolFee: aKey,
});

/** Every field drawn from three keys: shared keys on almost every case (the dedupe). */
const sharedCast: fc.Arbitrary<Cast> = fc
  .tuple(aKey, aKey, aKey, fc.array(fc.nat(2), { minLength: 9, maxLength: 9 }))
  .map(([a, b, c, pick]) => {
    const pool = [a, b, c];
    const at = (n: number): Address => pool[pick[n] ?? 0] ?? a;
    return { mint: at(0), seller: at(1), buyback: at(2), fee: at(3), creator: at(4), pool: at(5), baseVault: at(6), quoteVault: at(7), protocolFee: at(8) };
  });

function answer(input: unknown): unknown {
  try {
    return buildSellTx(input as CurveSell);
  } catch (e) {
    return assert.fail(`buildSellTx threw ${e instanceof Error ? e.name : typeof e}`);
  }
}

/** The built transaction equals the fixture's, every ProbeTx field too, and calls.simulate takes it. */
function assertBuiltAsFixture(input: SellIn, r: unknown): void {
  assert.ok(typeof r === 'object' && r !== null && !('refused' in r), `expected a transaction, got ${show(r)}`);
  const tx = r as ProbeTx;
  const e = expected(input);
  const got = tx.bytes;
  assert.ok(got.length === e.bytes.length && got.every((b: number, n: number) => b === e.bytes[n]), 'the bytes are the fixture\'s');
  assert.deepEqual([...tx.keys], [...e.keys], 'keys');
  assert.equal(new Set(tx.keys).size, tx.keys.length, 'each key once');
  assert.equal(tx.sellIndex, e.sellIndex, 'sellIndex');
  assert.equal(tx.sellerTokenIndex, e.sellerTokenIndex, 'sellerTokenIndex');
  assert.equal(tx.helperIndex, e.helperIndex, 'helperIndex');
  assert.deepEqual([...tx.watched].sort((a, b) => a - b), e.watched, 'watched');
  assert.equal(tx.venueProgram, e.venueProgram, 'venueProgram');
  assert.equal(tx.kind, e.kind, 'kind');
  assert.ok(Object.isFrozen(tx) && Object.isFrozen(tx.keys) && Object.isFrozen(tx.watched), 'frozen');
  const d = decodeTx(got);
  assert.deepEqual([d.header[0], d.header[1]], [1, 0], 'the payer the only signer');
  assert.ok(got.length <= MAX_SIM_TX_BYTES);
  assert.doesNotThrow(() => calls.simulate(got, slot(1n)), "calls.simulate's local check");
}

describe('every built sell is the fixture\'s transaction (random synthetic keys)', () => {
  it('distinct keys: each form, both token programs, any amount', () => {
    fc.assert(
      fc.property(aForm, aTokenProgram, anAmount, distinctCast, (form, tp, amount, cast) => {
        const i = inputOf(form, tp, amount, cast);
        assertBuiltAsFixture(i, answer(i));
      }),
      { numRuns: 150 },
    );
  });

  it('shared keys: one key per address, flags merged by OR, at its first appearance (P: last appearance, AND)', () => {
    fc.assert(
      fc.property(aForm, aTokenProgram, anAmount, sharedCast, (form, tp, amount, cast) => {
        const i = inputOf(form, tp, amount, cast);
        assert.ok(!compile(i.seller, expectedIxs(i)).programWritable, 'no program among the cast');
        assertBuiltAsFixture(i, answer(i));
      }),
      { numRuns: 150 },
    );
  });
});

describe('probeKeys equals the keys the builder itself uses (the pre-read and the builder agree by construction)', () => {
  it('each form, random seller, mint and token program', () => {
    fc.assert(
      fc.property(aForm, aTokenProgram, distinctCast, (form, tp, cast) => {
        const i = inputOf(form, tp, 1n as TokenUnits, cast);
        const tx = answer(i) as ProbeTx;
        const swap = i.kind === 'swap-sell';
        const pk = probeKeys(swap ? 'pumpswap' : 'pump-curve', i.seller, i.mint, tp);
        assert.equal(pk.tokenAccount, i.sellerTokenAccount, 'tokenAccount is the ATA the builder takes');
        assert.equal(tx.keys[tx.sellerTokenIndex], pk.tokenAccount, 'tokenAccount');
        assert.ok(tx.keys.includes(pk.sellerWsol), 'sellerWsol is in the transaction');
        const watched = [...tx.watched].map((n) => tx.keys[n]);
        if (swap) {
          assert.equal(tx.keys[tx.helperIndex ?? -1], pk.sellerWsol, 'the helper is sellerWsol');
          assert.deepEqual(new Set(watched), new Set(i.cashback ? [pk.accumulator, pk.accumulatorWsol] : []), 'watched');
        } else {
          assert.deepEqual(watched, [pk.accumulator], 'watched is the accumulator');
          assert.equal(tx.keys.includes(pk.accumulatorWsol), i.kind === 'sell-v2', 'accumulatorWsol only in sell_v2');
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe('the amount: u64 little-endian from [1, 2^64 - 1], anything else refused', () => {
  it("any bigint: inside the range written little-endian at bytes 8 to 15 of the sell's data, outside it 'input'", () => {
    const base = curveIn('sell-v3');
    fc.assert(
      fc.property(fc.oneof(fc.bigInt({ min: -(1n << 70n), max: 1n << 70n }), fc.bigInt({ min: 0n, max: 2n }), fc.bigInt({ min: U64_MAX - 1n, max: U64_MAX + 2n })), (amount) => {
        const r = answer({ ...base, amount });
        if (amount >= 1n && amount <= U64_MAX) {
          const tx = r as ProbeTx;
          const data = decodeTx(tx.bytes).ixs[0]?.data ?? assert.fail('no sell');
          let v = 0n;
          for (let n = 15; n >= 8; n -= 1) {
            v = (v << 8n) | BigInt(data[n] ?? 0);
          }
          assert.equal(v, amount);
        } else {
          assert.deepEqual(r, { refused: 'input' });
        }
      }),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------- hostile inputs

const isAddr = (v: unknown): v is Address => typeof v === 'string' && base58Exact(v, 32) !== null;
const ADDRESS_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'sell-v3': ['mint', 'curve', 'seller', 'sellerTokenAccount', 'buybackRecipient'],
  'sell-v2': ['mint', 'curve', 'seller', 'sellerTokenAccount', 'buybackRecipient', 'feeRecipient', 'creator', 'expectedCreator'],
  'swap-sell': ['pool', 'mint', 'seller', 'sellerTokenAccount', 'baseVault', 'quoteVault', 'coinCreator', 'expectedCreator', 'protocolFeeRecipient', 'buybackRecipient'],
};
/** The fields each form reads (sell_v3 reads no fee recipient and no creator, R3: not mutated there). */
const MUTABLE: Readonly<Record<FormName, readonly string[]>> = {
  sell_v3: ['kind', 'amount', 'tokenProgram', 'mayhem', ...(ADDRESS_FIELDS['sell-v3'] ?? [])],
  sell_v2: ['kind', 'amount', 'tokenProgram', 'mayhem', ...(ADDRESS_FIELDS['sell-v2'] ?? [])],
  'swap 24': ['kind', 'amount', 'tokenProgram', 'mayhem', 'cashback', ...(ADDRESS_FIELDS['swap-sell'] ?? [])],
  'swap 26': ['kind', 'amount', 'tokenProgram', 'mayhem', 'cashback', ...(ADDRESS_FIELDS['swap-sell'] ?? [])],
};
/** The fields the sell writes as writable (a program id there is 'program-writable', R7). */
const WRITABLE_INPUTS: Readonly<Record<string, readonly string[]>> = {
  'sell-v3': ['buybackRecipient'],
  'sell-v2': ['buybackRecipient', 'feeRecipient'],
  'swap-sell': ['pool', 'baseVault', 'quoteVault'],
};
const TOP_PROGRAMS: Readonly<Record<string, readonly Address[]>> = {
  'sell-v3': [PROGRAM.pump],
  'sell-v2': [PROGRAM.pump],
  'swap-sell': [ATA_PROGRAM, PROGRAM.pumpswap, PROGRAM.splToken],
};
const RECIPIENTS_AND_WRITABLES: readonly string[] = ['protocolFeeRecipient', 'buybackRecipient', 'feeRecipient', 'pool', 'baseVault', 'quoteVault'];
/** The System program's id is the zero key's base58 (it is in this list, and the rule above covers it). */
const ALL_PROGRAMS: readonly Address[] = [PROGRAM.pump, PROGRAM.pumpswap, PROGRAM.splToken, PROGRAM.token2022, PROGRAM.pumpFees, PROGRAM.system, ATA_PROGRAM];

/** The fixture's reading of s.19.3's refusals: whether this input has any fault (which refusal is not pinned, R7). */
function faulty(o: Record<string, unknown>): boolean {
  const kind = o['kind'];
  if (kind !== 'sell-v3' && kind !== 'sell-v2' && kind !== 'swap-sell') {
    return true;
  }
  const amount = o['amount'];
  if (typeof amount !== 'bigint' || amount < 1n || amount > U64_MAX) {
    return true;
  }
  const tp = o['tokenProgram'];
  if (tp !== 'spl' && tp !== 'token-2022') {
    return true;
  }
  if (typeof o['mayhem'] !== 'boolean' || o['mayhem'] === true) {
    return true;
  }
  if (kind === 'swap-sell' && typeof o['cashback'] !== 'boolean') {
    return true;
  }
  if (!(ADDRESS_FIELDS[kind] ?? []).every((f) => isAddr(o[f]))) {
    return true;
  }
  const seller = o['seller'] as Address;
  const mint = o['mint'] as Address;
  if (o['sellerTokenAccount'] !== ataPda(seller, tokenProgramId(tp), mint)) {
    return true;
  }
  if (kind !== 'swap-sell' && o['curve'] !== curvePda(mint)) {
    return true;
  }
  const creator = kind === 'swap-sell' ? o['coinCreator'] : kind === 'sell-v2' ? o['creator'] : undefined;
  if (creator !== undefined && (creator === ZERO_KEY || creator !== o['expectedCreator'])) {
    return true;
  }
  return compile(seller, expectedIxs(o as unknown as SellIn)).programWritable;
}

const junk: fc.Arbitrary<unknown> = fc.oneof(
  aKey,
  fc.constantFrom(...ALL_PROGRAMS),
  fc.constant(ZERO_KEY),
  fc.constantFrom('not-an-address', '', 'spl', 'token-2022', 'spl-token', 'sell-v3', 'sell-v2', 'swap-sell', 'sell'),
  fc.integer(),
  fc.bigInt({ min: -(1n << 65n), max: 1n << 65n }),
  fc.boolean(),
  fc.constantFrom(null, undefined, 0, 1),
  fc.uint8Array({ minLength: 32, maxLength: 32 }),
  fc.constant({}),
);

describe('a hostile input never throws: refused exactly when it has a fault, else built as the fixture says', () => {
  it('a valid input of each form with 0 to 3 fields replaced by anything', () => {
    fc.assert(
      fc.property(aForm, aTokenProgram, anAmount, distinctCast, fc.array(fc.tuple(fc.nat(), junk), { maxLength: 3 }), (form, tp, amount, cast, edits) => {
        const base = inputOf(form, tp, amount, cast);
        const o: Record<string, unknown> = { ...base };
        const fields = MUTABLE[form];
        for (const [n, v] of edits) {
          const field = fields[n % fields.length] ?? 'kind';
          // not pinned (R3, R7): switching between the two curve kinds, and a program id or the zero key in a
          // writable position that is not one of this transaction's own program ids
          if (base.kind !== 'swap-sell' && field === 'kind' && (v === 'sell-v3' || v === 'sell-v2')) {
            fc.pre(false);
          }
          const writable = WRITABLE_INPUTS[base.kind]?.includes(field) ?? false;
          if (writable && (ALL_PROGRAMS as readonly unknown[]).includes(v) && !(TOP_PROGRAMS[base.kind] as readonly unknown[]).includes(v)) {
            fc.pre(false);
          }
          // nor the zero key as a recipient, the pool or a vault (it could be read as "a missing recipient", 'input')
          if (v === ZERO_KEY && RECIPIENTS_AND_WRITABLES.includes(field)) {
            fc.pre(false);
          }
          o[field] = v;
        }
        const r = answer(o);
        if (faulty(o)) {
          assert.ok(typeof r === 'object' && r !== null && 'refused' in r && Object.keys(r).length === 1, `a fault, refused: ${show(r)}`);
          assert.ok(REFUSALS.includes((r as { refused: BuildRefusal }).refused), 'one of the six refusals');
          assert.ok(Object.isFrozen(r), 'frozen');
        } else {
          assertBuiltAsFixture(o as unknown as SellIn, r);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('anything at all as the input: a frozen refusal or a transaction, never a throw', () => {
    fc.assert(
      fc.property(fc.anything(), (v) => {
        const r = answer(v);
        assert.ok(typeof r === 'object' && r !== null && Object.isFrozen(r), 'a frozen answer');
        if ('refused' in r) {
          assert.ok(REFUSALS.includes((r as { refused: BuildRefusal }).refused));
        } else {
          decodeTx((r as ProbeTx).bytes);
        }
      }),
    );
  });
});

describe('the WSOL helper is the seller\'s own WSOL ATA on every PumpSwap sell', () => {
  it('random sellers and mints: helperIndex names wsolAta(seller), created by ix 0 and closed by ix 2 into the payer', () => {
    fc.assert(
      fc.property(fc.boolean(), aTokenProgram, distinctCast, (cashback, tp, cast) => {
        const i = inputOf(cashback ? 'swap 26' : 'swap 24', tp, 1n as TokenUnits, cast);
        const tx = answer(i) as ProbeTx;
        const d = decodeTx(tx.bytes);
        const h = tx.helperIndex ?? assert.fail('a helper');
        assert.equal(tx.keys[h], wsolAta(i.seller));
        assert.deepEqual(d.ixs[0]?.accounts.slice(0, 3), [0, h, 0], 'create: funding, the ATA, wallet');
        assert.deepEqual(d.ixs[2]?.accounts, [h, 0, 0], 'close: the ATA, destination and owner the payer');
      }),
      { numRuns: 150 },
    );
  });
});
