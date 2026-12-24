// Property test of the held probe (step 3k-6b, PHASE3_DESIGN s.24.24, P237 to P240), written before src/safety/held.ts (D14):
// held.ts and the real createProbe over one coin, any answer at any call, any time each call takes, and a pass of the same
// coin some time before. Held against a model that only looks at what went over the two clients:
// - `sells` exactly when the last simulated sale passed; `honeypot` exactly when it was a hook's refusal and the last pass is
//   less than 1,800,000 ms old at the end; everything else `unclear`;
// - the code is of the list, so no address is in an answer (held-fixtures.ts's `checked`), and nothing ever rejects;
// - no request follows an answer that is no good; every request at P1 'safety'; at most 3 pre-reads and 2 simulations;
// - none begins 45,000 ms after the first or later, and the answer is there before 60,000 ms.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { createHeldProbe } from '../../../src/safety/held.ts';
import { BEGAN, c95World, realRig, type C95World } from '../../unit/safety/held-fixtures.ts';
import { FAILURES } from '../../unit/safety/holder-fixtures.ts';
import { P1_SAFETY, failWith, okAccounts, passWith, type SentTx } from '../../unit/safety/probe-fixtures.ts';
import { show } from '../../unit/safety/vet-fixtures.ts';

const COINS: readonly C95World[] = [c95World('pump-curve', 'spl', 0), c95World('pump-curve', 'token-2022', 1), c95World('pumpswap', 'token-2022', 2)];
const WINDOW = 1_800_000;

const BAD_READS = ['failed', 'short', 'unjudged', 'null', 'throw', 'reject'] as const;
const SALES = ['pass', 'pass', 'hook', 'hook', 'wrong', 'wrong', 'decrease', 'loss', 'failed', 'null', 'throw'] as const;
const step = fc.record({ read: fc.oneof({ arbitrary: fc.constant('good' as const), weight: 12 }, { arbitrary: fc.constantFrom(...BAD_READS), weight: 1 }), sale: fc.constantFrom(...SALES), failure: fc.constantFrom(...Object.values(FAILURES)), part: fc.oneof(fc.constant(0), fc.constant(1), fc.double({ min: 0, max: 1, noNaN: true })) });

describe('any answers, any times', () => {
  it('the kind follows from the last simulated sale and the self-test alone; the bounds of requests and of time hold', async () => {
    let sold = 0;
    let caught = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.nat(COINS.length - 1),
        fc.array(step, { minLength: 9, maxLength: 9 }),
        fc.option(fc.oneof(fc.constantFrom(0, WINDOW - 1, WINDOW), fc.nat(2 * WINDOW)), { nil: null }),
        fc.boolean(),
        async (coin, steps, passedBefore, fast) => {
          const r = realRig(createHeldProbe, COINS[coin] as C95World, 7n);
          let now = BEGAN;
          r.clock.now = () => now;
          let lastPass: number | null = null;
          if (passedBefore !== null) {
            assert.equal((await r.ask()).code, 'sells');
            lastPass = now;
            now += passedBefore;
          }
          const start = now;
          const calls: { readonly at: number; readonly what: 'read' | 'list' | 'pre' | 'sale'; readonly answer: string }[] = [];
          /** One call begins: its answer, after its share of the timeout (a fraction short of it). */
          const next = (what: 'read' | 'list' | 'pre' | 'sale', timeout: number): (typeof steps)[number] => {
            const s = steps[calls.length] ?? assert.fail('more than nine calls');
            calls.push({ at: now - start, what, answer: what === 'sale' ? s.sale : s.read });
            now += fast ? 0 : Math.floor(s.part * timeout);
            return s;
          };
          const read = (s: (typeof steps)[number], good: { readonly value: readonly unknown[] }): unknown => {
            switch (s.read) {
              case 'failed':
                return { ok: false, failure: s.failure };
              case 'short':
                return { ...good, value: good.value.slice(1) };
              case 'unjudged':
                return { ...good, judged: false };
              case 'null':
                return null;
              case 'throw':
                throw new Error(r.w.mint);
              case 'reject':
                return Promise.reject(new Error(r.w.mint));
              default:
                return good;
            }
          };
          const answers = r.w.holderAnswers;
          r.rec.script.pool = r.rec.script.batch = (c) => read(next('read', 5_000), okAccounts((c.keys ?? []).map((k) => r.w.chain.get(k) ?? null), r.w.contextSlot) as never);
          r.rec.script['holders-1'] = () => read(next('list', 15_000), answers[1] as never);
          r.rec.script['holders-2'] = () => read(next('list', 15_000), answers[2] as never);
          r.h.script.accounts = (keys) => read(next('pre', 5_000), okAccounts(keys.map((k) => r.h.chain.get(k) ?? null)) as never);
          r.h.script.simulate = (tx: SentTx) => {
            const s = next('sale', 5_000);
            switch (s.sale) {
              case 'pass':
                return passWith(r.h)(tx);
              case 'hook':
                return failWith(r.h, 'other', 1, { hook: true })(tx);
              case 'wrong':
                return failWith(r.h, r.w.venue === 'pumpswap' ? 'pumpswap' : 'pump', r.w.venue === 'pumpswap' ? 6061 : 6094)(tx);
              case 'decrease':
                return passWith(r.h, { decrease: 6n })(tx);
              case 'loss':
                return passWith(r.h, { proceeds: 1n })(tx);
              case 'failed':
                return Promise.resolve({ ok: false, failure: s.failure });
              case 'null':
                return Promise.resolve(null);
              default:
                throw new Error(tx.seller);
            }
          };
          const o = await r.ask();
          const what = show({ calls, passedBefore, o });
          const last = calls.at(-1);
          const green = lastPass !== null && now - lastPass < WINDOW;
          const kind = last?.what !== 'sale' ? 'unclear' : last.answer === 'pass' ? 'sells' : last.answer === 'hook' && green ? 'honeypot' : 'unclear';
          assert.equal(o.kind, kind, what);
          sold += kind === 'sells' ? 1 : 0;
          caught += kind === 'honeypot' ? 1 : 0;
          // a holder list that is short shows in the sum of both only: the second list may still be asked for
          calls.slice(0, -1).forEach((c, i) => assert.ok(c.answer === (c.what === 'sale' ? 'wrong' : 'good') || (c.answer === 'short' && c.what === 'list' && calls[i + 1]?.what === 'list'), `nothing follows ${c.answer}: ${what}`));
          assert.ok(calls.every((c) => c.at < 45_000) && now - start < 60_000, what);
          assert.ok(calls.filter((c) => c.what === 'pre').length <= 3 && calls.filter((c) => c.what === 'sale').length <= 2, what);
          assert.ok([...r.rec.calls, ...r.h.pre, ...r.h.sims].every((c) => show(c.opts) === show(P1_SAFETY)), what);
        },
      ),
      { numRuns: 150 },
    );
    assert.ok(sold > 5 && caught > 0, `the run saw ${sold} sales and ${caught} honeypots`);
  });
});
