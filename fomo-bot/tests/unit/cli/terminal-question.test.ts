// How a question is asked at a real terminal (docs/PHASE3_DESIGN.md s.24.27, P261 and part 9; step 3k-8a, by the main session after
// the code): a fake keyboard stands in for process.stdin, and what goes to the screen is recorded instead of written. A real
// Windows console stays C170's. The answers here are made up. The end of a hidden question (s.24.28, P286) runs on a hand clock,
// but for one test with the real one. Readings:
// - R730: "input" that starts the quiet time again is any read, whatever is in it; the 2 s count from the answer.
// - R731: Ctrl+C is held for reads after the one with the answer. The same read ("sec\n\x03") is left open.
// - R732: whether the timers that are left are cancelled is free, but nothing happens to the keyboard after the end.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { HIDDEN_END, realTerminal } from '../../../src/cli/terminal.ts';
import type { Timers } from '../../../src/core/clock.ts';

/** Timers that run only when a test lets the time pass. */
class HandClock implements Timers {
  #now = 0;
  #due: { readonly at: number; readonly fn: () => void }[] = [];
  /** How many waits were asked for. */
  asked = 0;
  timeoutSignal(): AbortSignal {
    return assert.fail('a question needs no such signal');
  }
  after(ms: number, fn: () => void): () => void {
    this.asked += 1;
    const one = { at: this.#now + ms, fn };
    this.#due.push(one);
    return () => {
      this.#due = this.#due.filter((d) => d !== one);
    };
  }
  pass(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      const next = this.#due.filter((d) => d.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) {
        break;
      }
      this.#due = this.#due.filter((d) => d !== next);
      this.#now = next.at;
      next.fn();
    }
    this.#now = end;
  }
}

class Keyboard extends EventEmitter {
  readonly isTTY = true;
  /** 'raw', 'cooked', 'pause', 'resume' and each text shown, in order. */
  readonly seen: string[] = [];
  readonly #broken: 'no' | 'raw' | 'gone';
  constructor(broken: 'no' | 'raw' | 'gone' = 'no') {
    super();
    this.#broken = broken;
  }
  setRawMode(on: boolean): this {
    if ((on && this.#broken === 'raw') || (!on && this.#broken === 'gone')) {
      throw new Error('no such terminal');
    }
    this.seen.push(on ? 'raw' : 'cooked');
    return this;
  }
  pause(): this {
    this.seen.push('pause');
    return this;
  }
  resume(): this {
    this.seen.push('resume');
    return this;
  }
}

/** `timers`: the hand clock, on which the quiet time passes after `act`; null: the real one. */
async function asked(k: Keyboard, hidden: boolean, act: (k: Keyboard, clock: HandClock) => unknown, timers: HandClock | null = new HandClock()): Promise<string | null> {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const write = nodeFs.writeSync;
  assert.ok(stdin !== undefined);
  Object.defineProperty(process, 'stdin', { configurable: true, value: k });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  nodeFs.writeSync = ((fd: number, text: string): number => {
    assert.equal(fd, 1);
    k.seen.push(text);
    return text.length;
  }) as typeof nodeFs.writeSync;
  syncBuiltinESMExports();
  try {
    const t = timers === null ? realTerminal() : realTerminal(timers);
    assert.equal(t.interactive, true);
    const answer = t.ask('Q?', { hidden });
    await act(k, timers ?? new HandClock());
    if (hidden) {
      timers?.pass(HIDDEN_END.quietMs);
    }
    const given = await answer;
    const seen = k.seen.length;
    timers?.pass(10_000);
    assert.equal(k.seen.length, seen, 'the keyboard is left alone after the end');
    return given;
  } finally {
    nodeFs.writeSync = write;
    syncBuiltinESMExports();
    Object.defineProperty(process, 'stdin', stdin);
    if (tty === undefined) {
      Reflect.deleteProperty(process.stdout, 'isTTY');
    } else {
      Object.defineProperty(process.stdout, 'isTTY', tty);
    }
  }
}
const type = (...chunks: string[]) => (k: Keyboard): void => {
  for (const c of chunks) {
    k.emit('data', Buffer.from(c, 'latin1'));
  }
};
const START = ['raw', 'Q? ', 'resume'];
const END = ['cooked', 'pause', '\n'];

describe('cli/terminal.ts: a question at a terminal', () => {
  it('raw mode first, then the prompt; the answer is echoed, the keyboard is given back and nobody listens any more', async () => {
    const k = new Keyboard();
    assert.equal(await asked(k, false, type('0', '.5', '5\r')), '0.55');
    assert.deepEqual(k.seen, [...START, '0', '.5', '5', ...END]);
    assert.deepEqual(k.eventNames(), []);
  });

  it('hidden: not one character of the answer is shown, typed or pasted, and a wrong key shows nothing either (P)', async () => {
    for (const chunks of [['s', 'e', 'c', '\r'], ['sec\n'], ['sex', '\x7f', 'c\r\nmore']]) {
      const k = new Keyboard();
      assert.equal(await asked(k, true, type(...chunks)), 'sec');
      assert.deepEqual(k.seen.filter((x) => !['raw', 'cooked', 'pause', 'resume', 'Q? ', '\n', ''].includes(x)), []);
    }
  });

  it('backspace takes the last character away, also on the screen, and never the prompt (P)', async () => {
    const k = new Keyboard();
    assert.equal(await asked(k, false, type('\x7f', 'ab\b', 'c', '\x7f\x7f\x7f', 'd\r')), 'd');
    assert.deepEqual(k.seen, [...START, '', 'ab\b \b', 'c', '\b \b\b \b', 'd', ...END]);
  });

  it('Enter alone is an empty answer, not none', async () => {
    assert.equal(await asked(new Keyboard(), true, type('\r')), '');
  });

  it('Ctrl+C, Ctrl+D, an arrow key, another alphabet, a tab, or far too much: no answer at all (P), and raw mode ends', async () => {
    for (const bad of ['ab\x03', '\x04', '\x1b[A', '\xce\xb1', '\t', 'x'.repeat(5_000)]) {
      const k = new Keyboard();
      assert.equal(await asked(k, false, type(bad)), null);
      assert.deepEqual(k.seen.slice(-3), END);
      assert.deepEqual(k.eventNames(), []);
    }
  });

  it('the terminal ends or fails: no answer', async () => {
    assert.equal(await asked(new Keyboard(), true, (k) => k.emit('end')), null);
    assert.equal(await asked(new Keyboard(), true, (k) => k.emit('error', new Error('gone'))), null);
    assert.equal(await asked(new Keyboard('gone'), true, type('ok\r')), 'ok', 'raw mode cannot be ended: the answer still counts');
  });

  it('no raw mode: nothing is asked, for a hidden answer would be shown (P)', async () => {
    const k = new Keyboard('raw');
    assert.equal(await asked(k, true, () => undefined), null);
    assert.ok(!k.seen.includes('Q? ') && !k.seen.includes('resume'));
    assert.deepEqual(k.eventNames(), []);
  });
});

describe('cli/terminal.ts: the end of a hidden question (P286)', () => {
  /** The keyboard is still held: raw mode is on, and somebody listens. */
  const holds = (k: Keyboard): boolean => !k.seen.includes('cooked') && !k.seen.includes('pause') && k.listenerCount('data') === 1;
  /** All that was seen, without empty writes. */
  const seen = (k: Keyboard): string[] => k.seen.filter((x) => x !== '');

  it('the numbers', () => {
    assert.deepEqual({ ...HIDDEN_END }, { quietMs: 300, maxMs: 2_000 });
  });

  it('a paste of several lines in two and in three parts: the first line is the answer, the rest is thrown away and never shown (P), and raw mode is on until it came (P)', async () => {
    for (const parts of [['sec\n', 'second line\nthird\n'], ['sec\nseco', 'nd line\n', 'third\n'], ['se', 'c\r\n', 'second\r\nthird']]) {
      const k = new Keyboard();
      const answer = await asked(k, true, (_k, clock) => {
        for (const part of parts) {
          type(part)(k);
          assert.ok(holds(k), JSON.stringify(k.seen));
          clock.pass(200);
          assert.ok(holds(k), JSON.stringify(k.seen));
        }
      });
      assert.equal(answer, 'sec');
      assert.deepEqual(seen(k), [...START, ...END]);
      assert.deepEqual(k.eventNames(), []);
    }
  });

  it('a stray Enter, then a token 20 ms later: the answer is empty, and nothing of the token is shown', async () => {
    const k = new Keyboard();
    const answer = await asked(k, true, (_k, clock) => {
      type('\r')(k);
      clock.pass(20);
      type('7000000001:made-up\r')(k);
      assert.ok(holds(k));
    });
    assert.equal(answer, '');
    assert.deepEqual(seen(k), [...START, ...END]);
  });

  it('a line that is no answer waits just the same: what follows it is not shown', async () => {
    for (const bad of ['\x1b[200~', '\t', 'x'.repeat(5_000), '\x03']) {
      const k = new Keyboard();
      const answer = await asked(k, true, (_k, clock) => {
        type(bad)(k);
        clock.pass(20);
        type('7000000001:made-up\r')(k);
        assert.ok(holds(k));
      });
      assert.equal(answer, null);
      assert.deepEqual(seen(k), [...START, ...END]);
    }
  });

  it('300 ms without input end it, counted from the last input; the answer comes only then', async () => {
    const k = new Keyboard();
    await asked(k, true, async (_k, clock) => {
      type('sec\r')(k);
      clock.pass(HIDDEN_END.quietMs - 1);
      assert.ok(holds(k));
      type('x')(k);
      clock.pass(HIDDEN_END.quietMs - 1);
      await new Promise((next) => void setImmediate(next));
      assert.ok(holds(k), 'the quiet time starts again');
      clock.pass(1);
      assert.deepEqual(seen(k), [...START, ...END]);
    });
  });

  it('input without end: at most 2 s after the answer', async () => {
    const k = new Keyboard();
    const answer = await asked(k, true, (_k, clock) => {
      type('sec\r')(k);
      for (let ms = 0; ms < HIDDEN_END.maxMs - 100; ms += 100) {
        clock.pass(100);
        type('more\r')(k);
      }
      assert.ok(holds(k));
      clock.pass(100);
      assert.deepEqual(seen(k), [...START, ...END]);
    });
    assert.equal(answer, 'sec');
  });

  it('Ctrl+C in the wait: no answer; what comes after it is thrown away too', async () => {
    const k = new Keyboard();
    const answer = await asked(k, true, (_k, clock) => {
      type('sec\r')(k);
      clock.pass(20);
      type('\x03')(k);
      type('rest\r')(k);
    });
    assert.equal(answer, null);
    assert.deepEqual(seen(k), [...START, ...END]);
  });

  it('the input ends or fails in the wait: at once, with the answer', async () => {
    for (const how of ['end', 'error']) {
      const clock = new HandClock();
      const k = new Keyboard();
      const answer = await asked(k, true, () => {
        type('sec\r')(k);
        clock.pass(20);
        k.emit(how, new Error('gone'));
        assert.deepEqual(seen(k), [...START, ...END], 'at once');
      }, clock);
      assert.equal(answer, 'sec');
      assert.deepEqual(k.eventNames(), []);
    }
  });

  it('a question that is not hidden, and one without raw mode: no wait at all', async () => {
    for (const [k, hidden, act] of [[new Keyboard(), false, type('ok\r')], [new Keyboard(), false, type('\x03')], [new Keyboard('raw'), true, (): void => undefined]] as const) {
      const clock = new HandClock();
      await asked(k, hidden, act, clock);
      assert.equal(clock.asked, 0);
    }
  });

  it('without other timers it waits on the real clock', async () => {
    const from = performance.now();
    assert.equal(await asked(new Keyboard(), true, type('sec\r'), null), 'sec');
    const ms = performance.now() - from;
    assert.ok(ms >= HIDDEN_END.quietMs - 20 && ms < HIDDEN_END.maxMs, String(ms));
  });
});
