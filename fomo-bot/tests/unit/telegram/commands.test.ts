// The owner's command parser (ENGINE_DESIGN s.7, s.17 8h; step 8h part 1): the text of a checked owner message in, one
// command of s.7's list out, or a refusal with a code. Pure, strict and small: a command is `/name` in lower case,
// then its arguments separated by single spaces, nothing before or after; no @suffix (private chats only), no other
// command (the ones of later phases, /golive, /withdraw and the like, are unknown here: Telegram can never reach them
// through this parser). /trades takes 1 to 10 (5 without one); /why an own order or position id by
// its exact grammar (core/ids.ts); /set a tunable's name in its shape (the planner checks it is one) and a value of
// digits only (no sign, dot, exponent or space), within u64; /cancel a tunable's name; /resume peak or streak.
// Nothing refused carries the text. Written before src/telegram/commands.ts.
// Step 3k-2 (PHASE3_DESIGN s.24.19): /pause, /kill, /panic (no argument), /sell with a position id, /resume pause. Reading:
// - R513: their command objects are { kind: 'pause' }, { kind: 'kill' }, { kind: 'panic' }, { kind: 'sell', id } and { kind:
//   'resume', which: 'pause' }: the specification names the commands and not the objects, and these follow the ones there are.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { COMMAND_NAMES, MAX_COMMAND_CHARS, parseCommand, type Parsed } from '../../../src/telegram/commands.ts';

const ORDER = `or_${'0123456789abcdef'.repeat(2)}`;
const POSITION = `ps_${'fedcba9876543210'.repeat(2)}`;
const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
const ok = (text: string): Extract<Parsed, { ok: true }> => {
  const p = parseCommand(text);
  assert.ok(p.ok, `${text}: ${show(p)}`);
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.command), text);
  return p;
};
const refused = (text: string, reason: 'not-a-command' | 'unknown' | 'bad-args', name: string | null = null): void => {
  const p = parseCommand(text);
  assert.deepEqual(p, { ok: false, reason, name }, JSON.stringify(text));
  assert.ok(Object.isFrozen(p));
};

describe('parseCommand: the commands of s.7, strictly', () => {
  it('the read-only commands take no argument', () => {
    for (const name of ['help', 'status', 'positions', 'pnl', 'limits', 'strategies', 'rollback'] as const) {
      assert.deepEqual(ok(`/${name}`), { ok: true, command: { kind: name } });
      refused(`/${name} x`, 'bad-args', name);
    }
    assert.deepEqual(ok('/start'), { ok: true, command: { kind: 'help' } }); // Telegram's first message
  });

  it('/trades: 1 to 10, five without a number', () => {
    assert.deepEqual(ok('/trades'), { ok: true, command: { kind: 'trades', count: 5 } });
    for (const n of [1, 7, 10]) {
      assert.deepEqual(ok(`/trades ${n}`), { ok: true, command: { kind: 'trades', count: n } });
    }
    for (const bad of ['0', '11', '01', '-1', '1.0', '1e1', 'ten', '5 5']) {
      refused(`/trades ${bad}`, 'bad-args', 'trades');
    }
  });

  it('/why: one own order or position id, by its exact grammar', () => {
    assert.deepEqual(ok(`/why ${ORDER}`), { ok: true, command: { kind: 'why', ref: { kind: 'order', id: ORDER } } });
    assert.deepEqual(ok(`/why ${POSITION}`), { ok: true, command: { kind: 'why', ref: { kind: 'position', id: POSITION } } });
    for (const bad of [ORDER.toUpperCase(), `${ORDER}0`, ORDER.slice(0, -1), `sd_${ORDER.slice(3)}`, `cf_${ORDER.slice(3)}`, `tk_${ORDER.slice(3)}`, ORDER.slice(3), `${ORDER} ${POSITION}`]) {
      refused(`/why ${bad}`, 'bad-args', 'why');
    }
    refused('/why', 'bad-args', 'why');
  });

  it('/set: a tunable\'s name in its shape and a value of digits only, within u64', () => {
    assert.deepEqual(ok('/set risk.perTradeBps 150'), { ok: true, command: { kind: 'set', path: 'risk.perTradeBps', value: 150n } });
    assert.deepEqual(ok('/set exits.trailBps 0'), { ok: true, command: { kind: 'set', path: 'exits.trailBps', value: 0n } });
    assert.deepEqual(ok(`/set a.b ${'1'.repeat(20)}`).command, { kind: 'set', path: 'a.b', value: 11_111_111_111_111_111_111n });
    assert.deepEqual(ok('/set a.b 18446744073709551615').command, { kind: 'set', path: 'a.b', value: 2n ** 64n - 1n });
    const values = ['-1', '+1', '1.5', '1e3', '0x10', '1_000', '1,000', '18446744073709551616', '1'.repeat(21), `${'0'.repeat(20)}1`];
    for (const v of values) {
      refused(`/set risk.perTradeBps ${v}`, 'bad-args', 'set');
    }
    const paths = ['risk', 'risk.', '.x', 'Risk.x', 'risk.x.y', 'risk.x-y', 'risk.x_y', `r.${'x'.repeat(63)}`, '1risk.x', 'risk.1x'];
    for (const p of paths) {
      refused(`/set ${p} 1`, 'bad-args', 'set');
    }
    refused('/set risk.perTradeBps', 'bad-args', 'set');
    refused('/set risk.perTradeBps 1 2', 'bad-args', 'set');
  });

  it('/cancel: a tunable\'s name; /resume: peak, streak or pause', () => {
    assert.deepEqual(ok('/cancel risk.perTradeBps'), { ok: true, command: { kind: 'cancel', path: 'risk.perTradeBps' } });
    refused('/cancel', 'bad-args', 'cancel');
    refused('/cancel risk', 'bad-args', 'cancel');
    assert.deepEqual(ok('/resume peak'), { ok: true, command: { kind: 'resume', which: 'peak' } });
    assert.deepEqual(ok('/resume streak'), { ok: true, command: { kind: 'resume', which: 'streak' } });
    assert.deepEqual(ok('/resume pause'), { ok: true, command: { kind: 'resume', which: 'pause' } });
    for (const bad of ['', 'Peak', 'Pause', 'kill', 'panic', 'halt', 'peak streak', 'pause peak', 'pauses']) {
      refused(`/resume ${bad}`.trimEnd(), 'bad-args', 'resume');
    }
  });

  it('/pause, /kill and /panic take no argument; one with an argument is refused and is no stop command', () => {
    for (const name of ['pause', 'kill', 'panic'] as const) {
      assert.deepEqual(ok(`/${name}`), { ok: true, command: { kind: name } });
      for (const extra of ['now', 'all', '1', POSITION, 'pause']) {
        refused(`/${name} ${extra}`, 'bad-args', name);
      }
    }
  });

  it('/sell: one position id by its exact grammar, nothing else', () => {
    assert.deepEqual(ok(`/sell ${POSITION}`), { ok: true, command: { kind: 'sell', id: POSITION } });
    refused('/sell', 'bad-args', 'sell');
    const body = POSITION.slice(3);
    for (const bad of [ORDER, `cf_${body}`, `sd_${body}`, body, `${POSITION}0`, POSITION.slice(0, -1), POSITION.toUpperCase(), `ps_${body.toUpperCase()}`, `PS_${body}`, 'ps_1', 'all', '1', '*', `${POSITION} now`, `${POSITION} ${POSITION}`, `${POSITION},`]) {
      refused(`/sell ${bad}`, 'bad-args', 'sell');
    }
  });

  it('the commands of later phases and every other name are unknown here', () => {
    for (const name of ['unpause', 'stop', 'halt', 'killall', 'sellall', 'golive', 'withdraw', 'off', 'paper', 'pair', 'approve', 'proposals', 'report', 'health', 'reset', 'confirm']) {
      refused(`/${name}`, 'unknown');
      refused(`/${name} all`, 'unknown');
    }
    assert.deepEqual([...COMMAND_NAMES].sort(), ['cancel', 'help', 'kill', 'limits', 'panic', 'pause', 'pnl', 'positions', 'resume', 'rollback', 'sell', 'set', 'start', 'status', 'strategies', 'trades', 'why']);
  });

  it('only the exact form: lower case, single spaces, nothing around, no @suffix, no other character', () => {
    for (const text of ['/Status', '/STATUS', '/status@fomo_bot', '/status ', ' /status', '/status\n', '/trades  5', '/trades\t5', '/set  a.b 1', '/Kill', '/KILL', '/kill@fomo_bot', '/kill ', ' /kill', '/kill\n', '/kill\u00a0', 'kill', '/PANIC', '/panic!', '/st atus', '//status', '/', '/status ', '/stat\u0000us']) {
      const p = parseCommand(text);
      assert.ok(!p.ok, JSON.stringify(text));
    }
    refused('status', 'not-a-command');
    refused('hello there', 'not-a-command');
    refused('', 'not-a-command');
    refused(`/status${'x'.repeat(MAX_COMMAND_CHARS)}`, 'unknown');
    refused(`/set a.b ${'1'.repeat(MAX_COMMAND_CHARS)}`, 'unknown'); // over the length cap: not read at all
    assert.equal(MAX_COMMAND_CHARS, 128);
  });

  it('never throws, and a refusal never carries the text (property, 2,000 runs)', () => {
    const canary = 'CANARYownerTEXT';
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), fc.constantFrom('', '/', '/set ', '/why ', '/trades ', '/resume ', '/sell ', '/kill ', '/panic '), (s, prefix) => {
        const text = `${prefix}${s}${canary}`;
        const p = parseCommand(text);
        return !JSON.stringify(p, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)).includes(canary);
      }),
      { numRuns: 2_000 },
    );
    for (const bad of [null, undefined, 42, {}, ['/status']]) {
      assert.deepEqual(parseCommand(bad as unknown as string), { ok: false, reason: 'not-a-command', name: null });
    }
  });
});
