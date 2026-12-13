// safety/mint.ts, step 3d-3 (PHASE3_DESIGN s.17.1, s.17.2, s.17.6, s.17.7's 3d-3 row, s.17.8 P27 and P28; VERIFIED_FACTS
// s.11 and s.15): EXTENSION_SIZES, MINT_RULES and parseMint. Written from the contract before reading the code (D14).
// Every mint, key and metadata text is synthetic (mint-fixtures.ts); every expected result is written out by hand.
// Readings of points the contract leaves open (each named where it is tested):
// - `at`: s.17.2 names it for padding (the first non-zero byte) and for header, too-many and metadata-layout (at i);
//   read here as i, the offending entry's header offset, for every refusal inside the TLV loop (overrun, type-zero,
//   duplicate and size too: the second entry for a duplicate), and null for `empty` and for every refusal that is not
//   tlv-malformed (internal, token-program-unknown, mint-malformed);
// - `why`: null for token-program-unknown (no MintWhy names it); 'input' for every internal;
// - `bytes`: the copied data's length on every refusal, and 0 on every `internal` (the brief's "0 when the data could
//   not be read, i.e. for internal why input": read as an equivalence, so a bad `mint` with readable data is 0 too);
// - EXTENSION_SIZES is frozen as MINT_RULES is (stricter: a size table changed at run time would move every check);
// - every returned object is frozen: the parse, the facts, the extension list, each entry and each value;
// - an owner or a space of the wrong type at run time is refused and never throws; whether as `internal` (s.17.1's
//   "a wrong type at run time") or by its own rule (rule 2's "any other owner", rule 3's "space must equal") is left
//   open, and both are accepted;
// - an 82-byte Token-2022 mint has no extension area: no padding or AccountType to check (rule 6).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Account } from '../../../src/chain/decode.ts';
import { base58Exact, base58Of } from '../../../src/core/encode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { address, type Address } from '../../../src/core/solana.ts';
import type { TokenUnits } from '../../../src/core/units.ts';
import {
  EXTENSION_SIZES,
  MINT_RULES,
  parseMint,
  type ExtensionEntry,
  type MetadataPointerValue,
  type MintFacts,
  type MintParse,
  type MintWhy,
  type Presence,
  type TokenMetadataValue,
} from '../../../src/safety/mint.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import type { TokenProgram } from '../../../src/venues/spl.ts';
import { throwingAt, throwingProxy } from './holder-fixtures.ts';
import {
  AUTHORITY,
  CREATE_V2_425_META,
  FIXED_TYPES,
  MAYHEM_SUPPLY,
  MINT,
  OTHER_MINT,
  S11_PUMP_SUPPLY,
  S11_SIZES,
  T22_ID,
  SPL_ID,
  U32_MAX,
  U64_MAX,
  accountOf,
  authorityKey,
  bernShapeSpec,
  buildMetadataPointer,
  buildMint,
  buildTokenMetadata,
  concat,
  createV2Spec,
  createV2Tlv,
  defaultFrozenSpec,
  end357Spec,
  fixedEntry,
  filler,
  keyBytes,
  le32,
  legacyPumpSpec,
  manyEntries,
  metadataLength,
  mintAccount,
  multisig355Spec,
  oldKeyBytes,
  oldRevokedT22Spec,
  permanentDelegateSpec,
  pyusdShapeSpec,
  sizeOf,
  tlvEntry,
  tlvHeader,
  tucatShapeSpec,
  unknownTypeSpec,
  usdcShapeSpec,
  zeros,
  type MetadataSpec,
  type MintSpec,
} from './mint-fixtures.ts';

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x instanceof Uint8Array ? `<${x.length} bytes>` : x === undefined ? '<undefined>' : x));
  } catch {
    return typeof v;
  }
};

// ---------------------------------------------------------------- the types (s.17.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type ContractPresence = 'none' | 'set';
interface ContractPointer {
  readonly kind: 'metadata-pointer';
  readonly authority: ContractPresence;
  readonly target: 'none' | 'self' | 'other';
}
interface ContractMetadata {
  readonly kind: 'token-metadata';
  readonly updateAuthority: ContractPresence;
  readonly mint: 'self' | 'other';
  readonly nameBytes: number;
  readonly symbolBytes: number;
  readonly uriBytes: number;
  readonly extraPairs: number;
}
interface ContractEntry {
  readonly type: number;
  readonly at: number;
  readonly length: number;
  readonly value: ContractPointer | ContractMetadata | null;
}
interface ContractFacts {
  readonly program: TokenProgram;
  readonly bytes: number;
  readonly supply: TokenUnits;
  readonly decimals: number;
  readonly mintAuthority: ContractPresence;
  readonly freezeAuthority: ContractPresence;
  readonly extensions: readonly ContractEntry[];
}
type ContractWhy = 'input' | 'length' | 'base' | 'padding' | 'empty' | 'header' | 'overrun' | 'type-zero' | 'duplicate' | 'size' | 'metadata-layout' | 'too-many';
type ContractParse =
  | { readonly ok: true; readonly facts: ContractFacts }
  | {
      readonly ok: false;
      readonly code: 'token-program-unknown' | 'mint-malformed' | 'tlv-malformed' | 'internal';
      readonly why: ContractWhy | null;
      readonly at: number | null;
      readonly bytes: number;
    };
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<Presence, ContractPresence>,
  true satisfies Same<MetadataPointerValue, ContractPointer>,
  true satisfies Same<TokenMetadataValue, ContractMetadata>,
  true satisfies Same<ExtensionEntry, ContractEntry>,
  true satisfies Same<MintFacts, ContractFacts>,
  true satisfies Same<MintWhy, ContractWhy>,
  true satisfies Same<MintParse, ContractParse>,
  true satisfies Same<typeof EXTENSION_SIZES, readonly (number | 'variable')[]>,
  true satisfies Same<Parameters<typeof parseMint>, [Account, Address]>,
  true satisfies Same<ReturnType<typeof parseMint>, MintParse>,
];

// ---------------------------------------------------------------- helpers

/** parseMint, asserted never to throw, frozen all the way down, of the contract's keys and free of addresses. */
function parse(account: unknown, ...rest: [] | [unknown]): MintParse {
  const mint = rest.length === 0 ? MINT : rest[0]; // an explicit undefined stays undefined
  let r: MintParse | undefined;
  assert.doesNotThrow(() => {
    r = parseMint(account as Account, mint as Address);
  });
  assert.ok(r !== undefined, 'a result');
  assert.ok(Object.isFrozen(r), 'the result is frozen');
  assert.doesNotThrow(() => assertNoAddress(r, [], 'mint-parse'), `the address scan refused ${show(r)}`);
  if (r.ok) {
    assert.deepEqual(Object.keys(r).sort(), ['facts', 'ok']);
    const f = r.facts;
    assert.ok(Object.isFrozen(f), 'the facts are frozen');
    assert.deepEqual(Object.keys(f).sort(), ['bytes', 'decimals', 'extensions', 'freezeAuthority', 'mintAuthority', 'program', 'supply']);
    assert.ok(Array.isArray(f.extensions) && Object.isFrozen(f.extensions), 'the extension list is frozen');
    for (const e of f.extensions) {
      assert.ok(Object.isFrozen(e), 'each entry is frozen');
      assert.deepEqual(Object.keys(e).sort(), ['at', 'length', 'type', 'value']);
      assert.ok(e.value === null || Object.isFrozen(e.value), 'each value is frozen');
    }
  } else {
    assert.deepEqual(Object.keys(r).sort(), ['at', 'bytes', 'code', 'ok', 'why']);
  }
  return r;
}

function factsOf(account: unknown, mint: Address = MINT): MintFacts {
  const r = parse(account, mint);
  assert.ok(r.ok, `a parse that holds, got ${show(r)}`);
  return r.facts;
}

type Refusal = Extract<MintParse, { ok: false }>;
const no = (code: Refusal['code'], why: MintWhy | null, at: number | null, bytes: number): Refusal => ({ ok: false, code, why, at, bytes });
const tlvBad = (why: MintWhy, at: number | null, bytes: number): Refusal => no('tlv-malformed', why, at, bytes);
const base = (bytes: number): Refusal => no('mint-malformed', 'base', null, bytes);

/** A Token-2022 account with this TLV area (and other fields). */
const t22 = (tlv: Uint8Array, o: MintSpec = {}): Account => accountOf({ program: 'token-2022', tlv, ...o });

const pointerValue = (authority: Presence, target: MetadataPointerValue['target']): MetadataPointerValue => ({ kind: 'metadata-pointer', authority, target });
const metaValue = (o: Partial<Omit<TokenMetadataValue, 'kind'>> = {}): TokenMetadataValue => ({
  kind: 'token-metadata',
  updateAuthority: 'none',
  mint: 'self',
  nameBytes: 3,
  symbolBytes: 3,
  uriBytes: 67,
  extraPairs: 0,
  ...o,
});
const entry = (type: number, at: number, length: number, value: ExtensionEntry['value'] = null): ExtensionEntry => ({ type, at, length, value });
/** The create_v2 entries: 18 at 166, 19 at 234. */
const createV2Entries = (meta: TokenMetadataValue = metaValue(), len = 153, ptr: MetadataPointerValue = pointerValue('none', 'self')): ExtensionEntry[] => [
  entry(18, 166, 64, ptr),
  entry(19, 234, len, meta),
];
const facts = (o: Partial<MintFacts> = {}): MintFacts => ({
  program: 'token-2022',
  bytes: 391,
  supply: S11_PUMP_SUPPLY as TokenUnits,
  decimals: 6,
  mintAuthority: 'none',
  freezeAuthority: 'none',
  extensions: createV2Entries(),
  ...o,
});

/** A copy of the bytes with a u32 little-endian written at `at`. */
function patch32(b: Uint8Array, at: number, v: number): Uint8Array {
  const out = b.slice();
  out.set(le32(v), at);
  return out;
}

/** The create_v2 TLV whose TokenMetadata value is `meta` (any bytes), its TLV length `len` (the value's by default). */
const withMeta = (meta: Uint8Array, len: number = meta.length): Uint8Array => concat(tlvEntry(18, buildMetadataPointer()), tlvEntry(19, meta, len));

// ---------------------------------------------------------------- the constants

describe('EXTENSION_SIZES and MINT_RULES (s.17.1; VERIFIED_FACTS s.11 and s.15)', () => {
  it('EXTENSION_SIZES is s.11\'s table exactly: 29 entries, 0 to 28, 19 variable (P: any size one off)', () => {
    assert.equal(EXTENSION_SIZES.length, 29);
    assert.deepEqual([...EXTENSION_SIZES], [...S11_SIZES]);
    for (let t = 0; t <= 28; t += 1) {
      assert.equal(EXTENSION_SIZES[t], S11_SIZES[t], `type ${t}`);
    }
    assert.equal(EXTENSION_SIZES[19], 'variable');
    assert.equal(EXTENSION_SIZES[29], undefined, 'nothing past 28');
  });

  it("the sizes s.17.2 rule 9f lists in words, one by one (s.15's confirmation)", () => {
    const listed: Readonly<Record<number, number>> = { 1: 108, 2: 8, 3: 32, 4: 65, 5: 295, 6: 1, 7: 0, 8: 1, 9: 0, 10: 52, 11: 1, 12: 32, 13: 0, 14: 64, 15: 1, 16: 129, 17: 64, 18: 64, 20: 64, 21: 80, 22: 64, 23: 72, 24: 196, 25: 56, 26: 33, 27: 0, 28: 32 };
    for (const [t, size] of Object.entries(listed)) {
      assert.equal(EXTENSION_SIZES[Number(t)], size, `type ${t}`);
    }
    assert.equal(EXTENSION_SIZES[0], 0, 'Uninitialized: 0');
  });

  it('EXTENSION_SIZES is frozen (reading: stricter, as MINT_RULES)', () => {
    assert.ok(Object.isFrozen(EXTENSION_SIZES));
  });

  it('MINT_RULES is pinned to s.17.1 and frozen', () => {
    assert.deepEqual({ ...MINT_RULES }, { accountTypeAt: 165, tlvFrom: 166, mintType: 1, maxEntries: 32 });
    assert.ok(Object.isFrozen(MINT_RULES));
  });

  it('the exported types are the contract types (checked by tsc; see TYPES_PINNED)', () => {
    assert.equal(TYPES_PINNED.length, 10);
  });
});

// ---------------------------------------------------------------- rule 1

const INTERNAL_NO_BYTES = no('internal', 'input', null, 0);

describe('rule 1: the inputs (internal, why input, at null)', () => {
  const good = buildMint(createV2Spec());

  it('data that is not a Uint8Array: an array, an ArrayBuffer, a DataView, other typed arrays, a string, null, a number, an object', () => {
    const others: unknown[] = [Array.from(good), good.buffer, new DataView(good.buffer), new Uint16Array(good.length), new Int8Array(good.length), new Uint8ClampedArray(good), 'data', null, undefined, 391, {}, { length: 391 }];
    for (const data of others) {
      assert.deepEqual(parse({ ...mintAccount(good), data }), INTERNAL_NO_BYTES, show(data));
    }
  });

  it('a throwing getter on owner, space or data; a throwing proxy; no account object at all', () => {
    const acct = mintAccount(good);
    for (const field of ['owner', 'space', 'data']) {
      assert.deepEqual(parse(throwingAt(acct, field)), INTERNAL_NO_BYTES, field);
    }
    assert.deepEqual(parse(throwingProxy(acct)), INTERNAL_NO_BYTES, 'a proxy');
    for (const a of [null, undefined, 0, 'account', [], true]) {
      assert.deepEqual(parse(a), INTERNAL_NO_BYTES, show(a));
    }
  });

  it('data whose copy cannot be made (a detached buffer, a Proxy of a Uint8Array): internal (venues/bytes.ts accountBytes)', () => {
    const detached = good.slice();
    detached.buffer.transfer();
    assert.equal(detached.length, 0, 'detached');
    assert.deepEqual(parse({ ...mintAccount(good), data: detached }), INTERNAL_NO_BYTES, 'detached');
    const proxied = new Proxy(good.slice(), {});
    assert.deepEqual(parse({ ...mintAccount(good), data: proxied }), INTERNAL_NO_BYTES, 'a proxy of a Uint8Array');
  });

  it('a mint that is not a canonical 32-byte address: internal, why input, at null', () => {
    const acct = mintAccount(good);
    const texts = ['', 'mint', `${MINT}1`, ` ${MINT}`, `${MINT} `, MINT.slice(1), `0${MINT.slice(1)}`, base58Of(new Uint8Array(33).fill(7)), base58Of(new Uint8Array(64).fill(9)), base58Of(new Uint8Array(31).fill(5))];
    for (const t of texts) {
      assert.equal(base58Exact(t, 32), null, `${show(t)} is no canonical 32-byte address`);
    }
    for (const mint of [...texts, keyBytes(MINT), null, undefined, 42, {}, [MINT]]) {
      const r = parse(acct, mint);
      assert.ok(!r.ok, show(mint));
      assert.deepEqual([r.code, r.why, r.at], ['internal', 'input', null], show(mint));
    }
  });

  it('reading: bytes is 0 on an internal result even when the data was readable (a bad mint argument)', () => {
    for (const mint of ['', null, 42]) {
      assert.deepEqual(parse(mintAccount(good), mint), INTERNAL_NO_BYTES, show(mint));
    }
  });

  it('owner, space and data are each read exactly once, on a parse that holds and on a refusal (rule 1)', () => {
    for (const [data, owner] of [
      [good, T22_ID],
      [good, PROGRAMS.system],
      [buildMint({ ...createV2Spec(), padding: [[90, 1]] }), T22_ID],
    ] as const) {
      const counts = { owner: 0, space: 0, data: 0 };
      const acct = {
        lamports: 1n,
        executable: false,
        rentEpoch: 0n,
        get owner(): Address {
          counts.owner += 1;
          return owner;
        },
        get space(): number {
          counts.space += 1;
          return data.length;
        },
        get data(): Uint8Array {
          counts.data += 1;
          return data;
        },
      };
      parse(acct);
      assert.deepEqual(counts, { owner: 1, space: 1, data: 1 }, owner);
    }
  });

  it('a data getter that answers a clean mint first and another mint after: the result is the first answer\'s (one copy)', () => {
    const answers = [good, buildMint(createV2Spec({ mintAuthority: AUTHORITY, supply: MAYHEM_SUPPLY }))];
    let n = 0;
    const acct = {
      lamports: 1n,
      owner: T22_ID,
      executable: false,
      rentEpoch: 0n,
      space: good.length,
      get data(): Uint8Array {
        const d = answers[Math.min(n, 1)];
        n += 1;
        assert.ok(d !== undefined);
        return d;
      },
    };
    assert.deepEqual(parse(acct), { ok: true, facts: facts() });
  });

  it('a Buffer (a Uint8Array subclass) parses as its bytes; changing the input after the parse changes nothing', () => {
    const data = good.slice();
    const r = parse(mintAccount(data));
    assert.deepEqual(r, { ok: true, facts: facts() });
    data.fill(0xee);
    assert.deepEqual(r, { ok: true, facts: facts() });
    assert.deepEqual(parse(mintAccount(Buffer.from(good))), { ok: true, facts: facts() });
  });
});

// ---------------------------------------------------------------- rule 2

describe('rule 2: the program by owner (token-program-unknown, why null, at null, bytes the data length)', () => {
  it('SPL Token gives spl, Token-2022 gives token-2022 (venues/programs.ts)', () => {
    assert.equal(factsOf(accountOf(legacyPumpSpec())).program, 'spl');
    assert.equal(factsOf(mintAccount(buildMint({ tlv: null }), 'token-2022')).program, 'token-2022');
    assert.equal(factsOf(accountOf(createV2Spec())).program, 'token-2022');
  });

  it('any other owner: the System program, pump.fun, the ATA program, the mint itself, a synthetic key', () => {
    for (const owner of [PROGRAMS.system, PROGRAMS.pump, PROGRAMS.ata, PROGRAMS.pumpswap, MINT, AUTHORITY]) {
      for (const data of [buildMint(createV2Spec()), buildMint(legacyPumpSpec())]) {
        assert.deepEqual(parse(mintAccount(data, owner)), no('token-program-unknown', null, null, data.length), owner);
      }
    }
  });

  it('rule 2 before rules 3 and 4: an unknown owner with a wrong space and a bad base is token-program-unknown', () => {
    const data = buildMint({ isInitialized: 0, trailing: zeros(5) });
    assert.deepEqual(parse(mintAccount(data, PROGRAMS.system, 999)), no('token-program-unknown', null, null, 87));
  });

  it('an owner that is no address string, or a near miss of a program id: refused, never a pass (reading: internal or token-program-unknown)', () => {
    const data = buildMint(createV2Spec());
    for (const owner of ['spl', 'token-2022', T22_ID.toLowerCase(), `${T22_ID} `]) {
      assert.deepEqual(parse({ ...mintAccount(data), owner }), no('token-program-unknown', null, null, 391), owner);
    }
    for (const owner of [null, undefined, 42, keyBytes(T22_ID), {}, [T22_ID]]) {
      const r = parse({ ...mintAccount(data), owner });
      assert.ok(!r.ok && (r.code === 'internal' || r.code === 'token-program-unknown'), show(r));
    }
  });
});

// ---------------------------------------------------------------- rule 3

describe('rule 3: space equals the data length (mint-malformed, why length, bytes the copied length)', () => {
  it('a space one more, one less, 0; a 72-byte slice of a 391-byte mint; an SPL mint read one byte long', () => {
    const data = buildMint(createV2Spec());
    for (const space of [392, 390, 0, 82, 166]) {
      assert.deepEqual(parse(mintAccount(data, 'token-2022', space)), no('mint-malformed', 'length', null, 391), String(space));
    }
    assert.deepEqual(parse(mintAccount(data.slice(0, 72), 'token-2022', 391)), no('mint-malformed', 'length', null, 72), 'a slice');
    const spl = buildMint(legacyPumpSpec());
    assert.deepEqual(parse(mintAccount(spl, 'spl', 83)), no('mint-malformed', 'length', null, 82));
  });

  it('rule 3 before rule 4: a wrong space on a 355-byte account, on a bad tag, on an 83-byte SPL account', () => {
    const m355 = buildMint(multisig355Spec());
    assert.deepEqual(parse(mintAccount(m355, 'token-2022', 356)), no('mint-malformed', 'length', null, 355));
    const badTag = buildMint(createV2Spec({ tags: { mint: 2 } }));
    assert.deepEqual(parse(mintAccount(badTag, 'token-2022', 390)), no('mint-malformed', 'length', null, 391));
    const spl83 = buildMint({ program: 'spl', tlv: null, trailing: zeros(1) });
    assert.deepEqual(parse(mintAccount(spl83, 'spl', 82)), no('mint-malformed', 'length', null, 83));
  });

  it('a space that is no whole number: refused, never a pass (reading: mint-malformed length or internal)', () => {
    const data = buildMint(createV2Spec());
    for (const space of ['391', 391n, Number.NaN, 391.5, null, undefined, -391]) {
      const r = parse({ ...mintAccount(data), space });
      assert.ok(!r.ok && (r.code === 'internal' || (r.code === 'mint-malformed' && r.why === 'length')), `${show(space)}: ${show(r)}`);
    }
  });
});

// ---------------------------------------------------------------- rule 4

describe("rule 4: the base layout through decodeMintBase (mint-malformed, why base)", () => {
  it('SPL Token: exactly 82 bytes; 0, 1, 81, 83, 165, 166 (type byte 1) and 391 bytes are base', () => {
    const spl = buildMint(legacyPumpSpec());
    for (const n of [0, 1, 81]) {
      assert.deepEqual(parse(mintAccount(spl.slice(0, n), 'spl')), base(n), String(n));
    }
    for (const n of [83, 165]) {
      assert.deepEqual(parse(accountOf({ program: 'spl', tlv: null, trailing: zeros(n - 82) })), base(n), String(n));
    }
    assert.deepEqual(parse(accountOf({ program: 'spl', tlv: zeros(0) })), base(166));
    assert.deepEqual(parse(mintAccount(buildMint(createV2Spec()), 'spl')), base(391));
  });

  it('Token-2022: 0, 1, 81 and every length from 83 to 165 are base (s.15: never a mint)', () => {
    const t = buildMint({ tlv: null });
    for (const n of [0, 1, 81]) {
      assert.deepEqual(parse(mintAccount(t.slice(0, n))), base(n), String(n));
    }
    for (let n = 83; n <= 165; n += 1) {
      assert.deepEqual(parse(accountOf({ tlv: null, trailing: zeros(n - 82) })), base(n), String(n));
    }
  });

  it('Token-2022 of 166 bytes and more: byte 165 must be 1 (0, 2 a token account, 3 and 255 are base)', () => {
    for (const accountType of [0, 2, 3, 255]) {
      assert.deepEqual(parse(accountOf(createV2Spec({ accountType }))), base(391), String(accountType));
      assert.deepEqual(parse(accountOf({ tlv: zeros(0), accountType })), base(166), `166 bytes, ${accountType}`);
    }
  });

  it('a token account handed in as a mint: SPL 165 bytes, Token-2022 170 bytes with type 2 and ImmutableOwner', () => {
    const account = new Uint8Array(165);
    account.set(keyBytes(MINT), 0);
    account.set(keyBytes(AUTHORITY), 32);
    account[108] = 1;
    assert.deepEqual(parse(mintAccount(account, 'spl')), base(165));
    const t22Account = concat(account, Uint8Array.of(2), tlvHeader(7, 0));
    assert.deepEqual(parse(mintAccount(t22Account, 'token-2022')), base(170));
  });

  it('is_initialized (byte 45) exactly 1: 0, 2 and 255 are base, under both programs (P27: the Pod path reads non-zero as true)', () => {
    for (const isInitialized of [0, 2, 255]) {
      assert.deepEqual(parse(accountOf({ ...legacyPumpSpec(), isInitialized })), base(82), `spl ${isInitialized}`);
      assert.deepEqual(parse(accountOf(createV2Spec({ isInitialized }))), base(391), `t22 ${isInitialized}`);
    }
  });

  it('each COption tag (u32 at 0 and at 46) exactly 0 or 1: 2, [1,0,0,1], [0,1,0,0], [0,0,0,1] and 2^32 - 1 are base', () => {
    for (const tag of [2, 0x0100_0001, 0x100, 0x0100_0000, U32_MAX]) {
      assert.deepEqual(parse(accountOf({ ...legacyPumpSpec(), tags: { mint: tag } })), base(82), `spl mint tag ${tag}`);
      assert.deepEqual(parse(accountOf({ ...legacyPumpSpec(), tags: { freeze: tag } })), base(82), `spl freeze tag ${tag}`);
      assert.deepEqual(parse(accountOf(createV2Spec({ tags: { mint: tag } }))), base(391), `t22 mint tag ${tag}`);
      assert.deepEqual(parse(accountOf(createV2Spec({ tags: { freeze: tag } }))), base(391), `t22 freeze tag ${tag}`);
    }
  });

  it('a supply of 0 is base; 1 and 2^64 - 1 hold', () => {
    assert.deepEqual(parse(accountOf({ ...legacyPumpSpec(), supply: 0n })), base(82));
    assert.deepEqual(parse(accountOf(createV2Spec({ supply: 0n }))), base(391));
    assert.equal(factsOf(accountOf(createV2Spec({ supply: 1n }))).supply, 1n);
    assert.equal(factsOf(accountOf({ ...legacyPumpSpec(), supply: U64_MAX })).supply, U64_MAX);
  });

  it('rule 4a: a Token-2022 account of exactly 355 bytes is base, even a well-formed mint (Multisig::LEN); 354 and 356 hold', () => {
    assert.deepEqual(parse(accountOf(multisig355Spec())), base(355));
    const at354 = factsOf(accountOf(createV2Spec({ metadata: { name: 10, symbol: 5, uri: 21 } })));
    assert.equal(at354.bytes, 354);
    const at356 = factsOf(accountOf(createV2Spec({ metadata: { name: 10, symbol: 5, uri: 23 } })));
    assert.equal(at356.bytes, 356);
  });

  it('rule 4 before rule 7: a 355-byte account and a bad tag with a non-zero padding byte are base, not padding', () => {
    assert.deepEqual(parse(accountOf({ ...multisig355Spec(), padding: [[82, 1]] })), base(355));
    assert.deepEqual(parse(accountOf(createV2Spec({ tags: { freeze: 2 }, padding: [[100, 1]] }))), base(391));
  });
});

// ---------------------------------------------------------------- rule 5

describe('rule 5: the authorities from the tags only (P28)', () => {
  const bodies: readonly Uint8Array[] = [zeros(32), oldKeyBytes(1), new Uint8Array(32).fill(0xff), keyBytes(MINT)];

  it('tag 0 is none whatever its body: zero, an old key\'s bytes, all 0xff, the mint (P: the body read rejects the Fartcoin shape)', () => {
    for (const body of bodies) {
      const spl = factsOf(accountOf({ ...legacyPumpSpec(), authorityBodies: { mint: body, freeze: body } }));
      assert.deepEqual([spl.mintAuthority, spl.freezeAuthority], ['none', 'none']);
      const t = factsOf(accountOf(createV2Spec({ authorityBodies: { mint: body, freeze: body } })));
      assert.deepEqual(t, facts(), 'the create_v2 facts, unchanged by the bodies');
    }
  });

  it('tag 1 is set whatever its key, 32 zero bytes included (stricter: a key nobody can sign for is not "revoked")', () => {
    for (const key of [AUTHORITY, zeros(32), keyBytes(MINT)]) {
      const m = factsOf(accountOf(createV2Spec({ mintAuthority: key })));
      assert.deepEqual([m.mintAuthority, m.freezeAuthority], ['set', 'none'], show(key));
      const f = factsOf(accountOf(createV2Spec({ freezeAuthority: key })));
      assert.deepEqual([f.mintAuthority, f.freezeAuthority], ['none', 'set'], show(key));
      const s = factsOf(accountOf({ program: 'spl', tlv: null, mintAuthority: key, freezeAuthority: key }));
      assert.deepEqual([s.mintAuthority, s.freezeAuthority], ['set', 'set'], show(key));
    }
  });

  it('supply is the u64 little-endian at 36, decimals the byte at 44', () => {
    const supply = 0x0102_0304_0506_0708n;
    for (const decimals of [0, 6, 9, 255]) {
      const f = factsOf(accountOf({ ...legacyPumpSpec(), supply, decimals }));
      assert.equal(f.supply, supply);
      assert.equal(f.decimals, decimals);
    }
    assert.equal(factsOf(accountOf(createV2Spec({ supply: 0x8000_0000_0000_0001n }))).supply, 0x8000_0000_0000_0001n);
  });
});

// ---------------------------------------------------------------- rules 6 to 8

describe('rules 6 to 8: no extension area, padding, an empty area', () => {
  it('rule 6: an SPL mint and an 82-byte Token-2022 mint have extensions []', () => {
    assert.deepEqual(parse(accountOf(legacyPumpSpec())), { ok: true, facts: facts({ program: 'spl', bytes: 82, extensions: [] }) });
    assert.deepEqual(parse(accountOf({ tlv: null })), { ok: true, facts: facts({ bytes: 82, extensions: [] }) });
  });

  it('rule 7: a non-zero byte at 82, at 164, or at 100 and 150: tlv-malformed, why padding, at the first non-zero byte', () => {
    assert.deepEqual(parse(accountOf(createV2Spec({ padding: [[82, 1]] }))), tlvBad('padding', 82, 391));
    assert.deepEqual(parse(accountOf(createV2Spec({ padding: [[164, 0xff]] }))), tlvBad('padding', 164, 391));
    assert.deepEqual(parse(accountOf(createV2Spec({ padding: [[150, 1], [100, 2]] }))), tlvBad('padding', 100, 391));
  });

  it('rule 7 before rules 8 and 9: padding on a 166-byte account, and before a malformed area', () => {
    assert.deepEqual(parse(accountOf({ tlv: zeros(0), padding: [[120, 1]] })), tlvBad('padding', 120, 166));
    assert.deepEqual(parse(accountOf({ tlv: tlvHeader(0, 0), padding: [[90, 1]] })), tlvBad('padding', 90, 170));
    assert.deepEqual(parse(accountOf({ tlv: Uint8Array.of(1), padding: [[130, 7]] })), tlvBad('padding', 130, 167));
  });

  it('rule 8: exactly 166 bytes (an account type and no extension): tlv-malformed, why empty, at null', () => {
    assert.deepEqual(parse(accountOf({ tlv: zeros(0) })), tlvBad('empty', null, 166));
  });
});

// ---------------------------------------------------------------- rule 9: the TLV loop

describe('rule 9a: a partial header (header, at i)', () => {
  it('an area of 1, 2 or 3 bytes, zero or not: header at 166', () => {
    for (const tlv of [zeros(1), zeros(2), zeros(3), Uint8Array.of(18), Uint8Array.of(18, 0), Uint8Array.of(18, 0, 64)]) {
      assert.deepEqual(parse(t22(tlv)), tlvBad('header', 166, 166 + tlv.length), show([...tlv]));
    }
  });

  it('a tail of 1, 2 or 3 bytes after the create_v2 entries, zero or not: header at 391', () => {
    for (const tail of [zeros(1), zeros(2), zeros(3), Uint8Array.of(1), Uint8Array.of(29, 0), Uint8Array.of(0xff, 0xff, 0xff)]) {
      assert.deepEqual(parse(accountOf(createV2Spec({ trailing: tail }))), tlvBad('header', 391, 391 + tail.length), show([...tail]));
    }
  });

  it("the 357-byte end: entries ending at 355, then the program's 2 zero bytes: header at 355 (P27; P: a zero tail accepted as the program does)", () => {
    assert.deepEqual(parse(accountOf(end357Spec())), tlvBad('header', 355, 357));
  });

  it('4 bytes left is a whole header: 29:0 is recorded, 0:0 is type-zero', () => {
    assert.deepEqual(factsOf(accountOf(createV2Spec({ trailing: tlvHeader(29, 0) }))).extensions, [...createV2Entries(), entry(29, 391, 0)]);
    assert.deepEqual(parse(accountOf(createV2Spec({ trailing: tlvHeader(0, 0) }))), tlvBad('type-zero', 391, 395));
  });
});

describe('rule 9b: at most 32 entries (too-many, at i)', () => {
  const area32 = manyEntries(32);
  const at33 = 166 + area32.length;

  it('32 entries hold (MINT_RULES.maxEntries), each recorded in TLV order', () => {
    const f = factsOf(t22(area32));
    assert.equal(f.extensions.length, 32);
    assert.deepEqual(
      f.extensions.map((e) => e.type),
      [18, 19, ...Array.from({ length: 30 }, (_v, k) => 29 + k)],
    );
    assert.deepEqual(f.extensions.slice(0, 2), createV2Entries());
    assert.deepEqual(f.extensions[2], entry(29, 391, 0));
    assert.deepEqual(f.extensions[31], entry(58, 391 + 29 * 4, 0));
  });

  it('a 33rd entry is too-many at its offset, whatever it is (b before c, d, e and f: a new type, a duplicate, type 0, an overrun, a fixed type one off)', () => {
    for (const extra of [tlvHeader(59, 0), tlvHeader(29, 0), tlvHeader(18, 64), tlvHeader(0, 0), tlvHeader(59, 10), fixedEntry(3, 31)]) {
      const tlv = concat(area32, extra);
      assert.deepEqual(parse(t22(tlv)), tlvBad('too-many', at33, 166 + tlv.length), show([...extra.subarray(0, 4)]));
    }
  });

  it('a partial 33rd header is header (a before b)', () => {
    const tlv = concat(area32, Uint8Array.of(59, 0));
    assert.deepEqual(parse(t22(tlv)), tlvBad('header', at33, 166 + tlv.length));
  });
});

describe('rule 9c: a value past the end (overrun, at i)', () => {
  it('the last entry\'s length one past the end is overrun; an exact fit holds', () => {
    const over = concat(createV2Tlv(), tlvHeader(29, 3), Uint8Array.of(1, 2));
    assert.deepEqual(parse(t22(over)), tlvBad('overrun', 391, 166 + over.length));
    const fit = concat(createV2Tlv(), tlvHeader(29, 3), Uint8Array.of(1, 2, 3));
    assert.deepEqual(factsOf(t22(fit)).extensions, [...createV2Entries(), entry(29, 391, 3)]);
  });

  it("the TokenMetadata entry's length one past the end (the last entry): overrun at 234", () => {
    const meta = buildTokenMetadata();
    assert.deepEqual(parse(t22(withMeta(meta, meta.length + 1))), tlvBad('overrun', 234, 391));
  });

  it('a length of 0xffff: overrun', () => {
    assert.deepEqual(parse(t22(concat(tlvHeader(29, 0xffff), zeros(100)))), tlvBad('overrun', 166, 270));
  });

  it('c before d, e and f: an overrunning type 0, duplicate 18 and 18:65 are overrun', () => {
    assert.deepEqual(parse(t22(concat(tlvHeader(0, 5), zeros(2)))), tlvBad('overrun', 166, 172));
    const dup = concat(createV2Tlv(), tlvHeader(18, 64), zeros(10));
    assert.deepEqual(parse(t22(dup)), tlvBad('overrun', 391, 166 + dup.length));
    assert.deepEqual(parse(t22(concat(tlvHeader(18, 65), buildMetadataPointer()))), tlvBad('overrun', 166, 234));
  });
});

describe('rule 9d: type 0 (type-zero, at i; P27: stricter than the program, which stops reading there)', () => {
  it('0:0 alone, and after the create_v2 entries', () => {
    assert.deepEqual(parse(t22(tlvHeader(0, 0))), tlvBad('type-zero', 166, 170));
    assert.deepEqual(parse(t22(concat(createV2Tlv(), tlvHeader(0, 0)))), tlvBad('type-zero', 391, 395));
  });

  it('0:0 followed by a non-zero byte, by a whole entry, and 0:3 with its 3 bytes (P: stop at type 0 as the program does)', () => {
    assert.deepEqual(parse(t22(concat(createV2Tlv(), tlvHeader(0, 0), Uint8Array.of(1)))), tlvBad('type-zero', 391, 396));
    const hidden = concat(tlvHeader(0, 0), createV2Tlv());
    assert.deepEqual(parse(t22(hidden)), tlvBad('type-zero', 166, 166 + hidden.length));
    assert.deepEqual(parse(t22(concat(createV2Tlv(), tlvHeader(0, 3), Uint8Array.of(0, 0, 0)))), tlvBad('type-zero', 391, 398));
    assert.deepEqual(parse(t22(concat(createV2Tlv(), tlvHeader(0, 2), zeros(2), tlvHeader(29, 0)))), tlvBad('type-zero', 391, 401));
  });

  it('d before e and f: a second type 0 is still type-zero at the first; a type 0 of length 1 is no size refusal', () => {
    assert.deepEqual(parse(t22(concat(tlvHeader(0, 0), tlvHeader(0, 0)))), tlvBad('type-zero', 166, 174));
    assert.deepEqual(parse(t22(concat(tlvHeader(0, 1), zeros(1)))), tlvBad('type-zero', 166, 171));
  });
});

describe('rule 9e: a type seen before (duplicate, at the second entry)', () => {
  it('18 twice, 19 twice, 3 twice, 29 twice', () => {
    const d18 = concat(createV2Tlv(), tlvEntry(18, buildMetadataPointer()));
    assert.deepEqual(parse(t22(d18)), tlvBad('duplicate', 391, 166 + d18.length));
    const d19 = concat(createV2Tlv(), tlvEntry(19, buildTokenMetadata()));
    assert.deepEqual(parse(t22(d19)), tlvBad('duplicate', 391, 166 + d19.length));
    assert.deepEqual(parse(t22(concat(fixedEntry(3), fixedEntry(3)))), tlvBad('duplicate', 202, 238));
    assert.deepEqual(parse(t22(concat(tlvHeader(29, 0), tlvHeader(29, 0)))), tlvBad('duplicate', 170, 174));
  });

  it('types 29 and 285 ([29, 0] and [29, 1]) are two types, not a duplicate (the whole u16)', () => {
    const f = factsOf(t22(concat(tlvHeader(29, 0), concat(Uint8Array.of(29, 1), Uint8Array.of(0, 0)))));
    assert.deepEqual(f.extensions, [entry(29, 166, 0), entry(285, 170, 0)]);
  });

  it('e before f and h: a second 18 of the wrong size and a second, malformed 19 are duplicate', () => {
    const d18 = concat(createV2Tlv(), tlvEntry(18, zeros(63)));
    assert.deepEqual(parse(t22(d18)), tlvBad('duplicate', 391, 166 + d18.length));
    const d19 = concat(createV2Tlv(), tlvEntry(19, zeros(5)));
    assert.deepEqual(parse(t22(d19)), tlvBad('duplicate', 391, 166 + d19.length));
  });
});

describe("rule 9f: a fixed type's length is exactly its s.11 size (size, at i)", () => {
  it('each fixed type 1 to 28 (not 19) at its size is recorded; at size + 1 and size - 1 it is size', () => {
    for (const type of FIXED_TYPES) {
      const size = sizeOf(type);
      const ok = factsOf(t22(fixedEntry(type)));
      const value = type === 18 ? pointerValue('set', 'other') : null; // filler bytes: a non-zero authority and another address
      assert.deepEqual(ok.extensions, [entry(type, 166, size, value)], `type ${type} at ${size}`);
      assert.equal(ok.bytes, 170 + size);
      assert.deepEqual(parse(t22(fixedEntry(type, size + 1))), tlvBad('size', 166, 171 + size), `type ${type} at ${size + 1}`);
      if (size > 0) {
        assert.deepEqual(parse(t22(fixedEntry(type, size - 1))), tlvBad('size', 166, 169 + size), `type ${type} at ${size - 1}`);
      }
    }
  });

  it("18:63 and 18:65 in the create_v2 shape: size at 166 (the pointer one off)", () => {
    const meta = tlvEntry(19, buildTokenMetadata());
    const short = concat(tlvEntry(18, buildMetadataPointer().subarray(0, 63)), meta);
    assert.deepEqual(parse(t22(short)), tlvBad('size', 166, 390));
    const long = concat(tlvEntry(18, concat(buildMetadataPointer(), zeros(1))), meta);
    assert.deepEqual(parse(t22(long)), tlvBad('size', 166, 392));
  });

  it('a fixed type one off after the create_v2 entries: size at its own offset', () => {
    for (const type of [3, 7, 26]) {
      const tlv = concat(createV2Tlv(), fixedEntry(type, sizeOf(type) + 1));
      assert.deepEqual(parse(t22(tlv)), tlvBad('size', 391, 166 + tlv.length), `type ${type}`);
    }
  });
});

describe('rule 9g: MetadataPointer (18): authority at value bytes 0..32, metadata_address at 32..64 (s.15)', () => {
  const pointerOf = (o: Parameters<typeof buildMetadataPointer>[0], mint: Address = MINT): MetadataPointerValue | null => {
    const f = factsOf(t22(concat(tlvEntry(18, buildMetadataPointer(o)), tlvEntry(19, buildTokenMetadata({ mint })))), mint);
    const e = f.extensions[0];
    assert.ok(e !== undefined && e.type === 18);
    return e.value as MetadataPointerValue | null;
  };

  it('the two fields at their offsets (P: authority and address swapped)', () => {
    assert.deepEqual(pointerOf({ authority: null, address: MINT }), pointerValue('none', 'self'));
    assert.deepEqual(pointerOf({ authority: AUTHORITY, address: null }), pointerValue('set', 'none'));
    assert.deepEqual(pointerOf({ authority: MINT, address: null }), pointerValue('set', 'none'), 'the mint as the authority');
    assert.deepEqual(pointerOf({ authority: null, address: OTHER_MINT }), pointerValue('none', 'other'));
    assert.deepEqual(pointerOf({ authority: AUTHORITY, address: MINT }), pointerValue('set', 'self'));
    assert.deepEqual(pointerOf({ authority: AUTHORITY, address: AUTHORITY }), pointerValue('set', 'other'));
  });

  it('a MaybeNull is none only for 32 zero bytes: one non-zero byte, first or last, is set or other (P: a null address read as other)', () => {
    for (const i of [0, 15, 31]) {
      const k = zeros(32);
      k[i] = 1;
      assert.deepEqual(pointerOf({ authority: k, address: MINT }), pointerValue('set', 'self'), `authority byte ${i}`);
      assert.deepEqual(pointerOf({ authority: null, address: k }), pointerValue('none', 'other'), `address byte ${i}`);
    }
  });

  it('self only when equal to the mint asked for: one byte off is other, and the same bytes under another mint argument are other (P: self and other inverted)', () => {
    for (const i of [0, 31]) {
      const k = keyBytes(MINT);
      k[i] = (k[i] ?? 0) ^ 1;
      assert.deepEqual(pointerOf({ address: k }), pointerValue('none', 'other'), `byte ${i}`);
    }
    const f = factsOf(t22(createV2Tlv()), OTHER_MINT);
    assert.deepEqual(f.extensions[0]?.value, pointerValue('none', 'other'));
    assert.equal((f.extensions[1]?.value as TokenMetadataValue).mint, 'other');
  });

  it('a null address is none, even when the mint asked for is the zero key (none before self)', () => {
    const zeroMint = PROGRAMS.system;
    assert.deepEqual(pointerOf({ authority: null, address: null }, zeroMint), pointerValue('none', 'none'));
  });
});

describe('rule 9h: TokenMetadata (19), field by field (s.15; metadata-layout at the entry)', () => {
  const metaOf = (spec: MetadataSpec, mint: Address = MINT): TokenMetadataValue => {
    const f = factsOf(t22(withMeta(buildTokenMetadata(spec))), mint);
    const e = f.extensions[1];
    assert.ok(e !== undefined && e.type === 19 && e.at === 234);
    assert.equal(e.length, f.bytes - 238, 'the mint is 238 + n bytes (s.15)');
    return e.value as TokenMetadataValue;
  };
  const layout = (value: Uint8Array, len: number = value.length): Refusal => {
    const r = parse(t22(withMeta(value, len)));
    assert.ok(!r.ok);
    return r;
  };
  const layoutAt234 = (bytes: number): Refusal => tlvBad('metadata-layout', 234, bytes);

  it('update authority none and set; the metadata mint self and other (P: update authority inverted, the metadata mint ignored)', () => {
    assert.deepEqual(metaOf({}), metaValue());
    assert.deepEqual(metaOf({ updateAuthority: AUTHORITY }), metaValue({ updateAuthority: 'set' }));
    const one = zeros(32);
    one[31] = 1;
    assert.deepEqual(metaOf({ updateAuthority: one }), metaValue({ updateAuthority: 'set' }));
    assert.deepEqual(metaOf({ updateAuthority: MINT }), metaValue({ updateAuthority: 'set' }));
    assert.deepEqual(metaOf({ mint: OTHER_MINT }), metaValue({ mint: 'other' }));
    assert.deepEqual(metaOf({ mint: null }), metaValue({ mint: 'other' }), 'a zero metadata mint is another mint');
    assert.deepEqual(metaOf({ mint: AUTHORITY, updateAuthority: MINT }), metaValue({ mint: 'other', updateAuthority: 'set' }), 'the two keys not swapped');
  });

  it('the three lengths and the pair count, in bytes (P: characters counted)', () => {
    assert.deepEqual(metaOf({ name: 0, symbol: 0, uri: 0 }), metaValue({ nameBytes: 0, symbolBytes: 0, uriBytes: 0 }));
    assert.deepEqual(metaOf({ name: 20, symbol: 8, uri: 89 }), metaValue({ nameBytes: 20, symbolBytes: 8, uriBytes: 89 }));
    assert.deepEqual(
      metaOf({ name: 4, symbol: 2, uri: 30, pairs: [[4, 10], [0, 0], [7, 1]] }),
      metaValue({ nameBytes: 4, symbolBytes: 2, uriBytes: 30, extraPairs: 3 }),
    );
    const utf8 = new TextEncoder().encode(String.fromCodePoint(0xe9, 0x20ac, 0x1f600)); // 2 + 3 + 4 bytes, 3 code points
    assert.equal(utf8.length, 9);
    assert.deepEqual(metaOf({ name: utf8, symbol: Uint8Array.of(0xef, 0xbb, 0xbf, 0x61), uri: Uint8Array.of(0) }), metaValue({ nameBytes: 9, symbolBytes: 4, uriBytes: 1 }), 'multi-byte UTF-8, a BOM and a NUL are valid');
  });

  it("s.17.6's shapes: 19:153 (391 bytes) and 19:187 (425 bytes)", () => {
    assert.deepEqual(parse(accountOf(createV2Spec())), { ok: true, facts: facts() });
    assert.deepEqual(parse(accountOf(createV2Spec({ metadata: CREATE_V2_425_META }))), {
      ok: true,
      facts: facts({ bytes: 425, extensions: createV2Entries(metaValue({ nameBytes: 10, symbolBytes: 8, uriBytes: 89 }), 187) }),
    });
    assert.equal(metadataLength(10, 8, 89), 187);
  });

  it('the TLV length is exactly the formula: one or four trailing bytes, and a length one short (P: the formula off by one, a trailing byte accepted)', () => {
    assert.deepEqual(layout(buildTokenMetadata({ trailing: zeros(1) })), layoutAt234(392));
    assert.deepEqual(layout(buildTokenMetadata({ trailing: Uint8Array.of(1, 2, 3, 4) })), layoutAt234(395));
    const meta = buildTokenMetadata();
    assert.deepEqual(layout(meta.subarray(0, meta.length - 1)), layoutAt234(390), 'the value one short');
    const shortLen = concat(withMeta(meta, meta.length - 1));
    assert.deepEqual(parse(t22(shortLen)), layoutAt234(391), 'the length one short, the byte left behind');
    const pairs = buildTokenMetadata({ pairs: [[3, 3]] });
    assert.deepEqual(layout(concat(pairs, zeros(1))), layoutAt234(391 + 14 + 1), 'with a pair');
  });

  it('a value shorter than 80 bytes (0, 1, 32, 63, 64, 79): metadata-layout', () => {
    for (const n of [0, 1, 32, 63, 64, 68, 79]) {
      assert.deepEqual(layout(zeros(n)), layoutAt234(238 + n), String(n));
    }
  });

  it('exactly 80 zero bytes holds: no update authority, a zero mint (other), empty strings, no pairs', () => {
    assert.deepEqual(metaOf({ updateAuthority: null, mint: null, name: 0, symbol: 0, uri: 0 }), metaValue({ mint: 'other', nameBytes: 0, symbolBytes: 0, uriBytes: 0 }));
  });

  it('a string length past the bytes left: name, symbol and uri, by one, and 2^31 and 2^32 - 1 (P: a length unchecked or read signed)', () => {
    const meta = buildTokenMetadata();
    // left after each length field: name at 64 (153 - 68 = 85 left), symbol at 71 (153 - 75 = 78), uri at 78 (153 - 82 = 71)
    for (const [field, at, left] of [
      ['name', 64, 85],
      ['symbol', 71, 78],
      ['uri', 78, 71],
    ] as const) {
      for (const v of [left + 1, 2 ** 31, U32_MAX]) {
        assert.deepEqual(layout(patch32(meta, at, v)), layoutAt234(391), `${field} ${v}`);
      }
    }
    assert.deepEqual(layout(patch32(meta, 78, 71)), layoutAt234(391), 'the uri swallowing the pair count');
  });

  it('the pair count: holds at (bytes left) / 8, refused above it before any loop, and at 2^31 and 2^32 - 1 (P: unbounded or signed)', () => {
    const two = buildTokenMetadata({ pairs: [[0, 0], [0, 0]] }); // 16 bytes after the count
    assert.deepEqual(metaOf({ pairs: [[0, 0], [0, 0]] }), metaValue({ extraPairs: 2 }));
    const countAt = 64 + 7 + 7 + 71;
    assert.equal(countAt, 149);
    for (const v of [3, 2 ** 31, U32_MAX]) {
      assert.deepEqual(layout(patch32(two, countAt, v)), layoutAt234(238 + two.length), String(v));
    }
    const none = buildTokenMetadata();
    for (const v of [1, U32_MAX]) {
      assert.deepEqual(layout(patch32(none, countAt, v)), layoutAt234(391), `no bytes left, count ${v}`);
    }
  });

  it("a pair's key or value past its end", () => {
    const one = buildTokenMetadata({ pairs: [[5, 5]] }); // count at 149, key length at 153, value length at 162
    assert.deepEqual(metaOf({ pairs: [[5, 5]] }), metaValue({ extraPairs: 1 }));
    assert.deepEqual(layout(patch32(one, 153, 255)), layoutAt234(238 + one.length), 'the key');
    assert.deepEqual(layout(patch32(one, 162, 6)), layoutAt234(238 + one.length), 'the value by one');
    assert.deepEqual(layout(patch32(one, 162, U32_MAX)), layoutAt234(238 + one.length), 'the value by 2^32 - 1');
  });

  it('invalid UTF-8 in the name, symbol, uri, a pair\'s key and a pair\'s value (P: invalid UTF-8 accepted)', () => {
    const bad: readonly Uint8Array[] = [
      Uint8Array.of(0x80),
      Uint8Array.of(0x61, 0xff),
      Uint8Array.of(0xc0, 0x80), // an overlong NUL
      Uint8Array.of(0xed, 0xa0, 0x80), // a surrogate
      Uint8Array.of(0xf4, 0x90, 0x80, 0x80), // above U+10FFFF
      Uint8Array.of(0x61, 0xc3), // cut short at the end
    ];
    for (const b of bad) {
      for (const spec of [{ name: b }, { symbol: b }, { uri: b }, { pairs: [[b, 3]] }, { pairs: [[3, b]] }] as MetadataSpec[]) {
        const value = buildTokenMetadata(spec);
        assert.deepEqual(layout(value), layoutAt234(238 + value.length), `${show([...b])} in ${Object.keys(spec).join()}`);
      }
    }
  });

  it('each string is checked alone: a character split between the name and the symbol is invalid', () => {
    const value = buildTokenMetadata({ name: Uint8Array.of(0x61, 0xe2, 0x82), symbol: Uint8Array.of(0xac, 0x62) });
    assert.deepEqual(layout(value), layoutAt234(238 + value.length));
  });

  it('the loop goes on after a 19 at i + 4 + len: 19 then 29:0 gives three entries', () => {
    const f = factsOf(t22(concat(createV2Tlv(), tlvHeader(29, 0))));
    assert.deepEqual(f.extensions, [...createV2Entries(), entry(29, 391, 0)]);
  });
});

describe('rule 9i and 9j: unknown types and the other known types are recorded with value null', () => {
  it('the jsonParsed trap: the create_v2 shape plus 29:0 is recorded (never dropped)', () => {
    assert.deepEqual(parse(accountOf(unknownTypeSpec())), { ok: true, facts: facts({ bytes: 395, extensions: [...createV2Entries(), entry(29, 391, 0)] }) });
  });

  it('types 29, 30, 255, 256, 4096 and 65535, of length 0 and 5', () => {
    for (const type of [29, 30, 255, 256, 4096, 65_535]) {
      for (const len of [0, 5]) {
        const f = factsOf(t22(concat(tlvEntry(type, filler(len, 3)), createV2Tlv())));
        assert.deepEqual(f.extensions, [entry(type, 166, len), entry(18, 170 + len, 64, pointerValue('none', 'self')), entry(19, 238 + len, 153, metaValue())], `${type}:${len}`);
      }
    }
  });

  it('a malformed area behind an unknown type is still refused', () => {
    assert.deepEqual(parse(t22(concat(tlvHeader(29, 0), zeros(2)))), tlvBad('header', 170, 172));
    assert.deepEqual(parse(t22(concat(tlvHeader(29, 0), tlvHeader(0, 0)))), tlvBad('type-zero', 170, 174));
    assert.deepEqual(parse(t22(concat(tlvHeader(29, 1), zeros(1), tlvHeader(3, 1), zeros(1)))), tlvBad('size', 171, 176));
  });

  it('known types are recorded with value null, whatever their value (7 and 27 of length 0; 3, 6, 12 and 14)', () => {
    const f = factsOf(t22(concat(fixedEntry(7), fixedEntry(27), tlvEntry(3, keyBytes(AUTHORITY)), tlvEntry(6, Uint8Array.of(2)), tlvEntry(12, zeros(32)), fixedEntry(14))));
    assert.deepEqual(f.extensions, [entry(7, 166, 0), entry(27, 170, 0), entry(3, 174, 32), entry(6, 210, 1), entry(12, 215, 32), entry(14, 251, 64)]);
  });
});

describe('the u16 fields are little-endian (P: read big-endian, or the low byte only)', () => {
  it('type bytes [0x12, 0x01] are type 274, not 18; [0, 18] is 4608', () => {
    const t274 = concat(Uint8Array.of(0x12, 0x01), Uint8Array.of(64, 0), buildMetadataPointer(), tlvEntry(19, buildTokenMetadata()));
    assert.deepEqual(factsOf(t22(t274)).extensions, [entry(274, 166, 64), entry(19, 234, 153, metaValue())]);
    const t4608 = concat(Uint8Array.of(0, 18), Uint8Array.of(0, 0));
    assert.deepEqual(factsOf(t22(t4608)).extensions, [entry(4608, 166, 0)]);
  });

  it('a length of bytes [5, 1] is 261', () => {
    const f = factsOf(t22(concat(Uint8Array.of(29, 0, 5, 1), filler(261))));
    assert.deepEqual(f.extensions, [entry(29, 166, 261)]);
  });

  it('the create_v2 pointer header written big-endian is type 4608 of length 16384: overrun', () => {
    const be = concat(Uint8Array.of(0, 18, 0, 64), buildMetadataPointer(), tlvEntry(19, buildTokenMetadata()));
    assert.deepEqual(parse(t22(be)), tlvBad('overrun', 166, 391));
  });
});

// ---------------------------------------------------------------- rule 10 and the facts

describe('rule 10: the facts (no address in them)', () => {
  it('the pump create_v2 shape, exactly', () => {
    assert.deepEqual(parse(accountOf(createV2Spec())), { ok: true, facts: facts() });
  });

  it('no address, authority or metadata text in any result: only lengths, Presences and self/other', () => {
    const shapes: MintSpec[] = [createV2Spec(), pyusdShapeSpec(), usdcShapeSpec(), createV2Spec({ metadata: { updateAuthority: AUTHORITY, pairs: [[6, 40]] }, pointer: { authority: authorityKey(3), address: OTHER_MINT } })];
    for (const spec of shapes) {
      const r = parse(accountOf(spec));
      assert.ok(r.ok);
      assert.doesNotThrow(() => assertNoAddress(r, [], 'mint-facts'));
      const text = show(r);
      for (const a of [MINT, OTHER_MINT, AUTHORITY]) {
        assert.ok(!text.includes(a), 'no key in the result');
      }
    }
  });
});

// ---------------------------------------------------------------- s.17.6's fixtures, the parse

describe("s.17.6's fixtures, the parse (the checks are in policy-mint.test.ts)", () => {
  it('pump create_v2 at 391 and 425 bytes; the mayhem one at 2e15', () => {
    assert.deepEqual(parse(accountOf(createV2Spec())), { ok: true, facts: facts() });
    assert.equal(factsOf(accountOf(createV2Spec({ metadata: CREATE_V2_425_META }))).bytes, 425);
    assert.deepEqual(parse(accountOf(createV2Spec({ supply: MAYHEM_SUPPLY }))), { ok: true, facts: facts({ supply: MAYHEM_SUPPLY as TokenUnits }) });
  });

  it('legacy pump (the Fartcoin shape): SPL, 82 bytes, tags 0, an old mint-authority body', () => {
    assert.deepEqual(parse(accountOf(legacyPumpSpec())), { ok: true, facts: facts({ program: 'spl', bytes: 82, extensions: [] }) });
  });

  it('old revoked Token-2022: the create_v2 facts exactly (the bodies never read)', () => {
    assert.deepEqual(parse(accountOf(oldRevokedT22Spec())), { ok: true, facts: facts() });
  });

  it('the 357-byte end: header at 355; the Multisig size: base', () => {
    assert.deepEqual(parse(accountOf(end357Spec())), tlvBad('header', 355, 357));
    assert.deepEqual(parse(accountOf(multisig355Spec())), base(355));
  });

  it('the USDC and TUCAT authority shapes', () => {
    assert.deepEqual(parse(accountOf(usdcShapeSpec())), { ok: true, facts: facts({ program: 'spl', bytes: 82, extensions: [], mintAuthority: 'set', freezeAuthority: 'set' }) });
    assert.deepEqual(parse(accountOf(tucatShapeSpec())), { ok: true, facts: facts({ program: 'spl', bytes: 82, extensions: [], freezeAuthority: 'set' }) });
  });

  it('the PYUSD TLV shape: 866 bytes, eight entries in TLV order', () => {
    assert.deepEqual(parse(accountOf(pyusdShapeSpec())), {
      ok: true,
      facts: facts({
        bytes: 866,
        supply: 123_456_789_000n as TokenUnits,
        mintAuthority: 'set',
        freezeAuthority: 'set',
        extensions: [
          entry(3, 166, 32),
          entry(12, 202, 32),
          entry(1, 238, 108),
          entry(4, 350, 65),
          entry(16, 419, 129),
          entry(14, 552, 64),
          entry(18, 620, 64, pointerValue('set', 'self')),
          entry(19, 688, 174, metaValue({ updateAuthority: 'set', nameBytes: 10, symbolBytes: 5, uriBytes: 79 })),
        ],
      }),
    });
  });

  it('the BERN TLV shape (278 bytes, 1:108), the permanent delegate, default-frozen, the unknown type', () => {
    assert.deepEqual(parse(accountOf(bernShapeSpec())), { ok: true, facts: facts({ bytes: 278, extensions: [entry(1, 166, 108)] }) });
    assert.deepEqual(parse(accountOf(permanentDelegateSpec())), { ok: true, facts: facts({ bytes: 202, extensions: [entry(12, 166, 32)] }) });
    assert.deepEqual(parse(accountOf(permanentDelegateSpec(true))), { ok: true, facts: facts({ bytes: 427, extensions: [...createV2Entries(), entry(12, 391, 32)] }) });
    assert.deepEqual(parse(accountOf(defaultFrozenSpec())), { ok: true, facts: facts({ bytes: 171, freezeAuthority: 'set', extensions: [entry(6, 166, 1)] }) });
    assert.deepEqual(parse(accountOf(unknownTypeSpec())), { ok: true, facts: facts({ bytes: 395, extensions: [...createV2Entries(), entry(29, 391, 0)] }) });
  });

  it('malformed areas, each to its why and at', () => {
    const meta = buildTokenMetadata();
    const cases: readonly (readonly [string, Account, Refusal])[] = [
      ['padding at 82', accountOf(createV2Spec({ padding: [[82, 1]] })), tlvBad('padding', 82, 391)],
      ['padding at 164', accountOf(createV2Spec({ padding: [[164, 1]] })), tlvBad('padding', 164, 391)],
      ['166 bytes', accountOf({ tlv: zeros(0) }), tlvBad('empty', null, 166)],
      ['a 1-byte tail', accountOf(createV2Spec({ trailing: zeros(1) })), tlvBad('header', 391, 392)],
      ['a 2-byte tail', accountOf(createV2Spec({ trailing: zeros(2) })), tlvBad('header', 391, 393)],
      ['a 3-byte tail', accountOf(createV2Spec({ trailing: zeros(3) })), tlvBad('header', 391, 394)],
      ['an overrun by 1', t22(withMeta(meta, meta.length + 1)), tlvBad('overrun', 234, 391)],
      ['0:0', t22(concat(createV2Tlv(), tlvHeader(0, 0))), tlvBad('type-zero', 391, 395)],
      ['0:0 and a non-zero byte', t22(concat(createV2Tlv(), tlvHeader(0, 0), Uint8Array.of(7))), tlvBad('type-zero', 391, 396)],
      ['18 twice', t22(concat(createV2Tlv(), tlvEntry(18, buildMetadataPointer()))), tlvBad('duplicate', 391, 459)],
      ['18:63', t22(concat(tlvEntry(18, zeros(63)), tlvEntry(19, meta))), tlvBad('size', 166, 390)],
      ['18:65', t22(concat(tlvEntry(18, zeros(65)), tlvEntry(19, meta))), tlvBad('size', 166, 392)],
      ['a string past its end', t22(withMeta(patch32(meta, 64, 86))), tlvBad('metadata-layout', 234, 391)],
      ['one trailing byte', t22(withMeta(concat(meta, zeros(1)))), tlvBad('metadata-layout', 234, 392)],
      ['a pair count of 2^32 - 1', t22(withMeta(patch32(meta, 149, U32_MAX))), tlvBad('metadata-layout', 234, 391)],
      ['invalid UTF-8 in the name', t22(withMeta(buildTokenMetadata({ name: Uint8Array.of(0x61, 0xff, 0x62) }))), tlvBad('metadata-layout', 234, 391)],
      ['invalid UTF-8 in the uri', t22(withMeta(buildTokenMetadata({ uri: concat(filler(10), Uint8Array.of(0xc3)) }))), tlvBad('metadata-layout', 234, 335)],
      ['invalid UTF-8 in a pair value', t22(withMeta(buildTokenMetadata({ pairs: [[3, Uint8Array.of(0x80)]] }))), tlvBad('metadata-layout', 234, 403)],
      ['33 entries', t22(manyEntries(33)), tlvBad('too-many', 511, 515)],
    ];
    for (const [what, account, want] of cases) {
      assert.deepEqual(parse(account), want, what);
    }
  });

  it('loose base bytes: is_initialized 2, a COption tag 2 and a tag [1,0,0,1]: base', () => {
    assert.deepEqual(parse(accountOf(createV2Spec({ isInitialized: 2 }))), base(391));
    assert.deepEqual(parse(accountOf(createV2Spec({ tags: { mint: 2 } }))), base(391));
    assert.deepEqual(parse(accountOf(createV2Spec({ tags: { freeze: 0x0100_0001 } }))), base(391));
    assert.deepEqual(parse(accountOf({ ...legacyPumpSpec(), tags: { mint: 0x0100_0001 } })), base(82));
  });

  it('every fixture key is synthetic and canonical (the shapes carry no real key)', () => {
    for (const a of [MINT, OTHER_MINT, AUTHORITY, authorityKey(13)]) {
      assert.equal(address(a), a);
    }
    assert.notEqual(SPL_ID, T22_ID);
  });
});
