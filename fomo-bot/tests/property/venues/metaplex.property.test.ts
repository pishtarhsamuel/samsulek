// Property tests of venues/metaplex.ts, step 3e-2 (PHASE3_DESIGN s.18.5, s.18.13's 3e-2 row, s.18.14; VERIFIED_FACTS
// s.15's layout row). Written from the design text before the code exists (D14). On random valid Metaplex layouts
// (random UTF-8 strings within their caps, NUL padding or none, 0 to 5 creators or None, random seller fees, update
// authorities, flags and tails, any account length that holds is_mutable before the last byte): (1) the decoder gives
// exactly what the bytes were built from, and agrees with tests/unit/venues/metaplex-ref.ts (a reference that imports
// nothing from src/); (2) one changed byte, on a valid or on a refused account, gives the reference's verdict: never a
// pass the rules refuse, and on any pass `isMutable` is exactly the byte at `isMutableAt`, which is 0 or 1 and not the
// last byte (no silent change of isMutable); (3) on random bytes, random owners, spaces and mints it never throws and
// always returns a frozen result of the contract's shape with no address and no text; (4) metadataPda equals the
// reference derivation on random mints. The reference's own UTF-8 check is held to the platform's fatal TextDecoder.
// The `at` of a refusal is compared where the reference marks it firm (metaplex.test.ts R5 to R8). fast-check prints
// the seed and the shrunk case.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Account } from '../../../src/chain/decode.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import type { Address } from '../../../src/core/solana.ts';
import type { Lamports } from '../../../src/core/units.ts';
import { METAPLEX_PROGRAM, decodeMetaplexMetadata, metadataPda, type MetaplexParse } from '../../../src/venues/metaplex.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { keyBytesOf, refFindPda, utf8 } from '../../unit/venues/pda-ref.ts';
import { buildMetaplex, cat, isMutableOffset, refDecodeMetaplex, refUtf8, type MetaSpec, type RefCreator, type RefParse } from '../../unit/venues/metaplex-ref.ts';

fc.configureGlobal({ numRuns: 1_000 }); // TEST_PLAN.md s.4: 1,000 cases per property (this file's process only)

const METAPLEX_TEXT = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const OTHER_OWNERS: readonly Address[] = [PROGRAMS.system, PROGRAMS['spl-token'], PROGRAMS['token-2022'], PROGRAMS.pump];

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x instanceof Uint8Array ? `<${x.length} bytes>` : x));
  } catch {
    return typeof v;
  }
};

function account(data: Uint8Array, owner: string = METAPLEX_TEXT, space: unknown = data.length): Account {
  return Object.freeze({ lamports: 5_115_600n as Lamports, owner: owner as Address, executable: false, rentEpoch: 0n, space: space as number, data });
}

function decode(a: Account, mint: Address): MetaplexParse {
  let r: MetaplexParse | undefined;
  assert.doesNotThrow(() => {
    r = decodeMetaplexMetadata(a, mint);
  });
  assert.ok(r !== undefined && Object.isFrozen(r), show(r));
  if (r.ok === true) {
    assert.deepEqual(Object.keys(r).sort(), ['creators', 'isMutable', 'isMutableAt', 'ok']);
    assert.equal(typeof r.isMutable, 'boolean');
    assert.ok(Number.isInteger(r.creators) && r.creators >= 0 && r.creators <= 5);
    assert.ok(Number.isInteger(r.isMutableAt));
  } else {
    assert.equal(r.ok, false);
    assert.deepEqual(Object.keys(r).sort(), ['at', 'ok', 'why']);
    assert.ok(r.why === 'owner' || r.why === 'layout' || r.why === 'mint-differs');
    assert.ok(r.at === null || (Number.isInteger(r.at) && r.at >= 0));
  }
  assert.doesNotThrow(() => assertNoAddress(r, [], 'metaplex-parse'), show(r));
  return r;
}

function sameAsRef(r: MetaplexParse, ref: RefParse, what: string): void {
  if (ref.ok) {
    assert.deepEqual(r, { ok: true, isMutable: ref.isMutable, creators: ref.creators, isMutableAt: ref.isMutableAt }, what);
  } else {
    assert.ok(r.ok === false && r.why === ref.why, `${what}: the reference says ${ref.why} at ${ref.at}, got ${show(r)}`);
    if (ref.firm) {
      assert.equal(r.at, ref.at, `${what}: ${ref.why} at ${ref.at}`);
    }
  }
}

/** The invariant of every pass: isMutableAt holds 0 or 1, is not the last byte, and isMutable is that byte. */
function passInvariant(r: MetaplexParse, data: Uint8Array): void {
  if (r.ok) {
    const b = data[r.isMutableAt];
    assert.ok(r.isMutableAt < data.length - 1, 'is_mutable is never the last byte');
    assert.ok(b === 0 || b === 1, 'is_mutable is a bool');
    assert.equal(r.isMutable, b === 1, 'isMutable is the byte at isMutableAt');
  }
}

// ---------------------------------------------------------------- arbitraries

const key32 = fc.uint8Array({ minLength: 32, maxLength: 32 });
const mintIndex = fc.integer({ min: 0, max: 1 << 20 });
const mintOf = (i: number): Uint8Array => Uint8Array.from({ length: 32 }, (_v, j) => (j < 3 ? (i >>> (8 * j)) & 0xff : ((j * 37 + 101) % 251) + 1));

/** A valid UTF-8 field of at most `max` bytes: text from random code points, then NUL padding to a random width. */
const field = (max: number): fc.Arbitrary<Uint8Array> =>
  fc
    .tuple(fc.string({ unit: 'binary', maxLength: max }), fc.integer({ min: 0, max }), fc.boolean())
    .map(([s, width, pad]) => {
      // whole code points while they fit (a cut never splits a sequence), then NULs to the width
      const parts: Uint8Array[] = [];
      let n = 0;
      for (const ch of s) {
        const e = utf8(ch);
        if (n + e.length > max) {
          break;
        }
        parts.push(e);
        n += e.length;
      }
      const b = cat(...parts);
      return pad && width > b.length ? cat(b, new Uint8Array(width - b.length)) : b;
    });

const creatorArb: fc.Arbitrary<RefCreator> = fc.record({ verified: fc.constantFrom(0, 1), share: fc.integer({ min: 0, max: 255 }), address: key32 });

interface Layout {
  readonly spec: MetaSpec;
  readonly mintIndex: number;
  readonly extra: number;
}

const layoutArb: fc.Arbitrary<Layout> = fc
  .record({
    mintIndex,
    updateAuthority: key32,
    name: field(32),
    symbol: field(10),
    uri: field(200),
    sellerFee: fc.integer({ min: 0, max: 65_535 }),
    creators: fc.option(fc.array(creatorArb, { maxLength: 5 }), { nil: null }),
    primarySale: fc.constantFrom(0, 1),
    isMutable: fc.constantFrom(0, 1),
    after: fc.uint8Array({ minLength: 0, maxLength: 40 }),
    extra: fc.integer({ min: 1, max: 400 }),
  })
  .map((o) => {
    const at = isMutableOffset(o.name.length, o.symbol.length, o.uri.length, o.creators === null ? null : o.creators.length);
    // the length: is_mutable and at least one byte after it (the fee flag)
    const total = at + 1 + Math.max(o.after.length, 0) + o.extra;
    const spec: MetaSpec = {
      mint: mintOf(o.mintIndex),
      updateAuthority: o.updateAuthority,
      name: o.name,
      symbol: o.symbol,
      uri: o.uri,
      sellerFee: o.sellerFee,
      creators: o.creators,
      primarySale: o.primarySale,
      isMutable: o.isMutable,
      after: o.after,
      total,
    };
    return { spec, mintIndex: o.mintIndex, extra: o.extra };
  });

const addressOf = (b: Uint8Array): Address => base58Of(b) as Address;

// ---------------------------------------------------------------- the reference's UTF-8 check

describe('metaplex-ref.ts: its UTF-8 check equals the fatal TextDecoder (a check of the reference itself)', () => {
  it('on random bytes, and on random valid strings', () => {
    const fatal = new TextDecoder('utf-8', { fatal: true });
    const platform = (b: Uint8Array): boolean => {
      try {
        fatal.decode(b);
        return true;
      } catch {
        return false;
      }
    };
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 24 }), (b) => {
        assert.equal(refUtf8(b), platform(b), show([...b]));
      }),
    );
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 40 }), (s) => {
        assert.equal(refUtf8(utf8(s)), true);
      }),
    );
  });
});

// ---------------------------------------------------------------- valid layouts

describe('decodeMetaplexMetadata on random valid layouts: exactly what they were built from (s.18.5 rule 5)', () => {
  it('ok, isMutable from the byte, creators the count, isMutableAt the formula; equal to the reference', () => {
    fc.assert(
      fc.property(layoutArb, (l) => {
        const b = buildMetaplex(l.spec);
        const mint = addressOf(mintOf(l.mintIndex));
        const r = decode(account(b.data), mint);
        const creators = l.spec.creators === null || l.spec.creators === undefined ? 0 : l.spec.creators.length;
        assert.deepEqual(r, { ok: true, isMutable: l.spec.isMutable === 1, creators, isMutableAt: b.at.isMutable }, show(l.spec));
        sameAsRef(r, refDecodeMetaplex({ data: b.data, ownerOk: true, space: b.data.length, mint: mintOf(l.mintIndex) }), 'valid');
        passInvariant(r, b.data);
      }),
    );
  });

  it('the same layout under another owner is owner, and asked for another mint is mint-differs at 33', () => {
    fc.assert(
      fc.property(layoutArb, fc.constantFrom(...OTHER_OWNERS), (l, owner) => {
        const b = buildMetaplex(l.spec);
        assert.deepEqual(decode(account(b.data, owner), addressOf(mintOf(l.mintIndex))), { ok: false, why: 'owner', at: null });
        assert.deepEqual(decode(account(b.data), addressOf(mintOf(l.mintIndex + 1))), { ok: false, why: 'mint-differs', at: 33 });
      }),
    );
  });
});

// ---------------------------------------------------------------- one changed byte

describe('one changed byte: the reference\'s verdict, never a pass the rules refuse, never a silent isMutable', () => {
  it('on a valid layout: any byte, any new value', () => {
    let passes = 0;
    let refusals = 0;
    fc.assert(
      fc.property(layoutArb, fc.nat(), fc.integer({ min: 1, max: 255 }), (l, pos, delta) => {
        const b = buildMetaplex(l.spec);
        const d = b.data.slice();
        const i = pos % d.length;
        d[i] = ((d[i] ?? 0) + delta) & 0xff;
        const mint = mintOf(l.mintIndex);
        const r = decode(account(d), addressOf(mint));
        sameAsRef(r, refDecodeMetaplex({ data: d, ownerOk: true, space: d.length, mint }), `byte ${i}`);
        passInvariant(r, d);
        if (r.ok) {
          passes += 1;
        } else {
          refusals += 1;
        }
      }),
    );
    assert.ok(passes >= 100 && refusals >= 100, `both paths reached: ${passes} passes, ${refusals} refusals`);
  });

  it('on a refused layout (is_mutable 2, primary sale 2, a verified byte 2, creators tag 2, a count of 6, key 5, a name of 33 bytes): a pass only where the reference passes', () => {
    const breakArb = fc.constantFrom('is-mutable', 'primary-sale', 'verified', 'tag', 'count', 'key', 'name');
    fc.assert(
      fc.property(layoutArb, breakArb, fc.nat(), fc.integer({ min: 1, max: 255 }), (l, how, pos, delta) => {
        const creators: readonly RefCreator[] = l.spec.creators ?? [];
        const broken: MetaSpec =
          how === 'is-mutable'
            ? { ...l.spec, isMutable: 2 }
            : how === 'primary-sale'
              ? { ...l.spec, primarySale: 2 }
              : how === 'verified'
                ? { ...l.spec, creators: [...creators, { verified: 2, share: 0 }].slice(-5) }
                : how === 'tag'
                  ? { ...l.spec, creatorsTag: 2 }
                  : how === 'count'
                    ? { ...l.spec, creators: [...creators, ...creators, { verified: 0 }, { verified: 0 }, { verified: 0 }, { verified: 0 }, { verified: 0 }, { verified: 0 }].slice(0, 6) }
                    : how === 'key'
                      ? { ...l.spec, key: 5 }
                      : { ...l.spec, name: cat(new Uint8Array(33).fill(0x61)), total: (l.spec.total ?? 607) + 1 };
        const b = buildMetaplex(broken);
        const mint = mintOf(l.mintIndex);
        const before = refDecodeMetaplex({ data: b.data, ownerOk: true, space: b.data.length, mint });
        assert.equal(before.ok, false, `${how} is refused by the reference`);
        sameAsRef(decode(account(b.data), addressOf(mint)), before, `${how}, unchanged`);
        const d = b.data.slice();
        const i = pos % d.length;
        d[i] = ((d[i] ?? 0) + delta) & 0xff;
        const r = decode(account(d), addressOf(mint));
        sameAsRef(r, refDecodeMetaplex({ data: d, ownerOk: true, space: d.length, mint }), `${how}, byte ${i}`);
        passInvariant(r, d);
      }),
    );
  });

  it('a cut or a grown copy (`space` following it, or not): the reference\'s verdict', () => {
    fc.assert(
      fc.property(layoutArb, fc.integer({ min: -700, max: 300 }), fc.boolean(), (l, by, spaceFollows) => {
        const b = buildMetaplex(l.spec);
        const n = Math.max(0, b.data.length + by);
        const d = n <= b.data.length ? b.data.slice(0, n) : cat(b.data, new Uint8Array(n - b.data.length));
        const space = spaceFollows ? d.length : b.data.length;
        const mint = mintOf(l.mintIndex);
        const r = decode(account(d, METAPLEX_TEXT, space), addressOf(mint));
        sameAsRef(r, refDecodeMetaplex({ data: d, ownerOk: true, space, mint }), `${d.length} bytes, space ${space}`);
        passInvariant(r, d);
      }),
    );
  });
});

// ---------------------------------------------------------------- random input

describe('random input: never a throw, a frozen result of the contract\'s shape, no address, no text', () => {
  it('random bytes (key byte 4 half the time), random owners, spaces and mints', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 900 }),
        fc.boolean(),
        fc.constantFrom(METAPLEX_TEXT, ...OTHER_OWNERS),
        fc.oneof(fc.constant('length'), fc.integer({ min: -5, max: 2_000 }), fc.constantFrom<unknown>('607', Number.NaN, null, 607n)),
        mintIndex,
        (raw, key4, owner, spaceArb, mi) => {
          const d = raw.slice();
          if (key4 && d.length > 0) {
            d[0] = 4;
          }
          const space = spaceArb === 'length' ? d.length : spaceArb;
          const mint = mintOf(mi);
          const r = decode(account(d, owner, space), addressOf(mint));
          sameAsRef(r, refDecodeMetaplex({ data: d, ownerOk: owner === METAPLEX_TEXT, space, mint }), 'random');
          passInvariant(r, d);
        },
      ),
    );
  });

  it('a valid head (key 4 and the mint) with random bytes after it', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 700 }), mintIndex, key32, (tail, mi, ua) => {
        const mint = mintOf(mi);
        const d = cat(Uint8Array.of(4), ua, mint, tail);
        const r = decode(account(d), addressOf(mint));
        sameAsRef(r, refDecodeMetaplex({ data: d, ownerOk: true, space: d.length, mint }), 'random tail');
        passInvariant(r, d);
      }),
    );
  });
});

// ---------------------------------------------------------------- metadataPda

describe('metadataPda: the reference derivation on random mints (s.15)', () => {
  it('["metadata", METAPLEX_PROGRAM, mint] under METAPLEX_PROGRAM', () => {
    assert.equal(METAPLEX_PROGRAM, METAPLEX_TEXT);
    fc.assert(
      fc.property(key32, (k) => {
        const mint = addressOf(k);
        assert.equal(metadataPda(mint), refFindPda([utf8('metadata'), keyBytesOf(METAPLEX_TEXT), Uint8Array.from(k)], METAPLEX_TEXT).address);
      }),
      { numRuns: 200 },
    );
  });
});
