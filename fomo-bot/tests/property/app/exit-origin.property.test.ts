// What T1 checks before it sells (docs/PHASE3_DESIGN.md s.24.7, s.24.8 and s.24.20; step 3k-3), on random histories: the
// owner's /panic and /sell asked, confirmed, finished or replaced, a kill among them, sells of three positions landing or
// failing in any pool, fee budgets spent, and exits asked by the bot or in the name of any order, in any pool. A small model
// written here says what each exit must be, and T1 must answer exactly that:
// - an owner's exit is approved only for a confirmed, unfinished order that covers the position (a /sell of it, a /panic
//   confirmed at or after its opening);
// - every approved exit is in the pool of the position's last written landed order, or for one of a curve in the canonical
//   PumpSwap pool of its mint (by the reference of tests/unit/venues/pda-ref.ts), against wSOL;
// - a spent budget stops the bot's own exits before anything is written, never the owner's;
// - a not-run changes not one row and uses no exit number; an approved exit uses one.
// A finished /sell of another position may be told as either code (R567). Written before the code.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { approveExitTx, type ExitRequest } from '../../../src/app/approve-tx.ts';
import { base58Of } from '../../../src/core/encode.ts';
import { readPosition } from '../../../src/storage/repo-book.ts';
import { finishRequest } from '../../../src/storage/repo-requests.ts';
import { EXIT_MARKET, exitRequest, txWorld } from '../../unit/app/tx-world.ts';
import { T } from '../../unit/app/world.ts';
import { dump } from '../../unit/storage/helpers.ts';
import { exitOrder, landBuy } from '../../unit/storage/landed-buy.ts';
import { confirmed, insert, overDb, pair, positionOf, question } from '../../unit/storage/requests-world.ts';
import { PROGRAM } from '../../unit/venues/layouts.ts';
import { keyBytesOf, refFindPda, utf8 } from '../../unit/venues/pda-ref.ts';

type Pool = ExitRequest['market']['pool'];
const WSOL_MINT = EXIT_MARKET.pool.quoteMint;
const madeUp = (n: number): string => base58Of(new Uint8Array(32).fill(n));
const canonical = (mint: string): string => {
  const maker = refFindPda([utf8('pool-authority'), keyBytesOf(mint)], PROGRAM.pump).address;
  return refFindPda([utf8('pool'), Uint8Array.of(0, 0), keyBytesOf(maker), keyBytesOf(mint), keyBytesOf(WSOL_MINT)], PROGRAM.pumpswap).address;
};

interface Coin {
  readonly n: number;
  readonly mint: string;
  readonly openedAt: number;
  readonly home: string;
  readonly bought: Pick<Pool, 'id' | 'venue'>;
}
const coin = (n: number, bought: Coin['bought'], openedAt: number): Coin => ({ n, mint: madeUp(30 + n), openedAt, home: canonical(madeUp(30 + n)), bought });
/** Two bought on a curve, one in a PumpSwap pool; the /panics of the test are confirmed around the last two openings. */
const COINS = [
  coin(1, { id: madeUp(41), venue: 'pump-curve' }, T - 40_000),
  coin(2, { id: madeUp(42), venue: 'pump-curve' }, T - 20_000),
  coin(3, { id: madeUp(43), venue: 'pumpswap' }, T - 20_001),
] as const;
/** created_at of an order; confirmed a second later. */
const ASKED = [T - 41_002, T - 41_000, T - 21_002, T - 21_001, T - 21_000, T - 10_000] as const;
const DAY_BUDGET = 3_375_000n; // TUNABLES' exit fee budget of one position a day, at its cap

type Action =
  | { readonly t: 'order'; readonly kind: 'panic' | 'sell'; readonly coin: number; readonly asked: number }
  | { readonly t: 'other'; readonly kind: 'kill' | 'unpause' | 'question' }
  | { readonly t: 'finish'; readonly which: number; readonly end: 'done' | 'superseded' | 'gave-up' }
  | { readonly t: 'trade'; readonly coin: number; readonly pool: number; readonly lands: boolean; readonly spends: boolean; readonly at: number }
  | { readonly t: 'exit'; readonly coin: number; readonly pool: number; readonly quote: boolean; readonly origin: 'automatic' | number };

const nth = fc.nat(2);
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ t: fc.constant('order' as const), kind: fc.constantFrom('panic' as const, 'sell' as const), coin: nth, asked: fc.nat(ASKED.length - 1) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('other' as const), kind: fc.constantFrom('kill' as const, 'unpause' as const, 'question' as const) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('finish' as const), which: fc.nat(9), end: fc.constantFrom('done' as const, 'superseded' as const, 'gave-up' as const) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('trade' as const), coin: nth, pool: fc.nat(3), lands: fc.boolean(), spends: fc.boolean(), at: fc.nat(3) }) },
  {
    weight: 10,
    arbitrary: fc.record({
      t: fc.constant('exit' as const),
      coin: nth,
      pool: fc.oneof({ weight: 4, arbitrary: fc.constant(0) }, { weight: 3, arbitrary: fc.integer({ min: 1, max: 5 }) }),
      quote: fc.oneof({ weight: 9, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
      origin: fc.oneof({ weight: 1, arbitrary: fc.constant('automatic' as const) }, { weight: 3, arbitrary: fc.nat(9) }),
    }),
  },
);

/** One order of the model: covers() is the whole proof. */
interface Order {
  readonly kind: 'panic' | 'sell' | 'kill' | 'unpause' | 'question';
  readonly coin: number;
  readonly confirmedAt: number;
  over: boolean;
}

describe('T1 sells only for a real order and only where the position is held (step 3k-3)', () => {
  it('property: T1 answers what the model says, whatever was asked, sold or finished before (P: any order; any pool; the newest by time; the owner under the budget)', () => {
    const seen: Record<string, number> = {};
    fc.assert(
      fc.property(fc.array(action, { minLength: 12, maxLength: 24 }), (actions) => {
        const w = txWorld();
        try {
          const rows = overDb(w.db);
          pair(rows);
          for (const c of COINS) {
            landBuy(w.db, { id: positionOf(c.n), mint: c.mint, pool: c.bought.id, venue: c.bought.venue, openedAt: c.openedAt, landedAt: T - 5_000 });
          }
          const orders: Order[] = []; // the request of row n is orders[n - 1]
          const last: Pick<Pool, 'id' | 'venue'>[] = COINS.map((c) => c.bought);
          const burnt: bigint[] = COINS.map(() => 0n);
          let made = 0;
          /** 0 the last landed order's pool, 1 the canonical one, 2 a pool of nobody's, 3 where it was bought, 4 and 5 the other venue. */
          const poolOf = (i: number, which: number): Pick<Pool, 'id' | 'venue'> => {
            const c = COINS[i] as Coin;
            const now = last[i] as Pick<Pool, 'id' | 'venue'>;
            return ([now, { id: c.home, venue: 'pumpswap' }, { id: madeUp(50), venue: 'pumpswap' }, c.bought, { id: now.id, venue: now.venue === 'pumpswap' ? 'raydium-cpmm' : 'pumpswap' }, { id: c.home, venue: 'pump-curve' }] as const)[which] as Pick<Pool, 'id' | 'venue'>;
          };
          const finish = (n: number, end: 'done' | 'superseded' | 'gave-up'): void => {
            const o = orders[n - 1];
            if (o !== undefined && (o.kind === 'panic' || o.kind === 'sell') && !o.over) {
              w.db.transaction((tx) => finishRequest(tx, T + 1, n, end));
              o.over = true;
            }
          };
          for (const a of actions) {
            if (a.t === 'order') {
              // one running order of a kind and position at a time: a new one ends the old one
              orders.forEach((o, i) => void (o.kind === a.kind && (a.kind === 'panic' || o.coin === a.coin) && finish(i + 1, 'superseded')));
              const created_at = ASKED[a.asked] as number;
              if (!orders.some((o) => o.kind === 'question')) {
                orders.push({ kind: a.kind, coin: a.coin, confirmedAt: created_at + 1_000, over: false });
                confirmed(rows, orders.length, a.kind, { created_at, ...(a.kind === 'sell' ? { position_id: positionOf((COINS[a.coin] as Coin).n) } : {}) });
              }
            } else if (a.t === 'other') {
              if (!orders.some((o) => o.kind === 'question')) {
                orders.push({ kind: a.kind, coin: 0, confirmedAt: 0, over: false });
                if (a.kind === 'question') {
                  insert(rows, question(orders.length, 'panic', { created_at: T - 1 }));
                } else {
                  confirmed(rows, orders.length, a.kind);
                }
              }
            } else if (a.t === 'finish') {
              finish(a.which, a.end);
            } else if (a.t === 'trade') {
              const where = poolOf(a.coin, a.pool);
              const fee = a.spends && !a.lands ? DAY_BUDGET : 5_000n;
              // a landed sell carries times before the buy's landing: only the order of the rows says which is newest (P205)
              exitOrder(w.db, { positionId: positionOf((COINS[a.coin] as Coin).n), pool: where.id, venue: where.venue, status: a.lands ? 'landed' : 'failed', units: 1_000n, fee, at: T - 10_000 + a.at });
              if (a.lands) {
                last[a.coin] = where;
              } else {
                burnt[a.coin] = (burnt[a.coin] as bigint) + fee;
              }
            } else {
              const c = COINS[a.coin] as Coin;
              const [id, record] = [positionOf(c.n), last[a.coin] as Pick<Pool, 'id' | 'venue'>];
              const pool: Pool = { ...poolOf(a.coin, a.pool), quoteMint: a.quote ? WSOL_MINT : c.mint };
              const allowed = a.quote && ((pool.id === record.id && pool.venue === record.venue) || (record.venue === 'pump-curve' && pool.venue === 'pumpswap' && pool.id === c.home));
              const spent = (burnt[a.coin] as bigint) >= DAY_BUDGET;
              const o = a.origin === 'automatic' ? undefined : orders[a.origin - 1];
              const isOrder = o !== undefined && (o.kind === 'sell' || o.kind === 'panic');
              const mine = isOrder && (o.kind === 'panic' ? c.openedAt <= o.confirmedAt : o.coin === a.coin);
              const want: readonly string[] =
                a.origin === 0
                  ? ['error:bad-request']
                  : a.origin !== 'automatic' && !(mine && !o?.over)
                    ? !isOrder || !o.over
                      ? ['error:owner-order-missing']
                      : mine
                        ? ['error:owner-order-over']
                        : ['error:owner-order-missing'] // never an order for this position (R567, decided: requestOver asks for the position too)
                    : !allowed
                      ? ['error:wrong-pool']
                      : a.origin === 'automatic' && spent
                        ? ['auto-exits-stopped']
                        : ['approved'];
              const p = readPosition(w.db, id);
              const before = dump(w.db);
              const slot = w.slot.value as bigint;
              const quote = { ...EXIT_MARKET.quote, slot, feeConfigSlot: slot - 5n };
              const out = approveExitTx(
                w.deps,
                exitRequest(
                  w.deps,
                  id,
                  { origin: a.origin === 'automatic' ? { kind: 'automatic', sellSimPassed: true } : { kind: 'owner', requestId: a.origin }, market: { ...EXIT_MARKET, quote, pool } },
                  { mint: c.mint, tokenAccount: `AtaOf${c.mint}`, venue: pool.venue, pool: pool.id, inAmount: p.tokenUnits, quoteSlot: slot, feeConfigSlot: slot - 5n, orderId: `or_${(made += 1).toString(16).padStart(32, '0')}` },
                ),
              );
              const got = out.kind === 'not-run' ? out.code : out.kind;
              assert.ok(want.includes(got), `wanted ${want.join(' or ')}, got ${got}${out.kind === 'refused' ? `: ${out.problems.join()}` : ''}`);
              seen[got] = (seen[got] ?? 0) + 1;
              if (out.kind === 'approved') {
                seen[a.origin === 'automatic' ? 'own' : 'ordered'] = (seen[a.origin === 'automatic' ? 'own' : 'ordered'] ?? 0) + 1;
                seen['moved'] = (seen['moved'] ?? 0) + (pool.id === record.id ? 0 : 1);
                seen['ordered, spent'] = (seen['ordered, spent'] ?? 0) + (spent ? 1 : 0);
                assert.deepEqual([out.exitSeq, out.plan.pool, out.plan.venue], [p.exitSeq, pool.id, pool.venue]);
                assert.equal(readPosition(w.db, id).exitSeq, p.exitSeq + 1);
                w.slot.value = slot + 30n; // the token is not used: it expires
              } else {
                assert.equal(dump(w.db), before, `${got}: a row changed`);
              }
            }
          }
        } finally {
          w.db.close();
        }
      }),
      { numRuns: 100, seed: 324_208 },
    );
    const often = { own: 10, ordered: 20, moved: 3, 'ordered, spent': 3, 'auto-exits-stopped': 5, 'error:wrong-pool': 20, 'error:owner-order-missing': 30, 'error:owner-order-over': 10, 'error:bad-request': 5 };
    for (const [what, least] of Object.entries(often)) {
      assert.ok((seen[what] ?? 0) >= least, `${what}: ${seen[what] ?? 0} of at least ${least} (${JSON.stringify(seen)})`);
    }
  });
});
