// The data plane's part of R4 part 1's fix round (PHASE3_DESIGN s.21.20: P141, P144, P147, P149, P150), over the fake
// provider of data-plane-world.ts. By the main session, for the planted bugs of the set 'plane' (scratchpad mut-r4.py):
// - no coverage in the evidence, or that of a skipped audit: 'the evidence';
// - left-out legs that never reach the flow book: 'left-out legs';
// - an hour with an open reason that the baselines never hear of, or only by its last signal step: 'signalOpen';
// - a refused rent taken as learned: 'a rent';
// - a reason counted at every step, or its time with the step that opened it: 'the report counts';
// - an audit the baselines never get, or its ratios alone: 'the baselines get'.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as planeFile from '../../../src/app/data-plane.ts';
import { rentFormula } from '../../../src/chain/decode.ts';
import { FOMO } from '../../../src/fomo/addresses.ts';
import type { AuditResult, MinuteCounts, SignalInput } from '../../../src/fomo/anchors.ts';
import type { FlowSink } from '../../../src/fomo/flow.ts';
import { addr } from '../fomo/flow-fixtures.ts';
import { HOUR_UTC, MINTS, TIMEOUT, heard, isPage, planeWorld, result, spiedPlane, traffic, type Knobs, type PlaneWorld } from './data-plane-world.ts';

const RENT = 'getMinimumBalanceForRentExemption';
const mintAt = (i: number) => addr(MINTS[i] as Uint8Array);

describe('what a window and its evidence say (P141, P149)', () => {
  it('the evidence has the coverage of the newest audit that had one, also after an audit that says nothing', async () => {
    const w = planeWorld(planeFile);
    w.plane.start();
    traffic(w, { fromMs: 1_000, toMs: 400_000, everyMs: 700, coins: 1 });
    for (let i = 0; i < 40; i += 1) {
      w.at(140_000 + i * 1_000, () => {
        w.trade({ lost: true }); // the node never sends it: only the audit can know
      });
    }
    await w.until(100_000);
    assert.equal(w.plane.crowd(mintAt(0))?.evidence.auditCoverageBps, null);
    await w.until(300_000);
    const { audits } = w.report();
    assert.equal(audits.done, 2);
    const newest = w.plane.crowd(mintAt(0))?.evidence.auditCoverageBps ?? null;
    assert.ok(newest !== null && newest < 9_500 && newest === audits.lowestBps, `the second one: ${String(newest)}`);
    w.knobs.answer = (s) => (isPage(s, FOMO.marker) ? TIMEOUT : undefined);
    await w.until(390_000);
    assert.equal(w.report().audits.skipped.unread, 1);
    assert.equal(w.plane.crowd(mintAt(0))?.evidence.auditCoverageBps, newest);
  });

  it('left-out legs reach the flow book, and its windows count them', async () => {
    let sink: FlowSink | null = null;
    const copy = await spiedPlane((maker, real, args) => {
      if (maker === 'createIngest') {
        sink = (args[0] as { readonly flow: FlowSink }).flow;
      }
      return real(...args);
    });
    const w = planeWorld(copy);
    w.plane.start();
    await w.until(20_000);
    w.trade();
    await w.advance(1_000);
    assert.ok(sink !== null);
    (sink as FlowSink).leftOut(Object.freeze({ mint: mintAt(0), monoMs: w.clock.mono, why: 'unsized' }));
    (sink as FlowSink).leftOut(Object.freeze({ mint: mintAt(0), monoMs: w.clock.mono, why: 'other' }));
    (sink as FlowSink).leftOut(Object.freeze({ mint: mintAt(0), monoMs: w.clock.mono, why: 'other' }));
    await w.advance(11_000);
    assert.deepEqual(w.plane.crowd(mintAt(0))?.windows.map((x) => [x.legs, x.unsizedLegs, x.leftOutLegs]), [[1, 1, 3], [1, 1, 3], [1, 1, 3]], 'the last number holds the one before it (R350)');
  });
});

describe('what the baselines learn from (P144)', () => {
  const minutesOf = async (over: Partial<Knobs>, more: (w: PlaneWorld) => void): Promise<readonly boolean[]> => {
    const got: boolean[] = [];
    const copy = await spiedPlane((maker, real, args) => {
      const out = real(...args) as object;
      return maker === 'createBaselines' ? heard(out as { minute(...a: unknown[]): void }, { minute: (_utc, m) => void got.push((m as MinuteCounts).signalOpen) }) : out;
    });
    const w = planeWorld(copy, { wall: HOUR_UTC, ...over });
    w.plane.start();
    traffic(w, { fromMs: 45_000, toMs: 185_000, everyMs: 1_000 }); // none while the logs are missing: an audit would tell of those
    more(w);
    await w.until(182_000);
    return got;
  };

  it("signalOpen: a minute in which any signal step had a measured reason open; 'rate-unproven' and 'drops-unmeasured' are none (P172; P: rate-unproven counted, so a new bot never learns)", async () => {
    assert.deepEqual(await minutesOf({}, () => undefined), [false, false, false]);
    // the logs are missing from the start: open at 40 s, gone by 50 s, all inside the first minute
    const back = (w: PlaneWorld): void => {
      w.at(41_000, () => {
        w.knobs.refuseLogs = false;
        w.drop();
      });
    };
    assert.deepEqual(await minutesOf({ refuseLogs: true }, back), [true, false, false]);
  });

  it('the baselines get the very AuditResult the signal gets, also one without ratios', async () => {
    const told: AuditResult[] = [];
    const given: AuditResult[] = [];
    const copy = await spiedPlane((maker, real, args) => {
      const out = real(...args) as object;
      if (maker === 'createBaselines') {
        return heard(out as { audit(...a: unknown[]): void }, { audit: (_utc, r) => void told.push(r as AuditResult) });
      }
      return maker === 'createFomoSignal'
        ? heard(out as { step(...a: unknown[]): void }, {
            step: (i) => {
              const { audit } = i as SignalInput;
              if (audit !== null) {
                given.push(audit);
              }
            },
          })
        : out;
    });
    const w = planeWorld(copy);
    w.knobs.answer = (s) => (isPage(s, FOMO.signer) || isPage(s, FOMO.feeAccount) ? TIMEOUT : undefined);
    w.plane.start();
    traffic(w, { fromMs: 1_000, toMs: 200_000, everyMs: 700 });
    await w.until(200_000);
    assert.equal(told.length, 2);
    assert.ok(told.every((r, i) => r === given[i]));
    assert.deepEqual(told.map((r) => [r.signerRatioBps, r.feeRatioBps]), [[null, null], [null, null]]);
    assert.ok(told[1]?.stream.coverageBps !== null, 'its coverage counts for the hour');
  });
});

describe('the reasons of FOMO_SIGNAL in the report (C115)', () => {
  it('the report counts how often each one opened and how long it was open, from signal step to signal step', async () => {
    const w = planeWorld(planeFile, { refuseLogs: true });
    w.plane.start();
    const connect = (refuse: boolean) => (): void => {
      w.knobs.refuseLogs = refuse;
      w.drop();
    };
    w.at(41_000, connect(false));
    w.at(61_000, connect(true));
    w.at(121_000, connect(false));
    await w.until(9_000);
    assert.deepEqual(w.report().signal['drops-unmeasured'], { opened: 0, openMs: 0 }, 'no signal step yet');
    assert.deepEqual(w.report().signal['rate-unproven'], { opened: 0, openMs: 0 });
    await w.until(151_000);
    const s = w.report().signal;
    assert.deepEqual(s['drops-unmeasured'], { opened: 1, openMs: 140_000 }, 'from the first step on, C110');
    assert.deepEqual(s['rate-unproven'], { opened: 1, openMs: 140_000 }, 'from the first step on, and no baseline here (P172)');
    // missing for 30 s at the step of 40 s, back by 50 s; missing again from about 62 s: open at 100 s, back by 130 s
    assert.deepEqual(s['logs-missing'], { opened: 2, openMs: 10_000 + 30_000 });
    assert.deepEqual(s['rate-low'], { opened: 0, openMs: 0 });
  });
});

describe('a rent that cannot be true (P150)', () => {
  it('is not given out, and is asked again 15 s later, until a true one comes', async () => {
    const w = planeWorld(planeFile);
    const low = rentFormula(165) / 10n - 1n;
    w.knobs.answer = (s) => (s.method === RENT && Number(s.params[0]) === 165 ? result(s, low) : undefined);
    w.plane.start();
    await w.until(100_000);
    const asked = w.asked(RENT).filter((s) => Number(s.params[0]) === 165);
    assert.ok(asked.length >= 5, `asked ${String(asked.length)} times`);
    assert.equal(w.plane.rent.rentFor(165), null);
    assert.equal(w.plane.rent.wsolHelperRent(), null);
    w.knobs.answer = () => undefined;
    await w.until(150_000);
    assert.equal(w.plane.rent.rentFor(165), rentFormula(165));
    assert.equal(w.plane.rent.rentFor(170), rentFormula(170), 'the other sizes follow');
    assert.ok(w.report().loops.p0.throws === 0);
  });
});
