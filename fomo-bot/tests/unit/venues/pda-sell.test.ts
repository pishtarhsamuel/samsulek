// Step 3f-1 (PHASE3_DESIGN s.19.1, s.19.3 and s.19.17; VERIFIED_FACTS s.14 and s.18): the PDA helpers the sell probe
// derives its accounts with. Protocol PDAs against their recorded values (Global, GlobalConfig, both event authorities,
// both FeeConfigs); the per-user and per-mint helpers against the independent reference (pda-ref.ts, itself checked
// against s.14's vectors in pda.test.ts and against s.18's here) over synthetic keys, each seed text and program pinned
// by comparing with the reference under the wrong seed or the wrong program. VERIFIED_FACTS records no ATA address
// made only of protocol accounts, so ataPda is checked against the reference (seed order [wallet, token program, mint]
// under the ATA program). Written before the code (D14). Every user, creator, wallet and mint here is synthetic, made at
// run time from bytes (D13); the literals are public programs and protocol PDAs on the fixture scan's allowlist.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import {
  ataPda,
  canonicalPoolPda,
  coinCreatorVaultAuthorityPda,
  creatorVaultPda,
  curvePda,
  eventAuthorityPda,
  feeConfigPda,
  poolV2Pda,
  pumpGlobalPda,
  sharingConfigPda,
  swapGlobalConfigPda,
  userVolumeAccumulatorPda,
} from '../../../src/venues/pda.ts';
import { PROGRAM, WSOL, keyBytes, keyOf } from './layouts.ts';
import { keyBytesOf, refFindPda, utf8 } from './pda-ref.ts';

const A = (s: string): Address => address(s);
/** The Associated Token Account program (VERIFIED_FACTS s.18 "ATA `CreateIdempotent`"). */
const ATA_PROGRAM = A('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

/** Recorded protocol PDAs: VERIFIED_FACTS s.14 (C67) and s.18 (U23's account lists). */
const GLOBAL = A('4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf');
const GLOBAL_CONFIG = A('ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw');
const EVENT_AUTHORITY_PUMP = A('Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1');
const EVENT_AUTHORITY_SWAP = A('GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR');
const FEE_CONFIG_CURVE = A('8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt');
const FEE_CONFIG_SWAP = A('5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx');

/** The reference's address for these seeds under this program. */
const ref = (seeds: readonly Uint8Array[], program: Address): Address => refFindPda(seeds, program).address;
const seedText = (s: string): Uint8Array => utf8(s);
const key = (a: Address): Uint8Array => keyBytesOf(a);

const USERS: readonly Address[] = [keyOf(201), keyOf(202), keyOf(203)];
const MINTS: readonly Address[] = [keyOf(211), keyOf(212), keyOf(213)];

describe('the reference reproduces the s.18 protocol vectors (a check of the test helper and of the recorded seeds)', () => {
  it('["__event_authority"] under pump.fun is Ce6TQq... and under PumpSwap GS4CU5... (s.18)', () => {
    assert.equal(ref([seedText('__event_authority')], PROGRAM.pump), EVENT_AUTHORITY_PUMP);
    assert.equal(ref([seedText('__event_authority')], PROGRAM.pumpswap), EVENT_AUTHORITY_SWAP);
  });

  it('["global"] under pump.fun and ["global_config"] under PumpSwap (s.14, s.18)', () => {
    assert.equal(ref([seedText('global')], PROGRAM.pump), GLOBAL);
    assert.equal(ref([seedText('global_config')], PROGRAM.pumpswap), GLOBAL_CONFIG);
  });
});

describe('protocol PDAs: the recorded vectors (VERIFIED_FACTS s.14 and s.18)', () => {
  /** Each helper's value, its recorded address, and wrong derivations a planted bug would give (each must differ). */
  const CASES: readonly (readonly [string, () => Address, Address, readonly (readonly [string, Address])[]])[] = [
    ['pumpGlobalPda() = ["global"] under pump.fun', () => pumpGlobalPda(), GLOBAL, [
      ['P: seed text "global_config"', ref([seedText('global_config')], PROGRAM.pump)],
      ['P: seed text "Global"', ref([seedText('Global')], PROGRAM.pump)],
      ['P: program swapped (PumpSwap)', ref([seedText('global')], PROGRAM.pumpswap)],
    ]],
    ['swapGlobalConfigPda() = ["global_config"] under PumpSwap', () => swapGlobalConfigPda(), GLOBAL_CONFIG, [
      ['P: seed text "global"', ref([seedText('global')], PROGRAM.pumpswap)],
      ['P: seed text "global-config"', ref([seedText('global-config')], PROGRAM.pumpswap)],
      ['P: program swapped (pump.fun)', ref([seedText('global_config')], PROGRAM.pump)],
    ]],
    ["eventAuthorityPda('pump') = [\"__event_authority\"] under pump.fun", () => eventAuthorityPda('pump'), EVENT_AUTHORITY_PUMP, [
      ['P: seed text "event_authority"', ref([seedText('event_authority')], PROGRAM.pump)],
      ['P: seed text "__event-authority"', ref([seedText('__event-authority')], PROGRAM.pump)],
      ['P: program swapped (PumpSwap)', EVENT_AUTHORITY_SWAP],
    ]],
    ["eventAuthorityPda('pumpswap') = [\"__event_authority\"] under PumpSwap", () => eventAuthorityPda('pumpswap'), EVENT_AUTHORITY_SWAP, [
      ['P: seed text "event_authority"', ref([seedText('event_authority')], PROGRAM.pumpswap)],
      ['P: program swapped (pump.fun)', EVENT_AUTHORITY_PUMP],
      ['P: program swapped (pump fees)', ref([seedText('__event_authority')], PROGRAM.pumpFees)],
    ]],
    ['feeConfigPda(pump.fun) = ["fee_config", pump.fun] under pump fees', () => feeConfigPda(PROGRAM.pump), FEE_CONFIG_CURVE, [
      ['P: the other venue', FEE_CONFIG_SWAP],
      ['P: seed text "fee-config"', ref([seedText('fee-config'), key(PROGRAM.pump)], PROGRAM.pumpFees)],
    ]],
    ['feeConfigPda(PumpSwap) = ["fee_config", PumpSwap] under pump fees', () => feeConfigPda(PROGRAM.pumpswap), FEE_CONFIG_SWAP, [
      ['P: the other venue', FEE_CONFIG_CURVE],
      ['P: derived under PumpSwap instead of pump fees', ref([seedText('fee_config'), key(PROGRAM.pumpswap)], PROGRAM.pumpswap)],
    ]],
  ];

  for (const [what, get, recorded, wrongs] of CASES) {
    it(`${what} = ${recorded.slice(0, 6)}...; every planted variant differs from it`, () => {
      assert.equal(get(), recorded);
      assert.equal(typeof get(), 'string');
      for (const [bug, wrong] of wrongs) {
        assert.notEqual(wrong, recorded, `${bug}: the vector tells it apart`);
        assert.notEqual(get(), wrong, bug);
      }
    });
  }

  it('the two event authorities differ; each helper gives the same answer on every call', () => {
    assert.notEqual(eventAuthorityPda('pump'), eventAuthorityPda('pumpswap'));
    for (let i = 0; i < 3; i += 1) {
      assert.equal(pumpGlobalPda(), GLOBAL);
      assert.equal(swapGlobalConfigPda(), GLOBAL_CONFIG);
      assert.equal(eventAuthorityPda('pump'), EVENT_AUTHORITY_PUMP);
      assert.equal(eventAuthorityPda('pumpswap'), EVENT_AUTHORITY_SWAP);
    }
  });
});

describe('userVolumeAccumulatorPda(p, user): ["user_volume_accumulator", user] under the venue\'s own program (s.18)', () => {
  for (const user of USERS) {
    it(`a synthetic user (${user.slice(0, 6)}...): pump.fun's and PumpSwap's accumulators each equal the reference`, () => {
      assert.equal(userVolumeAccumulatorPda('pump', user), ref([seedText('user_volume_accumulator'), key(user)], PROGRAM.pump));
      assert.equal(userVolumeAccumulatorPda('pumpswap', user), ref([seedText('user_volume_accumulator'), key(user)], PROGRAM.pumpswap));
    });
  }

  it('P: one program for both: the pump.fun and the PumpSwap accumulator of one user differ', () => {
    for (const user of USERS) {
      assert.notEqual(userVolumeAccumulatorPda('pump', user), userVolumeAccumulatorPda('pumpswap', user));
    }
  });

  it('P: seed text: not "user-volume-accumulator", not "global_volume_accumulator", not the seed without the user', () => {
    const user = USERS[0] as Address;
    for (const p of ['pump', 'pumpswap'] as const) {
      const program = p === 'pump' ? PROGRAM.pump : PROGRAM.pumpswap;
      const got = userVolumeAccumulatorPda(p, user);
      assert.notEqual(got, ref([seedText('user-volume-accumulator'), key(user)], program), `${p}: hyphens`);
      assert.notEqual(got, ref([seedText('global_volume_accumulator'), key(user)], program), `${p}: the global accumulator's seed`);
      assert.notEqual(got, ref([seedText('user_volume_accumulator')], program), `${p}: the user left out`);
      assert.notEqual(got, ref([key(user), seedText('user_volume_accumulator')], program), `${p}: the seeds in the other order`);
    }
  });

  it('the user matters: two users have two accumulators on each venue', () => {
    for (const p of ['pump', 'pumpswap'] as const) {
      assert.notEqual(userVolumeAccumulatorPda(p, USERS[0] as Address), userVolumeAccumulatorPda(p, USERS[1] as Address));
    }
  });
});

describe('creatorVaultPda ("creator-vault", hyphen, pump.fun) and coinCreatorVaultAuthorityPda ("creator_vault", underscore, PumpSwap)', () => {
  for (const creator of USERS) {
    it(`a synthetic creator (${creator.slice(0, 6)}...): each equals the reference over its own seed and program`, () => {
      assert.equal(creatorVaultPda(creator), ref([seedText('creator-vault'), key(creator)], PROGRAM.pump));
      assert.equal(coinCreatorVaultAuthorityPda(creator), ref([seedText('creator_vault'), key(creator)], PROGRAM.pumpswap));
    });
  }

  it('P: hyphen and underscore swapped: creatorVaultPda is not "creator_vault" under pump.fun; coinCreatorVaultAuthorityPda is not "creator-vault" under PumpSwap', () => {
    for (const c of USERS) {
      assert.notEqual(creatorVaultPda(c), ref([seedText('creator_vault'), key(c)], PROGRAM.pump));
      assert.notEqual(coinCreatorVaultAuthorityPda(c), ref([seedText('creator-vault'), key(c)], PROGRAM.pumpswap));
    }
  });

  it('P: program swapped: creatorVaultPda is not derived under PumpSwap; coinCreatorVaultAuthorityPda is not derived under pump.fun', () => {
    for (const c of USERS) {
      assert.notEqual(creatorVaultPda(c), ref([seedText('creator-vault'), key(c)], PROGRAM.pumpswap));
      assert.notEqual(creatorVaultPda(c), ref([seedText('creator_vault'), key(c)], PROGRAM.pumpswap));
      assert.notEqual(coinCreatorVaultAuthorityPda(c), ref([seedText('creator_vault'), key(c)], PROGRAM.pump));
      assert.notEqual(coinCreatorVaultAuthorityPda(c), ref([seedText('creator-vault'), key(c)], PROGRAM.pump));
    }
  });

  it('the two vaults of one creator differ, and two creators have two vaults', () => {
    const [a, b] = USERS as [Address, Address, Address];
    assert.notEqual(creatorVaultPda(a), coinCreatorVaultAuthorityPda(a));
    assert.notEqual(creatorVaultPda(a), creatorVaultPda(b));
    assert.notEqual(coinCreatorVaultAuthorityPda(a), coinCreatorVaultAuthorityPda(b));
  });
});

describe('sharingConfigPda(mint): ["sharing-config", mint] under pump fees (s.18)', () => {
  for (const mint of MINTS) {
    it(`a synthetic mint (${mint.slice(0, 6)}...) equals the reference`, () => {
      assert.equal(sharingConfigPda(mint), ref([seedText('sharing-config'), key(mint)], PROGRAM.pumpFees));
    });
  }

  it('P: seed text and program: not "sharing_config", not under pump.fun or PumpSwap', () => {
    for (const m of MINTS) {
      const got = sharingConfigPda(m);
      assert.notEqual(got, ref([seedText('sharing_config'), key(m)], PROGRAM.pumpFees), 'underscore');
      assert.notEqual(got, ref([seedText('sharing-config'), key(m)], PROGRAM.pump), 'under pump.fun');
      assert.notEqual(got, ref([seedText('sharing-config'), key(m)], PROGRAM.pumpswap), 'under PumpSwap');
    }
  });
});

describe('poolV2Pda(mint): ["pool-v2", mint] under PumpSwap (s.18)', () => {
  for (const mint of MINTS) {
    it(`a synthetic mint (${mint.slice(0, 6)}...) equals the reference`, () => {
      assert.equal(poolV2Pda(mint), ref([seedText('pool-v2'), key(mint)], PROGRAM.pumpswap));
    });
  }

  it('P: seed text and program: not "pool_v2", not "pool", not under pump.fun; not the canonical pool', () => {
    for (const m of MINTS) {
      const got = poolV2Pda(m);
      assert.notEqual(got, ref([seedText('pool_v2'), key(m)], PROGRAM.pumpswap), 'underscore');
      assert.notEqual(got, ref([seedText('pool'), key(m)], PROGRAM.pumpswap), '"pool"');
      assert.notEqual(got, ref([seedText('pool-v2'), key(m)], PROGRAM.pump), 'under pump.fun');
      assert.notEqual(got, canonicalPoolPda(m, WSOL), 'the canonical pool');
    }
  });
});

describe('ataPda(wallet, tokenProgram, mint): [wallet, token program, mint] under the ATA program (s.18)', () => {
  const programs: readonly (readonly [string, Address])[] = [
    ['SPL Token', PROGRAM.splToken],
    ['Token-2022', PROGRAM.token2022],
  ];

  for (const [name, program] of programs) {
    it(`${name}: synthetic wallets and mints equal the reference (no recorded ATA vector of protocol accounts exists)`, () => {
      for (const wallet of USERS) {
        for (const mint of MINTS) {
          assert.equal(ataPda(wallet, program, mint), ref([key(wallet), key(program), key(mint)], ATA_PROGRAM));
        }
      }
    });
  }

  it('P: mint before program: the seeds are [wallet, program, mint], not [wallet, mint, program]', () => {
    for (const [name, program] of programs) {
      for (const wallet of USERS) {
        const mint = MINTS[0] as Address;
        assert.notEqual(ataPda(wallet, program, mint), ref([key(wallet), key(mint), key(program)], ATA_PROGRAM), name);
      }
    }
  });

  it('under the ATA program, not the token program; the token program matters; wallet and mint are not interchangeable', () => {
    const [w, m] = [USERS[0] as Address, MINTS[0] as Address];
    assert.notEqual(ataPda(w, PROGRAM.splToken, m), ref([key(w), key(PROGRAM.splToken), key(m)], PROGRAM.splToken));
    assert.notEqual(ataPda(w, PROGRAM.splToken, m), ataPda(w, PROGRAM.token2022, m));
    assert.notEqual(ataPda(w, PROGRAM.splToken, m), ataPda(m, PROGRAM.splToken, w));
  });

  it("the probe's WSOL ATAs (s.19.3): ataPda(owner, SPL Token, WSOL) equals the reference", () => {
    for (const owner of USERS) {
      assert.equal(ataPda(owner, PROGRAM.splToken, WSOL), ref([key(owner), key(PROGRAM.splToken), key(WSOL)], ATA_PROGRAM));
    }
  });

  it("a PDA as the wallet (s.19.3: the curve's, the creator vault's, the accumulator's ATAs): derived the same, never refused", () => {
    const mint = MINTS[1] as Address;
    const user = USERS[1] as Address;
    const owners: readonly Address[] = [curvePda(mint), creatorVaultPda(user), userVolumeAccumulatorPda('pump', user), coinCreatorVaultAuthorityPda(user)];
    for (const owner of owners) {
      assert.equal(ataPda(owner, PROGRAM.token2022, mint), ref([key(owner), key(PROGRAM.token2022), key(mint)], ATA_PROGRAM));
      assert.equal(ataPda(owner, PROGRAM.splToken, WSOL), ref([key(owner), key(PROGRAM.splToken), key(WSOL)], ATA_PROGRAM));
    }
  });
});

describe('bad input: each new helper refuses a non-address as curvePda does (a TypeError), and an unknown venue', () => {
  const bads: readonly unknown[] = [
    'not-an-address',
    base58Of(new Uint8Array(31).fill(3)),
    base58Of(new Uint8Array(33).fill(3)),
    '',
    undefined,
    null,
    42,
    keyBytes(1),
    {},
  ];
  const ok = USERS[2] as Address;

  it('curvePda itself: a TypeError for each bad key (the rule the new helpers follow)', () => {
    for (const bad of bads) {
      assert.throws(() => curvePda(bad as Address), TypeError, String(bad));
    }
  });

  it('every address argument of every new helper: a TypeError for each bad key', () => {
    for (const bad of bads) {
      const b = bad as Address;
      const calls: readonly (readonly [string, () => unknown])[] = [
        ['ataPda(bad, program, mint)', () => ataPda(b, PROGRAM.splToken, ok)],
        ['ataPda(wallet, bad, mint)', () => ataPda(ok, b, ok)],
        ['ataPda(wallet, program, bad)', () => ataPda(ok, PROGRAM.splToken, b)],
        ["userVolumeAccumulatorPda('pump', bad)", () => userVolumeAccumulatorPda('pump', b)],
        ["userVolumeAccumulatorPda('pumpswap', bad)", () => userVolumeAccumulatorPda('pumpswap', b)],
        ['creatorVaultPda(bad)', () => creatorVaultPda(b)],
        ['coinCreatorVaultAuthorityPda(bad)', () => coinCreatorVaultAuthorityPda(b)],
        ['sharingConfigPda(bad)', () => sharingConfigPda(b)],
        ['poolV2Pda(bad)', () => poolV2Pda(b)],
      ];
      for (const [what, call] of calls) {
        assert.throws(call, TypeError, `${what} with ${String(bad)}`);
      }
    }
  });

  it("a venue other than 'pump' or 'pumpswap' is a TypeError, never another venue's PDA (eventAuthorityPda, userVolumeAccumulatorPda)", () => {
    for (const venue of ['raydium', '', 'Pump', 'PUMPSWAP', 'pump-curve', 'pump ', undefined, null, 0, {}]) {
      const v = venue as 'pump';
      assert.throws(() => eventAuthorityPda(v), TypeError, `eventAuthorityPda(${String(venue)})`);
      assert.throws(() => userVolumeAccumulatorPda(v, ok), TypeError, `userVolumeAccumulatorPda(${String(venue)}, user)`);
    }
  });

  it('a good call returns a 32-byte base58 string and leaves nothing changed (same answer twice)', () => {
    const answers = [
      ataPda(ok, PROGRAM.splToken, MINTS[0] as Address),
      userVolumeAccumulatorPda('pump', ok),
      userVolumeAccumulatorPda('pumpswap', ok),
      creatorVaultPda(ok),
      coinCreatorVaultAuthorityPda(ok),
      sharingConfigPda(ok),
      poolV2Pda(ok),
      pumpGlobalPda(),
      swapGlobalConfigPda(),
      eventAuthorityPda('pump'),
      eventAuthorityPda('pumpswap'),
    ];
    for (const a of answers) {
      assert.equal(typeof a, 'string');
      assert.ok(base58Exact(a, 32) !== null, a);
    }
    assert.equal(ataPda(ok, PROGRAM.splToken, MINTS[0] as Address), answers[0]);
    assert.equal(poolV2Pda(ok), answers[6]);
  });
});
