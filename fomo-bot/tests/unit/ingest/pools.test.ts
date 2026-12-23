// ingest/pools.ts, step 3c-3 (PHASE3_DESIGN s.16.3; the 3c-3 contract's "ingest/pools.ts"): poolKeys, learnPoolKeys and
// poolReadOf. Written from the contract before reading the code. Accounts are synthetic, built with
// tests/unit/venues/layouts.ts (pool-fixtures.ts); for each check of poolReadOf a world that fails it (and, where it
// shows the order, one that fails a later check too: the first failing check decides). Every read returned is held to
// checkedRead (C46) and to being frozen; fee lists are compared as sets.
//
// Readings of P157 (s.21.21, an emptied curve is a finished one; shared by the vet's, the pool reader's and the shadow's tests):
// - R378 "after the checks for `newer`, `malformed` and `quote-not-sol`": every check that came before the curve's state still comes
//   before it (wrong-mint, the list, a null, a newer or unreadable account of the three, the quote). Only the fees are not judged.
// - R379 The flag and the four reserves alone decide: the supply, the creator, mayhem, the creator fee, the slot and the length do not.
// - R380 "One with only some of them 0 stays `malformed`": it stays what it was. A complete curve with both real reserves 0 and both
//   virtual ones above 0 is read, as before P157.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Account } from '../../../src/chain/decode.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address, type Address, type Slot } from '../../../src/core/solana.ts';
import { checkedRead, type PoolRead, type ReadTarget } from '../../../src/execution/paper-model.ts';
import { POOL_READ_RULES, learnPoolKeys, poolKeys, poolReadOf, type PoolKeysLearned } from '../../../src/ingest/pools.ts';
import { canonicalPoolPda, curvePda, poolAuthorityPda } from '../../../src/venues/pda.ts';
import { setOf } from '../venues/fee-ref.ts';
import { GLOBAL_CONFIG_LEN, GLOBAL_LEN, I63_MAX, PROGRAM, U64_MAX, WSOL, buildCurve, buildSwapPool, keyBytes, keyOf, withByte } from '../venues/layouts.ts';
import {
  CURVE_FEE_CONFIG_PDA,
  MINT,
  PUMP_GLOBAL_PDA,
  REFUSALS,
  SALT,
  SWAP,
  SWAP_FEE_CONFIG_PDA,
  SWAP_GLOBAL_CONFIG_PDA,
  acct,
  bytesOf,
  curveWorld,
  EMPTIED,
  mintOf,
  replaced,
  swapWorld,
  synthKey,
  type CurveOpts,
  type SwapWorld,
} from './pool-fixtures.ts';

const SLOT = 478_990_000n as Slot;
const OTHER_MINT = mintOf(7);

const read = (w: { want: ReadTarget; accounts: readonly (Account | null)[] }, learned: PoolKeysLearned | null = null, slot: bigint = SLOT): PoolRead | string =>
  poolReadOf(w.want, slot as Slot, w.accounts, learned);
const swapRead = (w: SwapWorld, slot: bigint = SLOT): PoolRead | string => poolReadOf(w.want, slot as Slot, w.accounts, w.learned);

/** A read (not a refusal) that is frozen and passes checkedRead unchanged; returned for its fields. */
function okRead(r: PoolRead | string, want: ReadTarget, what = 'the read'): PoolRead {
  assert.equal(typeof r, 'object', `${what}: expected a read, got ${String(r)}`);
  const p = r as PoolRead;
  assert.ok(Object.isFrozen(p), `${what}: frozen`);
  assert.ok(Object.isFrozen(p.fees.near) && Object.isFrozen(p.fees.all), `${what}: fee lists frozen`);
  const c = checkedRead(p, want);
  assert.equal(typeof c, 'object', `${what}: checkedRead gave ${String(c)}`);
  assert.deepEqual(c, p, `${what}: checkedRead's copy equals the read`);
  return p;
}

/** The read's fields other than fees, for a deepEqual. */
const fieldsOf = (p: PoolRead): object => ({ ...p, fees: null, curve: p.curve === null ? null : { ...p.curve } });

const fresh = (a: Account, data: Uint8Array): Account => acct(a.owner, data);

describe('POOL_READ_RULES', () => {
  it('holds the 6 s bound, 256 cached pools and 4,096 remembered slots, frozen', () => {
    assert.deepEqual({ ...POOL_READ_RULES }, { boundMs: 6_000, keyCache: 256, slotMemory: 4_096 });
    assert.ok(Object.isFrozen(POOL_READ_RULES));
  });
});

describe('poolKeys: what one read asks for, refused before any read', () => {
  it('a curve: [the curve PDA of the mint, the curve FeeConfig, Global], frozen', () => {
    const w = curveWorld();
    const k = poolKeys(w.want, null);
    assert.deepEqual(k, [curvePda(MINT), CURVE_FEE_CONFIG_PDA, PUMP_GLOBAL_PDA]);
    assert.ok(Object.isFrozen(k));
  });

  it('a curve whose pool is not the mint\'s curve PDA is wrong-mint (another mint\'s curve, the canonical pool, a synthetic key)', () => {
    const w = curveWorld();
    assert.equal(poolKeys({ ...w.want, pool: curvePda(OTHER_MINT) }, null), 'wrong-mint');
    assert.equal(poolKeys({ ...w.want, pool: canonicalPoolPda(MINT, WSOL) }, null), 'wrong-mint');
    assert.equal(poolKeys({ ...w.want, mint: OTHER_MINT }, null), 'wrong-mint');
    assert.equal(poolKeys({ ...w.want, pool: keyOf(9) }, null), 'wrong-mint');
  });

  it('a PumpSwap first read (nothing learned) asks for the pool alone, frozen', () => {
    const w = swapWorld();
    const k = poolKeys(w.want, null);
    assert.deepEqual(k, [canonicalPoolPda(MINT, WSOL)]);
    assert.ok(Object.isFrozen(k));
  });

  it('a PumpSwap full read: [pool, base vault, quote vault, base mint, PumpSwap FeeConfig, GlobalConfig], frozen', () => {
    const w = swapWorld();
    const k = poolKeys(w.want, w.learned);
    assert.deepEqual(k, [w.want.pool, synthKey(0, SALT.baseVault), synthKey(0, SALT.quoteVault), MINT, SWAP_FEE_CONFIG_PDA, SWAP_GLOBAL_CONFIG_PDA]);
    assert.ok(Object.isFrozen(k));
  });

  it('a PumpSwap pool that is not the canonical PDA of (mint, WSOL) is not-canonical, with or without learned keys', () => {
    const w = swapWorld();
    for (const pool of [curvePda(MINT), canonicalPoolPda(OTHER_MINT, WSOL), canonicalPoolPda(MINT, PROGRAM.system), keyOf(9)]) {
      assert.equal(poolKeys({ ...w.want, pool }, null), 'not-canonical');
      assert.equal(poolKeys({ ...w.want, pool }, { ...w.learned, pool }), 'not-canonical');
    }
  });

  it('learned keys of another pool or another mint are wrong-mint', () => {
    const w = swapWorld();
    assert.equal(poolKeys(w.want, { ...w.learned, pool: keyOf(9) }), 'wrong-mint');
    assert.equal(poolKeys(w.want, { ...w.learned, baseMint: OTHER_MINT }), 'wrong-mint');
  });

  it('Raydium CPMM and an unknown venue are venue-unsupported', () => {
    const w = swapWorld();
    assert.equal(poolKeys({ ...w.want, venue: 'raydium-cpmm' }, null), 'venue-unsupported');
    assert.equal(poolKeys({ ...w.want, venue: 'orca' } as unknown as ReadTarget, null), 'venue-unsupported');
    assert.equal(poolKeys({ ...w.want, venue: '' } as unknown as ReadTarget, w.learned), 'venue-unsupported');
  });

  it('a pool or mint that is not an address is wrong-mint, never a throw', () => {
    for (const venue of ['pump-curve', 'pumpswap'] as const) {
      const good = venue === 'pump-curve' ? curveWorld().want : swapWorld().want;
      for (const bad of ['', 'not-an-address', '0OIl', base58Of(new Uint8Array(31).fill(7)), base58Of(new Uint8Array(33).fill(7)), ` ${good.pool}`]) {
        assert.equal(poolKeys({ ...good, pool: bad }, null), 'wrong-mint', `${venue} pool ${JSON.stringify(bad)}`);
        assert.equal(poolKeys({ ...good, mint: bad }, null), 'wrong-mint', `${venue} mint ${JSON.stringify(bad)}`);
      }
      for (const bad of [null, undefined, 7, 7n, {}, [], Symbol('x')]) {
        assert.equal(poolKeys({ ...good, pool: bad } as unknown as ReadTarget, null), 'wrong-mint');
        assert.equal(poolKeys({ ...good, mint: bad } as unknown as ReadTarget, null), 'wrong-mint');
      }
    }
  });

  it('never throws on a hostile want or learned object: a refusal comes back', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const w = swapWorld();
    const hostile: unknown[] = [
      null,
      undefined,
      'pumpswap',
      Object.defineProperty({ venue: 'pumpswap', mint: MINT }, 'pool', { get: boom, enumerable: true }),
      Object.defineProperty({ pool: w.want.pool, mint: MINT }, 'venue', { get: boom, enumerable: true }),
      new Proxy({}, { get: boom }),
    ];
    for (const want of hostile) {
      const k = poolKeys(want as ReadTarget, null);
      assert.ok(['wrong-mint', 'not-canonical', 'venue-unsupported'].includes(k as string), `got ${String(k)}`);
    }
    for (const learned of [new Proxy({}, { get: boom }), Object.defineProperty({ ...w.learned }, 'baseVault', { get: boom })]) {
      const k = poolKeys(w.want, learned as PoolKeysLearned);
      assert.ok(['wrong-mint', 'not-canonical', 'venue-unsupported'].includes(k as string), `got ${String(k)}`);
    }
  });
});

describe('learnPoolKeys: a PumpSwap first read learns the vaults from the pool account', () => {
  it('a canonical WSOL pool gives {pool, baseMint, quoteMint, baseVault, quoteVault}, frozen', () => {
    const w = swapWorld();
    const k = learnPoolKeys(w.want, w.accounts[0] ?? null);
    assert.deepEqual(k, w.learned);
    assert.ok(Object.isFrozen(k));
  });

  it('a venue other than PumpSwap is venue-unsupported', () => {
    const w = swapWorld();
    assert.equal(learnPoolKeys({ ...w.want, venue: 'pump-curve' }, w.accounts[0] ?? null), 'venue-unsupported');
    assert.equal(learnPoolKeys({ ...w.want, venue: 'raydium-cpmm' }, w.accounts[0] ?? null), 'venue-unsupported');
  });

  it('a missing pool (null) is missing; a longer layout is newer; another owner or short data is malformed', () => {
    const w = swapWorld();
    const p = w.accounts[0];
    assert.ok(p);
    assert.equal(learnPoolKeys(w.want, null), 'missing');
    assert.equal(learnPoolKeys(w.want, fresh(p, buildSwapPool(302, {}))), 'newer');
    assert.equal(learnPoolKeys(w.want, fresh(p, withByte(p.data, 290, 1))), 'newer');
    assert.equal(learnPoolKeys(w.want, acct(PROGRAM.pump, p.data)), 'malformed');
    assert.equal(learnPoolKeys(w.want, fresh(p, p.data.slice(0, 286))), 'malformed');
  });

  it('a pool of another base mint is wrong-mint; a quote mint other than WSOL is quote-not-sol; wrong-mint first', () => {
    assert.equal(learnPoolKeys(swapWorld().want, swapWorld({ pool: { baseMint: bytesOf(OTHER_MINT) } }).accounts[0] ?? null), 'wrong-mint');
    assert.equal(learnPoolKeys(swapWorld().want, swapWorld({ pool: { quoteMint: keyBytes(62) } }).accounts[0] ?? null), 'quote-not-sol');
    assert.equal(learnPoolKeys(swapWorld().want, swapWorld({ pool: { baseMint: bytesOf(OTHER_MINT), quoteMint: keyBytes(62) } }).accounts[0] ?? null), 'wrong-mint');
  });

  it('never throws on a hostile account: getters that throw, data that is not bytes, a Proxy', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const w = swapWorld();
    const p = w.accounts[0];
    assert.ok(p);
    const hostile: unknown[] = [
      Object.defineProperty({ owner: PROGRAM.pumpswap }, 'data', { get: boom }),
      Object.defineProperty({ data: p.data }, 'owner', { get: boom }),
      { owner: PROGRAM.pumpswap, data: [...p.data] },
      { owner: PROGRAM.pumpswap, data: 'x' },
      { owner: 7, data: p.data },
      new Proxy({}, { get: boom }),
      7,
      'pool',
    ];
    for (const a of hostile) {
      const k = learnPoolKeys(w.want, a as Account);
      assert.ok((REFUSALS as readonly string[]).includes(k as string), `got ${String(k)}`);
    }
    for (const want of [null, new Proxy({}, { get: boom })]) {
      const k = learnPoolKeys(want as unknown as ReadTarget, p);
      assert.ok((REFUSALS as readonly string[]).includes(k as string), `got ${String(k)}`);
    }
  });
});

describe('poolReadOf, pump.fun curve: the read', () => {
  it('quoteReserve is the REAL SOL (C38), tokenReserve the real tokens, the curve its four fields, feeConfigSlot the context slot', () => {
    const w = curveWorld({ curve: { creatorFeeBps: 0n, createdAtSlot: 0n } });
    const p = okRead(read(w), w.want);
    assert.deepEqual(fieldsOf(p), {
      venue: 'pump-curve',
      pool: curvePda(MINT),
      mint: MINT,
      contextSlot: SLOT,
      quoteReserve: 2_109_876_543n,
      effectiveQuote: null,
      tokenReserve: 722_445_678_901_234n,
      fees: null,
      feeConfigSlot: SLOT,
      curve: { virtualQuote: 32_109_876_543n, virtualToken: 1_002_345_678_901_234n, realToken: 722_445_678_901_234n, complete: false },
    });
    assert.notEqual(p.quoteReserve, p.curve?.virtualQuote, 'the real SOL, never the virtual');
    assert.deepEqual({ near: setOf(p.fees.near), all: setOf(p.fees.all) }, { near: ['0/95/30'], all: ['0/95/30'] });
  });

  it('the fees come from curveFeeCandidates: the curve\'s creator fee and the live tax twin at the creation slot', () => {
    const w = curveWorld({ curve: { creatorFeeBps: 77n, createdAtSlot: 1_000n }, global: { block0TaxBps: 100n } });
    assert.deepEqual(setOf(okRead(read(w, null, 1_001n), w.want).fees.all), ['0/95/30', '0/95/77']);
    const at = okRead(read(w, null, 1_000n), w.want);
    assert.deepEqual(setOf(at.fees.near), ['0/195/30', '0/195/77', '0/95/30', '0/95/77']);
    assert.deepEqual(setOf(at.fees.all), ['0/195/30', '0/195/77', '0/95/30', '0/95/77']);
    const w500 = curveWorld({ curve: { creatorFeeBps: 0n, createdAtSlot: 1_000n }, global: { block0TaxBps: 500n } });
    assert.deepEqual(setOf(okRead(read(w500, null, 999n), w500.want).fees.all), ['0/595/30', '0/95/30']);
    const w0 = curveWorld({ curve: { creatorFeeBps: 0n, createdAtSlot: 1_000n }, global: { block0TaxBps: 0n } });
    assert.deepEqual(setOf(okRead(read(w0, null, 999n), w0.want).fees.all), ['0/95/30']);
  });

  it('a 150 B and a 166 B curve (no creation slot) read, with no tax twin', () => {
    for (const len of [150, 166]) {
      const w = curveWorld({ curveLen: len, curve: { creatorFeeBps: 0n } });
      assert.deepEqual(setOf(okRead(read(w, null, 0n), w.want).fees.all), ['0/95/30'], `${len} B`);
    }
  });

  it('mayhem and complete curves are read normally (the fill says curve-complete, not the reader)', () => {
    const w = curveWorld({ curve: { mayhem: 1, complete: 1 } });
    const p = okRead(read(w), w.want);
    assert.equal(p.curve?.complete, true);
    const m = curveWorld({ curve: { mayhem: 1 } });
    assert.equal(okRead(read(m), m.want).curve?.complete, false);
  });

  it('a real token reserve of 0 and a real SOL reserve of 0 still read (an empty side is the fill\'s to refuse)', () => {
    const w = curveWorld({ curve: { realToken: 0n, realQuote: 0n } });
    const p = okRead(read(w), w.want);
    assert.equal(p.quoteReserve, 0n);
    assert.equal(p.tokenReserve, 0n);
  });
});

describe('poolReadOf, pump.fun curve: each check in its order', () => {
  it('1. a pool that is not the mint\'s curve PDA, or not an address, is wrong-mint, before the accounts are looked at', () => {
    const w = curveWorld();
    assert.equal(read({ want: { ...w.want, pool: curvePda(OTHER_MINT) }, accounts: w.accounts }), 'wrong-mint');
    assert.equal(read({ want: { ...w.want, mint: OTHER_MINT }, accounts: [] }), 'wrong-mint');
    assert.equal(read({ want: { ...w.want, pool: 'x' }, accounts: [null] }), 'wrong-mint');
    assert.equal(read({ want: { ...w.want, mint: 'x' }, accounts: w.accounts }), 'wrong-mint');
  });

  it('(ADDED) a context slot that is not a bigint from 0 to 2^63 - 1 is malformed, after the venue and address checks', () => {
    const w = curveWorld();
    for (const s of [-1n, I63_MAX + 1n, U64_MAX, 5, '5', null, undefined]) {
      assert.equal(poolReadOf(w.want, s as Slot, w.accounts, null), 'malformed', `slot ${String(s)}`);
    }
    assert.equal(typeof poolReadOf(w.want, I63_MAX as Slot, w.accounts, null), 'object', 'the top slot reads');
    assert.equal(poolReadOf({ ...w.want, pool: 'not-an-address' }, -1n as Slot, w.accounts, null), 'wrong-mint', 'an address that is not one first');
    assert.equal(poolReadOf({ ...w.want, mint: 'x' }, I63_MAX + 1n as Slot, w.accounts, null), 'wrong-mint');
    assert.equal(poolReadOf({ ...w.want, venue: 'raydium-cpmm' }, -1n as Slot, w.accounts, null), 'venue-unsupported');
  });

  it('2. not exactly 3 accounts is malformed, before any null is missing', () => {
    const w = curveWorld();
    assert.equal(read({ want: w.want, accounts: w.accounts.slice(0, 2) }), 'malformed');
    assert.equal(read({ want: w.want, accounts: [...w.accounts, null] }), 'malformed');
    assert.equal(read({ want: w.want, accounts: [null, null] }), 'malformed');
    assert.equal(read({ want: w.want, accounts: [] }), 'malformed');
  });

  it('3. a null account is missing, before a newer layout elsewhere', () => {
    const w = curveWorld();
    for (let i = 0; i < 3; i += 1) {
      assert.equal(read({ want: w.want, accounts: replaced(w.accounts, i, null) }), 'missing', `account ${i}`);
    }
    const newer = curveWorld({ curveLen: 207 });
    assert.equal(read({ want: w.want, accounts: replaced(newer.accounts, 2, null) }), 'missing');
  });

  it('4. a newer layout (curve over 206 B, FeeConfig over 4,097 B, Global over 1,104 B) is newer, even with another account malformed', () => {
    assert.equal(read(curveWorld({ curveLen: 207 })), 'newer');
    assert.equal(read(curveWorld({ feeLen: 4_098 })), 'newer');
    assert.equal(read(curveWorld({ globalLen: GLOBAL_LEN + 1 })), 'newer');
    assert.equal(read(curveWorld({ curveLen: 207, globalLen: 1_096 })), 'newer', 'newer before malformed');
    assert.equal(read(curveWorld({ globalLen: GLOBAL_LEN + 8, curveOwner: PROGRAM.pumpswap })), 'newer');
  });

  it('4. then a decoder null is malformed: a curve of another owner, a 1,096 B Global, a short FeeConfig, a bad bool', () => {
    assert.equal(read(curveWorld({ curveOwner: PROGRAM.pumpswap })), 'malformed');
    assert.equal(read(curveWorld({ globalLen: 1_096 })), 'malformed');
    assert.equal(read(curveWorld({ feeLen: 4_096 })), 'malformed');
    assert.equal(read(curveWorld({ curve: { complete: 2 } })), 'malformed');
    const w = curveWorld();
    assert.equal(read({ want: w.want, accounts: [w.accounts[1] ?? null, w.accounts[0] ?? null, w.accounts[2] ?? null] }), 'malformed', 'accounts out of order');
  });

  it('5. a quote mint other than the zero key is quote-not-sol, before a bad curve state', () => {
    assert.equal(read(curveWorld({ curve: { quoteMint: keyBytes(2) } })), 'quote-not-sol');
    assert.equal(read(curveWorld({ curve: { quoteMint: bytesOf(WSOL) } })), 'quote-not-sol', 'even WSOL named as a custom quote');
    assert.equal(read(curveWorld({ curve: { quoteMint: keyBytes(2), virtualQuote: 0n } })), 'quote-not-sol');
  });

  it('6. a curve state curveState refuses is malformed: virtual SOL 0, virtual tokens 0, real tokens above virtual; before the fee check', () => {
    assert.equal(read(curveWorld({ curve: { virtualQuote: 0n } })), 'malformed');
    assert.equal(read(curveWorld({ curve: { virtualToken: 0n, realToken: 0n } })), 'malformed');
    assert.equal(read(curveWorld({ curve: { realToken: 1_002_345_678_901_235n } })), 'malformed');
    assert.equal(read(curveWorld({ curve: { virtualQuote: 0n }, fee: { flat: [1n, 95n, 30n] } })), 'malformed');
    const edge = curveWorld({ curve: { realToken: 1_002_345_678_901_234n } });
    okRead(read(edge), edge.want, 'real tokens = virtual tokens');
  });

  it('6. an emptied, finished curve (P157) is curve-complete on every layout, whatever else the account holds (R379; P: one layout only, the supply asked to be 0)', () => {
    for (const len of [150, 151, 165, 166, 167, 205, 206]) {
      assert.equal(read(curveWorld({ curveLen: len, curve: EMPTIED })), 'curve-complete', `${len} B`);
    }
    const others: readonly NonNullable<CurveOpts['curve']>[] = [
      { supply: 0n },
      { supply: U64_MAX },
      { mayhem: 1 },
      { creator: null },
      { creatorFeeBps: 0n },
      { creatorFeeBps: 9_999n },
      { createdAtSlot: 0n },
      { createdAtSlot: SLOT },
    ];
    for (const o of others) {
      assert.equal(read(curveWorld({ curve: { ...EMPTIED, ...o } })), 'curve-complete', Object.keys(o).join());
    }
    assert.equal(read(curveWorld({ curve: EMPTIED }), null, 0n), 'curve-complete', 'at slot 0');
  });

  it('6. one unit left in any single reserve, or all four 0 in a curve that is not complete: malformed, on each layout (P157; P: the flag alone, only the virtual ones or only the real ones looked at, the flag not looked at)', () => {
    for (const len of [150, 166, 206]) {
      for (const field of ['virtualToken', 'virtualQuote', 'realToken', 'realQuote'] as const) {
        for (const left of [1n, U64_MAX]) {
          assert.equal(read(curveWorld({ curveLen: len, curve: { ...EMPTIED, [field]: left } })), 'malformed', `${len} B, ${field} ${left}`);
        }
      }
      assert.equal(read(curveWorld({ curveLen: len, curve: { ...EMPTIED, complete: 0 } })), 'malformed', `${len} B, not complete`);
    }
  });

  it('6. each of the 16 ways to have some reserves 0, complete and not: only the emptied complete one is new, the rest is read or malformed as before (P157, R380)', () => {
    const full = { virtualToken: 1_000_000_000_000_000n, virtualQuote: 115_000_000_000n, realToken: 7_000_000_000n, realQuote: 85_000_000_000n };
    const fields = ['virtualToken', 'virtualQuote', 'realToken', 'realQuote'] as const;
    let reads = 0;
    for (const complete of [0, 1]) {
      for (let zeros = 0; zeros < 16; zeros += 1) {
        const c = { ...full };
        fields.forEach((f, i) => {
          c[f] = (zeros >> i) % 2 === 1 ? 0n : c[f];
        });
        const w = curveWorld({ curve: { ...c, complete } });
        const r = read(w);
        const what = `complete ${complete}, 0 in ${fields.filter((f) => c[f] === 0n).join(' ')}`;
        if (c.virtualToken > 0n && c.virtualQuote > 0n) {
          const p = okRead(r, w.want, what);
          assert.deepEqual([p.quoteReserve, p.tokenReserve, p.curve?.virtualQuote, p.curve?.virtualToken, p.curve?.complete], [c.realQuote, c.realToken, c.virtualQuote, c.virtualToken, complete === 1], what);
          reads += 1;
        } else {
          assert.equal(r, complete === 1 && zeros === 15 ? 'curve-complete' : 'malformed', what);
        }
      }
    }
    assert.equal(reads, 8);
  });

  it('6. an emptied curve comes after every earlier check and before the fees (P157, R378)', () => {
    const w = curveWorld({ curve: EMPTIED });
    assert.equal(read({ want: { ...w.want, mint: OTHER_MINT }, accounts: w.accounts }), 'wrong-mint');
    assert.equal(poolReadOf(w.want, -1n as Slot, w.accounts, null), 'malformed', 'a slot that is none');
    assert.equal(read({ want: w.want, accounts: w.accounts.slice(0, 2) }), 'malformed', 'two accounts');
    for (const i of [1, 2]) {
      assert.equal(read({ want: w.want, accounts: replaced(w.accounts, i, null) }), 'missing', `account ${i}`);
    }
    assert.equal(read(curveWorld({ curve: EMPTIED, curveLen: 207 })), 'newer');
    assert.equal(read(curveWorld({ curve: EMPTIED, feeLen: 4_098 })), 'newer');
    assert.equal(read(curveWorld({ curve: EMPTIED, globalLen: GLOBAL_LEN + 1 })), 'newer');
    assert.equal(read(curveWorld({ curve: EMPTIED, feeLen: 4_096 })), 'malformed', 'an unreadable FeeConfig');
    assert.equal(read(curveWorld({ curve: EMPTIED, globalLen: 1_096 })), 'malformed', 'an unreadable Global');
    assert.equal(read(curveWorld({ curve: EMPTIED, curveOwner: PROGRAM.pumpswap })), 'malformed', 'another owner');
    assert.equal(read(curveWorld({ curve: { ...EMPTIED, complete: 2 } })), 'malformed', 'a flag that is no bool');
    assert.equal(read(curveWorld({ curve: EMPTIED, curveLen: 115 })), 'malformed', 'the old 115 B curve stays refused');
    assert.equal(read(curveWorld({ curve: { ...EMPTIED, quoteMint: keyBytes(2) } })), 'quote-not-sol');
    for (const flat of [[1n, 95n, 30n], [0n, 9_000n, 30n]] as const) {
      assert.equal(read(curveWorld({ fee: { flat } })), 'fee-unexpected', 'this table refuses a living curve');
      assert.equal(read(curveWorld({ curve: EMPTIED, fee: { flat } })), 'curve-complete', 'the fees of an emptied curve are not judged');
    }
  });

  it('7. fee-unexpected from curveFeeCandidates: an lp part in any table, a total over 4,999 with the creator fee or the tax', () => {
    assert.equal(read(curveWorld({ fee: { flat: [1n, 95n, 30n] } })), 'fee-unexpected');
    assert.equal(read(curveWorld({ fee: { exotic: [20n, 5n, 5n] } })), 'fee-unexpected');
    assert.equal(read(curveWorld({ fee: { stable: [[0n, 0n, 95n, 30n], [9n, 3n, 95n, 30n]] } })), 'fee-unexpected');
    assert.equal(read(curveWorld({ fee: { flat: [0n, 4_900n, 30n] }, curve: { creatorFeeBps: 100n, createdAtSlot: 0n } })), 'fee-unexpected');
    const tax = curveWorld({ fee: { flat: [0n, 4_870n, 30n] }, curve: { creatorFeeBps: 0n, createdAtSlot: 1_000n } });
    assert.equal(read(tax, null, 1_000n), 'fee-unexpected');
    okRead(read(tax, null, 1_001n), tax.want, 'one slot later, no twin');
  });
});

describe('poolReadOf, PumpSwap: the read', () => {
  it('a canonical WSOL pool: Q = vault + virtual, quoteReserve = min(Q, vault - waiting), tokenReserve the base vault', () => {
    const w = swapWorld();
    const p = okRead(swapRead(w), w.want);
    assert.deepEqual(fieldsOf(p), {
      venue: 'pumpswap',
      pool: canonicalPoolPda(MINT, WSOL),
      mint: MINT,
      contextSlot: SLOT,
      quoteReserve: 84_800_000_000n, // vault 85 SOL - 0.2 SOL waiting, below Q = 88 SOL
      effectiveQuote: 88_000_000_000n,
      tokenReserve: SWAP.base,
      fees: null,
      feeConfigSlot: SLOT,
      curve: null,
    });
  });

  it('a negative virtual reserve: Q below the vault, and quoteReserve is Q (the min)', () => {
    const w = swapWorld({ pool: { virtualQuoteReserves: -10_000_000_000n } });
    const p = okRead(swapRead(w), w.want);
    assert.equal(p.effectiveQuote, 75_000_000_000n);
    assert.equal(p.quoteReserve, 75_000_000_000n);
  });

  it('a positive (boosted) virtual reserve prices on Q but never raises quoteReserve above vault - waiting', () => {
    const w = swapWorld({ pool: { virtualQuoteReserves: 400_000_000_000n } });
    const p = okRead(swapRead(w), w.want);
    assert.equal(p.effectiveQuote, 485_000_000_000n);
    assert.equal(p.quoteReserve, 84_800_000_000n);
  });

  it('Q = 1 reads; Q = 2^64 - 1 reads', () => {
    const one = swapWorld({ pool: { virtualQuoteReserves: 1n - SWAP.vault, protocolFees: 0n, creatorFees: 0n } });
    const p1 = okRead(swapRead(one), one.want);
    assert.equal(p1.effectiveQuote, 1n);
    assert.equal(p1.quoteReserve, 1n);
    const top = swapWorld({ pool: { virtualQuoteReserves: U64_MAX - SWAP.vault } });
    const p2 = okRead(swapRead(top), top.want);
    assert.equal(p2.effectiveQuote, U64_MAX);
    assert.equal(p2.quoteReserve, SWAP.vault - SWAP.protocolFees - SWAP.creatorFees);
  });

  it('waiting fees equal to the whole vault read, with quoteReserve 0', () => {
    const w = swapWorld({ pool: { protocolFees: SWAP.vault - 1n, creatorFees: 1n } });
    assert.equal(okRead(swapRead(w), w.want).quoteReserve, 0n);
  });

  it('fees: near from the market cap band, all the whole table, the creator override variant in both', () => {
    // mc = floor(88e9 x 999e12 / 2e14) = 439,560,000,000: inside tier 0 of layouts.ts's 25 (tier 1 from 4e12 + 1)
    const p = okRead(swapRead(swapWorld()), swapWorld().want);
    assert.deepEqual(setOf(p.fees.near), ['2/93/30', '2/93/50']);
    assert.equal(p.fees.all.length, 50);
    assert.equal(setOf(p.fees.all).length, 50);
  });

  it('a null coin creator adds the creator-0 variant; a mayhem pool is priced on the whole table', () => {
    const n = swapWorld({ pool: { coinCreator: null } });
    assert.deepEqual(setOf(okRead(swapRead(n), n.want).fees.near), ['2/93/0', '2/93/30', '2/93/50']);
    const m = swapWorld({ pool: { mayhem: 1 } });
    const pm = okRead(swapRead(m), m.want);
    assert.deepEqual(setOf(pm.fees.near), setOf(pm.fees.all));
    assert.equal(pm.fees.near.length, 50);
  });

  it('the market cap uses the live mint supply, not a fixed 1e15', () => {
    // Q 88e9, base 2e14: supply 5e14 gives mc 220e9 (tier 0 only); 1e15 would give 440e9 (tier 1 only)
    const fee = { tiers: [[0n, 1n, 10n, 1n], [330_000_000_000n, 1n, 20n, 1n]] as const, stable: [] };
    const live = swapWorld({ baseMint: { supply: 500_000_000_000_000n }, fee, pool: { creatorFeeBps: 0n } });
    assert.deepEqual(setOf(okRead(swapRead(live), live.want).fees.near), ['1/10/1']);
    const full = swapWorld({ baseMint: { supply: 1_000_000_000_000_000n }, fee, pool: { creatorFeeBps: 0n } });
    assert.deepEqual(setOf(okRead(swapRead(full), full.want).fees.near), ['1/20/1']);
  });

  it('the market cap uses Q (vault + virtual), not the vault alone nor quoteReserve', () => {
    // vault 50e9, virtual +50e9: Q 100e9 gives mc 500e9 (tier 1); the vault alone 250e9 (tier 0)
    const fee = { tiers: [[0n, 1n, 10n, 1n], [375_000_000_000n, 1n, 20n, 1n]] as const, stable: [] };
    const w = swapWorld({
      fee,
      pool: { creatorFeeBps: 0n, virtualQuoteReserves: 50_000_000_000n, protocolFees: 0n, creatorFees: 0n },
      quoteVault: { amount: 50_000_000_000n },
      baseMint: { supply: 1_000_000_000_000_000n },
    });
    const p = okRead(swapRead(w), w.want);
    assert.deepEqual(setOf(p.fees.near), ['1/20/1']);
    assert.equal(p.quoteReserve, 50_000_000_000n);
  });

  it('the market cap rounds down: a tier exactly at hi of floor(Q x supply / base) is near, one more lamport is not', () => {
    // Q 88e9, supply 1e15 + 1, base 3e14: Q x supply / base = 293,333,333,333.6 -> 293,333,333,333; hi = 302,133,333,333
    const supply = 1_000_000_000_000_001n;
    const base = 300_000_000_000_000n;
    const mc = (88_000_000_000n * supply) / base;
    const hi = (mc * 10_300n + 9_999n) / 10_000n;
    const at = swapWorld({ fee: { tiers: [[0n, 1n, 10n, 1n], [hi, 1n, 20n, 1n]], stable: [] }, baseMint: { supply }, baseVault: { amount: base }, pool: { creatorFeeBps: 0n } });
    assert.deepEqual(setOf(okRead(swapRead(at), at.want).fees.near), ['1/10/1', '1/20/1']);
    const above = swapWorld({ fee: { tiers: [[0n, 1n, 10n, 1n], [hi + 1n, 1n, 20n, 1n]], stable: [] }, baseMint: { supply }, baseVault: { amount: base }, pool: { creatorFeeBps: 0n } });
    assert.deepEqual(setOf(okRead(swapRead(above), above.want).fees.near), ['1/10/1']);
  });

  it('a Token-2022 base mint with a Token-2022 base vault reads (82 B mint and 166 B+ mint)', () => {
    const a = swapWorld({ mintProgram: PROGRAM.token2022, baseVaultProgram: PROGRAM.token2022 });
    okRead(swapRead(a), a.want, 'Token-2022, 82 B');
    const b = swapWorld({ mintProgram: PROGRAM.token2022, mintLen: 170, baseVaultProgram: PROGRAM.token2022 });
    okRead(swapRead(b), b.want, 'Token-2022, 170 B');
  });

  it('a pool of 287 B (the IDL length) reads like the 301 B one', () => {
    const w = swapWorld({ poolLen: 287 });
    okRead(swapRead(w), w.want);
  });
});

describe('poolReadOf, PumpSwap: each check in its order', () => {
  it('(ADDED) a context slot that is not a bigint from 0 to 2^63 - 1 is malformed', () => {
    const w = swapWorld();
    for (const s of [-1n, I63_MAX + 1n, 5, null]) {
      assert.equal(poolReadOf(w.want, s as Slot, w.accounts, w.learned), 'malformed', `slot ${String(s)}`);
    }
    okRead(poolReadOf(w.want, 0n as Slot, w.accounts, w.learned), w.want, 'slot 0');
  });

  it('1. not exactly 6 accounts, or no learned keys, is malformed, before any null', () => {
    const w = swapWorld();
    assert.equal(swapRead({ ...w, accounts: w.accounts.slice(0, 5) }), 'malformed');
    assert.equal(swapRead({ ...w, accounts: [...w.accounts, null] }), 'malformed');
    assert.equal(swapRead({ ...w, accounts: [null, null, null, null, null] }), 'malformed');
    assert.equal(poolReadOf(w.want, SLOT, w.accounts, null), 'malformed');
    assert.equal(poolReadOf(w.want, SLOT, replaced(w.accounts, 1, null), null), 'malformed');
  });

  it('2. a null account is missing (each of the six), before a newer layout elsewhere', () => {
    const w = swapWorld();
    for (let i = 0; i < 6; i += 1) {
      assert.equal(swapRead({ ...w, accounts: replaced(w.accounts, i, null) }), 'missing', `account ${i}`);
    }
    const newer = swapWorld({ poolLen: 302 });
    assert.equal(swapRead({ ...newer, accounts: replaced(newer.accounts, 3, null) }), 'missing');
  });

  it('3. a newer pool, FeeConfig or GlobalConfig is newer, even with another account malformed or the learned keys wrong', () => {
    assert.equal(swapRead(swapWorld({ poolLen: 302 })), 'newer');
    const tail = swapWorld();
    const p = tail.accounts[0];
    assert.ok(p);
    assert.equal(swapRead({ ...tail, accounts: replaced(tail.accounts, 0, fresh(p, withByte(p.data, 295, 9))) }), 'newer', 'data in the zero tail');
    assert.equal(swapRead(swapWorld({ feeLen: 4_098 })), 'newer');
    assert.equal(swapRead(swapWorld({ globalConfigLen: GLOBAL_CONFIG_LEN + 1 })), 'newer');
    assert.equal(swapRead(swapWorld({ poolLen: 302, mintProgram: PROGRAM.pump })), 'newer', 'newer before malformed');
    const w = swapWorld({ globalConfigLen: GLOBAL_CONFIG_LEN + 1 });
    assert.equal(swapRead({ ...w, learned: { ...w.learned, baseVault: keyOf(99) } }), 'newer', 'newer before the learned keys');
  });

  it('3. then a decoder null is malformed: each of the six accounts', () => {
    const w = swapWorld();
    const bad: readonly (readonly [string, SwapWorld])[] = [
      ['the pool of another owner', swapWorld({ poolOwner: PROGRAM.pump })],
      ['a base vault of no token program', swapWorld({ baseVaultProgram: PROGRAM.pump })],
      ['a frozen quote vault (state 2)', swapWorld({ quoteVault: { state: 2 } })],
      ['a base mint with a supply of 0', swapWorld({ baseMint: { supply: 0n } })],
      ['a base mint not initialized', swapWorld({ baseMint: { isInitialized: 0 } })],
      ['a short FeeConfig', swapWorld({ feeLen: 4_096 })],
      ['a short GlobalConfig', swapWorld({ globalConfigLen: GLOBAL_CONFIG_LEN - 1 })],
    ];
    for (const [what, b] of bad) {
      assert.equal(swapRead(b), 'malformed', what);
    }
    assert.equal(swapRead({ ...w, accounts: [w.accounts[0] ?? null, w.accounts[2] ?? null, w.accounts[1] ?? null, ...w.accounts.slice(3)] }), 'malformed', 'vaults swapped: the vault checks');
  });

  it('4. learned keys that differ from the pool account are malformed (each key, and the pool), before wrong-mint', () => {
    const w = swapWorld();
    const other = keyOf(99);
    for (const k of ['pool', 'baseMint', 'quoteMint', 'baseVault', 'quoteVault'] as const) {
      assert.equal(swapRead({ ...w, learned: { ...w.learned, [k]: other } }), 'malformed', k);
    }
    const otherMint = swapWorld({ pool: { baseMint: bytesOf(OTHER_MINT) } });
    assert.equal(swapRead(otherMint), 'malformed', 'learned (want\'s mint) differs from the pool (another mint)');
  });

  it('5. a pool of another base mint is wrong-mint (learned keys matching the pool), before quote-not-sol', () => {
    const w = swapWorld({ pool: { baseMint: bytesOf(OTHER_MINT) } });
    assert.equal(swapRead({ ...w, learned: { ...w.learned, baseMint: OTHER_MINT } }), 'wrong-mint');
    const both = swapWorld({ pool: { baseMint: bytesOf(OTHER_MINT), quoteMint: keyBytes(62) } });
    assert.equal(swapRead({ ...both, learned: { ...both.learned, baseMint: OTHER_MINT, quoteMint: keyOf(62) } }), 'wrong-mint');
  });

  it('6. a quote mint other than WSOL is quote-not-sol, before not-canonical', () => {
    const w = swapWorld({ pool: { quoteMint: keyBytes(62) } });
    assert.equal(swapRead({ ...w, learned: { ...w.learned, quoteMint: keyOf(62) } }), 'quote-not-sol');
    const both = swapWorld({ pool: { quoteMint: keyBytes(62), index: 1 } });
    assert.equal(swapRead({ ...both, learned: { ...both.learned, quoteMint: keyOf(62) } }), 'quote-not-sol');
  });

  it('7. not canonical: another creator, a zero creator, index 1, or a pool address that is not the canonical PDA', () => {
    assert.equal(swapRead(swapWorld({ pool: { creator: keyBytes(60) } })), 'not-canonical');
    assert.equal(swapRead(swapWorld({ pool: { creator: null } })), 'not-canonical');
    assert.equal(swapRead(swapWorld({ pool: { creator: bytesOf(poolAuthorityPda(OTHER_MINT)) } })), 'not-canonical');
    assert.equal(swapRead(swapWorld({ pool: { index: 1 } })), 'not-canonical');
    assert.equal(swapRead(swapWorld({ pool: { index: 256 } })), 'not-canonical');
    const elsewhere = swapWorld({ wantPool: synthKey(0, SALT.other) });
    assert.equal(swapRead(elsewhere), 'not-canonical', 'a pool at another address, vaults owned by it');
  });

  it('7 before 8 before 9: not-canonical before venue-disabled, venue-disabled before a bad vault', () => {
    assert.equal(swapRead(swapWorld({ pool: { index: 1 }, globalConfig: { disableFlags: 1 } })), 'not-canonical');
    assert.equal(swapRead(swapWorld({ globalConfig: { disableFlags: 1 }, quoteVault: { owner: keyBytes(9) } })), 'venue-disabled');
  });

  it('8. any disable_flags bit is venue-disabled', () => {
    for (const f of [1, 2, 0x10, 0x80, 0xff]) {
      assert.equal(swapRead(swapWorld({ globalConfig: { disableFlags: f } })), 'venue-disabled', `flags ${f}`);
    }
  });

  it('9. vaults: another mint, another owner or another token program is malformed, before Q and the fee table', () => {
    const cases: readonly (readonly [string, SwapWorld])[] = [
      ['base vault of WSOL', swapWorld({ baseVault: { mint: bytesOf(WSOL) } })],
      ['base vault of another mint', swapWorld({ baseVault: { mint: bytesOf(OTHER_MINT) } })],
      ['base vault owned by someone else', swapWorld({ baseVault: { owner: keyBytes(9) } })],
      ['base vault under Token-2022, mint under SPL Token', swapWorld({ baseVaultProgram: PROGRAM.token2022 })],
      ['base vault under SPL Token, mint under Token-2022', swapWorld({ mintProgram: PROGRAM.token2022 })],
      ['quote vault of the base mint', swapWorld({ quoteVault: { mint: bytesOf(MINT) } })],
      ['quote vault owned by someone else', swapWorld({ quoteVault: { owner: keyBytes(9) } })],
      ['quote vault under Token-2022', swapWorld({ quoteVaultProgram: PROGRAM.token2022 })],
      ['a bad vault and an empty fee table', swapWorld({ quoteVault: { owner: keyBytes(9) }, fee: { tiers: [] } })],
      ['a bad vault and Q = 0', swapWorld({ baseVault: { owner: keyBytes(9) }, pool: { virtualQuoteReserves: -SWAP.vault } })],
    ];
    for (const [what, w] of cases) {
      assert.equal(swapRead(w), 'malformed', what);
    }
  });

  it('10. Q below 1 or above 2^64 - 1 is malformed', () => {
    assert.equal(swapRead(swapWorld({ pool: { virtualQuoteReserves: -SWAP.vault, protocolFees: 0n, creatorFees: 0n } })), 'malformed', 'Q = 0');
    assert.equal(swapRead(swapWorld({ pool: { virtualQuoteReserves: -SWAP.vault - 1n } })), 'malformed', 'Q = -1');
    assert.equal(swapRead(swapWorld({ pool: { virtualQuoteReserves: -(1n << 127n) } })), 'malformed', 'the i128 minimum');
    assert.equal(swapRead(swapWorld({ pool: { virtualQuoteReserves: U64_MAX - SWAP.vault + 1n } })), 'malformed', 'Q = 2^64');
    assert.equal(swapRead(swapWorld({ pool: { virtualQuoteReserves: (1n << 127n) - 1n } })), 'malformed', 'the i128 maximum');
  });

  it('10. waiting fees above the vault are malformed (one lamport over); a base vault of 0 is malformed', () => {
    assert.equal(swapRead(swapWorld({ pool: { protocolFees: SWAP.vault, creatorFees: 1n } })), 'malformed');
    assert.equal(swapRead(swapWorld({ pool: { protocolFees: U64_MAX, creatorFees: U64_MAX } })), 'malformed', 'a sum above a u64');
    assert.equal(swapRead(swapWorld({ baseVault: { amount: 0n } })), 'malformed');
  });

  it('11. a bad fee table is fee-unexpected: empty, not from 0, not increasing, a total of 10,000, a total over 4,999', () => {
    assert.equal(swapRead(swapWorld({ fee: { tiers: [] } })), 'fee-unexpected');
    assert.equal(swapRead(swapWorld({ fee: { tiers: [[1n, 2n, 93n, 30n]] } })), 'fee-unexpected');
    assert.equal(swapRead(swapWorld({ fee: { tiers: [[0n, 2n, 93n, 30n], [5n, 2n, 90n, 30n], [5n, 2n, 80n, 30n]] } })), 'fee-unexpected');
    assert.equal(swapRead(swapWorld({ fee: { tiers: [[0n, 2n, 93n, 30n], [10n ** 18n, 0n, 9_970n, 30n]] } })), 'fee-unexpected');
    assert.equal(swapRead(swapWorld({ fee: { tiers: [[0n, 25n, 4_945n, 30n]] } })), 'fee-unexpected');
    assert.equal(swapRead(swapWorld({ fee: { tiers: [[0n, 25n, 4_900n, 10n]] }, pool: { creatorFeeBps: 75n } })), 'fee-unexpected', 'the override pushes it over');
  });

  it('11. flat, stable and exotic do not matter on a pool (a stable table out of order still reads)', () => {
    const w = swapWorld({ fee: { stable: [[9n, 0n, 5_000n, 0n], [1n, 0n, 1n, 0n]], flat: [9_000n, 900n, 99n], exotic: [5_000n, 0n, 0n] } });
    okRead(swapRead(w), w.want);
  });

  it('Raydium CPMM and an unknown venue are venue-unsupported', () => {
    const w = swapWorld();
    assert.equal(poolReadOf({ ...w.want, venue: 'raydium-cpmm' }, SLOT, w.accounts, w.learned), 'venue-unsupported');
    assert.equal(poolReadOf({ ...w.want, venue: 'meteora' } as unknown as ReadTarget, SLOT, w.accounts, w.learned), 'venue-unsupported');
  });
});

describe('poolReadOf never throws on hostile input', () => {
  const boom = (): never => {
    throw new Error('boom');
  };
  const isRefusal = (r: unknown): boolean => (REFUSALS as readonly unknown[]).includes(r);

  it('accounts that are not an array, a Proxy that throws, accounts with throwing getters or data that is not bytes', () => {
    for (const w of [curveWorld(), swapWorld()]) {
      const learned: PoolKeysLearned | null = 'learned' in w ? (w.learned as PoolKeysLearned) : null;
      const lists: unknown[] = [
        null,
        undefined,
        7,
        'accounts',
        {},
        new Proxy([], { get: boom }),
        new Proxy([...w.accounts], { get: (t, k) => (k === 'length' ? boom() : Reflect.get(t, k)) }),
        w.accounts.map(() => Object.defineProperty({ owner: PROGRAM.pump }, 'data', { get: boom })),
        w.accounts.map(() => Object.defineProperty({ data: new Uint8Array(301) }, 'owner', { get: boom })),
        w.accounts.map(() => new Proxy({}, { get: boom })),
        w.accounts.map((a) => ({ owner: a?.owner, data: 'bytes' })),
        w.accounts.map((a) => ({ owner: a?.owner, data: [...(a?.data ?? [])] })),
        w.accounts.map((a) => ({ owner: 7, data: a?.data })),
        w.accounts.map(() => 7),
      ];
      for (const accounts of lists) {
        let r: unknown;
        assert.doesNotThrow(() => {
          r = poolReadOf(w.want, SLOT, accounts as (Account | null)[], learned);
        });
        assert.ok(isRefusal(r), `${w.want.venue}: got ${String(r)}`);
      }
    }
  });

  it('a hostile want or learned object, non-address strings', () => {
    const w = swapWorld();
    const wants: unknown[] = [
      null,
      undefined,
      'pumpswap',
      new Proxy({}, { get: boom }),
      Object.defineProperty({ venue: 'pumpswap', pool: w.want.pool }, 'mint', { get: boom }),
      { venue: 'pumpswap', pool: 'x', mint: 'y' },
      { venue: 'pump-curve', pool: 'x', mint: 'y' },
      { venue: 'pump-curve', pool: 5, mint: 6 },
    ];
    for (const want of wants) {
      let r: unknown;
      assert.doesNotThrow(() => {
        r = poolReadOf(want as ReadTarget, SLOT, w.accounts, w.learned);
      });
      assert.ok(isRefusal(r), `got ${String(r)}`);
    }
    for (const learned of [new Proxy({}, { get: boom }), Object.defineProperty({ ...w.learned }, 'quoteVault', { get: boom }), 'keys', 7]) {
      let r: unknown;
      assert.doesNotThrow(() => {
        r = poolReadOf(w.want, SLOT, w.accounts, learned as PoolKeysLearned);
      });
      assert.ok(isRefusal(r), `got ${String(r)}`);
    }
  });

  it('wrong lengths of each account never throw and never read', () => {
    for (const len of [0, 1, 8, 31, 82, 150, 165, 206, 287, 301, 949, 1_104, 4_097]) {
      const data = new Uint8Array(len).fill(1);
      const cw = curveWorld();
      for (let i = 0; i < 3; i += 1) {
        const a = cw.accounts[i];
        assert.ok(a);
        const r = read({ want: cw.want, accounts: replaced(cw.accounts, i, acct(a.owner, data)) });
        assert.ok(isRefusal(r), `curve account ${i}, ${len} B: ${String(r)}`);
      }
      const sw = swapWorld();
      for (let i = 0; i < 6; i += 1) {
        const a = sw.accounts[i];
        assert.ok(a);
        const r = swapRead({ ...sw, accounts: replaced(sw.accounts, i, acct(a.owner, data)) });
        assert.ok(isRefusal(r), `pool account ${i}, ${len} B: ${String(r)}`);
      }
    }
  });

  it('a curve names no mint: its bytes read only at the curve PDA of the mint asked for (the PDA binds the mint)', () => {
    const w = curveWorld();
    const other = curveWorld({ mint: OTHER_MINT });
    assert.equal(read({ want: { ...w.want, pool: other.want.pool }, accounts: w.accounts }), 'wrong-mint');
    okRead(read({ want: other.want, accounts: w.accounts }), other.want, 'a curve has no mint field: the same bytes read for the mint whose PDA is asked');
    assert.equal(address(other.want.pool), curvePda(OTHER_MINT));
  });

  it('a curve built with buildCurve under the pool program is malformed, not read', () => {
    const w = curveWorld();
    const c = w.accounts[0];
    assert.ok(c);
    assert.equal(read({ want: w.want, accounts: replaced(w.accounts, 0, acct(PROGRAM.pumpswap, buildCurve(206, { quoteMint: null }))) }), 'malformed');
  });
});
