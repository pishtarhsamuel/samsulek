// Fixtures of step 3h-1's client outcomes (PHASE3_DESIGN s.21.2, s.21.12), for tests/unit/chain/client-outcomes.test.ts
// and its property twin: the real read client over a fake transport, a fake budget that grants all unless told to
// refuse and keeps every settlement, a feed the test sets, and an outcome sink that keeps what it gets. Every answer's
// `bytes` differ from its text's length, so an outcome that measured the text is seen. Synthetic keys and signatures
// only (D13). Written before the code (D14).
import assert from 'node:assert/strict';
import type { BudgetGovernor, DenyReason, Settlement, Ticket } from '../../../src/chain/budget.ts';
import { createReadClient, type CallOpts, type ReadClient, type ReadOutcome } from '../../../src/chain/client.ts';
import { rentFormula } from '../../../src/chain/decode.ts';
import type { ChainEvent } from '../../../src/chain/events.ts';
import type { HttpOutcome, HttpRequest } from '../../../src/chain/http.ts';
import type { Priority, ReadMethod } from '../../../src/chain/limits.ts';
import { MAINNET_GENESIS_HASH, PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import type { ChainResult, SizedQuery } from '../../../src/chain/rpc.ts';
import { base58Exact, base58Of, base64Of } from '../../../src/core/encode.ts';
import { parseLossless, stringifyLossless, type Json } from '../../../src/core/json.ts';
import { address, signature, type Address, type Signature } from '../../../src/core/solana.ts';

export const FEED = 387_000_000n;
export const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const RETRY_AT = 1_010_000;

// ---------------------------------------------------------------- synthetic names

const keyBytes = (n: number): Uint8Array => {
  const b = new Uint8Array(32);
  b[0] = 9;
  b[31] = n;
  return b;
};
export const key = (n: number): Address => address(base58Of(keyBytes(n)));
export const sig = (n: number): Signature => {
  const b = new Uint8Array(64);
  b[0] = 5;
  b[63] = n;
  return signature(base58Of(b));
};
/** Token accounts of the mint key(1): the slice 0 to 72. */
export const holders = (): SizedQuery => ({ program: address(TOKEN_PROGRAM), dataSize: 165, slice: { offset: 0, length: 72 }, memcmp: [{ offset: 0, bytes: keyBytes(1) }] });
/** An unsigned legacy transaction: one zero signature, two keys, no instructions. */
export const unsigned = (): Uint8Array => Uint8Array.from([1, ...new Array<number>(64).fill(0), 1, 0, 1, 2, ...keyBytes(3), ...keyBytes(4), ...new Array<number>(32).fill(0), 0]);

// ---------------------------------------------------------------- answers

export interface Sent {
  readonly id: bigint;
  readonly method: ReadMethod;
  readonly params: readonly Json[];
}
const NO_RATE = Object.freeze({ methodLimit: null, methodRemaining: null, retryAfterSec: null });
/** Decoded bytes as the transport says them: never the text's own length. */
export const ok200 = (bodyText: string): HttpOutcome => ({ kind: 'response', status: 200, rate: NO_RATE, bodyText, bytes: bodyText.length + 7 });
export const result = (s: Sent, r: Json): HttpOutcome => ok200(`{"jsonrpc":"2.0","result":${stringifyLossless(r)},"id":${String(s.id)}}`);
export const nodeError = (s: Sent, code: number): HttpOutcome => ok200(`{"jsonrpc":"2.0","error":{"code":${String(code)},"message":"m"},"id":${String(s.id)}}`);
export const status = (n: number): HttpOutcome => ({ kind: 'response', status: n, rate: NO_RATE, bodyText: null, bytes: 31 });

export type Answer = (s: Sent, r: Rig) => HttpOutcome | Promise<HttpOutcome>;

/** A good answer to each method, at the rig's slots. */
export const good: Answer = (s, r) => {
  const context = { apiVersion: '4.4.2', slot: r.contextSlot };
  switch (s.method) {
    case 'getGenesisHash':
      return result(s, r.genesis);
    case 'getSlot':
      return result(s, r.contextSlot);
    case 'getBlockHeight':
      return result(s, 350_000_000n);
    case 'getBlockTime':
      return result(s, r.blockTime);
    case 'getMinimumBalanceForRentExemption':
      return result(s, rentFormula(Number(s.params[0] as bigint)));
    case 'getRecentPrioritizationFees':
      return result(s, [{ slot: FEED - 1n, prioritizationFee: 26_041n }]);
    case 'getMultipleAccounts':
      return result(s, { context, value: (s.params[0] as readonly Json[]).map(() => null) });
    case 'getSignaturesForAddress':
      return result(s, [{ signature: sig(1), slot: r.txSlot, err: null, memo: null, blockTime: 1_795_513_826n, confirmationStatus: 'finalized', transactionIndex: 7n }]);
    case 'getTransaction': {
      const asked = base58Exact(s.params[0] as string, 64) as Uint8Array;
      const tx = Uint8Array.from([1, ...asked, 1, 0, 1, ...new Array<number>(40).fill(3)]);
      const meta = {
        err: null,
        status: { Ok: null },
        fee: 5_000n,
        preBalances: [1_000_000n, 2_039_280n],
        postBalances: [995_000n, 2_039_280n],
        innerInstructions: [],
        logMessages: ['Program log: x'],
        preTokenBalances: [],
        postTokenBalances: [],
        rewards: [],
        loadedAddresses: { writable: [], readonly: [] },
      };
      return result(s, { slot: r.txSlot, transaction: [base64Of(tx), 'base64'], meta, blockTime: 1_795_513_826n, version: 'legacy', transactionIndex: 7n });
    }
    case 'simulateTransaction': {
      const value = {
        accounts: null,
        err: null,
        fee: 5_000n,
        innerInstructions: null,
        loadedAccountsDataSize: 0n,
        loadedAddresses: { readonly: [], writable: [] },
        logs: ['Program log: sell'],
        postBalances: [1n, 2n],
        postTokenBalances: [],
        preBalances: [1n, 2n],
        preTokenBalances: [],
        replacementBlockhash: null,
        returnData: null,
        unitsConsumed: 23_195n,
      };
      return result(s, { context, value });
    }
    case 'getProgramAccounts': {
      const data = new Uint8Array(72).fill(2);
      data.set(keyBytes(1), 0);
      const account = { data: [base64Of(data), 'base64'], executable: false, lamports: 2_039_280n, owner: TOKEN_PROGRAM, rentEpoch: (1n << 64n) - 1n, space: 165n };
      return result(s, { context, value: [{ pubkey: key(20), account }] });
    }
  }
};

// ---------------------------------------------------------------- the rig

export type Step = 'acquire' | 'post' | 'settle' | 'outcome' | 'report';
export type SinkKind = 'keeps' | 'throws' | 'none';

export interface Rig {
  readonly client: ReadClient;
  readonly sent: Sent[];
  /** Every request the budget was asked for, granted or not. */
  readonly asked: { readonly method: ReadMethod; readonly priority: Priority; readonly granted: boolean }[];
  /** What each granted request was settled with, in order. */
  readonly settled: Settlement[];
  readonly outcomes: ReadOutcome[];
  readonly events: ChainEvent[];
  readonly reports: unknown[];
  /** Every step of the reads, in order. */
  readonly steps: Step[];
  now: number;
  feed: bigint | null;
  contextSlot: bigint;
  txSlot: bigint;
  blockTime: bigint | null;
  genesis: string;
  deny: DenyReason | null;
  answer: Answer;
  /** Empties every record (not the client: its lock, its mark and its versions stay). */
  clear(): void;
}

/** A sink with a private list: `outcome` must be called on the sink it was given, not as a bare function. */
class Keeper {
  readonly #onto: ReadOutcome[];
  readonly #steps: Step[];
  readonly #throws: boolean;
  constructor(onto: ReadOutcome[], steps: Step[], throws: boolean) {
    this.#onto = onto;
    this.#steps = steps;
    this.#throws = throws;
  }
  outcome(o: ReadOutcome): void {
    this.#onto.push(o);
    this.#steps.push('outcome');
    if (this.#throws) {
      throw new Error('the outcome sink failed');
    }
  }
}

export function rig(o: { readonly sink?: SinkKind; readonly tighten?: { readonly maxRequestBytes?: number } } = {}): Rig {
  const sink = o.sink ?? 'keeps';
  const outcomes: ReadOutcome[] = [];
  const steps: Step[] = [];
  const tickets = new Set<Ticket>();
  const budget: BudgetGovernor = {
    acquire: (method, priority) => {
      steps.push('acquire');
      r.asked.push({ method, priority, granted: r.deny === null });
      if (r.deny !== null) {
        return { ok: false, reason: r.deny, retryAtMs: RETRY_AT };
      }
      const ticket = Object.freeze({}) as Ticket;
      tickets.add(ticket);
      return { ok: true, ticket };
    },
    settle: (t, s) => {
      assert.ok(tickets.delete(t), 'each ticket is settled once');
      steps.push('settle');
      r.settled.push(s);
    },
    chargeStream: () => false,
    shedLevel: () => 0,
    usage: () => [],
  };
  const client = createReadClient({
    endpoint: PUBLIC_MAINNET,
    transport: {
      post: async (q: HttpRequest): Promise<HttpOutcome> => {
        steps.push('post');
        const body = parseLossless(q.bodyText) as { readonly id: bigint; readonly method: ReadMethod; readonly params: readonly Json[] };
        const s: Sent = { id: body.id, method: body.method, params: body.params };
        r.sent.push(s);
        r.now += 40;
        return await r.answer(s, r);
      },
    },
    budget,
    mono: { nowMs: () => r.now },
    slots: {
      report: (channel, s) => {
        steps.push('report');
        r.reports.push([channel, s]);
      },
      currentSlot: () => r.feed,
    },
    wall: { now: () => 1_795_513_830_000 },
    stream: { recycle: () => undefined },
    events: { event: (e) => void r.events.push(e) },
    ...(o.tighten === undefined ? {} : { tighten: o.tighten }),
    ...(sink === 'none' ? {} : { outcomes: new Keeper(outcomes, steps, sink === 'throws') }),
  });
  const r: Rig = {
    client,
    sent: [],
    asked: [],
    settled: [],
    outcomes,
    events: [],
    reports: [],
    steps,
    now: 1_000_000,
    feed: FEED,
    contextSlot: FEED,
    txSlot: FEED - 3n,
    blockTime: 1_795_513_826n,
    genesis: MAINNET_GENESIS_HASH,
    deny: null,
    answer: good,
    clear: () => {
      for (const list of [r.sent, r.asked, r.settled, r.outcomes, r.events, r.reports, r.steps] as unknown[][]) {
        list.length = 0;
      }
    },
  };
  return r;
}

/** A rig whose lock is open, its records empty. */
export async function open(o: Parameters<typeof rig>[0] = {}): Promise<Rig> {
  const r = rig(o);
  assert.ok((await r.client.verifyCluster()).ok);
  r.clear();
  return r;
}

// ---------------------------------------------------------------- the calls

export interface Call {
  readonly name: string;
  readonly method: ReadMethod;
  /** Whether the answer has a slot the client judges (stale, ahead, went-back). */
  readonly judged: boolean;
  readonly go: (c: ReadClient, o: CallOpts) => Promise<ChainResult<unknown>>;
}
/** Every read of the client that is one request; verifyCluster and chainTime are the tests' own. */
export const CALLS: readonly Call[] = Object.freeze([
  { name: 'slot', method: 'getSlot', judged: true, go: (c, o) => c.slot(o) },
  { name: 'blockHeight', method: 'getBlockHeight', judged: false, go: (c, o) => c.blockHeight(o) },
  { name: 'finalizedBlockHeight', method: 'getBlockHeight', judged: false, go: (c, o) => c.finalizedBlockHeight(o) },
  { name: 'accounts', method: 'getMultipleAccounts', judged: true, go: (c, o) => c.accounts([key(1), key(2)], o) },
  { name: 'priorityFees', method: 'getRecentPrioritizationFees', judged: false, go: (c, o) => c.priorityFees(key(1), o) },
  { name: 'rentExemptMinimum', method: 'getMinimumBalanceForRentExemption', judged: false, go: (c, o) => c.rentExemptMinimum(165, o) },
  { name: 'recentSignatures', method: 'getSignaturesForAddress', judged: false, go: (c, o) => c.recentSignatures(key(7), { limit: 5 }, o) },
  { name: 'transaction', method: 'getTransaction', judged: false, go: (c, o) => c.transaction(sig(4), o) },
  { name: 'simulate', method: 'simulateTransaction', judged: true, go: (c, o) => c.simulate(unsigned(), o) },
  { name: 'programAccounts', method: 'getProgramAccounts', judged: true, go: (c, o) => c.programAccounts(holders(), o as CallOpts & { readonly priority: 'P1' }) },
] satisfies readonly Call[]);

const NEVER_SENT = Object.freeze({
  recentSignatures: (c: ReadClient, o: CallOpts) => c.recentSignatures(key(7), { limit: 0 }, o),
  transaction: (c: ReadClient, o: CallOpts) => c.transaction('x' as Signature, o),
  simulate: (c: ReadClient, o: CallOpts) => c.simulate(new Uint8Array(3), o),
  programAccounts: (c: ReadClient, o: CallOpts) => c.programAccounts({ ...holders(), memcmp: [] } as unknown as SizedQuery, o as CallOpts & { readonly priority: 'P1' }),
});
/** The four reads whose builder's refusal is the `our-bug` result (7h-3): each asked for something it cannot write. */
export const REFUSED: readonly Call[] = Object.freeze(CALLS.filter((c) => Object.hasOwn(NEVER_SENT, c.name)).map((c) => ({ ...c, go: NEVER_SENT[c.name as keyof typeof NEVER_SENT] })));

/** The five fields of an outcome, each checked, as a plain object to compare. */
export function plain(o: ReadOutcome): ReadOutcome {
  assert.ok(Object.isFrozen(o), 'an outcome is frozen');
  assert.deepEqual(Object.keys(o).sort(), ['bytes', 'failure', 'feature', 'method', 'priority'], 'exactly the five fields: nothing of the request or the answer');
  assert.ok(o.failure === null || Object.isFrozen(o.failure), 'its failure is frozen');
  assert.ok(Number.isSafeInteger(o.bytes) && o.bytes >= 0, `bytes ${String(o.bytes)}`);
  return { ...o };
}
