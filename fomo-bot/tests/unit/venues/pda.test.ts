// venues/pda.ts (PHASE3_DESIGN s.16.2, step 3c-2; the contract as CHANGED 2026-12-08 to the runtime's rules):
// isOnCurve (curve25519-dalek's decompress: y = the 255 low bits mod p, the sign bit never matters), findPda (bumps 255
// down to 1, the first off-curve candidate; at most 15 seeds of at most 32 bytes) and the named PDAs. Vectors from
// outside the code (C67), all in VERIFIED_FACTS s.14 (and s.3): the protocol PDAs with their bumps (the curve
// FeeConfig's bump 253 and its two on-curve candidates), the six ProgramData PDAs, two public coins (Fartcoin: curve,
// pool authority and a canonical pool with no account; the pump docs' example coin: the same, its pool live), RFC 8032
// s.7.2 and s.7.3 public keys and Go's reference vectors (on the curve), and the runtime's 26 lax encodings. Plus a
// reference written in the test (pda-ref.ts), itself checked against those vectors. The bump loop with chosen
// off-curve bumps (never bump 0) is in pda-bumps.test.ts. Written before the code, without reading it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import { canonicalPoolPda, curvePda, feeConfigPda, findPda, isOnCurve, poolAuthorityPda, programDataPda } from '../../../src/venues/pda.ts';
import { decodeSwapPool } from '../../../src/venues/pumpswap.ts';
import { PROGRAM, WSOL, buildSwapPool, decoded, keyBytes, keyOf } from './layouts.ts';
import { P, encodeY, isSquareRatio, keyBytesOf, powMod, refCandidate, refFindPda, refOnCurve, utf8 } from './pda-ref.ts';

const A = (s: string): Address => address(s);
const RAYDIUM_CPMM = A('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'); // VERIFIED_FACTS s.3

/** VERIFIED_FACTS s.14 "C67: pump.fun and PumpSwap protocol PDAs" and "C67: the two FeeConfigs". */
const PROTOCOL: readonly (readonly [string, readonly Uint8Array[], Address, Address, number])[] = [
  ['pump Global ["global"] under pump.fun', [utf8('global')], PROGRAM.pump, A('4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf'), 255],
  ['the mint authority ["mint-authority"] under pump.fun', [utf8('mint-authority')], PROGRAM.pump, A('TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM'), 255],
  ['PumpSwap GlobalConfig ["global_config"] under PumpSwap', [utf8('global_config')], PROGRAM.pumpswap, A('ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw'), 255],
  ['the curve FeeConfig ["fee_config", pump.fun] under pump fees', [utf8('fee_config'), keyBytesOf(PROGRAM.pump)], PROGRAM.pumpFees, A('8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt'), 253],
  ['the PumpSwap FeeConfig ["fee_config", PumpSwap] under pump fees', [utf8('fee_config'), keyBytesOf(PROGRAM.pumpswap)], PROGRAM.pumpFees, A('5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx'), 255],
];
/** s.14: the curve FeeConfig's candidates at bumps 255 and 254, both on the curve (both with y < p). */
const FEE_CONFIG_CANDIDATE_255 = A('FckDvjQeeV8SwwhzeqfCt87Lh1WLNPwJek5JoxW89VQ');
const FEE_CONFIG_CANDIDATE_254 = A('2P9ZojvQ5MjjWu4u3ZTY9GB3GUhuiZPGEWnJa4qPtTnP');

/** s.14 "C67: the six ProgramData PDAs" ([program id] under the upgradeable loader). */
const PROGRAM_DATA: readonly (readonly [string, Address, Address, number])[] = [
  ['pump.fun (4 on-curve candidates skipped)', PROGRAM.pump, A('B5MvUwXdiW1NMM6QFFD3ssPKBujD4zMohncbM73Z2BQu'), 251],
  ['PumpSwap', PROGRAM.pumpswap, A('6naEzKeUuFh1Jeeu51NXQgr5qkXgXtc9WKNct4xynVJc'), 254],
  ['pump fees', PROGRAM.pumpFees, A('75Uu23mqWBb8LM8vDppqC1mQAnCcBuLXhVaDezVMQLRw'), 254],
  ['Raydium CPMM', RAYDIUM_CPMM, A('DMawCQzbgNTmbzaESc7o6pvL1KAeetY8zA7jNpzntHhU'), 253],
  ['Token-2022', PROGRAM.token2022, A('DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY'), 255],
  ['SPL Token', PROGRAM.splToken, A('3gvYRKWyXRR9xKWe1ZjPhLY5ZJRN7KDB4rFZFGoJfFk2'), 254],
];

interface Coin {
  readonly name: string;
  readonly mint: Address;
  readonly curve: Address;
  readonly curveBump: number;
  readonly authority: Address;
  readonly authorityBump: number;
  readonly pool: Address;
  readonly poolBump: number;
}
/** s.14 "C67: Fartcoin (curve vector; no pool)" and "C67: the pool vector (the pump docs' example coin)". */
const COINS: readonly Coin[] = [
  {
    name: 'Fartcoin (its canonical pool has no account: a "no pool" case)',
    mint: A('9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump'),
    curve: A('TBHe5tJnuT4CQbHorJ1uVdfUoaYGPKgfCpiv2jgesVN'),
    curveBump: 255,
    authority: A('FUh7qWqBJCK5wAq2DaiT47eHyomMVr4mT2sQc9GKrf44'),
    authorityBump: 254,
    pool: A('EVtHHoEb2V35V1fpzUZcaASgFn6N4yGWoaZ1twNDVmjW'),
    poolBump: 255,
  },
  {
    name: "the pump docs' example coin (its canonical pool live, 300 B)",
    mint: A('7LSsEoJGhLeZzGvDofTdNg7M3JttxQqGWNLo6vWMpump'),
    curve: A('3MUkKMbuornHohtAtzrToSzqkj1gEEhQqYVz8sZnmQg1'),
    curveBump: 254,
    authority: A('9XDYTfQKwW8sHPqnFdUreMmtmffmkHVPGTNV2e3LKxNW'),
    authorityBump: 255,
    pool: A('GseMAnNDvntR5uFePZ51yZBXzNSn7GdFPkfHwfr6d77J'),
    poolBump: 254,
  },
];
const curveSeeds = (mint: Address): Uint8Array[] => [utf8('bonding-curve'), keyBytesOf(mint)];
const authoritySeeds = (mint: Address): Uint8Array[] => [utf8('pool-authority'), keyBytesOf(mint)];
const poolSeeds = (mint: Address, quote: Address, authority: Address): Uint8Array[] => [utf8('pool'), Uint8Array.of(0, 0), keyBytesOf(authority), keyBytesOf(mint), keyBytesOf(quote)];

/**
 * On-curve public keys (s.14 "On-curve vectors"): RFC 8032 s.7.2 (Ed25519ctx) and s.7.3 (Ed25519ph) as Go's
 * ed25519_test.go quotes them, and lines 1 to 3 of Go's ed25519 reference vectors (crypto/ed25519/testdata/
 * sign.input.gz). RFC 8032 s.7.1 was not fetched (the hosts are blocked), so these are not called TEST 1 to 3.
 */
const ON_CURVE_KEYS: readonly (readonly [string, Address])[] = [
  ['RFC 8032 s.7.2 (Ed25519ctx) public key', A('G4ZurdAxdAEZRbMbj3HuwnFuysHEFCSdj9QhwuAn53Yu')],
  ['RFC 8032 s.7.3 (Ed25519ph) public key', A('Gtbi6WQDB6wUePiZm8aYs5XZ5pUqx9jMMLvRVHPESTjU')],
  ["Go's sign.input line 1 public key", A('FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z')],
  ["Go's sign.input line 2 public key", A('586Z7H2vpX9qNhN2T4e9Utugie3ogjbxzGaMtM3E6HR5')],
  ["Go's sign.input line 3 public key", A('Hyx62wPQGyvXCoihZq1BrbUjBRh2LuNxWiiqMkfAuSZr')],
];
/** s.14: the y values below 19 on the curve are exactly the k of the lax set p + k (decided by y mod p). */
const ON_SMALL_Y = new Set([0, 1, 3, 4, 5, 6, 9, 10, 14, 15, 16, 18]);

/** Every bump above `bump` gives an on-curve candidate (by pda.ts and the reference), and `bump` gives `address`. */
function assertFirstOffCurve(seeds: readonly Uint8Array[], program: Address, addr: Address, bump: number, what: string): void {
  for (let b = 255; b > bump; b -= 1) {
    const c = refCandidate(seeds, b, program);
    assert.equal(isOnCurve(c), true, `${what}: the bump ${b} candidate is on the curve (isOnCurve)`);
    assert.equal(refOnCurve(c), true, `${what}: the bump ${b} candidate is on the curve (reference)`);
  }
  const at = refCandidate(seeds, bump, program);
  assert.equal(base58Of(at), addr, `${what}: the bump ${bump} candidate is the address`);
  assert.equal(isOnCurve(at), false, `${what}: the address is off the curve`);
}

describe('the reference (pda-ref.ts) reproduces every s.14 vector (a check of the test helper itself)', () => {
  it('the protocol PDAs, the ProgramData PDAs and both coins, address and bump', () => {
    for (const [what, seeds, program, addr, bump] of PROTOCOL) {
      assert.deepEqual(refFindPda(seeds, program), { address: addr, bump }, what);
    }
    for (const [what, program, addr, bump] of PROGRAM_DATA) {
      assert.deepEqual(refFindPda([keyBytesOf(program)], PROGRAM.loader), { address: addr, bump }, what);
    }
    for (const c of COINS) {
      assert.deepEqual(refFindPda(curveSeeds(c.mint), PROGRAM.pump), { address: c.curve, bump: c.curveBump }, `${c.name} curve`);
      assert.deepEqual(refFindPda(authoritySeeds(c.mint), PROGRAM.pump), { address: c.authority, bump: c.authorityBump }, `${c.name} authority`);
      assert.deepEqual(refFindPda(poolSeeds(c.mint, WSOL, c.authority), PROGRAM.pumpswap), { address: c.pool, bump: c.poolBump }, `${c.name} pool`);
    }
    assert.equal(base58Of(refCandidate(PROTOCOL[3]?.[1] ?? [], 255, PROGRAM.pumpFees)), FEE_CONFIG_CANDIDATE_255);
    assert.equal(base58Of(refCandidate(PROTOCOL[3]?.[1] ?? [], 254, PROGRAM.pumpFees)), FEE_CONFIG_CANDIDATE_254);
  });

  it("the reference's on-curve rule on s.14's vectors: the published on-curve keys true, y = 2 and y = p + 2 false", () => {
    for (const [what, k] of ON_CURVE_KEYS) {
      assert.equal(refOnCurve(keyBytesOf(k)), true, what);
    }
    assert.equal(refOnCurve(encodeY(2n)), false);
    assert.equal(refOnCurve(encodeY(P + 2n)), false);
  });
});

describe('isOnCurve: published keys and PDAs', () => {
  for (const [what, k] of ON_CURVE_KEYS) {
    it(`${what} is on the curve`, () => {
      assert.equal(isOnCurve(keyBytesOf(k)), true);
    });
  }

  it("the base point B (y = 4/5 mod p, encoded 0x58 then 31 bytes of 0x66: Go's TestGenerator) is on the curve", () => {
    const b = Uint8Array.from({ length: 32 }, (_v, i) => (i === 0 ? 0x58 : 0x66));
    assert.deepEqual(encodeY((4n * powMod(5n, P - 2n)) % P), b, 'the encoding is 4/5 mod p');
    assert.equal(isOnCurve(b), true);
  });

  it("the curve FeeConfig's bump-255 and bump-254 candidates (s.14) are on the curve: that is why its bump is 253", () => {
    assert.equal(isOnCurve(keyBytesOf(FEE_CONFIG_CANDIDATE_255)), true);
    assert.equal(isOnCurve(keyBytesOf(FEE_CONFIG_CANDIDATE_254)), true);
  });

  it('every s.14 PDA is off the curve (the protocol PDAs, the six ProgramData, both coins)', () => {
    const pdas = [
      ...PROTOCOL.map((v) => v[3]),
      ...PROGRAM_DATA.map((v) => v[2]),
      ...COINS.flatMap((c) => [c.curve, c.authority, c.pool]),
    ];
    for (const a of pdas) {
      assert.equal(isOnCurve(keyBytesOf(a)), false, a);
    }
  });
});

describe("isOnCurve: the runtime's rule (y = the 255 low bits mod p; the sign bit never matters)", () => {
  it('y = 2 (canonical) and y = p + 2 (efff..ff7f, Go TestInvalidEncodings) are off the curve under both rules', () => {
    assert.equal(isOnCurve(encodeY(2n)), false);
    const pPlus2 = encodeY(P + 2n);
    assert.equal(pPlus2[0], 0xef);
    assert.equal(pPlus2[31], 0x7f);
    assert.equal(isOnCurve(pPlus2), false);
  });

  it('an encoding of p reads as y = 0 and is ON the curve; p + 1 reads as y = 1 (x = 0) and is ON the curve', () => {
    assert.equal(isOnCurve(encodeY(P)), true);
    assert.equal(isOnCurve(encodeY(P + 1n)), true);
    assert.equal(isOnCurve(encodeY(0n)), true, 'y = 0: x^2 = -1, a square mod p');
    assert.equal(isOnCurve(encodeY(1n)), true);
  });

  it('the 38 non-canonical encodings (y = p + k, k 0..18, either sign bit): exactly 24 on the curve, k in {0,1,3,4,5,6,9,10,14,15,16,18}', () => {
    let on = 0;
    for (let k = 0n; k <= 18n; k += 1n) {
      for (const sign of [false, true]) {
        const got = isOnCurve(encodeY(P + k, sign));
        assert.equal(got, ON_SMALL_Y.has(Number(k)), `y = p + ${k}${sign ? ', sign bit set' : ''}`);
        assert.equal(got, isOnCurve(encodeY(k)), `decided by y - p = ${k}`);
        on += got ? 1 : 0;
      }
    }
    assert.equal(on, 24);
  });

  it('the largest encoding 2^255 - 1 (p + 18) is on the curve; with the sign bit (all 0xff) too', () => {
    const top = new Uint8Array(32).fill(0xff);
    top[31] = 0x7f;
    assert.equal(isOnCurve(top), true);
    assert.equal(isOnCurve(new Uint8Array(32).fill(0xff)), true);
  });

  it('y below 19: on the curve exactly for the same set (s.14); the reference agrees', () => {
    for (let y = 0; y < 19; y += 1) {
      assert.equal(isOnCurve(encodeY(BigInt(y))), ON_SMALL_Y.has(y), `y = ${y}`);
      assert.equal(refOnCurve(encodeY(BigInt(y))), ON_SMALL_Y.has(y), `reference, y = ${y}`);
    }
  });

  it('x = 0 points with the sign bit set are on the curve: y = 1 and y = p - 1', () => {
    assert.equal(isOnCurve(encodeY(1n, true)), true);
    assert.equal(isOnCurve(encodeY(P - 1n, true)), true);
    assert.equal(isOnCurve(encodeY(P - 1n)), true);
  });

  it('a non-square y found by arithmetic in this test (Euler: the first y >= 2 whose ratio is not a square) is off the curve', () => {
    let y = 2n;
    while (isSquareRatio(y)) {
      y += 1n;
    }
    assert.equal(y, 2n, 's.14: y = 2 is the first');
    assert.equal(isOnCurve(encodeY(y)), false);
    assert.equal(isOnCurve(encodeY(y, true)), false);
    let big = (1n << 200n) + 12_345n;
    while (isSquareRatio(big)) {
      big += 1n;
    }
    assert.equal(isOnCurve(encodeY(big)), false, `a large non-square y (2^200 + ${big - (1n << 200n)})`);
    for (let i = 1n; i <= 8n; i += 1n) {
      assert.equal(isOnCurve(encodeY(big + i)), refOnCurve(encodeY(big + i)), `its neighbour + ${i}`);
    }
  });

  it('the sign bit never matters: y 0..63, p - 64..p - 1 and p..2^255 - 1, with and without it, equal the reference', () => {
    const ys: bigint[] = [];
    for (let i = 0n; i < 64n; i += 1n) {
      ys.push(i, P - 1n - i);
    }
    for (let y = P; y < 1n << 255n; y += 1n) {
      ys.push(y);
    }
    for (const y of ys) {
      const plain = isOnCurve(encodeY(y));
      assert.equal(isOnCurve(encodeY(y, true)), plain, `y = ${y}`);
      assert.equal(plain, refOnCurve(encodeY(y)), `reference, y = ${y}`);
    }
  });

  it('TypeError unless exactly 32 bytes: 0, 31, 33 and 64 bytes, an array, an ArrayBuffer, a string, undefined', () => {
    for (const len of [0, 31, 33, 64]) {
      assert.throws(() => isOnCurve(new Uint8Array(len)), TypeError, `${len} bytes`);
    }
    for (const bad of [Array.from({ length: 32 }, () => 0), new ArrayBuffer(32), 'x'.repeat(32), undefined]) {
      assert.throws(() => isOnCurve(bad as unknown as Uint8Array), TypeError);
    }
  });

  it("the key's real bytes decide, not its `length` (R2 security 2): 64 bytes whose `length` says 32 are a TypeError", () => {
    class Says32 extends Uint8Array {
      override get length(): number {
        return 32;
      }
    }
    assert.throws(() => isOnCurve(new Says32(64)), TypeError);
    class Says31 extends Uint8Array {
      override get length(): number {
        return 31;
      }
    }
    const k = encodeY(P - 1n, true);
    const honest = new Says31(32);
    honest.set(k);
    assert.equal(isOnCurve(honest), isOnCurve(k)); // 32 real bytes: the copy's length decides
  });

  it('a Buffer of 32 bytes works; the input (its sign bit) is not changed', () => {
    const k = encodeY(P - 1n, true);
    const before = k.slice();
    assert.equal(isOnCurve(Buffer.from(k)), true);
    isOnCurve(k);
    assert.deepEqual(k, before);
  });
});

describe('findPda: s.14 vectors (address and bump), each with every higher bump on the curve', () => {
  for (const [what, seeds, program, addr, bump] of PROTOCOL) {
    it(`${what} = ${addr.slice(0, 6)}..., bump ${bump}`, () => {
      assert.deepEqual(findPda(seeds, program), { address: addr, bump });
      assertFirstOffCurve(seeds, program, addr, bump, what);
    });
  }

  it("the curve FeeConfig: the loop skips 255 (FckDv...) and 254 (2P9Zo...), both on the curve, to 253", () => {
    const seeds = [utf8('fee_config'), keyBytesOf(PROGRAM.pump)];
    assert.equal(base58Of(refCandidate(seeds, 255, PROGRAM.pumpFees)), FEE_CONFIG_CANDIDATE_255);
    assert.equal(base58Of(refCandidate(seeds, 254, PROGRAM.pumpFees)), FEE_CONFIG_CANDIDATE_254);
    assert.equal(findPda(seeds, PROGRAM.pumpFees).bump, 253);
  });

  for (const [what, program, addr, bump] of PROGRAM_DATA) {
    it(`the ${what} ProgramData = ${addr.slice(0, 6)}..., bump ${bump}`, () => {
      assert.deepEqual(findPda([keyBytesOf(program)], PROGRAM.loader), { address: addr, bump });
      assertFirstOffCurve([keyBytesOf(program)], PROGRAM.loader, addr, bump, what);
    });
  }

  for (const c of COINS) {
    it(`${c.name}: curve, pool authority and canonical pool by findPda over the documented seeds`, () => {
      assert.deepEqual(findPda(curveSeeds(c.mint), PROGRAM.pump), { address: c.curve, bump: c.curveBump });
      assert.deepEqual(findPda(authoritySeeds(c.mint), PROGRAM.pump), { address: c.authority, bump: c.authorityBump });
      assert.deepEqual(findPda(poolSeeds(c.mint, WSOL, c.authority), PROGRAM.pumpswap), { address: c.pool, bump: c.poolBump });
      assertFirstOffCurve(curveSeeds(c.mint), PROGRAM.pump, c.curve, c.curveBump, `${c.name} curve`);
      assertFirstOffCurve(poolSeeds(c.mint, WSOL, c.authority), PROGRAM.pumpswap, c.pool, c.poolBump, `${c.name} pool`);
    });
  }
});

describe('findPda: seeds and inputs', () => {
  const program = PROGRAM.pump;
  const seed = (i: number, len = 32): Uint8Array => Uint8Array.from({ length: len }, (_v, j) => (i * 13 + j) & 255);

  it('15 seeds of 32 bytes are accepted and equal the reference; 16 seeds are a TypeError (16 with the bump: MAX_SEEDS)', () => {
    const fifteen = Array.from({ length: 15 }, (_v, i) => seed(i));
    assert.deepEqual(findPda(fifteen, program), refFindPda(fifteen, program));
    const sixteen = Array.from({ length: 16 }, (_v, i) => seed(i, 1));
    assert.throws(() => findPda(sixteen, program), TypeError);
    assert.throws(() => findPda(Array.from({ length: 40 }, () => new Uint8Array(0)), program), TypeError);
  });

  it('a 32-byte seed is accepted; a 33-byte seed is a TypeError (first, middle or last)', () => {
    assert.deepEqual(findPda([seed(1, 32)], program), refFindPda([seed(1, 32)], program));
    for (const at of [0, 1, 2]) {
      const seeds = [seed(1, 8), seed(2, 8), seed(3, 8)];
      seeds[at] = seed(9, 33);
      assert.throws(() => findPda(seeds, program), TypeError, `33 bytes at ${at}`);
    }
  });

  it('no seeds and an empty seed are accepted (and equal the reference)', () => {
    assert.deepEqual(findPda([], program), refFindPda([], program));
    assert.deepEqual(findPda([new Uint8Array(0)], program), refFindPda([new Uint8Array(0)], program));
  });

  it('a seed that is not a Uint8Array is a TypeError (a string, a number array, an ArrayBuffer, undefined)', () => {
    for (const bad of ['global', [1, 2, 3], new ArrayBuffer(4), undefined]) {
      assert.throws(() => findPda([utf8('pool'), bad as unknown as Uint8Array], program), TypeError, String(bad));
    }
  });

  it('seeds that are not an array, and a program that is not an address, are TypeErrors', () => {
    assert.throws(() => findPda(utf8('global') as unknown as Uint8Array[], program), TypeError);
    for (const bad of ['global', base58Of(new Uint8Array(31).fill(7)), base58Of(new Uint8Array(33).fill(7)), undefined, 42, keyBytes(1)]) {
      assert.throws(() => findPda([utf8('global')], bad as unknown as Address), TypeError, String(bad));
    }
  });

  it('seeds are joined with no length prefix: ["ab", "c"] and ["a", "bc"] give the same PDA; the order matters', () => {
    assert.deepEqual(findPda([utf8('ab'), utf8('c')], program), findPda([utf8('a'), utf8('bc')], program));
    assert.deepEqual(findPda([utf8('ab'), utf8('c')], program), refFindPda([utf8('abc')], program));
    assert.notDeepEqual(findPda([utf8('c'), utf8('ab')], program), findPda([utf8('ab'), utf8('c')], program));
  });

  it('the program matters: the same seeds under pump.fun and PumpSwap differ (each equals the reference)', () => {
    const s = [utf8('global')];
    assert.deepEqual(findPda(s, PROGRAM.pumpswap), refFindPda(s, PROGRAM.pumpswap));
    assert.notEqual(findPda(s, PROGRAM.pumpswap).address, findPda(s, PROGRAM.pump).address);
  });

  it('the seeds are not changed; the result is { address, bump } with an integer bump from 1 to 255', () => {
    const seeds = [seed(4, 20), seed(5, 3)];
    const before = seeds.map((s) => s.slice());
    const r = findPda(seeds, program);
    assert.deepEqual(seeds, before);
    assert.deepEqual(Object.keys(r).sort(), ['address', 'bump']);
    assert.ok(Number.isInteger(r.bump) && r.bump >= 1 && r.bump <= 255);
    assert.equal(typeof r.address, 'string');
  });

  it("a seed's real bytes decide, not its `length` (R2 security 2): 64 bytes whose `length` says 32 are a TypeError", () => {
    class Says32 extends Uint8Array {
      override get length(): number {
        return 32;
      }
    }
    const lying = new Says32(64).fill(7);
    assert.equal(lying.length, 32);
    assert.throws(() => findPda([lying], program), TypeError);
    assert.throws(() => findPda([utf8('pool'), lying], program), TypeError);
    class Says64 extends Uint8Array {
      override get length(): number {
        return 64;
      }
    }
    const honest = new Says64(32).fill(7); // 32 real bytes whose `length` lies upward: the copy's 32 bytes are used
    assert.deepEqual(findPda([honest], program), refFindPda([new Uint8Array(32).fill(7)], program));
  });

  it('a Buffer seed and a view into a larger buffer are read as their own bytes', () => {
    const big = new Uint8Array(40).fill(0xaa);
    big.set(utf8('global'), 10);
    assert.deepEqual(findPda([big.subarray(10, 16)], program), findPda([utf8('global')], program));
    assert.deepEqual(findPda([Buffer.from('global')], program), findPda([utf8('global')], program));
  });
});

describe('the named PDAs (each returns the address only)', () => {
  it('feeConfigPda(pump.fun) and feeConfigPda(PumpSwap) are the two FeeConfigs (s.3, s.14)', () => {
    assert.equal(feeConfigPda(PROGRAM.pump), '8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt');
    assert.equal(feeConfigPda(PROGRAM.pumpswap), '5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx');
  });

  for (const [what, program, addr] of PROGRAM_DATA) {
    it(`programDataPda(${what.split(' (')[0] ?? what}) is its ProgramData (s.14)`, () => {
      assert.equal(programDataPda(program), addr);
    });
  }

  for (const c of COINS) {
    it(`${c.name}: curvePda, poolAuthorityPda and canonicalPoolPda(mint, WSOL) (s.14)`, () => {
      assert.equal(curvePda(c.mint), c.curve);
      assert.equal(poolAuthorityPda(c.mint), c.authority);
      assert.equal(canonicalPoolPda(c.mint, WSOL), c.pool);
    });
  }

  it("a pool shaped like the docs' example pool (s.14's public fields; vaults and coin creator synthetic) checks as canonical", () => {
    const docs = COINS[1];
    assert.ok(docs !== undefined);
    const bytes = buildSwapPool(300, { poolBump: 254, index: 0, creator: keyBytesOf(docs.authority), baseMint: keyBytesOf(docs.mint), quoteMint: keyBytesOf(WSOL) });
    const p = decoded(decodeSwapPool(PROGRAM.pumpswap, bytes));
    assert.equal(p.bytes, 300);
    assert.equal(p.creator, poolAuthorityPda(p.baseMint), 'creator = the pool-authority PDA: canonical');
    assert.equal(canonicalPoolPda(p.baseMint, p.quoteMint), docs.pool);
  });

  it('every named PDA returns a string equal to findPda over its seeds (synthetic mints and quotes)', () => {
    for (const tag of [1, 2, 99]) {
      const mint = keyOf(tag);
      const quote = keyOf(tag + 100);
      const auth = poolAuthorityPda(mint);
      assert.equal(typeof auth, 'string');
      assert.equal(curvePda(mint), refFindPda(curveSeeds(mint), PROGRAM.pump).address);
      assert.equal(auth, refFindPda(authoritySeeds(mint), PROGRAM.pump).address);
      assert.equal(canonicalPoolPda(mint, quote), refFindPda(poolSeeds(mint, quote, auth), PROGRAM.pumpswap).address);
      assert.equal(feeConfigPda(mint), refFindPda([utf8('fee_config'), keyBytesOf(mint)], PROGRAM.pumpFees).address);
      assert.equal(programDataPda(mint), refFindPda([keyBytesOf(mint)], PROGRAM.loader).address);
    }
  });

  it('canonicalPoolPda: the mint and the quote are not interchangeable; the index is 2 bytes (u16 LE 0), not 1', () => {
    const mint = keyOf(5);
    assert.notEqual(canonicalPoolPda(mint, WSOL), canonicalPoolPda(WSOL, mint));
    const oneByteIndex = refFindPda([utf8('pool'), Uint8Array.of(0), keyBytesOf(poolAuthorityPda(mint)), keyBytesOf(mint), keyBytesOf(WSOL)], PROGRAM.pumpswap);
    assert.notEqual(canonicalPoolPda(mint, WSOL), oneByteIndex.address);
  });

  it('a non-address argument is a TypeError (each helper; both canonicalPoolPda arguments)', () => {
    const bads: unknown[] = ['not-an-address', base58Of(new Uint8Array(31).fill(3)), undefined, null, 42, keyBytes(1)];
    for (const bad of bads) {
      const b = bad as Address;
      assert.throws(() => curvePda(b), TypeError, `curvePda(${String(bad)})`);
      assert.throws(() => poolAuthorityPda(b), TypeError, `poolAuthorityPda(${String(bad)})`);
      assert.throws(() => canonicalPoolPda(b, WSOL), TypeError, `canonicalPoolPda(${String(bad)}, WSOL)`);
      assert.throws(() => canonicalPoolPda(WSOL, b), TypeError, `canonicalPoolPda(WSOL, ${String(bad)})`);
      assert.throws(() => feeConfigPda(b), TypeError, `feeConfigPda(${String(bad)})`);
      assert.throws(() => programDataPda(b), TypeError, `programDataPda(${String(bad)})`);
    }
  });
});
