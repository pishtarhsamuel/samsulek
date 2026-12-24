// How a question is asked at a real terminal (docs/PHASE3_DESIGN.md s.24.27, P261 and part 9; step 3k-8a, by the main session after
// the code): a fake keyboard stands in for process.stdin, and what goes to the screen is recorded instead of written. A real
// Windows console stays C170's. The answers here are made up.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { realTerminal } from '../../../src/cli/terminal.ts';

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

async function asked(k: Keyboard, hidden: boolean, act: (k: Keyboard) => void): Promise<string | null> {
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
    const t = realTerminal();
    assert.equal(t.interactive, true);
    const answer = t.ask('Q?', { hidden });
    act(k);
    return await answer;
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
