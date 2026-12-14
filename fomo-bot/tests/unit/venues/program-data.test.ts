// venues/program-data.ts, step 3e-2 (PHASE3_DESIGN s.18.1's program-data block, s.18.3's decodeProgramData rule, s.18.14;
// VERIFIED_FACTS s.14 "C67: the six ProgramData PDAs" and s.17 "Deploy slots ..." and "ProgramData authority: judge by
// the tag, never the body"), and venues/pda.ts's new export UPGRADEABLE_LOADER. Written from the design text before the
// code exists (D14). Every account here is built from its fields at run time: the tag u32 LE at 0..4, the deploy slot
// u64 LE at 4..12, the Option authority (tag byte at 12, 32-byte body at 13..45). The authority bodies are synthetic
// (pool-fixtures.ts's synthBytes), never the real upgrade authorities VERIFIED_FACTS s.17 names (D13); the program
// ids, the ProgramData PDAs and the slots are public (VERIFIED_FACTS s.14, s.17). Each test names the planted bug it
// aims at (P: ...), as s.18.13's 3e-2 row lists them.
//
// The rule (s.18.3), in this order, the first that fails decides: owner not UPGRADEABLE_LOADER: `owner`; `data` not
// exactly 45 bytes, `space` under 45, the u32 LE at 0 not 3, the Option tag at 12 not 0 or 1: `layout`; else the u64 LE
// at 4..12 as the slot, and the authority 'none' or 'set' by the tag byte alone (its 32 bytes never read).
//
// Readings of points the text leaves open (each named where it is tested):
// - R1, `space` must be a whole number (Number.isSafeInteger) of at least 45: a string, a bigint, NaN, Infinity, a
//   fraction, null or undefined is `layout` (stricter: "under 45" read on a number only; a loose `space < 45` would
//   let NaN and '100' through);
// - R2, a u64 at 4..12 above 2^63 - 1 is `layout`: the result's `slot` is a Slot, which core/solana.ts bounds at
//   2^63 - 1 (stricter than returning a value the Slot type refuses);
// - R3, a hostile account (null, a throwing getter, a throwing proxy, data that is not a Uint8Array or cannot be
//   copied) is `{ok: false}` and never a throw: `layout` when the owner reads as the loader, `owner` or `layout` when
//   the owner itself cannot be read (both refuse);
// - R4, `owner`, `space` and `data` are each read at most once (as s.18.5 rule 1 and mint.ts: nothing can answer one
//   thing to a check and another to a read);
// - R5, the owner is compared as the exact string: a String object or another type is `owner`.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Account } from '../../../src/chain/decode.ts';
import { assertNoAddress } from '../../../src/core/redact.ts';
import { address, type Address, type Slot } from '../../../src/core/solana.ts';
import type { Lamports } from '../../../src/core/units.ts';
import * as programDataFile from '../../../src/venues/program-data.ts';
import { PROGRAM_DATA_RULES, decodeProgramData, type ProgramDataParse } from '../../../src/venues/program-data.ts';
import { UPGRADEABLE_LOADER, findPda, programDataPda } from '../../../src/venues/pda.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import { bytesOf as addressBytes, synthBytes, synthKey } from '../ingest/pool-fixtures.ts';
import { throwingAt, throwingProxy } from '../safety/holder-fixtures.ts';

// ---------------------------------------------------------------- the types (s.18.1): pinned by tsc

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type ContractParse = { readonly ok: true; readonly slot: Slot; readonly authority: 'none' | 'set' } | { readonly ok: false; readonly why: 'owner' | 'layout' };
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<Parameters<typeof decodeProgramData>, [Account]>,
  true satisfies Same<ReturnType<typeof decodeProgramData>, ProgramDataParse>,
  true satisfies Same<ProgramDataParse, ContractParse>,
  true satisfies Same<typeof UPGRADEABLE_LOADER, Address>,
];

// ---------------------------------------------------------------- fixtures

/** VERIFIED_FACTS s.14: the upgradeable loader, written out here (venues/pda.ts's constant is compared with it). */
const LOADER_TEXT = 'BPFLoaderUpgradeab1e11111111111111111111111';
const LOADER: Address = address(LOADER_TEXT);
const U64_MAX = (1n << 64n) - 1n;
const I63_MAX = (1n << 63n) - 1n;
/** The salt of synthBytes for these tests (pool-fixtures.ts 1 to 4, holder-fixtures.ts 20 to 24, mint-fixtures.ts 40 to 42). */
const PD_SALT = 70;

/** VERIFIED_FACTS s.17's first and C92 rows: each ProgramData, its full length (`space` under a 45-byte slice) and slot. */
const LIVE = Object.freeze([
  { what: 'pump.fun', program: PROGRAMS.pump, pda: address('B5MvUwXdiW1NMM6QFFD3ssPKBujD4zMohncbM73Z2BQu'), space: 10_485_760, slot: 477_469_970n },
  { what: 'PumpSwap', program: PROGRAMS.pumpswap, pda: address('6naEzKeUuFh1Jeeu51NXQgr5qkXgXtc9WKNct4xynVJc'), space: 10_485_760, slot: 477_469_907n },
  { what: 'pump fees', program: PROGRAMS['pump-fees'], pda: address('75Uu23mqWBb8LM8vDppqC1mQAnCcBuLXhVaDezVMQLRw'), space: 948_989, slot: 471_854_409n },
  { what: 'Token-2022', program: PROGRAMS['token-2022'], pda: address('DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY'), space: 1_382_061, slot: 460_497_271n },
]);

interface PdSpec {
  /** The u32 at 0..4 (3 by default), or its four bytes. */
  readonly tag?: number | readonly [number, number, number, number];
  readonly slot?: bigint;
  /** The Option tag byte at 12 (1 by default). */
  readonly option?: number;
  /** The 32 bytes at 13..45: synthetic by default under tag 1, zero under tag 0. */
  readonly body?: Uint8Array;
  /** The length of the data (45 by default): cut or padded with zeros. */
  readonly length?: number;
}

function pdBytes(s: PdSpec = {}): Uint8Array {
  const d = new Uint8Array(Math.max(45, s.length ?? 45));
  const view = new DataView(d.buffer);
  const tag = s.tag ?? 3;
  if (typeof tag === 'number') {
    view.setUint32(0, tag, true);
  } else {
    d.set(tag, 0);
  }
  view.setBigUint64(4, s.slot ?? 477_469_970n, true);
  const option = s.option ?? 1;
  d[12] = option;
  d.set(s.body ?? (option === 0 ? new Uint8Array(32) : synthBytes(0, PD_SALT)), 13);
  return d.slice(0, s.length ?? 45);
}

function pdAccount(data: Uint8Array, o: { readonly owner?: unknown; readonly space?: unknown } = {}): Account {
  return Object.freeze({
    lamports: 1_141_440n as Lamports,
    owner: (o.owner === undefined ? LOADER : o.owner) as Address,
    executable: false,
    rentEpoch: U64_MAX,
    space: (o.space === undefined ? 10_485_760 : o.space) as number,
    data,
  });
}

const show = (v: unknown): string => {
  try {
    return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? '<undefined>' : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x));
  } catch {
    return typeof v;
  }
};

/** decodeProgramData, never a throw, the result frozen and of the contract's exact shape, no address in it. */
function decode(a: unknown): ProgramDataParse {
  let r: ProgramDataParse | undefined;
  assert.doesNotThrow(() => {
    r = decodeProgramData(a as Account);
  }, 'decodeProgramData never throws');
  assert.ok(r !== undefined && typeof r === 'object' && r !== null);
  assert.ok(Object.isFrozen(r), `a frozen result: ${show(r)}`);
  if (r.ok === true) {
    assert.deepEqual(Object.keys(r).sort(), ['authority', 'ok', 'slot'], show(r));
    assert.equal(typeof r.slot, 'bigint');
    assert.ok(r.slot >= 0n && r.slot <= I63_MAX, 'a Slot (R2)');
    assert.ok(r.authority === 'none' || r.authority === 'set', show(r));
  } else {
    assert.equal(r.ok, false);
    assert.deepEqual(Object.keys(r).sort(), ['ok', 'why'], show(r));
    assert.ok(r.why === 'owner' || r.why === 'layout', show(r));
  }
  assert.doesNotThrow(() => assertNoAddress(r, [], 'program-data'), `no address in ${show(r)}`);
  return r;
}

const ok = (slot: bigint, authority: 'none' | 'set'): ProgramDataParse => ({ ok: true, slot: slot as Slot, authority });
const refused = (why: 'owner' | 'layout'): ProgramDataParse => ({ ok: false, why });
const LAYOUT = refused('layout');
const OWNER = refused('owner');

// ---------------------------------------------------------------- constants

describe('PROGRAM_DATA_RULES and UPGRADEABLE_LOADER (s.18.1; VERIFIED_FACTS s.14)', () => {
  it('the types of s.18.1 hold (tsc)', () => {
    assert.equal(TYPES_PINNED.length, 4);
  });

  it('PROGRAM_DATA_RULES is { tag: 3, slotAt: 4, optionAt: 12, bytes: 45 }, frozen (P: any value changed)', () => {
    assert.deepEqual({ ...PROGRAM_DATA_RULES }, { tag: 3, slotAt: 4, optionAt: 12, bytes: 45 });
    assert.ok(Object.isFrozen(PROGRAM_DATA_RULES));
  });

  it('the file exports exactly PROGRAM_DATA_RULES and decodeProgramData at run time', () => {
    assert.deepEqual(Object.keys(programDataFile).sort(), ['PROGRAM_DATA_RULES', 'decodeProgramData']);
  });

  it("UPGRADEABLE_LOADER is the loader's id, and programDataPda is still [program] under it (the value unchanged)", () => {
    assert.equal(UPGRADEABLE_LOADER, LOADER_TEXT);
    for (const l of LIVE) {
      assert.equal(programDataPda(l.program), l.pda, l.what);
      assert.equal(findPda([addressBytes(l.program)], UPGRADEABLE_LOADER).address, l.pda, `${l.what}: [program id] under UPGRADEABLE_LOADER`);
    }
  });
});

// ---------------------------------------------------------------- the four live shapes

describe('decodeProgramData on the shapes VERIFIED_FACTS s.17 read (C92): tag 3, the slot, authority tag 1', () => {
  for (const l of LIVE) {
    it(`${l.what}: 45 bytes under a slice, space ${l.space}: ok, slot ${l.slot}, authority set`, () => {
      assert.deepEqual(decode(pdAccount(pdBytes({ slot: l.slot }), { space: l.space })), ok(l.slot, 'set'));
    });
  }

  it("Metaplex's shape (s.17: tag 0 with a non-zero body at 13..45): authority none, by the tag byte alone", () => {
    const body = synthBytes(1, PD_SALT);
    assert.ok(body.some((b) => b !== 0));
    assert.deepEqual(decode(pdAccount(pdBytes({ slot: 380_725_176n, option: 0, body }), { space: 794_036 })), ok(380_725_176n, 'none'));
  });

  it("SPL Token's shape (tag 0, a zero body): authority none", () => {
    assert.deepEqual(decode(pdAccount(pdBytes({ slot: 419_472_000n, option: 0 }), { space: 108_645 })), ok(419_472_000n, 'none'));
  });
});

// ---------------------------------------------------------------- the authority

describe("the authority: 'none' or 'set' by the byte at 12 alone; its 32 bytes are never read (s.18.3, s.18.14)", () => {
  it('tag 0 with a zero body: none; tag 0 with a non-zero body: none (P: the body read)', () => {
    assert.deepEqual(decode(pdAccount(pdBytes({ option: 0, body: new Uint8Array(32) }))), ok(477_469_970n, 'none'));
    assert.deepEqual(decode(pdAccount(pdBytes({ option: 0, body: synthBytes(2, PD_SALT) }))), ok(477_469_970n, 'none'));
    assert.deepEqual(decode(pdAccount(pdBytes({ option: 0, body: new Uint8Array(32).fill(0xff) }))), ok(477_469_970n, 'none'));
  });

  it('tag 1 with a zero body: set (the tag decides, not the body); tag 1 with a key: set', () => {
    assert.deepEqual(decode(pdAccount(pdBytes({ option: 1, body: new Uint8Array(32) }))), ok(477_469_970n, 'set'));
    assert.deepEqual(decode(pdAccount(pdBytes({ option: 1, body: synthBytes(3, PD_SALT) }))), ok(477_469_970n, 'set'));
  });

  it('two accounts that differ only in 13..45 decode alike, under tag 0 and tag 1', () => {
    for (const option of [0, 1]) {
      const a = decode(pdAccount(pdBytes({ option, body: synthBytes(4, PD_SALT) })));
      const b = decode(pdAccount(pdBytes({ option, body: synthBytes(5, PD_SALT) })));
      assert.deepEqual(a, b, `option ${option}`);
    }
  });

  it('the Option tag 2, 3 and 255 is layout (P: Option tag 2 accepted, any non-zero read as set)', () => {
    for (const option of [2, 3, 255]) {
      assert.deepEqual(decode(pdAccount(pdBytes({ option }))), LAYOUT, `option ${option}`);
    }
  });
});

// ---------------------------------------------------------------- the slot

describe('the slot: the u64 LITTLE-endian at 4..12 (s.18.3; P: read big-endian)', () => {
  it('bytes 08 07 06 05 04 03 02 01 read as 0x0102030405060708, not 0x0807060504030201', () => {
    const d = pdBytes();
    d.set([8, 7, 6, 5, 4, 3, 2, 1], 4);
    const r = decode(pdAccount(d));
    assert.deepEqual(r, ok(0x0102030405060708n, 'set'));
    assert.notDeepEqual(r, ok(0x0807060504030201n, 'set'));
  });

  it('the four DEPLOY_SLOTS values round-trip, and so do 0, 1, 2^32 and 2^63 - 1', () => {
    for (const slot of [...LIVE.map((l) => l.slot), 0n, 1n, 1n << 32n, I63_MAX]) {
      assert.deepEqual(decode(pdAccount(pdBytes({ slot }))), ok(slot, 'set'), String(slot));
    }
  });

  it('only bytes 4..12: a byte changed at 3 or 12 is no slot change (the slot is not read one byte off)', () => {
    const base = pdBytes({ slot: 477_469_970n });
    assert.deepEqual(decode(pdAccount(base)), ok(477_469_970n, 'set'));
    const d = base.slice();
    d[12] = 0; // the Option tag: none, the slot unchanged
    assert.deepEqual(decode(pdAccount(d)), ok(477_469_970n, 'none'));
    const e = base.slice();
    e[11] = 0x01; // the slot's top byte
    assert.deepEqual(decode(pdAccount(e)), ok(477_469_970n + (1n << 56n), 'set'));
  });

  it('R2: a u64 above 2^63 - 1 is layout (2^63, 2^64 - 1)', () => {
    for (const slot of [1n << 63n, U64_MAX]) {
      assert.deepEqual(decode(pdAccount(pdBytes({ slot }))), LAYOUT, String(slot));
    }
  });
});

// ---------------------------------------------------------------- the tag, the length, `space`

describe('the layout: the tag u32 3, exactly 45 bytes, `space` at least 45 (s.18.3)', () => {
  it('the tag u32 LE 2, 4, 0 and 1 is layout; 3 decodes (P: tag 2 or 4 accepted)', () => {
    for (const tag of [0, 1, 2, 4, 0xffff_ffff]) {
      assert.deepEqual(decode(pdAccount(pdBytes({ tag }))), LAYOUT, `tag ${tag}`);
    }
    assert.equal(decode(pdAccount(pdBytes({ tag: 3 }))).ok, true);
  });

  it('the whole u32 is compared: 03 00 00 01, 03 00 01 00 and 03 01 00 00 are layout (P: byte 0 only)', () => {
    for (const tag of [
      [3, 0, 0, 1],
      [3, 0, 1, 0],
      [3, 1, 0, 0],
    ] as const) {
      assert.deepEqual(decode(pdAccount(pdBytes({ tag }))), LAYOUT, show(tag));
    }
  });

  it('44 and 46 bytes are layout, 45 decodes (P: 44 or 46 accepted)', () => {
    assert.deepEqual(decode(pdAccount(pdBytes({ length: 44 }))), LAYOUT, '44');
    assert.deepEqual(decode(pdAccount(pdBytes({ length: 46 }))), LAYOUT, '46');
    assert.deepEqual(decode(pdAccount(pdBytes({ length: 45 }))), ok(477_469_970n, 'set'), '45');
    for (const length of [0, 12, 36]) {
      assert.deepEqual(decode(pdAccount(pdBytes({ length }))), LAYOUT, `${length}`);
    }
  });

  it('the program account itself (36 bytes, tag 2) is layout', () => {
    const d = new Uint8Array(36);
    d[0] = 2;
    d.set(synthBytes(6, PD_SALT), 4);
    assert.deepEqual(decode(pdAccount(d, { space: 36 })), LAYOUT);
  });

  it('a whole account read without a slice (45 bytes of a longer account are fine; 46 or more data bytes are not)', () => {
    assert.deepEqual(decode(pdAccount(pdBytes({ length: 1_000 }), { space: 1_000 })), LAYOUT);
  });

  it('`space` 44 is layout; 45 and the live lengths decode (P: `space` ignored)', () => {
    assert.deepEqual(decode(pdAccount(pdBytes(), { space: 44 })), LAYOUT);
    assert.deepEqual(decode(pdAccount(pdBytes(), { space: 0 })), LAYOUT);
    assert.equal(decode(pdAccount(pdBytes(), { space: 45 })).ok, true);
    for (const l of LIVE) {
      assert.equal(decode(pdAccount(pdBytes(), { space: l.space })).ok, true, l.what);
    }
  });

  it('R1: a `space` that is not a whole number is layout (a string, a bigint, NaN, Infinity, a fraction, null, undefined)', () => {
    for (const space of ['45', '10485760', 45n, Number.NaN, Number.POSITIVE_INFINITY, 45.5, -1, null, { valueOf: (): number => 45 }]) {
      assert.deepEqual(decode({ ...pdAccount(pdBytes()), space }), LAYOUT, show(space));
    }
    const { space: _s, ...noSpace } = pdAccount(pdBytes());
    assert.deepEqual(decode(noSpace), LAYOUT, 'no space');
  });
});

// ---------------------------------------------------------------- the owner and the order

describe('the owner, checked first (s.18.3; P: the owner not checked)', () => {
  it('any owner but the loader is owner: the system, token, pump programs and a synthetic key', () => {
    for (const owner of [PROGRAMS.system, PROGRAMS['spl-token'], PROGRAMS['token-2022'], PROGRAMS.pump, PROGRAMS.pumpswap, synthKey(7, PD_SALT)]) {
      assert.deepEqual(decode(pdAccount(pdBytes(), { owner })), OWNER, owner === PROGRAMS.system ? 'system' : 'another owner');
    }
  });

  it('R5: the loader written as a String object, in another case, or as bytes is owner', () => {
    for (const owner of [new String(LOADER_TEXT), LOADER_TEXT.toLowerCase(), addressBytes(LOADER), null, 42]) {
      assert.deepEqual(decode(pdAccount(pdBytes(), { owner })), OWNER, typeof owner);
    }
  });

  it('owner before layout: a wrong owner with 44 bytes, tag 2, Option tag 2 or `space` 0 is owner', () => {
    const other = synthKey(8, PD_SALT);
    assert.deepEqual(decode(pdAccount(pdBytes({ length: 44 }), { owner: other })), OWNER);
    assert.deepEqual(decode(pdAccount(pdBytes({ tag: 2 }), { owner: other })), OWNER);
    assert.deepEqual(decode(pdAccount(pdBytes({ option: 2 }), { owner: other })), OWNER);
    assert.deepEqual(decode(pdAccount(pdBytes(), { owner: other, space: 0 })), OWNER);
  });
});

// ---------------------------------------------------------------- hostile input

describe('hostile input: never a throw, {ok: false} (R3), each field read at most once (R4)', () => {
  it('not an account at all: null, undefined, a number, a string, an array, an empty object', () => {
    for (const a of [null, undefined, 42, 'account', [], {}]) {
      assert.equal(decode(a).ok, false, show(a));
    }
  });

  it('a throwing getter on space or data is layout; on owner, owner or layout', () => {
    assert.deepEqual(decode(throwingAt(pdAccount(pdBytes()), 'space')), LAYOUT);
    assert.deepEqual(decode(throwingAt(pdAccount(pdBytes()), 'data')), LAYOUT);
    assert.equal(decode(throwingAt(pdAccount(pdBytes()), 'owner')).ok, false);
    assert.equal(decode(throwingProxy(pdAccount(pdBytes()))).ok, false);
  });

  it('data that is not a Uint8Array is layout: an array of numbers, a Uint16Array, an ArrayBuffer, a DataView, a string', () => {
    const good = pdBytes();
    for (const data of [Array.from(good), new Uint16Array(45), good.buffer.slice(0), new DataView(good.buffer.slice(0)), 'AAAA']) {
      assert.deepEqual(decode({ ...pdAccount(good), data }), LAYOUT, Object.prototype.toString.call(data));
    }
  });

  it('a proxy of a good Uint8Array, a detached view and an out-of-bounds view of a shrunk buffer are layout', () => {
    const good = pdBytes();
    assert.deepEqual(decode({ ...pdAccount(good), data: new Proxy(good.slice(), {}) }), LAYOUT, 'a proxy');
    const detached = good.slice();
    detached.buffer.transfer();
    assert.deepEqual(decode({ ...pdAccount(good), data: detached }), LAYOUT, 'detached');
    const rb = new ArrayBuffer(45, { maxByteLength: 64 });
    const fixed = new Uint8Array(rb, 0, 45);
    fixed.set(good);
    rb.resize(40);
    assert.deepEqual(decode({ ...pdAccount(good), data: fixed }), LAYOUT, 'out of bounds');
  });

  it('a length-tracking view of a resized buffer: judged on what it holds when read (44 bytes: layout)', () => {
    const rb = new ArrayBuffer(45, { maxByteLength: 64 });
    const tracking = new Uint8Array(rb);
    tracking.set(pdBytes());
    assert.equal(decode({ ...pdAccount(pdBytes()), data: tracking }).ok, true, '45 bytes');
    rb.resize(44);
    assert.deepEqual(decode({ ...pdAccount(pdBytes()), data: tracking }), LAYOUT, '44 bytes');
    rb.resize(46);
    assert.deepEqual(decode({ ...pdAccount(pdBytes()), data: tracking }), LAYOUT, '46 bytes');
  });

  it('R4: owner, space and data are each read at most once, and a getter that changes its answer changes nothing', () => {
    const reads = { owner: 0, space: 0, data: 0 };
    const good = pdBytes();
    const bad = pdBytes({ tag: 4 });
    const a = {
      lamports: 1n,
      executable: false,
      rentEpoch: 0n,
      get owner(): Address {
        reads.owner += 1;
        return reads.owner === 1 ? LOADER : synthKey(9, PD_SALT);
      },
      get space(): number {
        reads.space += 1;
        return reads.space === 1 ? 45 : 44;
      },
      get data(): Uint8Array {
        reads.data += 1;
        return reads.data === 1 ? good : bad;
      },
    };
    assert.deepEqual(decode(a), ok(477_469_970n, 'set'));
    assert.ok(reads.owner <= 1 && reads.space <= 1 && reads.data <= 1, show(reads));
  });

  it('the bytes are copied before they are judged: the caller changing them afterwards changes no result', () => {
    const d = pdBytes();
    const r = decode(pdAccount(d));
    d.fill(0xff);
    assert.deepEqual(r, ok(477_469_970n, 'set'));
  });

  it('added by the main session: a view whose `length` lies is judged on the bytes it holds (P: judged in place, not copied)', () => {
    const d = new Uint8Array(46);
    d.set(pdBytes());
    Object.defineProperty(d, 'length', { get: (): number => 45 }); // a copy reads the 46 bytes it really holds
    assert.equal(d.length, 45);
    assert.deepEqual(decode(pdAccount(d)), { ok: false, why: 'layout' });
  });
});
