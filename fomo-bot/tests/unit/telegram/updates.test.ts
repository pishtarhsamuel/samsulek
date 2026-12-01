// The update decoder (ENGINE_DESIGN s.7, s.29 items 1 to 3 and 5; VERIFIED_FACTS s.12): a getUpdates answer's
// text in, a frozen batch out. Strict types and presence on every field the bot reads, unknown keys ignored
// (Telegram adds fields in nearly every release), unknown update kinds refused and counted; ids read
// losslessly as bigints within +-2^42, a float, a string or an id out of range refusing the update; the next
// offset is the highest id + 1 even when it is lower than before (ids restart at random after a quiet week).
// A batch that cannot be read as a whole is malformed, with the highest id that could still be read. Nothing
// refused or malformed carries any of the text it came from (a stranger's message or name). Pure.
// Written before src/telegram/updates.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ID_BOUND, MAX_BATCH, MAX_MESSAGE_CHARS, MAX_UPDATE_ID, decodeUpdates, type DecodedUpdate, type UpdateBatch } from '../../../src/telegram/updates.ts';

const OWNER = 5_123_456_789;
const ok = (result: unknown[]): string => JSON.stringify({ ok: true, result });
const msg = (id: number, message: Record<string, unknown>): Record<string, unknown> => ({ update_id: id, message });
const privateText = (text: string, from = OWNER): Record<string, unknown> => ({
  message_id: 12,
  date: 1_764_600_000,
  chat: { id: from, type: 'private', first_name: 'Sam' },
  from: { id: from, is_bot: false, first_name: 'Sam', language_code: 'el' },
  text,
});

/** The one update of a batch of one. */
function one(update: Record<string, unknown>): DecodedUpdate {
  const b = decodeUpdates(ok([update]));
  assert.equal(b.kind, 'batch', JSON.stringify(update));
  const u = b.kind === 'batch' ? b.updates[0] : undefined;
  assert.ok(u !== undefined);
  return u;
}

const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));

describe('decodeUpdates: what it reads', () => {
  it('a private text message: ids as exact bigints, the update id as a number, the next offset the highest + 1', () => {
    const b = decodeUpdates(ok([msg(1_000_000, privateText('/status'))]));
    assert.deepEqual(b, {
      kind: 'batch',
      nextOffset: 1_000_001,
      updates: [{ kind: 'message', updateId: 1_000_000, chatId: 5_123_456_789n, privateChat: true, from: { id: 5_123_456_789n, isBot: false }, text: '/status', foreign: false }],
    });
    assert.ok(Object.isFrozen(b) && b.kind === 'batch' && Object.isFrozen(b.updates) && Object.isFrozen(b.updates[0]));
    const u = b.kind === 'batch' ? b.updates[0] : undefined;
    assert.ok(u?.kind === 'message' && Object.isFrozen(u.from));
  });

  it('a callback: its query id, sender, the chat of its message and its data; an inaccessible message (date 0) still has its chat', () => {
    const data = `c:cf_${'ab'.repeat(16)}`;
    const u = one({
      update_id: 9,
      callback_query: { id: '4382bfdwdsb323b2d9', from: { id: OWNER, is_bot: false, first_name: 'Sam' }, message: { message_id: 3, date: 0, chat: { id: OWNER, type: 'private' } }, chat_instance: '-77', data },
    });
    assert.deepEqual(u, { kind: 'callback', updateId: 9, queryId: '4382bfdwdsb323b2d9', from: { id: 5_123_456_789n, isBot: false }, chatId: 5_123_456_789n, data });
    // callback_query_mode "auto" or "inline" (Bot API 10.5): no message, so no chat id; no data
    const inline = one({ update_id: 10, callback_query: { id: '77', from: { id: OWNER, is_bot: false }, inline_message_id: 'AgAAA', chat_instance: '1' } });
    assert.deepEqual(inline, { kind: 'callback', updateId: 10, queryId: '77', from: { id: 5_123_456_789n, isBot: false }, chatId: null, data: null });
  });

  it('what the owner check needs to see: a group, a missing sender, a bot sender, no text', () => {
    assert.deepEqual(one(msg(1, { chat: { id: -1_000_000_000_001, type: 'supergroup' }, from: { id: OWNER, is_bot: false }, text: '/status' })), {
      kind: 'message', updateId: 1, chatId: -1_000_000_000_001n, privateChat: false, from: { id: 5_123_456_789n, isBot: false }, text: '/status', foreign: false,
    });
    assert.deepEqual(one(msg(2, { chat: { id: -100, type: 'channel' }, text: 'post' })), {
      kind: 'message', updateId: 2, chatId: -100n, privateChat: false, from: null, text: 'post', foreign: false,
    });
    assert.deepEqual(one(msg(3, { chat: { id: 42, type: 'private' }, from: { id: 42, is_bot: true }, text: '/help' })), {
      kind: 'message', updateId: 3, chatId: 42n, privateChat: true, from: { id: 42n, isBot: true }, text: '/help', foreign: false,
    });
    assert.deepEqual(one(msg(4, { chat: { id: OWNER, type: 'private' }, from: { id: OWNER, is_bot: false }, photo: [{ file_id: 'x' }] })), {
      kind: 'message', updateId: 4, chatId: 5_123_456_789n, privateChat: true, from: { id: 5_123_456_789n, isBot: false }, text: null, foreign: false,
    });
  });

  it('each marker of a message that belongs elsewhere makes it foreign, whatever its value (null included)', () => {
    for (const key of ['sender_chat', 'via_bot', 'forward_origin', 'is_automatic_forward', 'business_connection_id', 'guest_query_id']) {
      for (const value of [{ id: -100, type: 'channel' }, true, 'bc1', null, false]) {
        const u = one(msg(5, { ...privateText('/status'), [key]: value }));
        assert.ok(u.kind === 'message' && u.foreign, `${key} = ${show(value)}`);
      }
    }
    // a key that only looks like one is ignored like any other unknown key
    for (const key of ['sender_chat_id', 'forward_date', 'Via_bot', 'reply_to_message', 'quote']) {
      const u = one(msg(5, { ...privateText('/status'), [key]: { id: 1 } }));
      assert.ok(u.kind === 'message' && !u.foreign, key);
    }
  });

  it('unknown keys anywhere are ignored (Telegram adds fields in nearly every release)', () => {
    const u = one({
      update_id: 6,
      some_future_field: { a: [1, 2, 3] },
      message: { ...privateText('/pnl'), chat: { id: OWNER, type: 'private', is_forum: false, new_thing: 1.5 }, from: { id: OWNER, is_bot: false, is_premium: true, x: 'y' }, entities: [{ type: 'bot_command', offset: 0, length: 4 }], widget: {}, paid_messages_waived: 1 },
    });
    assert.deepEqual(u, { kind: 'message', updateId: 6, chatId: 5_123_456_789n, privateChat: true, from: { id: 5_123_456_789n, isBot: false }, text: '/pnl', foreign: false });
  });

  it('an update of another kind, or of none, is refused as unknown-kind; one with both kinds as two-kinds', () => {
    for (const kind of ['edited_message', 'channel_post', 'business_message', 'guest_message', 'inline_query', 'my_chat_member', 'message_reaction', 'stopped_message_generation']) {
      assert.deepEqual(one({ update_id: 7, [kind]: privateText('/status') }), { kind: 'refused', updateId: 7, why: 'unknown-kind' }, kind);
    }
    assert.deepEqual(one({ update_id: 8 }), { kind: 'refused', updateId: 8, why: 'unknown-kind' });
    assert.deepEqual(one({ update_id: 8, message: privateText('/a'), callback_query: { id: '1', from: { id: OWNER, is_bot: false } } }), { kind: 'refused', updateId: 8, why: 'two-kinds' });
  });
});

describe('decodeUpdates: what it refuses in an update (the update is dropped, the offset still covers it)', () => {
  const base = privateText('/status');
  const badMessages: [string, unknown][] = [
    ['not an object', 'hello'],
    ['an array', [base]],
    ['null', null],
    ['no chat', { ...base, chat: undefined }],
    ['chat null', { ...base, chat: null }],
    ['a chat id as a string', { ...base, chat: { id: String(OWNER), type: 'private' } }],
    ['a chat id as a float', { ...base, chat: { id: 5.5, type: 'private' } }],
    ['a chat id of 2^42', { ...base, chat: { id: 2 ** 42, type: 'private' } }],
    ['a chat id of -2^42', { ...base, chat: { id: -(2 ** 42), type: 'private' } }],
    ['a chat id of 0', { ...base, chat: { id: 0, type: 'private' } }],
    ['no chat type', { ...base, chat: { id: OWNER } }],
    ['a chat type not text', { ...base, chat: { id: OWNER, type: 1 } }],
    ['from null', { ...base, from: null }],
    ['from without is_bot', { ...base, from: { id: OWNER } }],
    ['is_bot not a boolean', { ...base, from: { id: OWNER, is_bot: 'false' } }],
    ['is_bot 0', { ...base, from: { id: OWNER, is_bot: 0 } }],
    ['a sender id as a string', { ...base, from: { id: String(OWNER), is_bot: false } }],
    ['a sender id of 0', { ...base, from: { id: 0, is_bot: false } }],
    ['a negative sender id', { ...base, from: { id: -5, is_bot: false } }],
    ['a sender id of 2^42', { ...base, from: { id: 2 ** 42, is_bot: false } }],
    ['text not a string', { ...base, text: 7 }],
    ['text null', { ...base, text: null }],
    ['text over 4,096 characters', { ...base, text: 'x'.repeat(4_097) }],
  ];
  for (const [what, message] of badMessages) {
    it(`a message with ${what} is bad-message`, () => {
      const m = message !== null && typeof message === 'object' && !Array.isArray(message) ? Object.fromEntries(Object.entries(message).filter(([, v]) => v !== undefined)) : message;
      assert.deepEqual(one({ update_id: 11, message: m }), { kind: 'refused', updateId: 11, why: 'bad-message' });
    });
  }

  it('a float written as 1.0 or 1e3 is not an integer, though JSON.parse would make it one', () => {
    for (const id of ['5123456789.0', '5.123456789e9', '-0']) {
      const text = `{"ok":true,"result":[{"update_id":12,"message":{"chat":{"id":${id},"type":"private"},"from":{"id":5123456789,"is_bot":false},"text":"/status"}}]}`;
      assert.deepEqual(decodeUpdates(text), { kind: 'batch', nextOffset: 13, updates: [{ kind: 'refused', updateId: 12, why: 'bad-message' }] }, id);
    }
    const sender = '{"ok":true,"result":[{"update_id":12,"message":{"chat":{"id":5123456789,"type":"private"},"from":{"id":5123456789.0,"is_bot":false},"text":"/status"}}]}';
    assert.deepEqual(decodeUpdates(sender), { kind: 'batch', nextOffset: 13, updates: [{ kind: 'refused', updateId: 12, why: 'bad-message' }] });
  });

  it('the id edges: +-(2^42 - 1) are read exactly; a sender is 1 or more', () => {
    const edge = 2 ** 42 - 1;
    for (const id of [edge, -edge, 1, -1]) {
      const u = one(msg(13, { chat: { id, type: 'group' }, from: { id: 1, is_bot: false }, text: 'x' }));
      assert.ok(u.kind === 'message' && u.chatId === BigInt(id), String(id));
    }
    const top = one(msg(13, { chat: { id: edge, type: 'private' }, from: { id: edge, is_bot: false }, text: 'x' }));
    assert.ok(top.kind === 'message' && top.from?.id === 4_398_046_511_103n);
    assert.equal(ID_BOUND, 2n ** 42n);
    assert.equal(MAX_MESSAGE_CHARS, 4_096);
    const longest = one(msg(13, { ...base, text: 'x'.repeat(4_096) }));
    assert.ok(longest.kind === 'message' && longest.text?.length === 4_096);
  });

  const cbBase = { id: '99', from: { id: OWNER, is_bot: false }, message: { message_id: 3, date: 1, chat: { id: OWNER, type: 'private' } }, data: 'c:x' };
  const badCallbacks: [string, unknown][] = [
    ['not an object', 'x'],
    ['no id', { ...cbBase, id: undefined }],
    ['an id not text', { ...cbBase, id: 99 }],
    ['an empty id', { ...cbBase, id: '' }],
    ['an id of 65 characters', { ...cbBase, id: '9'.repeat(65) }],
    ['an id with a space', { ...cbBase, id: '9 9' }],
    ['an id with a slash', { ...cbBase, id: '9/9' }],
    ['no sender', { ...cbBase, from: undefined }],
    ['a sender without is_bot', { ...cbBase, from: { id: OWNER } }],
    ['a sender id as a float', { ...cbBase, from: { id: 1.5, is_bot: false } }],
    ['a message null', { ...cbBase, message: null }],
    ['a message without a chat', { ...cbBase, message: { message_id: 3, date: 0 } }],
    ['a message whose chat id is text', { ...cbBase, message: { message_id: 3, date: 0, chat: { id: 'x', type: 'private' } } }],
    ['a message whose chat id is out of range', { ...cbBase, message: { message_id: 3, date: 0, chat: { id: 2 ** 43, type: 'private' } } }],
    ['data not text', { ...cbBase, data: 7 }],
    ['data null', { ...cbBase, data: null }],
    ['empty data', { ...cbBase, data: '' }],
    ['data of 65 bytes', { ...cbBase, data: 'x'.repeat(65) }],
    ['data of 33 two-byte characters (66 bytes)', { ...cbBase, data: 'é'.repeat(33) }],
  ];
  for (const [what, cb] of badCallbacks) {
    it(`a callback with ${what} is bad-callback`, () => {
      const c = cb !== null && typeof cb === 'object' ? Object.fromEntries(Object.entries(cb).filter(([, v]) => v !== undefined)) : cb;
      assert.deepEqual(one({ update_id: 14, callback_query: c }), { kind: 'refused', updateId: 14, why: 'bad-callback' });
    });
  }

  it('callback data of exactly 64 bytes and a query id of 64 characters are read', () => {
    const u = one({ update_id: 15, callback_query: { ...cbBase, id: `A-_${'z'.repeat(61)}`, data: 'é'.repeat(32) } });
    assert.ok(u.kind === 'callback' && u.data === 'é'.repeat(32) && u.queryId.length === 64);
  });
});

describe('decodeUpdates: the batch and the offset', () => {
  it('the offset is the highest id + 1, in any order, and an empty batch moves nothing', () => {
    const b = decodeUpdates(ok([msg(30, privateText('a')), msg(10, privateText('b')), msg(20, privateText('c'))]));
    assert.equal(b.nextOffset, 31);
    assert.deepEqual(b.kind === 'batch' ? b.updates.map((u) => u.updateId) : null, [30, 10, 20], 'kept in the order Telegram sent them');
    assert.deepEqual(decodeUpdates(ok([])), { kind: 'batch', updates: [], nextOffset: null });
  });

  it('after a quiet week the ids restart at random: a lower id is read as any other (the caller stores it even when lower)', () => {
    assert.equal(decodeUpdates(ok([msg(2_000_001, privateText('/status'))])).nextOffset, 2_000_002);
    assert.equal(decodeUpdates(ok([msg(0, privateText('/status'))])).nextOffset, 1);
    assert.equal(decodeUpdates(ok([msg(MAX_UPDATE_ID, privateText('/status'))])).nextOffset, 2_000_000_000);
    assert.equal(MAX_UPDATE_ID, 1_999_999_999);
  });

  it('refused updates still count for the offset', () => {
    const b = decodeUpdates(ok([msg(40, privateText('/a')), { update_id: 41, inline_query: {} }, msg(42, { chat: 'x' })]));
    assert.deepEqual(b, {
      kind: 'batch',
      nextOffset: 43,
      updates: [
        { kind: 'message', updateId: 40, chatId: 5_123_456_789n, privateChat: true, from: { id: 5_123_456_789n, isBot: false }, text: '/a', foreign: false },
        { kind: 'refused', updateId: 41, why: 'unknown-kind' },
        { kind: 'refused', updateId: 42, why: 'bad-message' },
      ],
    });
  });

  it('what is not a readable answer at all is malformed, with no offset', () => {
    for (const text of [
      '',
      'not json',
      '{"ok":true,"result":[',
      'null',
      '[]',
      '7',
      '"ok"',
      '{"ok":false,"result":[]}',
      '{"ok":"true","result":[]}',
      '{"ok":1,"result":[]}',
      '{"result":[]}',
      '{"ok":true}',
      '{"ok":true,"result":{}}',
      '{"ok":true,"result":null}',
      `${'['.repeat(65)}${']'.repeat(65)}`, // nested deeper than the parser takes
      `{"ok":true,"result":[${'['.repeat(70)}${']'.repeat(70)}]}`,
    ]) {
      assert.deepEqual(decodeUpdates(text), { kind: 'malformed', nextOffset: null }, text.slice(0, 40));
    }
  });

  it('a readable answer with a broken update is malformed as a whole, the offset past the highest id that could be read', () => {
    const good = msg(50, privateText('/a'));
    const cases: [unknown[], number | null][] = [
      [[good, 'x'], 51],
      [[good, null], 51],
      [[good, [1]], 51],
      [[good, { message: privateText('/b') }], 51], // no update_id
      [[good, { update_id: '52', message: privateText('/b') }], 51],
      [[good, { update_id: 52.5, message: privateText('/b') }], 51],
      [[good, { update_id: -1, message: privateText('/b') }], 51],
      [[good, { update_id: 2_000_000_000, message: privateText('/b') }], 51],
      [[{ update_id: 'x' }], null],
      [[good, msg(50, privateText('/again'))], 51], // the same id twice
      [[msg(60, privateText('/a')), { update_id: 1.5 }, msg(55, privateText('/c'))], 61],
    ];
    for (const [result, offset] of cases) {
      assert.deepEqual(decodeUpdates(ok(result)), { kind: 'malformed', nextOffset: offset }, show(result).slice(0, 80));
    }
    // more updates than any limit asks for
    assert.equal(MAX_BATCH, 100);
    const many = Array.from({ length: 101 }, (_, i) => msg(100 + i, privateText('/a')));
    assert.deepEqual(decodeUpdates(ok(many)), { kind: 'malformed', nextOffset: 201 });
    assert.equal(decodeUpdates(ok(many.slice(0, 100))).kind, 'batch');
  });

  it('a body that is not text is a TypeError', () => {
    for (const bad of [null, undefined, 7, { ok: true, result: [] }, Buffer.from('{}')]) {
      assert.throws(() => decodeUpdates(bad as unknown as string), TypeError);
    }
  });
});

describe("decodeUpdates: a stranger's words and name never come out of a refusal", () => {
  it('no refused update and no malformed batch carries any text of the answer', () => {
    const CANARY = 'CANARYstrangerWORDS';
    const NAME = 'CANARYstrangerNAME';
    const stranger = { chat: { id: 77, type: 'private', first_name: NAME, username: NAME }, from: { id: 77, is_bot: false, first_name: NAME, username: NAME } };
    const answers = [
      ok([msg(70, { ...stranger, text: 7, caption: CANARY })]),
      ok([{ update_id: 71, [CANARY]: { text: CANARY } }]),
      ok([{ update_id: 72, callback_query: { id: CANARY, from: stranger.from, data: CANARY } }]),
      ok([msg(73, { ...stranger, text: CANARY }), { update_id: CANARY }]),
      `{"ok":true,"result":[{"update_id":74,"message":{"text":"${CANARY}"`,
      ok([msg(75, { ...stranger, text: `${CANARY}${'x'.repeat(5_000)}` })]),
    ];
    for (const text of answers) {
      const b: UpdateBatch = decodeUpdates(text);
      const kept = b.kind === 'batch' ? b.updates.filter((u) => u.kind === 'refused') : [b];
      const out = show(kept);
      assert.ok(!out.includes(CANARY) && !out.includes(NAME), out.slice(0, 200));
    }
  });
});
