// The block mode of chain/ws.ts (PHASE3_DESIGN s.24.39, P305, P313): one blockSubscribe for each address in place of
// logsSubscribe, and one LogsNote for each trade of a note, each with a number of its own. Everything else (generations,
// the watchdog, the share, the queue) is the logs mode's own and stands in ws.test.ts and ws-logs.test.ts.
// Synthetic transactions only (block-fixtures.ts). Written before the code.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { Timers } from '../../../src/core/clock.ts';
import { address } from '../../../src/core/solana.ts';
import { untrustedText } from '../../../src/chain/decode.ts';
import { PUBLIC_MAINNET } from '../../../src/chain/providers.ts';
import { STREAM_RULES, createStreamClient, type FeedMode, type LogsNote, type SocketHandlers, type StreamClient, type StreamClientOptions } from '../../../src/chain/ws.ts';
import { blockText, itemText, keyText, sigText, txV1 } from './block-fixtures.ts';

const SLOT = 390_000_000n;
const MARKER = address(keyText(3));
const SUBSCRIBE = '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}';
const BLOCK_SUBSCRIBE = `{"jsonrpc":"2.0","id":2,"method":"blockSubscribe","params":[{"mentionsAccountOrProgram":"${MARKER}"},{"commitment":"confirmed","encoding":"base64","transactionDetails":"full","maxSupportedTransactionVersion":1,"showRewards":false}]}`;
const ack = (sub: number, id: number): string => `{"jsonrpc":"2.0","result":${sub},"id":${id}}`;
const slotNote = (slot: bigint): string => `{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{"parent":${slot - 1n},"root":${slot - 32n},"slot":${slot}},"subscription":7}}`;
const noteOf = (result: string, sub = 70): string => `{"jsonrpc":"2.0","method":"blockNotification","params":{"result":${result},"subscription":${sub}}}`;
const trade = (n: number, logs = '["x"]'): string => itemText({ bytes: txV1({ sigs: [n, 200] }), logs });
const BAD = itemText({ err: '7' });
const block = (slot: bigint, ...items: string[]): string => noteOf(blockText(slot, items));

interface World {
  readonly client: StreamClient;
  readonly sent: string[];
  readonly events: string[];
  readonly reports: unknown[];
  readonly charged: number[];
  over: boolean;
  say(...texts: string[]): void;
  close(): void;
  advance(ms: number): void;
}

function world(mode?: FeedMode, tighten?: StreamClientOptions['tighten']): World {
  let now = 1_000_000;
  let h: SocketHandlers | null = null;
  let timers: { at: number; fn: () => void }[] = [];
  const t: Timers = {
    timeoutSignal: () => new AbortController().signal,
    after: (ms, fn) => {
      const entry = { at: now + ms, fn };
      timers.push(entry);
      return () => {
        timers = timers.filter((x) => x !== entry);
      };
    },
  };
  const w = { sent: [] as string[], events: [] as string[], reports: [] as unknown[], charged: [] as number[], over: false };
  const client = createStreamClient({
    endpoint: PUBLIC_MAINNET,
    socket: (_url, handlers) => {
      h = handlers;
      return { send: (text) => w.sent.push(text) > 0, terminate: () => undefined };
    },
    timers: t,
    mono: { nowMs: () => now },
    jitter: () => 0,
    slots: { report: (_channel, slot) => w.reports.push(slot) },
    budget: {
      chargeStream: (bytes) => {
        w.charged.push(bytes);
        return w.over;
      },
    },
    events: { event: (e) => w.events.push(e.code) },
    logs: [MARKER],
    ...(mode === undefined ? {} : { mode }),
    ...(tighten === undefined ? {} : { tighten }),
  });
  return Object.assign(w, {
    client,
    say: (...texts: string[]) => {
      for (const text of texts) {
        h?.message(text);
      }
    },
    close: () => h?.closed(),
    advance: (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) {
          break;
        }
        now = due.at;
        timers = timers.filter((x) => x !== due);
        due.fn();
      }
      now = end;
    },
    open: () => h?.open(),
  });
}
const open = (w: World): void => (w as World & { open(): void }).open();

/** Live with the block subscription mapped as 70. */
function live(tighten?: StreamClientOptions['tighten']): World {
  const w = world('block', tighten);
  w.client.start();
  open(w);
  w.say(ack(7, 1), ack(70, 2));
  assert.equal(w.client.state(), 'live');
  assert.equal(w.client.stats().logs.live, 1);
  return w;
}
const all = (w: World): readonly LogsNote[] => w.client.drainLogs(10_000);
const seqs = (notes: readonly LogsNote[]): number[] => notes.map((n) => n.seq);

describe('the block mode', () => {
  it('blockSubscribe with exactly this text, after the slot\'s ack only; its ack maps the id; absent mode is the logs mode', () => {
    const w = world('block');
    w.client.start();
    open(w);
    assert.deepEqual(w.sent, [SUBSCRIBE]);
    w.say(ack(7, 1));
    assert.deepEqual(w.sent, [SUBSCRIBE, BLOCK_SUBSCRIBE]);
    assert.equal(w.client.stats().logs.live, 0);
    w.say(ack(70, 2));
    assert.equal(w.client.stats().logs.live, 1);
    for (const mode of [undefined, 'logs'] as const) {
      const plain = world(mode);
      plain.client.start();
      open(plain);
      plain.say(ack(7, 1));
      assert.ok(plain.sent[1]?.includes('"logsSubscribe"'), String(mode));
      plain.say(ack(70, 2), block(SLOT, trade(1)));
      assert.deepEqual(all(plain), [], 'a block note is none of its messages');
      assert.equal(plain.client.stats().dropped.malformed, 1);
    }
    assert.throws(() => world('blocks' as FeedMode), TypeError);
    assert.throws(() => world('constructor' as FeedMode), TypeError);
  });

  it('a refused blockSubscribe turns it off and the slots stay', () => {
    const w = world('block');
    w.client.start();
    open(w);
    w.say(ack(7, 1), '{"jsonrpc":"2.0","error":{"code":-32601,"message":"Method not found"},"id":2}');
    assert.equal(w.client.state(), 'live');
    assert.deepEqual([w.client.stats().logs.live, w.client.stats().logs.refused], [0, 1]);
    assert.ok(w.events.includes('chain-ws-sub-refused'));
  });

  it('each trade of a note is a note of its own, in order, with the next number (P: one number for the message)', () => {
    const w = live();
    w.say(block(SLOT, trade(1, '["a","b"]'), trade(2), trade(3)), block(SLOT + 1n, trade(4)));
    const got = all(w);
    assert.deepEqual(got.map((n) => [n.seq, n.slot, n.signature]), [[1, SLOT, sigText(1)], [2, SLOT, sigText(2)], [3, SLOT, sigText(3)], [4, SLOT + 1n, sigText(4)]]);
    assert.deepEqual(got[0]?.logs.map(untrustedText), ['a', 'b']);
    for (const n of got) {
      assert.deepEqual([n.sub, n.round, n.generation, n.err, Object.isFrozen(n)], [0, 1, 1, null, true]);
    }
  });

  it('a bad trade takes its number and is counted; the others of the note are kept (P: a trade dropped without a count)', () => {
    const w = live();
    w.say(block(SLOT, trade(1), BAD, trade(3)), block(SLOT + 1n, trade(4)));
    assert.deepEqual(seqs(all(w)), [1, 3, 4]);
    assert.deepEqual([w.client.stats().logs.malformed, w.client.stats().dropped.malformed], [1, 1]);
  });

  it('a note that does not read takes one number and is counted; a note without a trade takes none', () => {
    const w = live();
    w.say(block(SLOT, trade(1)), noteOf(blockText(SLOT + 1n, [trade(2)], { err: '"x"' })), block(SLOT + 2n), block(SLOT + 3n, trade(5)));
    assert.deepEqual(seqs(all(w)), [1, 3]);
    assert.deepEqual([w.client.stats().logs.malformed, w.client.stats().dropped.malformed], [1, 1]);
  });

  it('a logsNotification, or a note of an id that is not ours, is no trade', () => {
    const w = live();
    w.say(block(SLOT, trade(1)).replace('blockNotification', 'logsNotification'), noteOf(blockText(SLOT, [trade(2)]), 71));
    assert.deepEqual(all(w), []);
    assert.deepEqual([w.client.stats().dropped.malformed, w.client.stats().dropped.unknownSub], [1, 1]);
    w.say(block(SLOT, trade(3)));
    assert.deepEqual(seqs(all(w)), [1], 'neither took a number');
  });

  it('a block note never feeds the watchdog, the slot feed or lastSlot (P: a note is a beat)', () => {
    const w = live();
    w.say(slotNote(SLOT));
    w.advance(4_000);
    w.say(block(SLOT + 9n, trade(1)));
    assert.deepEqual(w.reports, [SLOT]);
    assert.equal(w.client.stats().lastSlot, SLOT);
    w.advance(1_000);
    assert.equal(w.client.state(), 'backoff', 'five seconds without a slot are a stall, whatever the blocks do');
  });
});

describe('the block mode\'s bounds (P316)', () => {
  const sized = (chars: number, mode: FeedMode): string => {
    const text = mode === 'block' ? block(SLOT, trade(1, '[""]')) : `{"jsonrpc":"2.0","method":"logsNotification","params":{"result":{"context":{"slot":1},"value":{"signature":"${sigText(1)}","err":null,"logs":[""]}},"subscription":70}}`;
    return text.replace('[""]', `["${'x'.repeat(chars - text.length)}"]`);
  };
  it('1,048,576 characters pass and one more is oversize; the logs mode keeps its 65,536 (P: one cap for both)', () => {
    assert.equal(STREAM_RULES.maxBlockMessageChars, 1_048_576);
    for (const [mode, cap] of [['block', 1_048_576], ['logs', 65_536]] as const) {
      const w = world(mode);
      w.client.start();
      open(w);
      w.say(ack(7, 1), ack(70, 2));
      const text = sized(cap, mode);
      assert.equal(text.length, cap);
      w.say(text);
      assert.equal(all(w).length, 1, mode);
      w.say(sized(cap + 1, mode));
      assert.equal(all(w).length, 0, mode);
      assert.equal(w.client.stats().dropped.oversize, 1, mode);
      assert.ok(w.events.includes('chain-ws-oversize'));
      assert.deepEqual(w.charged.slice(-2), [cap, (cap + 1) * 3]);
    }
  });

  it('the trades of a message share its charge: what is kept of it is charged whole, lines and notes on top (P: each note charged nothing for the text)', () => {
    const text = block(SLOT, trade(1), BAD, trade(2), trade(3));
    const each = Math.ceil((2 * text.length) / 3) + 96 + 512;
    const exact = live({ logsQueueMaxBytes: 3 * each });
    exact.say(text);
    assert.deepEqual([all(exact).length, exact.client.stats().logs.dropped], [3, 0]);
    const short = live({ logsQueueMaxBytes: 3 * each - 1 });
    short.say(text);
    assert.deepEqual([seqs(all(short)), short.client.stats().logs.dropped], [[1, 3], 1]);
  });

  it('a full queue drops the trades beyond it, each counted, each with its number', () => {
    const w = live({ logsQueueMax: 2 });
    w.say(block(SLOT, trade(1), trade(2), trade(3), trade(4)));
    assert.deepEqual([seqs(all(w)), w.client.stats().logs.dropped], [[1, 2], 2]);
    w.say(block(SLOT + 1n, trade(5)));
    assert.deepEqual(seqs(all(w)), [5]);
  });
});

describe('the block mode over the share, and a new connection', () => {
  it('shed with blockUnsubscribe; a late note of that id is counted, never read; back after 5 minutes', () => {
    const w = live();
    w.over = true;
    w.say(slotNote(SLOT));
    assert.equal(w.sent.at(-1), '{"jsonrpc":"2.0","id":3,"method":"blockUnsubscribe","params":[70]}');
    w.over = false;
    w.say(block(SLOT, trade(1)));
    assert.deepEqual([all(w).length, w.client.stats().logs.late, w.client.stats().logs.live], [0, 1, 0]);
    for (let i = 1n; i <= 302n; i += 1n) {
      w.advance(1_000);
      w.say(slotNote(SLOT + i));
    }
    assert.ok(w.sent.at(-1)?.includes('"blockSubscribe"'));
  });

  it('a new connection asks again after its own slot ack', () => {
    const w = live();
    w.say(slotNote(SLOT), block(SLOT, trade(1)));
    w.close();
    w.advance(1_000);
    open(w);
    w.say(ack(7, 1));
    assert.deepEqual(w.sent, [SUBSCRIBE, BLOCK_SUBSCRIBE, SUBSCRIBE, BLOCK_SUBSCRIBE]);
    w.say(ack(70, 2), block(SLOT + 1n, trade(2)));
    assert.deepEqual(all(w).map((n) => [n.seq, n.generation, n.round]), [[1, 1, 1], [2, 3, 2]]);
  });

  it('property: every trade sent is a note, or its number is missing and counted', () => {
    fc.assert(
      fc.property(fc.array(fc.array(fc.boolean(), { maxLength: 6 }), { maxLength: 12 }), fc.integer({ min: 1, max: 20 }), (blocks, room) => {
        const w = live({ logsQueueMax: room });
        let n = 0;
        const good: number[] = [];
        blocks.forEach((trades, i) => {
          w.say(block(SLOT + BigInt(i), ...trades.map((ok) => {
            n += 1;
            if (ok) {
              good.push(n);
            }
            return ok ? trade(n) : BAD;
          })));
        });
        const s = w.client.stats().logs;
        const got = all(w);
        assert.deepEqual(seqs(got), good.slice(0, room));
        assert.equal(got.length + s.dropped + s.malformed, n);
      }),
      { numRuns: 200 },
    );
  });
});
