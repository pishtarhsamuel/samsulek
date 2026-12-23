// Faults under the owner's stop commands (docs/PHASE3_DESIGN.md s.24.19, step 3k-2: P198 and "A fault"): each statement and
// each commit of every command and button fails once, with a fault of each class, and after it (a) what was stored is whole,
// (b) the latch and the alerts are the ones of the design, (c) the reply tells the truth about the pause, KILL and the sale,
// and (d) the same button or command sent again works. Which transaction does what is not assumed: the test counts them on a
// run that succeeds, and judges each fault by what the database holds afterwards. Written before src/app/owner-stop.ts.
// Readings:
// - R533: "no latch" after a failed question means none of the stop commands' own: a full disk or an I/O error still latches
//   'storage' through the fault sink, as every such fault does today (and a throw of an unknown kind 'bug').
// - R534: a press whose first read fails is of an unknown kind. The design has no words for it, so only this is held: no
//   throw, nothing written, no word of a stop that is not there, and the same button works afterwards.
// - R535: the command's line and code name the fault (error:storage-full), as today's failed commands do.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RngError } from '../../../src/core/rng.ts';
import { setKill } from '../../../src/storage/repo-flags.ts';
import { unpause } from '../../../src/storage/repo-owner.ts';
import type { StorageErrorCode } from '../../../src/storage/sqlite.ts';
import { position, positionOf } from '../storage/requests-world.ts';
import { FAULT_CODES } from './faulty-db.ts';
import {
  WORDS,
  commands,
  killed,
  lastLine,
  lastNonce,
  lastReply,
  openQuestions,
  paused,
  press,
  replies,
  requests,
  running,
  send,
  stopWorld,
  type Hit,
  type StopWorld,
} from './owner-stop-world.ts';

/** One fault of each class for the sweeps: a full disk, a held lock, a refused write. The others are tried where it is one place. */
const CLASSES: readonly StorageErrorCode[] = ['full', 'busy', 'constraint'];
const isDisk = (code: StorageErrorCode): boolean => code === 'full' || code === 'io';
const errorOf = (code: StorageErrorCode): string => `error:storage-${code}`;
const raised = (w: StopWorld, code: string): boolean => w.alerts.seen.some((a) => a.code === code && a.severity === 'fatal');

/** A world with one open position, as it is just before the command under test. */
function ready(before: readonly string[] = []): StopWorld {
  const w = stopWorld();
  position(w.sql, 1);
  for (const text of before) {
    send(w, text);
  }
  w.alerts.seen.length = 0;
  return w;
}

/** Runs act once without a fault to count, then once for each statement and commit of each of its transactions, and each fault. */
function sweep(make: () => StopWorld, act: (w: StopWorld) => { readonly code: string }, check: (w: StopWorld, out: { readonly code: string }, code: StorageErrorCode, hit: Hit) => void): number {
  const probe = make();
  probe.gate.arm(null);
  act(probe);
  const counts = [...probe.gate.seen];
  probe.db.close();
  assert.ok(counts.length >= 2, `${counts.length} transactions`);
  let n = 0;
  for (const [i, statements] of counts.entries()) {
    for (let statement = 1; statement <= statements + 1; statement += 1) {
      for (const code of CLASSES) {
        const w = make();
        const hit: Hit = { tx: i + 1, statement, code };
        w.gate.arm(hit);
        try {
          const out = act(w);
          w.gate.arm(null);
          check(w, out, code, hit);
        } catch (e) {
          throw new Error(`transaction ${i + 1}, statement ${statement} of ${statements}, ${code}: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          w.db.close();
        }
        n += 1;
      }
    }
  }
  return n;
}

/** No reply says that nothing changed, that the stop is not stored, or that buys are stopped for this run only: it is stored. */
function saysNothingFalse(w: StopWorld): void {
  for (const { text } of replies(w.db)) {
    for (const words of ['Nothing changed', 'NOT stored', 'only until a restart', 'nothing is sold by it']) {
      assert.ok(!text.includes(words), `"${words}" after it was stored: ${text}`);
    }
  }
}
/** The latch holds at most what the fault sink itself sets. */
const noOwnLatch = (w: StopWorld, code: StorageErrorCode): void => {
  assert.deepEqual(w.latch.blocked(), isDisk(code) ? ['storage'] : []);
  assert.ok(!raised(w, 'pause-write-failed') && !raised(w, 'kill-write-failed'));
};

describe('a fault under /pause, /kill or /panic: the pause is stored first and alone (P198, P)', () => {
  const failedPause = { pause: WORDS.failed.pause, kill: (c: string) => WORDS.failed.kill(c, false), panic: (c: string) => WORDS.failed.panic(c, false) } as const;

  for (const command of ['pause', 'kill', 'panic'] as const) {
    it(`/${command}: no pause stored: latched, a fatal alert, its own words, no question; a pause stored: it stays, and the words say so`, () => {
      let without = 0;
      let kept = 0;
      sweep(ready, (w) => send(w, `/${command}`), (w, out, code) => {
        assert.equal(killed(w), false);
        if (!paused(w)) {
          without += 1;
          assert.equal(out.code, errorOf(code));
          assert.deepEqual(lastLine(w).slice(0, 2), [`cmd:${command}`, errorOf(code)]);
          assert.ok(w.latch.blocked().includes('pause-write-failed'), 'latched');
          assert.ok(raised(w, 'pause-write-failed'), 'a fatal alert');
          assert.deepEqual([requests(w), commands(w).filter((c) => c.includes('owner:'))], [[], []]);
          assert.deepEqual([lastReply(w).text, lastReply(w).nonce], [failedPause[command](errorOf(code)), null]);
        } else {
          kept += 1;
          noOwnLatch(w, code);
          assert.ok(commands(w).includes('owner-telegram owner:pause'));
          if (command === 'pause') {
            saysNothingFalse(w);
          } else {
            assert.equal(out.code, errorOf(code));
            assert.deepEqual(requests(w), [], 'no question');
            const words = command === 'kill' ? WORDS.failed.kill(errorOf(code), true) : WORDS.failed.panic(errorOf(code), true);
            assert.deepEqual([lastReply(w).text, lastReply(w).nonce], [words, null]);
          }
        }
        // sent again it works, whatever the fault was
        const again = paused(w) ? 'already-paused' : 'paused';
        assert.equal(send(w, `/${command}`).code, command === 'pause' ? again : 'confirm-open');
        assert.equal(paused(w), true);
      });
      assert.ok(without >= 9 && kept >= 6, `${without} without the pause, ${kept} with it: both sides were tried`);
    });
  }

  it('/panic with nothing to sell: a fault after the pause leaves it, and no reply says otherwise', () => {
    sweep(stopWorld, (w) => send(w, '/panic'), (w, _out, code) => {
      if (paused(w)) {
        noOwnLatch(w, code);
        assert.ok(!lastReply(w).text.includes('Nothing changed') && !lastReply(w).text.includes('only until a restart'));
      } else {
        assert.ok(w.latch.blocked().includes('pause-write-failed') && raised(w, 'pause-write-failed'));
      }
      assert.deepEqual([requests(w), killed(w)], [[], false]);
    });
  });

  it('paused already: a fault in the read of the pause latches as any failed pause; one behind it does not', () => {
    for (const command of ['pause', 'kill', 'panic'] as const) {
      sweep(() => ready(['/pause']), (w) => send(w, `/${command}`), (w, _out, code, hit) => {
        assert.equal(paused(w), true);
        if (hit.tx === 1) {
          assert.ok(w.latch.blocked().includes('pause-write-failed'), 'whether it was stored is not known: stopped for sure');
        } else {
          noOwnLatch(w, code);
        }
        assert.ok(!lastReply(w).text.includes('Nothing changed'));
      });
    }
  });

  it('no nonce (the random source refuses): the pause of /kill and /panic is there, no latch, the words say paused; /pause needs none (P)', () => {
    const code = 'error:rng-filter';
    for (const [command, words] of [['kill', WORDS.failed.kill(code, true)], ['panic', WORDS.failed.panic(code, true)]] as const) {
      const w = ready();
      w.nonceError = new RngError('rng-filter', 'injected by the test');
      assert.equal(send(w, `/${command}`).code, code);
      assert.deepEqual([paused(w), requests(w), w.latch.blocked(), lastReply(w).text, lastReply(w).nonce], [true, [], [], words, null]);
      assert.equal(send(w, '/pause').code, 'already-paused');
    }
  });

  it('the database is gone from the second transaction on, so no question and no reply: the pause is there, no throw', () => {
    for (const code of FAULT_CODES) {
      const w = ready();
      w.gate.arm({ tx: 2, statement: 1, code, later: true });
      send(w, '/kill');
      w.gate.arm(null);
      assert.deepEqual([paused(w), killed(w), requests(w), replies(w.db)], [true, false, [], []]);
    }
  });

  it('the database is gone altogether: /pause, /kill and /panic latch the entries and raise the fatal alert, without a throw or a reply (P)', () => {
    for (const command of ['pause', 'kill', 'panic'] as const) {
      for (const code of FAULT_CODES) {
        const w = ready();
        w.gate.arm({ tx: 1, statement: 1, code, later: true });
        assert.equal(send(w, `/${command}`).code, errorOf(code));
        w.gate.arm(null);
        assert.ok(w.latch.blocked().includes('pause-write-failed') && raised(w, 'pause-write-failed'));
        assert.deepEqual([paused(w), requests(w), replies(w.db)], [false, [], []]);
      }
    }
  });
});

describe('a fault under a button: what was not stored is said, and the button still works (P)', () => {
  /** Only the press's first read had run: its kind is not known yet (R534). */
  const kindUnknown = (w: StopWorld, command: string): boolean => lastLine(w)[0] !== `cmd:${command}`;

  it('kill: not stored: latched, a fatal alert, "KILL is NOT stored", KILL not marked; stored: marked, and nothing false is said', () => {
    let notStored = 0;
    let stored = 0;
    sweep(() => ready(['/kill']), (w) => press(w, lastNonce(w)), (w, out, code) => {
      const nonce = String(requests(w)[0]?.nonce);
      if (killed(w)) {
        stored += 1;
        assert.equal(w.latch.killSeen(), true);
        assert.ok(!w.latch.blocked().includes('kill-write-failed') && !raised(w, 'kill-write-failed'));
        saysNothingFalse(w);
        assert.equal(press(w, nonce).code, 'tap:already');
        return;
      }
      notStored += 1;
      assert.equal(w.latch.killSeen(), false, 'marked only when it is stored');
      assert.equal(out.code, errorOf(code));
      assert.deepEqual([openQuestions(w).length, commands(w).filter((c) => c.endsWith('owner:kill'))], [1, []], 'nothing of the press is there');
      if (kindUnknown(w, 'kill')) {
        assert.ok(!lastReply(w).text.includes('KILL is set'));
      } else {
        assert.ok(w.latch.blocked().includes('kill-write-failed') && raised(w, 'kill-write-failed'));
        assert.equal(lastReply(w).text, WORDS.failed.kill(errorOf(code), true));
      }
      assert.equal(press(w, nonce).code, 'kill-set', 'the same button works afterwards');
      assert.equal(w.latch.killSeen(), true);
    });
    assert.ok(notStored >= 15 && stored >= 3, `${notStored} not stored, ${stored} stored`);
  });

  it('kill, the pause ended at the PC meanwhile: the words say that buys are stopped only until a restart (the latch does it)', () => {
    const make = (): StopWorld => {
      const w = ready(['/kill']);
      w.db.transaction((tx) => unpause(tx, w.clock.now(), 'owner-server'));
      return w;
    };
    let said = 0;
    sweep(make, (w) => press(w, lastNonce(w)), (w, _out, code) => {
      if (!killed(w) && !kindUnknown(w, 'kill')) {
        said += 1;
        assert.equal(lastReply(w).text, WORDS.failed.kill(errorOf(code), false));
        assert.ok(w.latch.blocked().includes('kill-write-failed'));
      }
    });
    assert.ok(said >= 15);
  });

  it('kill, KILL set already: a fault takes nothing back, and no word says that KILL is not there', () => {
    const make = (): StopWorld => {
      const w = ready(['/kill']);
      w.db.transaction((tx) => setKill(tx, w.clock.now(), 'cli'));
      return w;
    };
    sweep(make, (w) => press(w, lastNonce(w)), (w) => {
      assert.equal(killed(w), true);
      assert.ok(!replies(w.db).some((r) => r.text.includes('Nothing changed')) || kindUnknown(w, 'kill'));
    });
  });

  for (const [command, text] of [['panic', '/panic'], ['sell', `/sell ${positionOf(1)}`]] as const) {
    it(`${command}: no order: its words, no latch of its own; an order: it runs, and nothing false is said; never half of it`, () => {
      const [ok, words] = command === 'panic' ? ['panic-on', (c: string) => WORDS.failed.panic(c, true)] as const : ['sell-on', WORDS.failed.sell] as const;
      let none = 0;
      let runs = 0;
      sweep(() => ready([text]), (w) => press(w, lastNonce(w)), (w, out, code) => {
        const nonce = String(requests(w)[0]?.nonce);
        noOwnLatch(w, code);
        assert.equal(paused(w), command === 'panic');
        const inName = commands(w).filter((c) => c === `owner-telegram owner:${command}`).length;
        assert.equal(running(w).length, inName, 'the order and its owner row, or neither');
        if (running(w).length === 1) {
          runs += 1;
          saysNothingFalse(w);
          return;
        }
        none += 1;
        assert.equal(out.code, errorOf(code));
        if (!kindUnknown(w, command)) {
          assert.equal(lastReply(w).text, words(errorOf(code)));
        }
        assert.equal(press(w, nonce).code, ok);
      });
      assert.ok(none >= 15 && runs >= 3, `${none} without an order, ${runs} with one`);
    });
  }

  it('unpause: not stored: the pause stays and today\'s failed words are true; stored: nothing false is said; the buys are never free without the owner\'s row', () => {
    let kept = 0;
    let lifted = 0;
    sweep(() => ready(['/pause', '/resume pause']), (w) => press(w, lastNonce(w)), (w, out, code) => {
      const nonce = String(requests(w)[0]?.nonce);
      noOwnLatch(w, code);
      const inName = commands(w).filter((c) => c === 'owner-telegram owner:unpause').length;
      assert.equal(inName, paused(w) ? 0 : 1);
      if (!paused(w)) {
        lifted += 1;
        saysNothingFalse(w);
        return;
      }
      kept += 1;
      assert.equal(out.code, errorOf(code));
      if (!kindUnknown(w, 'resume')) {
        assert.equal(lastReply(w).text, WORDS.resumeFailed(errorOf(code)));
      }
      assert.equal(press(w, nonce).code, 'unpaused');
    });
    assert.ok(kept >= 15 && lifted >= 3, `${kept} kept, ${lifted} lifted`);
  });

  it('the database is gone altogether: no throw, no reply, nothing written, and each button works once it is back', () => {
    for (const [text, code] of [['/kill', 'kill-set'], ['/panic', 'panic-on'], [`/sell ${positionOf(1)}`, 'sell-on']] as const) {
      for (const fault of FAULT_CODES) {
        const w = ready([text]);
        const nonce = lastNonce(w);
        const before = [replies(w.db).length, commands(w).length];
        w.gate.arm({ tx: 1, statement: 1, code: fault, later: true });
        assert.equal(press(w, nonce).code, errorOf(fault));
        w.gate.arm(null);
        // a full disk or an I/O error lets the fault sink set the disk-db halt with its own engine row
        assert.deepEqual([replies(w.db).length, commands(w).filter((c) => !c.includes('halt-set')).length], before);
        assert.equal(press(w, nonce).code, code);
      }
    }
  });
});

describe('a fault under /sell or /resume pause: nothing is opened, nothing is latched by it, and the words are true', () => {
  for (const [command, text, before] of [['sell', `/sell ${positionOf(1)}`, []], ['resume', '/resume pause', ['/pause']]] as const) {
    it(`${text.split(' ')[0]}: each statement, and no nonce`, () => {
      const words = (c: string): string => (command === 'sell' ? WORDS.failed.sell(c) : WORDS.resumeFailed(c));
      const was = before.length === 1;
      const make = (): StopWorld => ready(before);
      const probe = make();
      probe.gate.arm(null);
      send(probe, text);
      assert.ok(probe.gate.seen.length >= 1);
      for (const [i, statements] of [...probe.gate.seen].entries()) {
        for (let statement = 1; statement <= statements + 1; statement += 1) {
          for (const code of CLASSES) {
            const w = make();
            w.gate.arm({ tx: i + 1, statement, code });
            assert.equal(send(w, text).code, errorOf(code));
            w.gate.arm(null);
            assert.deepEqual([lastReply(w).text, lastReply(w).nonce], [words(errorOf(code)), null]);
            assert.deepEqual([requests(w), paused(w)], [[], was]);
            noOwnLatch(w, code);
            assert.equal(send(w, text).code, 'confirm-open');
          }
        }
      }
      const w = make();
      w.nonceError = new RngError('rng-filter', 'injected by the test');
      assert.equal(send(w, text).code, 'error:rng-filter');
      assert.deepEqual([lastReply(w).text, requests(w), w.latch.blocked(), paused(w)], [words('error:rng-filter'), [], [], was]);
    });
  }
});
