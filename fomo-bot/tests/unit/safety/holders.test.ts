// safety/holders.ts, step 3d-2 (PHASE3_DESIGN s.17.1, s.17.4, s.17.6, s.17.7's 3d-2 row, s.17.8 P31, P33, P36, P37, and
// the main session's clarifications 1, 2, 4 and 5): HOLDER_RULES, holderQueries and holdersOf. Written from the
// contract before reading the code (D14). Every account, owner, pool, creator and mint is synthetic
// (holder-fixtures.ts); the expected numbers are written out by hand for the cases the planted bugs aim at, and the
// rest is compared with holder-ref.ts, an independent bigint reference written from the contract.
// Readings of points the contract leaves open (each named where it is tested):
// - text order (ties of owners and of accounts) is the code-unit order of the base58 text, never localeCompare;
// - `rank` is the owner's 1-based place in step 7's order (ties by owner text), so tied owners get different ranks;
// - every returned object is frozen: the queries' slices and memcmp entries too (s.17.1), the bytes excepted.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { KeyedAccount } from '../../../src/chain/decode.ts';
import { checkProgramQuery, type ChainResult, type ProgramQuery } from '../../../src/chain/rpc.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { address, type Address, type Slot } from '../../../src/core/solana.ts';
import type { Bps, TokenUnits } from '../../../src/core/units.ts';
import {
  HOLDER_RULES,
  holderQueries,
  holdersOf,
  type HolderAccount,
  type HolderStats,
  type HoldersInput,
  type HoldersOutcome,
} from '../../../src/safety/holders.ts';
import { PROGRAMS } from '../../../src/venues/programs.ts';
import type { TokenProgram } from '../../../src/venues/spl.ts';
import {
  CREATOR,
  EXTENDED_SIZES,
  FAILURE_KINDS,
  I63_MAX,
  MINT,
  OTHER_MINT,
  POOL,
  SPL_ID,
  T22_ID,
  U64_MAX,
  accountKey,
  buildHolderAnswer,
  holderFailure,
  holderSlice,
  keyBytes,
  keyedHolder,
  manyAccounts,
  okAnswer,
  ownerKey,
  throwingAt,
  throwingProxy,
  withInput,
  world,
  type Holding,
  type World,
} from './holder-fixtures.ts';
import { REF_INTERNAL, refFailed, refHoldersOf, refMismatch, refTooMany, textOrder } from './holder-ref.ts';

const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

const O1 = ownerKey(1);
const O2 = ownerKey(2);
const O3 = ownerKey(3);
const O4 = ownerKey(4);
const O5 = ownerKey(5);
const O6 = ownerKey(6);

/** holdersOf, asserted never to throw and to return frozen objects (s.17.1; clarification 5). */
function run(input: unknown): HoldersOutcome {
  let o: HoldersOutcome | undefined;
  assert.doesNotThrow(() => {
    o = holdersOf(input as HoldersInput);
  });
  assert.ok(o !== undefined, 'an outcome');
  assert.ok(Object.isFrozen(o), 'the outcome is frozen');
  if (o.ok) {
    assert.ok(Object.isFrozen(o.stats), 'the stats are frozen');
    assert.ok(Object.isFrozen(o.holders), 'the holder list is frozen');
    for (const h of o.holders) {
      assert.ok(Object.isFrozen(h), 'each holder is frozen');
    }
  }
  return o;
}

function okOf(input: unknown): { readonly stats: HolderStats; readonly holders: readonly HolderAccount[] } {
  const o = run(input);
  assert.ok(o.ok, `an ok outcome, got ${show(o)}`);
  return o;
}

/** The outcome equals the reference's for the same world. */
function asRef(w: World): HoldersOutcome {
  const o = run(w.input);
  assert.deepEqual(o, refHoldersOf(w.ref));
  return o;
}

function stats(s: Omit<HolderStats, 'slotFrom' | 'slotTo'> & { slotFrom?: bigint; slotTo?: bigint }): HolderStats {
  return { slotFrom: 100n as Slot, slotTo: 100n as Slot, ...s } as HolderStats;
}

// ---------------------------------------------------------------- the types (s.17.1)

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
interface ContractInput {
  readonly mint: Address;
  readonly program: TokenProgram;
  readonly supply: TokenUnits;
  readonly excludeOwner: Address;
  readonly creator: Address | null;
  readonly answers: readonly ChainResult<readonly KeyedAccount[]>[];
}
interface ContractHolder {
  readonly account: Address;
  readonly owner: Address;
  readonly amount: TokenUnits;
  readonly rank: number;
}
interface ContractStats {
  readonly accounts: number;
  readonly queries: 1 | 2;
  readonly slotFrom: Slot;
  readonly slotTo: Slot;
  readonly excludedBps: Bps;
  readonly top10Bps: Bps;
  readonly creatorBps: Bps | null;
  readonly largestBps: Bps;
  readonly owners: number;
}
type ContractOutcome =
  | { readonly ok: true; readonly stats: ContractStats; readonly holders: readonly ContractHolder[] }
  | {
      readonly ok: false;
      readonly result: 'reject' | 'error';
      readonly code: 'holders-too-many' | 'holders-sum-mismatch' | 'stale-read' | 'read-failed' | 'internal';
      readonly query: 1 | 2 | null;
      readonly over: boolean | null;
      readonly accounts: number | null;
      readonly queries: 1 | 2 | null;
    };
const TYPES_PINNED: readonly true[] = [
  true satisfies Same<HoldersInput, ContractInput>,
  true satisfies Same<HolderAccount, ContractHolder>,
  true satisfies Same<HolderStats, ContractStats>,
  true satisfies Same<HoldersOutcome, ContractOutcome>,
  true satisfies Same<Parameters<typeof holderQueries>, [Address, TokenProgram]>,
  true satisfies Same<ReturnType<typeof holderQueries>, readonly ProgramQuery[] | null>,
  true satisfies Same<Parameters<typeof holdersOf>, [HoldersInput]>,
  true satisfies Same<ReturnType<typeof holdersOf>, HoldersOutcome>,
];

describe('HOLDER_RULES and the exported types (s.17.1)', () => {
  it('HOLDER_RULES is pinned to s.17.1 and frozen', () => {
    assert.deepEqual(HOLDER_RULES, { slice: 72, plainBytes: 165, extendedMinBytes: 166, accountTypeAt: 165, accountType: 2, maxAccounts: 20_000, top: 10 });
    assert.ok(Object.isFrozen(HOLDER_RULES));
  });

  it('the input, holder, stats and outcome types are the contract types (checked by tsc; see TYPES_PINNED)', () => {
    assert.equal(TYPES_PINNED.length, 8);
  });
});

// ---------------------------------------------------------------- holderQueries (s.17.4 "Queries"; clarification 4)

const sized = (program: Address, mint: Address): ProgramQuery => ({
  program,
  dataSize: 165,
  slice: { offset: 0, length: 72 },
  memcmp: [{ offset: 0, bytes: keyBytes(mint) }],
});
const extended = (mint: Address): ProgramQuery => ({
  program: T22_ID,
  minBytes: 166,
  slice: { offset: 0, length: 72 },
  memcmp: [
    { offset: 0, bytes: keyBytes(mint) },
    { offset: 165, bytes: Uint8Array.of(2) },
  ],
});

/** Mints with leading zero bytes, all 0xff, and plain synthetic ones. */
const QUERY_MINTS: readonly Address[] = [MINT, OTHER_MINT, PROGRAMS.system, address(base58Of(new Uint8Array(32).fill(0xff))), address(base58Of(Uint8Array.from({ length: 32 }, (_v, i) => (i < 3 ? 0 : i))))];

function queriesOf(mint: unknown, program: unknown): readonly ProgramQuery[] | null {
  let q: readonly ProgramQuery[] | null | undefined;
  assert.doesNotThrow(() => {
    q = holderQueries(mint as Address, program as TokenProgram);
  });
  assert.ok(q !== undefined);
  return q;
}

function assertAllFrozen(qs: readonly ProgramQuery[]): void {
  assert.ok(Object.isFrozen(qs), 'the list is frozen');
  for (const q of qs) {
    assert.ok(Object.isFrozen(q), 'each query is frozen');
    assert.ok(Object.isFrozen(q.slice), 'each slice is frozen');
    assert.ok(Object.isFrozen(q.memcmp), 'each memcmp list is frozen');
    for (const m of q.memcmp) {
      assert.ok(Object.isFrozen(m), 'each memcmp entry is frozen');
    }
  }
}

describe('holderQueries: the exact queries (s.17.4; P: dataSize 170, the slice 32..72, no mint memcmp, the extended memcmps swapped or [1], one Token-2022 query only)', () => {
  it('SPL Token: exactly one SizedQuery {SPL Token, dataSize 165, slice 0..72, memcmp [the mint at 0]}, for every mint', () => {
    for (const mint of QUERY_MINTS) {
      assert.deepEqual(queriesOf(mint, 'spl'), [sized(SPL_ID, mint)]);
    }
  });

  it('Token-2022: exactly (a) the SizedQuery under Token-2022 and (b) the extended query, in that order, memcmps [mint at 0, [2] at 165]', () => {
    for (const mint of QUERY_MINTS) {
      assert.deepEqual(queriesOf(mint, 'token-2022'), [sized(T22_ID, mint), extended(mint)]);
    }
  });

  it('each query passes chain/rpc.ts checkProgramQuery unchanged (the client sends exactly what holderQueries built)', () => {
    for (const mint of QUERY_MINTS) {
      for (const program of ['spl', 'token-2022'] as const) {
        const qs = queriesOf(mint, program);
        assert.ok(qs !== null);
        for (const q of qs) {
          let checked: ProgramQuery | undefined;
          assert.doesNotThrow(() => {
            checked = checkProgramQuery(q);
          });
          assert.deepEqual(checked, q);
        }
      }
    }
  });

  it('frozen: the list, each query, its slice, its memcmp list and each memcmp entry (s.17.1)', () => {
    for (const program of ['spl', 'token-2022'] as const) {
      const qs = queriesOf(MINT, program);
      assert.ok(qs !== null);
      assertAllFrozen(qs);
    }
  });

  it("fresh mint bytes each call: changing one call's bytes never changes another call's (clarification 4)", () => {
    for (const program of ['spl', 'token-2022'] as const) {
      const first = queriesOf(MINT, program);
      assert.ok(first !== null);
      for (const q of first) {
        for (const m of q.memcmp) {
          m.bytes.fill(0xee);
        }
      }
      assert.deepEqual(queriesOf(MINT, program), program === 'spl' ? [sized(SPL_ID, MINT)] : [sized(T22_ID, MINT), extended(MINT)]);
    }
  });

  it('null when the mint is not a canonical 32-byte address (never a throw)', () => {
    const signatureText = base58Of(new Uint8Array(64).fill(7));
    const shortText = base58Of(new Uint8Array(31).fill(7));
    const notMints: unknown[] = ['', 'abc', `${MINT} `, ` ${MINT}`, `1${MINT}`, signatureText, shortText, '0OIl', 42, 42n, null, undefined, true, {}, [], new String(MINT), Symbol('m')];
    notMints.push({
      toString(): string {
        throw new Error('hostile');
      },
    });
    notMints.push(throwingProxy({}));
    for (const m of notMints) {
      for (const program of ['spl', 'token-2022'] as const) {
        assert.equal(queriesOf(m, program), null, `mint ${typeof m}`);
      }
    }
  });

  it("null when the program is neither 'spl' nor 'token-2022' (never a throw)", () => {
    const notPrograms: unknown[] = ['SPL', 'Spl', 'token2022', 'Token-2022', 'token_2022', ' spl', 'spl-token', SPL_ID, T22_ID, '', null, undefined, 0, 1, {}, ['spl'], new String('spl'), throwingProxy({})];
    for (const p of notPrograms) {
      assert.equal(queriesOf(MINT, p), null, `program ${typeof p === 'string' ? p : typeof p}`);
    }
  });
});

// ---------------------------------------------------------------- holdersOf step 1: the input contract

/** A small well-formed world of each program: three owners and the pool, the sum exact. */
function base(program: TokenProgram): World {
  return world({
    program,
    holdings: [
      { owner: POOL, amount: 7_000n },
      { owner: O1, amount: 2_000n, query: 1 },
      { owner: O2, amount: 1_000n, ...(program === 'token-2022' ? { query: 2 as const } : {}) },
    ],
  });
}

const SPL = base('spl');
const T22 = base('token-2022');
const A1 = T22.input.answers[0] as ChainResult<readonly KeyedAccount[]>;
const A2 = T22.input.answers[1] as ChainResult<readonly KeyedAccount[]>;
const S1 = SPL.input.answers[0] as ChainResult<readonly KeyedAccount[]>;

describe('holdersOf step 1: the answers-count contract and the input values (internal: the vet broke its contract) (P)', () => {
  it('the base worlds are ok (the controls for every internal below)', () => {
    asRef(SPL);
    asRef(T22);
  });

  it('SPL Token (n = 1): no answer, two ok answers, or an ok answer then a failure are internal', () => {
    for (const answers of [[], [S1, S1], [S1, holderFailure('stale')], [holderFailure('stale'), S1], [holderFailure('timeout'), holderFailure('timeout')]]) {
      assert.deepEqual(run(withInput(SPL.input, { answers })), REF_INTERNAL, `${answers.length} answers`);
    }
  });

  it('Token-2022 (n = 2): no answer, one ok answer only, three answers, or a failure before the last are internal', () => {
    const cases: ChainResult<readonly KeyedAccount[]>[][] = [
      [],
      [A1], // fewer than n entries: the last must be a failure
      [A1, A2, A2],
      [A1, A2, holderFailure('stale')],
      [holderFailure('stale'), A2], // every entry but the last is ok
      [holderFailure('too-large'), holderFailure('too-large')],
      [holderFailure('timeout'), A2, A2],
    ];
    for (const answers of cases) {
      assert.deepEqual(run(withInput(T22.input, { answers })), REF_INTERNAL, `${answers.length} answers`);
    }
  });

  it('fewer than n entries with the last a failure is the contract (Token-2022, query 1 failed)', () => {
    assert.deepEqual(run(withInput(T22.input, { answers: [holderFailure('stale')] })), refFailed('stale', 1));
  });

  it("a program other than 'spl' and 'token-2022' is internal", () => {
    for (const program of ['SPL', 'token2022', '', null, undefined, 1, SPL_ID]) {
      assert.deepEqual(run(withInput(SPL.input, { program })), REF_INTERNAL, String(program));
    }
  });

  it('a mint or excludeOwner that is not an address is internal', () => {
    for (const bad of ['', 'abc', `${MINT}x`, base58Of(new Uint8Array(64).fill(3)), 7, null, undefined, keyBytes(MINT)]) {
      assert.deepEqual(run(withInput(SPL.input, { mint: bad })), REF_INTERNAL, 'mint');
      assert.deepEqual(run(withInput(SPL.input, { excludeOwner: bad })), REF_INTERNAL, 'excludeOwner');
    }
  });

  it('a creator that is neither null nor an address is internal; null is the contract (creatorBps null)', () => {
    for (const bad of ['', 'abc', 7, undefined, false, keyBytes(CREATOR)]) {
      assert.deepEqual(run(withInput(SPL.input, { creator: bad })), REF_INTERNAL, String(bad));
    }
    const o = okOf(withInput(SPL.input, { creator: null }));
    assert.equal(o.stats.creatorBps, null);
  });

  it('a supply that is not a bigint from 1 to 2^64 - 1 is internal; 1 and 2^64 - 1 are the contract', () => {
    for (const bad of [0n, -1n, U64_MAX + 1n, 10_000, '10000', null, undefined]) {
      assert.deepEqual(run(withInput(SPL.input, { supply: bad })), REF_INTERNAL, String(bad));
    }
    asRef(world({ holdings: [{ owner: O1, amount: 1n }] }));
    asRef(world({ holdings: [{ owner: O1, amount: U64_MAX }] }));
  });

  it('answers that are not a list, or an answer that is not an answer, are internal', () => {
    for (const answers of [null, undefined, 'x', {}, S1, [null], [undefined], [42]]) {
      assert.deepEqual(run(withInput(SPL.input, { answers })), REF_INTERNAL, show(answers));
    }
  });

  it('step 1 decides before step 2: a failed answer with a bad mint, supply or count is internal, not the failure', () => {
    assert.deepEqual(run(withInput(SPL.input, { mint: 'x', answers: [holderFailure('too-large')] })), REF_INTERNAL);
    assert.deepEqual(run(withInput(SPL.input, { supply: 0n, answers: [holderFailure('stale')] })), REF_INTERNAL);
    assert.deepEqual(run(withInput(T22.input, { answers: [holderFailure('stale'), holderFailure('stale')] })), REF_INTERNAL);
  });
});

// ---------------------------------------------------------------- step 2: a failed last answer (P37)

describe('holdersOf step 2: the last answer failed (P: too-large mapped to read-failed; stale as read-failed; a partial read kept)', () => {
  it("'too-large' is a reject holders-too-many at query 1 (SPL, Token-2022) and at query 2 (Token-2022)", () => {
    assert.deepEqual(run(withInput(SPL.input, { answers: [holderFailure('too-large')] })), refTooMany(1));
    assert.deepEqual(run(withInput(T22.input, { answers: [holderFailure('too-large')] })), refTooMany(1));
    assert.deepEqual(run(withInput(T22.input, { answers: [A1, holderFailure('too-large')] })), refTooMany(2));
  });

  it("'stale' is an error stale-read (P37), at query 1 and at query 2", () => {
    assert.deepEqual(run(withInput(SPL.input, { answers: [holderFailure('stale')] })), refFailed('stale', 1));
    assert.deepEqual(run(withInput(T22.input, { answers: [holderFailure('stale')] })), refFailed('stale', 1));
    assert.deepEqual(run(withInput(T22.input, { answers: [A1, holderFailure('stale')] })), refFailed('stale', 2));
    assert.equal(refFailed('stale', 1).result, 'error');
  });

  it('every other failure kind is an error read-failed, at query 1 and at query 2', () => {
    for (const kind of FAILURE_KINDS.filter((k) => k !== 'too-large' && k !== 'stale')) {
      const want1 = { ok: false, result: 'error', code: 'read-failed', query: 1, over: null, accounts: null, queries: null };
      assert.deepEqual(run(withInput(SPL.input, { answers: [holderFailure(kind)] })), want1, kind);
      assert.deepEqual(run(withInput(T22.input, { answers: [holderFailure(kind)] })), want1, kind);
      assert.deepEqual(run(withInput(T22.input, { answers: [A1, holderFailure(kind)] })), { ...want1, query: 2 }, kind);
    }
  });

  it('a partial read keeps nothing of query 1: the outcome is exactly the failure, every count null', () => {
    for (const kind of ['too-large', 'stale', 'timeout'] as const) {
      const o = run(withInput(T22.input, { answers: [A1, holderFailure(kind)] }));
      assert.deepEqual(o, refFailed(kind, 2));
      assert.deepEqual(Object.keys(o).sort(), ['accounts', 'code', 'ok', 'over', 'queries', 'query', 'result']);
    }
  });

  it("step 2 decides before steps 3 to 5: query 1's null slot, wrong owner, repeated pubkey or 20,001 accounts never show", () => {
    const nullSlot = okAnswer((A1.ok ? A1.value : []) as KeyedAccount[], null);
    const wrongOwner = buildHolderAnswer({ program: 'token-2022', query: 1, accounts: [{ owner: O1, amount: 5n, program: SPL_ID }] });
    const twice = buildHolderAnswer({ program: 'token-2022', query: 1, accounts: [{ owner: O1, amount: 5n, pubkey: accountKey(1) }, { owner: O2, amount: 5n, pubkey: accountKey(1) }] });
    const many = okAnswer(manyAccounts('token-2022', 1, 20_001), 100n);
    assert.deepEqual(run(withInput(T22.input, { answers: [nullSlot, holderFailure('stale')] })), refFailed('stale', 2));
    assert.deepEqual(run(withInput(T22.input, { answers: [wrongOwner, holderFailure('too-large')] })), refTooMany(2));
    assert.deepEqual(run(withInput(T22.input, { answers: [twice, holderFailure('rpc')] })), refFailed('rpc', 2));
    assert.deepEqual(run(withInput(T22.input, { answers: [many, holderFailure('stale')] })), refFailed('stale', 2));
  });
});

// ---------------------------------------------------------------- step 3: context slots, then the bound

/** An input of `counts[q]` distinct accounts of one owner (1 each) per answer, the sum exact. */
function manyInput(program: TokenProgram, counts: readonly number[], slots: readonly (bigint | null)[] = [100n, 100n]): HoldersInput {
  let from = 0;
  const answers = counts.map((c, q) => {
    const list = manyAccounts(program, (q + 1) as 1 | 2, c, from);
    from += c;
    return okAnswer(list, q < slots.length ? (slots[q] as bigint | null) : 100n);
  });
  const total = counts.reduce((a, b) => a + b, 0);
  return { mint: MINT, program, supply: BigInt(Math.max(total, 1)) as TokenUnits, excludeOwner: POOL, creator: CREATOR, answers };
}

describe('holdersOf step 3: every context slot first, then at most 20,000 accounts over all answers (P: the bound at 20,001)', () => {
  it('a context slot that is not a slot (null, negative, 2^63, a number, text) is internal, in either answer', () => {
    for (const bad of [null, -1n, I63_MAX + 1n, 100, '100', undefined]) {
      const list = S1.ok ? S1.value : [];
      assert.deepEqual(run(withInput(SPL.input, { answers: [okAnswer(list, bad as bigint | null)] })), REF_INTERNAL, String(bad));
      const l1 = A1.ok ? A1.value : [];
      const l2 = A2.ok ? A2.value : [];
      assert.deepEqual(run(withInput(T22.input, { answers: [okAnswer(l1, bad as bigint | null), A2] })), REF_INTERNAL, `answer 1 ${String(bad)}`);
      assert.deepEqual(run(withInput(T22.input, { answers: [A1, okAnswer(l2, bad as bigint | null)] })), REF_INTERNAL, `answer 2 ${String(bad)}`);
    }
  });

  it('slots 0 and 2^63 - 1 are slots', () => {
    asRef(world({ program: 'token-2022', holdings: [{ owner: O1, amount: 5n }], slots: [0n, I63_MAX] }));
  });

  it('every slot is checked before the count (clarification 1): 20,001 accounts in answer 1 and a null slot in answer 2 is internal', () => {
    assert.deepEqual(run(manyInput('token-2022', [20_001, 0], [100n, null])), REF_INTERNAL);
  });

  it('SPL: 20,000 accounts are ok; 20,001 are a reject holders-too-many at query 1', () => {
    const o = okOf(manyInput('spl', [20_000]));
    assert.deepEqual(o.stats, stats({ accounts: 20_000, queries: 1, excludedBps: 0 as Bps, top10Bps: 10_000 as Bps, creatorBps: 0 as Bps, largestBps: 10_000 as Bps, owners: 1 }));
    assert.equal(o.holders.length, 20_000);
    assert.deepEqual(run(manyInput('spl', [20_001])), refTooMany(1));
  });

  it('Token-2022: the bound is over both answers together, `query` the answer where the running total first passes 20,000', () => {
    assert.equal(okOf(manyInput('token-2022', [10_000, 10_000])).stats.accounts, 20_000);
    assert.equal(okOf(manyInput('token-2022', [20_000, 0])).stats.accounts, 20_000);
    assert.equal(okOf(manyInput('token-2022', [0, 20_000])).stats.accounts, 20_000);
    assert.deepEqual(run(manyInput('token-2022', [10_000, 10_001])), refTooMany(2));
    assert.deepEqual(run(manyInput('token-2022', [20_000, 1])), refTooMany(2));
    assert.deepEqual(run(manyInput('token-2022', [0, 20_001])), refTooMany(2));
    assert.deepEqual(run(manyInput('token-2022', [20_001, 0])), refTooMany(1));
    assert.deepEqual(run(manyInput('token-2022', [20_001, 5])), refTooMany(1));
  });

  it('step 3 decides before steps 4 and 5: 20,001 copies of one account with a wrong owner are holders-too-many', () => {
    const k = keyedHolder(PROGRAMS.system, MINT, accountKey(1), { owner: O1, amount: 1n }, 165);
    const input = { ...SPL.input, supply: 20_001n as TokenUnits, answers: [okAnswer(new Array<KeyedAccount>(20_001).fill(k), 100n)] };
    assert.deepEqual(run(input), refTooMany(1));
  });
});

// ---------------------------------------------------------------- step 4: each account re-checked (P33)

/** A world whose third account carries `bad`; the sum is exact, so only step 4 can refuse it. */
function oneBad(program: TokenProgram, bad: Omit<Holding, 'amount'>): World {
  return world({
    program,
    holdings: [{ owner: O1, amount: 600n, query: 1 }, { owner: O2, amount: 300n, ...(program === 'token-2022' ? { query: 2 as const } : {}) }, { amount: 100n, ...bad }],
  });
}

function sliceWith(edit: (d: Uint8Array) => Uint8Array): Uint8Array {
  return edit(holderSlice(MINT, O3, 100n));
}
const grown = (n: number): ((d: Uint8Array) => Uint8Array) => (d) => {
  const out = new Uint8Array(n);
  out.set(d.subarray(0, Math.min(n, 72)));
  return out;
};
const flipped = (at: number): ((d: Uint8Array) => Uint8Array) => (d) => {
  d[at] = (d[at] ?? 0) ^ 1;
  return d;
};

describe('holdersOf step 4: each account against its own query, else internal (P: each re-check removed: owner, space 165 against 166, slice length, mint)', () => {
  it('the controls: the same worlds with a good third account are ok, at every live size (SPL 165; Token-2022 165, and 166, 170, 174, 175, 182 in answer 2)', () => {
    asRef(oneBad('spl', { owner: O3 }));
    asRef(oneBad('token-2022', { owner: O3, query: 1 }));
    for (const space of [166, ...EXTENDED_SIZES]) {
      asRef(oneBad('token-2022', { owner: O3, query: 2, space }));
    }
  });

  it("owner: an account owned by another program than the query's is internal", () => {
    assert.deepEqual(run(oneBad('spl', { owner: O3, program: T22_ID }).input), REF_INTERNAL, 'SPL answer, Token-2022 owner');
    assert.deepEqual(run(oneBad('spl', { owner: O3, program: PROGRAMS.system }).input), REF_INTERNAL, 'SPL answer, system owner');
    assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 1, program: SPL_ID }).input), REF_INTERNAL, 'Token-2022 (a), SPL owner');
    assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 2, program: SPL_ID }).input), REF_INTERNAL, 'Token-2022 (b), SPL owner');
    assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 2, program: PROGRAMS.pump }).input), REF_INTERNAL, 'Token-2022 (b), pump owner');
  });

  it('space: SPL and Token-2022 (a) exactly 165; Token-2022 (b) at least 166 (P: 165 accepted in (b))', () => {
    for (const space of [0, 72, 164, 166, 170, 182]) {
      assert.deepEqual(run(oneBad('spl', { owner: O3, space }).input), REF_INTERNAL, `SPL ${space}`);
      assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 1, space }).input), REF_INTERNAL, `(a) ${space}`);
    }
    for (const space of [0, 72, 164, 165]) {
      assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 2, space }).input), REF_INTERNAL, `(b) ${space}`);
    }
  });

  it('space: a Token-2022 (b) account of exactly 355 bytes (Multisig::LEN, never a token account; R2 risk 1) is internal; 354 and 356 are ok', () => {
    assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 2, space: 355 }).input), REF_INTERNAL);
    for (const space of [354, 356]) {
      asRef(oneBad('token-2022', { owner: O3, query: 2, space }));
    }
  });

  it('slice length: data of 0, 71, 73 or 165 bytes (the whole account) is internal', () => {
    for (const n of [0, 71, 73, 165]) {
      const data = sliceWith(grown(n));
      assert.deepEqual(run(oneBad('spl', { owner: O3, data }).input), REF_INTERNAL, `SPL ${n}`);
      assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 1, data }).input), REF_INTERNAL, `(a) ${n}`);
      assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 2, data }).input), REF_INTERNAL, `(b) ${n}`);
    }
  });

  it("mint: bytes 0..32 other than the mint (another mint, its first or its last byte changed) are internal", () => {
    const datas = [holderSlice(OTHER_MINT, O3, 100n), sliceWith(flipped(0)), sliceWith(flipped(31))];
    for (const data of datas) {
      assert.deepEqual(run(oneBad('spl', { owner: O3, data }).input), REF_INTERNAL, 'SPL');
      assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 1, data }).input), REF_INTERNAL, '(a)');
      assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 2, data }).input), REF_INTERNAL, '(b)');
    }
  });

  it('a Uint8Array whose slice() or length lies: the copy of its own bytes decides (R2 part 4, security 2)', () => {
    // its own bytes are another mint's; its slice() answers this mint's good slice
    class LyingSlice extends Uint8Array {
      override slice(): Uint8Array<ArrayBuffer> {
        return new Uint8Array(holderSlice(MINT, O3, 100n));
      }
    }
    const lyingSlice = new LyingSlice(holderSlice(OTHER_MINT, O3, 100n));
    // its own bytes are 73 long; its length answers 72
    class LyingLength extends Uint8Array {
      override get length(): number {
        return 72;
      }
    }
    const lyingLength = new LyingLength(sliceWith(grown(73)));
    for (const data of [lyingSlice, lyingLength]) {
      assert.deepEqual(run(oneBad('spl', { owner: O3, data }).input), REF_INTERNAL, 'SPL');
      assert.deepEqual(run(oneBad('token-2022', { owner: O3, query: 2, data }).input), REF_INTERNAL, '(b)');
    }
  });

  it('bytes 32..72 are data, not a step 4 matter: another owner byte is still ok, another amount byte breaks only the sum', () => {
    assert.equal(run(oneBad('spl', { owner: O3, data: sliceWith(flipped(40)) }).input).ok, true);
    const o = run(oneBad('spl', { owner: O3, data: sliceWith(flipped(70)) }).input);
    assert.equal(o.ok ? 'ok' : o.code, 'holders-sum-mismatch');
  });

  it('every account is re-checked before step 5 looks for a repeated pubkey (clarification 1): internal, not a mismatch', () => {
    const x = accountKey(50);
    const inOne = world({ holdings: [{ owner: O1, amount: 10n, pubkey: x }, { owner: O1, amount: 10n, pubkey: x }, { owner: O2, amount: 10n, program: T22_ID }] });
    assert.deepEqual(run(inOne.input), REF_INTERNAL, 'in one answer');
    const across = world({
      program: 'token-2022',
      holdings: [
        { owner: O1, amount: 10n, pubkey: x, query: 1 },
        { owner: O1, amount: 10n, pubkey: x, query: 2, space: 170 },
        { owner: O2, amount: 10n, query: 2, sliceMint: OTHER_MINT },
      ],
    });
    assert.deepEqual(run(across.input), REF_INTERNAL, 'across the answers');
  });
});

// ---------------------------------------------------------------- step 5: a pubkey seen twice

describe('holdersOf step 5: a pubkey seen before is holders-sum-mismatch with over null (P: a pubkey in both answers)', () => {
  const x = accountKey(77);

  it('an account in both Token-2022 answers (it grew between the queries): mismatch, over null, every account counted', () => {
    const holdings: Holding[] = [
      { owner: O1, amount: 300n, pubkey: x, query: 1 },
      { owner: O1, amount: 300n, pubkey: x, query: 2, space: 170 },
      { owner: O2, amount: 400n, query: 1 },
    ];
    assert.deepEqual(run(world({ program: 'token-2022', holdings }).input), refMismatch(null, 3, 2), 'the sum counting it twice');
    assert.deepEqual(run(world({ program: 'token-2022', holdings, supply: 700n }).input), refMismatch(null, 3, 2), 'the sum counting it once');
  });

  it('twice in the same answer (SPL Token and Token-2022 (b)): mismatch, over null', () => {
    const spl = world({ holdings: [{ owner: O1, amount: 5n, pubkey: x }, { owner: O2, amount: 6n }, { owner: O3, amount: 7n, pubkey: x }] });
    assert.deepEqual(run(spl.input), refMismatch(null, 3, 1));
    const t22 = world({ program: 'token-2022', holdings: [{ owner: O1, amount: 5n, pubkey: x, query: 2 }, { owner: O1, amount: 5n, pubkey: x, query: 2, space: 182 }] });
    assert.deepEqual(run(t22.input), refMismatch(null, 2, 2));
  });

  it('step 5 decides before step 6: with a sum that is also wrong, over stays null', () => {
    const w = world({ holdings: [{ owner: O1, amount: 5n, pubkey: x }, { owner: O2, amount: 5n, pubkey: x }], supply: 1_000n });
    assert.deepEqual(run(w.input), refMismatch(null, 2, 1));
  });
});

// ---------------------------------------------------------------- step 6: the exact sum (C17)

describe('holdersOf step 6: the amounts sum exactly to the supply, else holders-sum-mismatch with over (P: short by 1 and over by 1; excluded accounts not summed)', () => {
  it('short by 1: over false; over by 1: over true (SPL and Token-2022, accounts and queries counted)', () => {
    for (const w of [SPL, T22]) {
      const n = w.input.program === 'spl' ? 1 : 2;
      assert.deepEqual(run(withInput(w.input, { supply: 10_001n })), refMismatch(false, 3, n as 1 | 2), 'short by 1');
      assert.deepEqual(run(withInput(w.input, { supply: 9_999n })), refMismatch(true, 3, n as 1 | 2), 'over by 1');
    }
  });

  it("the excluded owner's accounts stay in the sum (the pool holding 70%: the exact sum holds, ok)", () => {
    const o = okOf(SPL.input);
    assert.equal(o.stats.excludedBps, 7_000);
    assert.deepEqual(run(withInput(SPL.input, { supply: 3_000n })), refMismatch(true, 3, 1), 'a sum without the pool is not the supply');
  });

  it('zero-amount accounts are summed as 0 and counted', () => {
    asRef(world({ holdings: [{ owner: O1, amount: 0n }, { owner: O2, amount: 9n }, { owner: O3, amount: 0n }] }));
  });

  it('the sum is bigint, never wrapped at 2^64: U64_MAX + 1 against a supply of U64_MAX is over', () => {
    assert.deepEqual(run(world({ holdings: [{ owner: O1, amount: U64_MAX }, { owner: O2, amount: 1n }], supply: U64_MAX }).input), refMismatch(true, 2, 1));
    assert.deepEqual(run(world({ holdings: [{ owner: O1, amount: U64_MAX }, { owner: O2, amount: U64_MAX }], supply: U64_MAX }).input), refMismatch(true, 2, 1));
  });

  it('s.17.6 failure modes: a transfer across the two queries, a burn after the mint read, a dropped account', () => {
    // 1,000 supply: plain A 500 and C 300 (query a), extended B 200 (query b); 100 moved from A to B between the reads
    const readBefore = world({ program: 'token-2022', supply: 1_000n, holdings: [{ owner: O1, amount: 500n, query: 1 }, { owner: O3, amount: 300n, query: 1 }, { owner: O2, amount: 300n, query: 2 }] });
    assert.deepEqual(run(readBefore.input), refMismatch(true, 3, 2), 'counted on both sides');
    const readAfter = world({ program: 'token-2022', supply: 1_000n, holdings: [{ owner: O1, amount: 400n, query: 1 }, { owner: O3, amount: 300n, query: 1 }, { owner: O2, amount: 200n, query: 2 }] });
    assert.deepEqual(run(readAfter.input), refMismatch(false, 3, 2), 'counted on neither side');
    const burnt = world({ supply: 1_000n, holdings: [{ owner: O1, amount: 990n }] });
    assert.deepEqual(run(burnt.input), refMismatch(false, 1, 1), 'a burn after the mint read');
    const dropped = world({ supply: 1_000n, holdings: [{ owner: O1, amount: 600n }, { owner: O2, amount: 300n }] });
    assert.deepEqual(run(dropped.input), refMismatch(false, 2, 1), 'a node that dropped an account');
  });
});

// ---------------------------------------------------------------- steps 7 and 8: the shares and the stats (P31)

/**
 * Example A (SPL, supply 1,000,000): the pool 700,000; O1 60,000 + 40,000; O2 90,000; the creator 50,000; O3 30,000;
 * O4 20,000; O5 10,000; O6 one empty account. 9 accounts; 6 owners; top 10 = 300,000 = 3,000 bps; largest (O1, by
 * owner) 1,000; creator 500; excluded 7,000.
 */
const EXAMPLE_A: World = world({
  holdings: [
    { owner: POOL, amount: 700_000n },
    { owner: O1, amount: 60_000n },
    { owner: O2, amount: 90_000n },
    { owner: CREATOR, amount: 50_000n },
    { owner: O1, amount: 40_000n },
    { owner: O3, amount: 30_000n },
    { owner: O4, amount: 20_000n },
    { owner: O5, amount: 10_000n },
    { owner: O6, amount: 0n },
  ],
  slots: [123n],
});

/**
 * Example B (supply 10,000, so a unit is a bps): owner 1 holds 1,000 in four accounts of 250, owners 2 to 12 hold 900,
 * 800, 700, 600, 500, 400, 300, 200, 150, 100 and 50, the pool 4,300. By owner: top 10 = 5,550 (9 owners: 5,400; 11:
 * 5,650); by account it would be 4,950, the largest 900 instead of 1,000. No creator (null).
 */
const B_SUMS = [900n, 800n, 700n, 600n, 500n, 400n, 300n, 200n, 150n, 100n, 50n];
const EXAMPLE_B: World = world({
  creator: null,
  holdings: [
    { owner: POOL, amount: 4_300n },
    ...[0, 1, 2, 3].map((): Holding => ({ owner: O1, amount: 250n })),
    ...B_SUMS.map((amount, i): Holding => ({ owner: ownerKey(20 + i), amount })),
  ],
});

describe('holdersOf steps 7 and 8: by owner, of the total supply, rounded up (P: by account, 9 or 11, floor, the non-excluded denominator)', () => {
  it('example A: the stats written out', () => {
    const o = okOf(EXAMPLE_A.input);
    assert.deepEqual(o.stats, stats({ accounts: 9, queries: 1, slotFrom: 123n, slotTo: 123n, excludedBps: 7_000 as Bps, top10Bps: 3_000 as Bps, creatorBps: 500 as Bps, largestBps: 1_000 as Bps, owners: 6 }));
    asRef(EXAMPLE_A);
  });

  it('example B: top 10 by owner is exactly the 10 largest owners (5,550), the largest owner 1,000 (by owner, not account)', () => {
    const o = okOf(EXAMPLE_B.input);
    assert.deepEqual(o.stats, stats({ accounts: 16, queries: 1, slotFrom: 100n, slotTo: 100n, excludedBps: 4_300 as Bps, top10Bps: 5_550 as Bps, creatorBps: null, largestBps: 1_000 as Bps, owners: 12 }));
    asRef(EXAMPLE_B);
  });

  it('a tie at the 10th place: the top 10 sum is the same whichever tied owner is 10th (5,500 of 5,600: ceil 9,821.4 = 9,822)', () => {
    const holdings = [1_000n, 900n, 800n, 700n, 600n, 500n, 400n, 300n, 200n, 100n, 100n].map((amount, i): Holding => ({ owner: ownerKey(40 + i), amount }));
    const w = world({ holdings, creator: null });
    const o = okOf(w.input);
    assert.deepEqual([o.stats.top10Bps, o.stats.largestBps, o.stats.owners], [9_822, 1_786, 11]);
    asRef(w);
  });

  it('ceil for the top 10, the largest and the creator; floor for the excluded share (P: floor; ceil on the excluded)', () => {
    // supply 3: the pool 2, O1 1 (also the creator): excluded floor(6,666.6) = 6,666; the rest ceil(3,333.3) = 3,334
    const o = okOf(world({ creator: O1, holdings: [{ owner: POOL, amount: 2n }, { owner: O1, amount: 1n }] }).input);
    assert.deepEqual(o.stats, stats({ accounts: 2, queries: 1, excludedBps: 6_666 as Bps, top10Bps: 3_334 as Bps, creatorBps: 3_334 as Bps, largestBps: 3_334 as Bps, owners: 1 }));
  });

  it('a share that divides exactly is not rounded up; any positive holding is at least 1 bps', () => {
    const exact = okOf(world({ creator: O1, holdings: [{ owner: O1, amount: 2_500n }, { owner: POOL, amount: 7_500n }] }).input);
    assert.equal(exact.stats.top10Bps, 2_500);
    assert.equal(exact.stats.excludedBps, 7_500);
    assert.equal(exact.stats.creatorBps, 2_500);
    const tiny = okOf(world({ creator: O1, holdings: [{ owner: O1, amount: 1n }, { owner: POOL, amount: 10n ** 15n - 1n }] }).input);
    assert.deepEqual([tiny.stats.top10Bps, tiny.stats.largestBps, tiny.stats.creatorBps, tiny.stats.excludedBps], [1, 1, 1, 9_999]);
  });

  it('the denominator is the total supply, not the non-excluded sum (P31): 10% of the supply with the pool at 50% is 1,000 bps', () => {
    const o = okOf(world({ creator: null, holdings: [{ owner: POOL, amount: 5_000n }, { owner: O1, amount: 1_000n }, { owner: O2, amount: 4_000n }] }).input);
    assert.deepEqual([o.stats.top10Bps, o.stats.largestBps, o.stats.excludedBps], [5_000, 4_000, 5_000]);
  });

  it('exclusion by owner, not by account (P): the pool-owned accounts leave the shares; an account AT the pool address owned by O1 stays', () => {
    const w = world({
      creator: null,
      holdings: [
        { owner: O1, amount: 3_000n, pubkey: POOL },
        { owner: POOL, amount: 2_500n },
        { owner: POOL, amount: 2_500n },
        { owner: O2, amount: 2_000n },
      ],
    });
    const o = okOf(w.input);
    assert.deepEqual(o.stats, stats({ accounts: 4, queries: 1, excludedBps: 5_000 as Bps, top10Bps: 5_000 as Bps, creatorBps: null, largestBps: 3_000 as Bps, owners: 2 }));
    assert.deepEqual(o.holders.map((h) => [h.account, h.owner]), [[POOL, O1], [accountKey(3), O2]]);
  });

  it('only excludeOwner is excluded: the creator, the mint and the program ids as owners count as holders', () => {
    const w = world({ holdings: [{ owner: POOL, amount: 1_000n }, { owner: MINT, amount: 1_000n }, { owner: SPL_ID, amount: 1_000n }, { owner: CREATOR, amount: 1_000n }] });
    const o = okOf(w.input);
    assert.deepEqual([o.stats.owners, o.stats.top10Bps, o.stats.excludedBps], [3, 7_500, 2_500]);
  });

  it('the creator: summed over all its accounts, counted in the top 10 (P: not summed, left out of the top 10)', () => {
    const w = world({
      holdings: [
        { owner: CREATOR, amount: 100n },
        { owner: CREATOR, amount: 200n },
        { owner: CREATOR, amount: 300n },
        { owner: O1, amount: 400n },
        { owner: POOL, amount: 9_000n },
      ],
    });
    const o = okOf(w.input);
    assert.deepEqual([o.stats.creatorBps, o.stats.top10Bps, o.stats.largestBps, o.stats.owners], [600, 1_000, 600, 2]);
    assert.ok(o.holders.every((h) => h.owner !== CREATOR || h.rank === 1), "the creator's accounts share rank 1");
  });

  it('creator null stays null (P: 0); a creator without accounts, or with an empty one, is 0', () => {
    assert.equal(okOf(withInput(EXAMPLE_A.input, { creator: null })).stats.creatorBps, null);
    assert.equal(okOf(withInput(EXAMPLE_A.input, { creator: ownerKey(99) })).stats.creatorBps, 0);
    assert.equal(okOf(withInput(EXAMPLE_A.input, { creator: O6 })).stats.creatorBps, 0);
  });

  it('a creator that is also the excluded owner: its share counts in creatorBps (stricter), never in the top 10', () => {
    const o = okOf(withInput(EXAMPLE_A.input, { creator: POOL }));
    assert.deepEqual([o.stats.creatorBps, o.stats.top10Bps, o.stats.excludedBps], [7_000, 3_000, 7_000]);
  });

  it('owners: distinct non-excluded owners with a positive balance (P: zero balances counted; the pool counted)', () => {
    const w = world({
      holdings: [
        { owner: O1, amount: 0n },
        { owner: O1, amount: 5n },
        { owner: O2, amount: 0n },
        { owner: O2, amount: 0n },
        { owner: POOL, amount: 10n },
        { owner: O3, amount: 5n },
      ],
    });
    const o = okOf(w.input);
    assert.equal(o.stats.owners, 2);
    assert.equal(o.stats.accounts, 6, 'every account counted, empty and excluded ones too');
  });

  it('no owner left (everything in the pool): top 10 and largest 0, no owner, excluded 10,000, no holder', () => {
    const o = okOf(world({ holdings: [{ owner: POOL, amount: 1_000n }, { owner: POOL, amount: 0n }, { owner: O1, amount: 0n }] }).input);
    assert.deepEqual(o.stats, stats({ accounts: 3, queries: 1, excludedBps: 10_000 as Bps, top10Bps: 0 as Bps, creatorBps: 0 as Bps, largestBps: 0 as Bps, owners: 0 }));
    assert.deepEqual(o.holders, []);
  });

  it('slotFrom / slotTo are the lowest and the highest context slot (P: swapped); no slot-spread rule (P36)', () => {
    const h: Holding[] = [{ owner: O1, amount: 5n, query: 1 }, { owner: O2, amount: 5n, query: 2 }];
    const down = okOf(world({ program: 'token-2022', holdings: h, slots: [200n, 100n] }).input).stats;
    assert.deepEqual([down.slotFrom, down.slotTo], [100n, 200n]);
    const up = okOf(world({ program: 'token-2022', holdings: h, slots: [100n, 200n] }).input).stats;
    assert.deepEqual([up.slotFrom, up.slotTo], [100n, 200n]);
    const far = okOf(world({ program: 'token-2022', holdings: h, slots: [1_000n, 50_000_000n] }).input).stats;
    assert.deepEqual([far.slotFrom, far.slotTo, far.queries], [1_000n, 50_000_000n, 2]);
    const empty = okOf(world({ program: 'token-2022', holdings: [{ owner: O1, amount: 5n, query: 1 }], slots: [300n, 7n] }).input).stats;
    assert.deepEqual([empty.slotFrom, empty.slotTo, empty.accounts], [7n, 300n, 1], 'an empty answer still has its slot');
  });

  it('accounts and queries: every account of every answer (excluded and empty included); queries = n', () => {
    const w = world({ program: 'token-2022', holdings: [{ owner: POOL, amount: 5n, query: 2 }, { owner: O1, amount: 0n, query: 1 }, { owner: O2, amount: 5n, query: 2, space: 175 }] });
    const s = okOf(w.input).stats;
    assert.deepEqual([s.accounts, s.queries], [3, 2]);
    assert.equal(okOf(SPL.input).stats.queries, 1);
  });

  it('Token-2022 example A split over both answers gives the same stats as SPL (but queries 2 and the slots)', () => {
    const split = world({
      program: 'token-2022',
      holdings: EXAMPLE_A.ref.answers.flat().map((a, i): Holding => ({ owner: a.owner as Address, amount: a.amount, pubkey: a.pubkey as Address, query: i % 2 === 0 ? 1 : 2, ...(i % 2 === 0 ? {} : { space: EXTENDED_SIZES[i % 4] ?? 170 }) })),
      slots: [123n, 123n],
    });
    const s = okOf(split.input).stats;
    assert.deepEqual(s, { ...okOf(EXAMPLE_A.input).stats, queries: 2 });
  });
});

// ---------------------------------------------------------------- step 9: the holder list (clarification 5)

/** Two keys whose code-unit order and localeCompare order disagree (both made by `make`). */
function localeFlippedPair(make: (i: number) => Address): readonly [Address, Address] {
  const keys = Array.from({ length: 300 }, (_v, i) => make(i));
  for (const a of keys) {
    for (const b of keys) {
      if (a < b && a.localeCompare(b) > 0) {
        return [a, b];
      }
    }
  }
  return assert.fail('no pair found');
}

describe('holdersOf step 9: the holder list (P: excluded or empty accounts listed, rank by account, order)', () => {
  it('example A, written out: by amount, largest first; no pool account, no empty one; each with its owner rank', () => {
    const o = okOf(EXAMPLE_A.input);
    const want = [
      [accountKey(2), O2, 90_000n, 2],
      [accountKey(1), O1, 60_000n, 1],
      [accountKey(3), CREATOR, 50_000n, 3],
      [accountKey(4), O1, 40_000n, 1],
      [accountKey(5), O3, 30_000n, 4],
      [accountKey(6), O4, 20_000n, 5],
      [accountKey(7), O5, 10_000n, 6],
    ].map(([account, owner, amount, rank]) => ({ account, owner, amount, rank }));
    assert.deepEqual(o.holders, want);
  });

  it('example B: the owner with four small accounts is rank 1 on each, owners 2 to 12 ranks 2 to 12', () => {
    const o = okOf(EXAMPLE_B.input);
    for (const h of o.holders) {
      const want = h.owner === O1 ? 1 : B_SUMS.indexOf(h.amount) + 2;
      assert.equal(h.rank, want);
    }
    assert.equal(o.holders.length, 15);
    asRef(EXAMPLE_B);
  });

  it('ties: equal amounts by account text, equal owner sums by owner text, in code-unit order (never localeCompare)', () => {
    const [firstOwner, secondOwner] = localeFlippedPair((i) => ownerKey(100 + i));
    const [firstAccount, secondAccount] = localeFlippedPair((i) => accountKey(500 + i));
    const w = world({
      creator: null,
      holdings: [
        { owner: secondOwner, amount: 70n, pubkey: firstAccount },
        { owner: firstOwner, amount: 70n, pubkey: secondAccount },
        { owner: POOL, amount: 860n },
      ],
    });
    const o = okOf(w.input);
    assert.deepEqual(
      o.holders.map((h) => [h.account, h.owner, h.rank]),
      [
        [firstAccount, secondOwner, 2],
        [secondAccount, firstOwner, 1],
      ],
    );
    assert.equal(textOrder(firstAccount, secondAccount), -1);
    asRef(w);
  });

  it('the list holds the creator (not excluded) and only addresses of this call; the stats hold none', () => {
    const o = okOf(EXAMPLE_A.input);
    assert.ok(o.holders.some((h) => h.owner === CREATOR));
    for (const v of Object.values(o.stats)) {
      assert.ok(typeof v === 'number' || typeof v === 'bigint' || v === null, 'stats are numbers only');
    }
  });
});

// ---------------------------------------------------------------- never a throw (s.17.1)

describe('holdersOf never throws: a hostile input is internal (s.17.1, s.17.6 "a hostile input")', () => {
  const keyed = (S1.ok ? S1.value[0] : undefined) as KeyedAccount;

  it('not an object, or a proxy whose every trap throws', () => {
    for (const input of [null, undefined, 42, 'x', [], throwingProxy({ ...SPL.input })]) {
      assert.deepEqual(run(input), REF_INTERNAL);
    }
  });

  it('a throwing getter on any input field', () => {
    for (const name of ['mint', 'program', 'supply', 'excludeOwner', 'creator', 'answers']) {
      assert.deepEqual(run(throwingAt(SPL.input, name)), REF_INTERNAL, name);
    }
  });

  it('a throwing getter on an answer, its fields, an account or its fields; a throwing answers list', () => {
    const answers: unknown[] = [];
    Object.defineProperty(answers, '0', {
      enumerable: true,
      get(): never {
        throw new Error('hostile');
      },
    });
    assert.deepEqual(run(withInput(SPL.input, { answers })), REF_INTERNAL, 'answers[0]');
    assert.deepEqual(run(withInput(SPL.input, { answers: throwingProxy([S1]) })), REF_INTERNAL, 'answers proxy');
    for (const name of ['ok', 'value', 'contextSlot']) {
      assert.deepEqual(run(withInput(SPL.input, { answers: [throwingAt(S1, name)] })), REF_INTERNAL, name);
    }
    assert.deepEqual(run(withInput(SPL.input, { answers: [throwingAt(holderFailure('stale'), 'failure')] })), REF_INTERNAL, 'failure');
    const proxied = { ok: true, value: throwingProxy([keyed]), contextSlot: 100n, latencyMs: 12, judged: true };
    assert.deepEqual(run(withInput(SPL.input, { answers: [proxied] })), REF_INTERNAL, 'value proxy');
    for (const name of ['pubkey', 'account']) {
      assert.deepEqual(run(withInput(SPL.input, { supply: 7_000n, answers: [okAnswer([throwingAt(keyed, name)], 100n)] })), REF_INTERNAL, name);
    }
    for (const name of ['owner', 'space', 'data']) {
      const k = { pubkey: keyed.pubkey, account: throwingAt(keyed.account, name) };
      assert.deepEqual(run(withInput(SPL.input, { supply: 7_000n, answers: [okAnswer([k], 100n)] })), REF_INTERNAL, name);
    }
  });

  it('an account that is not an account (null, a number, no data) is internal', () => {
    for (const k of [null, 7, {}, { pubkey: keyed.pubkey }, { pubkey: keyed.pubkey, account: null }, { pubkey: keyed.pubkey, account: { ...keyed.account, data: undefined } }]) {
      assert.deepEqual(run(withInput(SPL.input, { supply: 7_000n, answers: [okAnswer([k as KeyedAccount], 100n)] })), REF_INTERNAL, show(k));
    }
  });
});
