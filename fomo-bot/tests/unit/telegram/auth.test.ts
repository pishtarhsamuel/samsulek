// The owner check and the pairing claim (ENGINE_DESIGN s.7, s.17 8g, s.22.2 and s.22.4 8g, s.29 item 5): the only
// maker of OwnerUpdate and PairClaim (an architecture rule holds the brand to this file). A message counts only
// from a private chat, not foreign, from a person (not a bot) whose id and the chat's id both equal the paired id,
// as exact bigints; a callback only from that person, in that chat (no chat id: dropped), with data `c:` or `x:`
// and an own nonce (isOwnId('nonce'), before any compare). Everything else is dropped with a code only: no
// stranger's text, name or id comes out. Before pairing only `/pair CODE` from a private chat of a person is
// looked at: the code's sha256, compared in constant time. Inputs come from the real decoder.
// Written before src/telegram/auth.ts.
// Step 3j (PHASE3_DESIGN s.23.2): isOwnerUpdate and isPairClaim know the very objects checkOwner and pairClaimOf made, one
// set per kind; whatever else is false, unread and without a throw. Written before that code. Readings:
// - R480: "not exported, and no function adds to them" is held by the whole list of the module's exports, so a new export
//   is a reviewed change of that list.
// - R481: they answer true or false itself, never another truthy value, and by a plain boolean signature (a type below).
// Step 3k-2 (s.24.19, C132): isOwnerUpdate also asks for which owner, and takeOwnerUpdate says so once. Their own tests are at
// the end of this file; here every call of isOwnerUpdate names the owner. Reading:
// - R512: an owner id is compared as itself (===): a number, a text or an object that means the same id is another id.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fc from 'fast-check';
import * as auth from '../../../src/telegram/auth.ts';
import { PAIR_CODE_CHARS, checkOwner, isOwnerUpdate, isPairClaim, pairClaimOf, pairCodeFrom, pairCodeHash, sameHash, takeOwnerUpdate, type OwnerCheck, type OwnerUpdate, type PairClaim } from '../../../src/telegram/auth.ts';
import { decodeUpdates, type DecodedUpdate } from '../../../src/telegram/updates.ts';

const OWNER = 5_123_456_789n;
const NONCE = `cf_${'0123456789abcdef'.repeat(2)}`;
const CANARY = 'CANARYstrangerWORDS';
const NAME = 'CANARYstrangerNAME';

function decoded(update: Record<string, unknown>): DecodedUpdate {
  const b = decodeUpdates(JSON.stringify({ ok: true, result: [{ update_id: 1, ...update }] }, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v)));
  assert.ok(b.kind === 'batch' && b.updates[0] !== undefined, show(update));
  return b.updates[0];
}
const message = (o: { chat?: bigint; type?: string; from?: bigint | null; isBot?: boolean; text?: string | null; extra?: Record<string, unknown> } = {}): DecodedUpdate =>
  decoded({
    message: {
      message_id: 1,
      date: 1,
      chat: { id: o.chat ?? OWNER, type: o.type ?? 'private', first_name: NAME },
      ...(o.from === null ? {} : { from: { id: o.from ?? OWNER, is_bot: o.isBot ?? false, first_name: NAME, username: NAME } }),
      ...(o.text === null ? {} : { text: o.text ?? '/status' }),
      ...o.extra,
    },
  });
const callback = (o: { chat?: bigint | null; from?: bigint; isBot?: boolean; data?: string | null; id?: string } = {}): DecodedUpdate =>
  decoded({
    callback_query: {
      id: o.id ?? '4382bf',
      from: { id: o.from ?? OWNER, is_bot: o.isBot ?? false, first_name: NAME },
      ...(o.chat === null ? { inline_message_id: 'AgA' } : { message: { message_id: 2, date: 0, chat: { id: o.chat ?? OWNER, type: 'private' } } }),
      chat_instance: '1',
      ...(o.data === null ? {} : { data: o.data ?? `c:${NONCE}` }),
    },
  });

const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x instanceof Uint8Array ? Buffer.from(x).toString('hex') : x));
const dropped = (c: OwnerCheck | ReturnType<typeof pairClaimOf>): string => (c.ok ? 'passed' : c.reason);

describe('checkOwner: a message', () => {
  it("the owner's text in the owner's private chat passes, as text only, frozen", () => {
    const c = checkOwner(message({ text: '/set risk.max_entries 3' }), OWNER);
    assert.ok(c.ok);
    assert.deepEqual({ ...c.update }, { kind: 'text', text: '/set risk.max_entries 3' });
    assert.ok(Object.isFrozen(c) && Object.isFrozen(c.update));
  });

  it('each condition alone drops it, with its own code', () => {
    const cases: [string, DecodedUpdate, string][] = [
      ['a group chat', message({ type: 'group' }), 'not-private'],
      ['a supergroup with the owner as sender', message({ type: 'supergroup', chat: -1_000_000_000_001n }), 'not-private'],
      ['a channel', message({ type: 'channel', from: null }), 'not-private'],
      ['no sender', message({ from: null }), 'no-sender'],
      ['a bot sender', message({ isBot: true }), 'bot-sender'],
      ['another person', message({ from: 77n, chat: 77n }), 'not-owner'],
      ["another person in the owner's chat id", message({ from: 77n }), 'not-owner'],
      ["the owner's id as sender in another private chat", message({ chat: 77n }), 'not-owner'],
      ['the owner id + 1', message({ from: OWNER + 1n, chat: OWNER + 1n }), 'not-owner'],
      ['the owner id - 1', message({ from: OWNER - 1n, chat: OWNER - 1n }), 'not-owner'],
      ['the negative of the owner id as the chat', message({ chat: -OWNER }), 'not-owner'],
      ['no text (a photo)', message({ text: null }), 'no-text'],
    ];
    for (const [what, u, reason] of cases) {
      assert.equal(dropped(checkOwner(u, OWNER)), reason, what);
    }
  });

  it('a message that belongs elsewhere is dropped even from the owner in the owner\'s chat', () => {
    for (const key of ['sender_chat', 'via_bot', 'forward_origin', 'is_automatic_forward', 'business_connection_id', 'guest_query_id']) {
      assert.equal(dropped(checkOwner(message({ extra: { [key]: true } }), OWNER)), 'foreign', key);
    }
  });

  it('a refused update is dropped as refused', () => {
    const b = decodeUpdates(JSON.stringify({ ok: true, result: [{ update_id: 3, edited_message: {} }, { update_id: 4, message: { chat: 'x' } }] }));
    assert.ok(b.kind === 'batch');
    for (const u of b.updates) {
      assert.equal(dropped(checkOwner(u, OWNER)), 'refused');
    }
  });
});

describe('checkOwner: a button press', () => {
  it("the owner's press in the owner's chat passes with the query id, the choice and the nonce", () => {
    const yes = checkOwner(callback({ id: '77aa', data: `c:${NONCE}` }), OWNER);
    const no = checkOwner(callback({ id: '77ab', data: `x:${NONCE}` }), OWNER);
    assert.ok(yes.ok && no.ok);
    assert.deepEqual({ ...yes.update }, { kind: 'tap', queryId: '77aa', choice: 'confirm', nonce: NONCE });
    assert.deepEqual({ ...no.update }, { kind: 'tap', queryId: '77ab', choice: 'cancel', nonce: NONCE });
    assert.ok(Object.isFrozen(yes.update));
  });

  it('each condition alone drops it, with its own code', () => {
    const cases: [string, DecodedUpdate, string][] = [
      ['a bot', callback({ isBot: true }), 'bot-sender'],
      ['no chat (callback_query_mode auto or inline)', callback({ chat: null }), 'no-chat'],
      ['another sender', callback({ from: 77n }), 'not-owner'],
      ['another chat', callback({ chat: 77n }), 'not-owner'],
      ['another sender in another chat', callback({ from: 77n, chat: 77n }), 'not-owner'],
      ['a group chat with the owner pressing', callback({ chat: -1_000_000_000_001n }), 'not-owner'],
      ['no data', callback({ data: null }), 'bad-data'],
      ['another prefix', callback({ data: `y:${NONCE}` }), 'bad-data'],
      ['no prefix', callback({ data: NONCE }), 'bad-data'],
      ['a seed id', callback({ data: `c:sd_${'0'.repeat(32)}` }), 'bad-data'],
      ['a nonce in upper case', callback({ data: `c:${NONCE.toUpperCase()}` }), 'bad-data'],
      ['a nonce one short', callback({ data: `c:${NONCE.slice(0, -1)}` }), 'bad-data'],
      ['a nonce one long', callback({ data: `c:${NONCE}0` }), 'bad-data'],
      ['a nonce with a newline', callback({ data: `c:${NONCE}\n` }), 'bad-data'],
      ['two prefixes', callback({ data: `c:x:${NONCE}` }), 'bad-data'],
      ['a prefix in upper case', callback({ data: `C:${NONCE}` }), 'bad-data'],
    ];
    for (const [what, u, reason] of cases) {
      assert.equal(dropped(checkOwner(u, OWNER)), reason, what);
    }
  });
});

describe('checkOwner: the paired id', () => {
  it('must be a bigint id of a person: 1 to 2^42 - 1; anything else is a TypeError', () => {
    for (const bad of [0n, -5n, 2n ** 42n, 5_123_456_789, '5123456789', null]) {
      assert.throws(() => checkOwner(message(), bad as unknown as bigint), TypeError, String(bad));
    }
    const top = 2n ** 42n - 1n;
    assert.ok(checkOwner(message({ from: top, chat: top }), top).ok);
  });

  it('only that exact id passes, for any pair of ids (property)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 2n ** 42n - 1n }), fc.bigInt({ min: 1n, max: 2n ** 42n - 1n }), fc.bigInt({ min: -(2n ** 42n) + 1n, max: 2n ** 42n - 1n }), (owner, from, chat) => {
        fc.pre(chat !== 0n);
        const m = checkOwner(message({ from, chat }), owner);
        assert.equal(m.ok, from === owner && chat === owner);
        const c = checkOwner(callback({ from, chat }), owner);
        assert.equal(c.ok, from === owner && chat === owner);
      }),
      { numRuns: 300 },
    );
  });
});

describe("checkOwner: a stranger's words, name and id never come out", () => {
  it('no drop carries any text, name or id of the update', () => {
    const strangers = [
      message({ from: 77n, chat: 77n, text: CANARY }),
      message({ type: 'group', chat: -77n, from: 77n, text: CANARY }),
      message({ isBot: true, text: CANARY }),
      message({ extra: { sender_chat: { id: -77, title: NAME } }, text: CANARY }),
      callback({ from: 77n, chat: 77n, data: CANARY }),
      callback({ data: CANARY, id: CANARY }),
    ];
    for (const u of strangers) {
      const out = show(checkOwner(u, OWNER));
      assert.ok(!out.includes(CANARY) && !out.includes(NAME) && !out.includes('77'), out);
      const pair = show(pairClaimOf(u));
      assert.ok(!pair.includes(CANARY) && !pair.includes(NAME) && !pair.includes('77'), pair);
    }
  });
});

describe('the pairing claim (before any owner is paired)', () => {
  const CODE = 'abcdefgh2345';

  it('`/pair CODE` from a person in their private chat is a claim of their id and the code\'s sha256', () => {
    const c = pairClaimOf(message({ from: 77n, chat: 77n, text: `/pair ${CODE}` }));
    assert.ok(c.ok);
    assert.equal(c.claim.kind, 'pair');
    assert.equal(c.claim.fromId, 77n);
    assert.deepEqual(Buffer.from(c.claim.codeHash), createHash('sha256').update(CODE).digest());
    assert.ok(Object.isFrozen(c) && Object.isFrozen(c.claim));
    // the code is read in any case: the hash is of its lower case
    const upper = pairClaimOf(message({ from: 77n, chat: 77n, text: `/pair ${CODE.toUpperCase()}` }));
    assert.ok(upper.ok && sameHash(upper.claim.codeHash, c.claim.codeHash));
  });

  it('everything else is dropped, with its own code and nothing of the text', () => {
    const cases: [string, DecodedUpdate, string][] = [
      ['a group', message({ type: 'group', from: 77n, chat: -77n, text: `/pair ${CODE}` }), 'not-private'],
      ['foreign', message({ from: 77n, chat: 77n, text: `/pair ${CODE}`, extra: { via_bot: { id: 1, is_bot: true } } }), 'foreign'],
      ['no sender', message({ from: null, chat: 77n, text: `/pair ${CODE}` }), 'no-sender'],
      ['a bot', message({ from: 77n, chat: 77n, isBot: true, text: `/pair ${CODE}` }), 'bot-sender'],
      ["another chat than the sender's", message({ from: 77n, chat: 78n, text: `/pair ${CODE}` }), 'other-chat'],
      ['no text', message({ from: 77n, chat: 77n, text: null }), 'no-text'],
      ['a button press', callback(), 'not-pair'],
      ['another command', message({ from: 77n, chat: 77n, text: '/status' }), 'not-pair'],
      ['a code one short', message({ from: 77n, chat: 77n, text: `/pair ${CODE.slice(1)}` }), 'not-pair'],
      ['a code one long', message({ from: 77n, chat: 77n, text: `/pair ${CODE}a` }), 'not-pair'],
      ['a code with 0, 1, 8 or 9', message({ from: 77n, chat: 77n, text: '/pair abcdefgh2340' }), 'not-pair'],
      ['two spaces', message({ from: 77n, chat: 77n, text: `/pair  ${CODE}` }), 'not-pair'],
      ['a trailing space', message({ from: 77n, chat: 77n, text: `/pair ${CODE} ` }), 'not-pair'],
      ['a newline', message({ from: 77n, chat: 77n, text: `/pair ${CODE}\n` }), 'not-pair'],
      ['the bot name in the command', message({ from: 77n, chat: 77n, text: `/pair@fomobot ${CODE}` }), 'not-pair'],
      ['upper-case command', message({ from: 77n, chat: 77n, text: `/PAIR ${CODE}` }), 'not-pair'],
      ['text before', message({ from: 77n, chat: 77n, text: `x /pair ${CODE}` }), 'not-pair'],
    ];
    for (const [what, u, reason] of cases) {
      const c = pairClaimOf(u);
      assert.equal(dropped(c), reason, what);
      assert.ok(!show(c).includes(CODE.slice(0, 8)), what);
    }
    const refused = decodeUpdates(JSON.stringify({ ok: true, result: [{ update_id: 5, message: { chat: 1 } }] }));
    assert.ok(refused.kind === 'batch' && refused.updates[0] !== undefined);
    assert.equal(dropped(pairClaimOf(refused.updates[0])), 'refused');
  });
});

/** What a function's type predicate promises, or never for a plain boolean. */
type Promised<F> = F extends (v: unknown, ...rest: never[]) => v is infer U ? U : never;
/** Compiles only while neither function is a type predicate (R481): a predicate would be a new way to make the type. */
const PLAIN_BOOLEANS: [Promised<typeof isOwnerUpdate> | Promised<typeof takeOwnerUpdate> | Promised<typeof isPairClaim>] extends [never] ? true : false = true;

describe('the runtime brand (PHASE3_DESIGN s.23.2): known by identity, one set per kind', () => {
  const CODE = 'abcdefgh2345';
  const updateOf = (u: DecodedUpdate): OwnerUpdate => {
    const c = checkOwner(u, OWNER);
    assert.ok(c.ok);
    return c.update;
  };
  const claimOf = (from = 77n): PairClaim => {
    const c = pairClaimOf(message({ from, chat: from, text: `/pair ${CODE}` }));
    assert.ok(c.ok);
    return c.claim;
  };
  const made = (): readonly (readonly [string, object])[] => [
    ['a text', updateOf(message())],
    ['a confirming tap', updateOf(callback())],
    ['a cancelling tap', updateOf(callback({ data: `x:${NONCE}` }))],
    ['a claim', claimOf()],
  ];
  /** Neither function knows it, and neither throws. */
  const unknown = (v: unknown, what: string): void => {
    assert.equal(isOwnerUpdate(v, OWNER), false, `${what}: no update`);
    assert.equal(takeOwnerUpdate(v, OWNER), false, `${what}: nothing to take`);
    assert.equal(isPairClaim(v), false, `${what}: no claim`);
  };

  it('every update checkOwner makes is an owner update and no claim; every claim pairClaimOf makes is a claim and no update', () => {
    for (const [what, v] of made()) {
      const claim = what === 'a claim';
      for (let again = 0; again < 2; again += 1) {
        assert.equal(isOwnerUpdate(v, OWNER), !claim, what);
        assert.equal(isPairClaim(v), claim, what);
      }
    }
    assert.equal(PLAIN_BOOLEANS, true);
  });

  it('for any text, press and pairing id: each made value is known as its own kind while it lives, its copy never (property)', () => {
    const texts = fc.string({ minLength: 1, maxLength: 60 });
    const kept: OwnerUpdate[] = [];
    fc.assert(
      fc.property(texts, fc.uint8Array({ minLength: 16, maxLength: 16 }), fc.constantFrom('c', 'x'), fc.bigInt({ min: 1n, max: 2n ** 42n - 1n }), (text, nonce, choice, from) => {
        const updates = [updateOf(message({ text })), updateOf(callback({ data: `${choice}:cf_${Buffer.from(nonce).toString('hex')}` }))];
        for (const u of updates) {
          assert.deepEqual([isOwnerUpdate(u, OWNER), isPairClaim(u)], [true, false]);
          unknown({ ...u }, 'a copy');
          kept.push(u);
        }
        const claim = claimOf(from);
        assert.deepEqual([isOwnerUpdate(claim, OWNER), isPairClaim(claim)], [false, true]);
        unknown(Object.freeze({ ...claim }), 'a frozen copy');
      }),
      { numRuns: 100 },
    );
    assert.ok(kept.length >= 200 && kept.every((u) => isOwnerUpdate(u, OWNER)), 'a later one never pushes an earlier one out');
  });

  it('a copy, a spread, a proxy around a made one, an heir, a look-alike: false', () => {
    for (const [what, v] of made()) {
      unknown({ ...v }, `${what}, spread`);
      unknown(Object.freeze({ ...v }), `${what}, spread and frozen like the real one`);
      unknown(Object.assign({}, v), `${what}, assigned`);
      unknown(structuredClone(v), `${what}, cloned`);
      unknown(Object.create(Object.getPrototypeOf(v) as object, Object.getOwnPropertyDescriptors(v)), `${what}, by its descriptors`);
      unknown(Object.create(v), `${what}, as the prototype`);
      unknown(new Proxy(v, {}), `${what}, behind a proxy`);
      unknown([v], `${what}, in a list`);
      unknown({ update: v, claim: v }, `${what}, in a holder`);
    }
    unknown(Object.freeze({ kind: 'text', text: '/status' }), 'a text made by hand');
    unknown(Object.freeze({ kind: 'tap', queryId: '4382bf', choice: 'confirm', nonce: NONCE }), 'a tap made by hand');
    unknown(Object.freeze({ kind: 'pair', fromId: 77n, codeHash: pairCodeHash(CODE) }), 'a claim made by hand');
  });

  it("the check's own result, a drop, its input, a primitive, null: false, without a throw", () => {
    const input = message();
    const pairInput = message({ from: 77n, chat: 77n, text: `/pair ${CODE}` });
    const cases: [string, unknown][] = [
      ["checkOwner's result", checkOwner(input, OWNER)],
      ["pairClaimOf's result", pairClaimOf(pairInput)],
      ['a drop of checkOwner', checkOwner(message({ from: 78n, chat: 78n }), OWNER)],
      ['a drop of pairClaimOf', pairClaimOf(message({ text: '/status' }))],
      ['the decoded message', input],
      ['the decoded /pair', pairInput],
      ['a function', () => updateOf(input)],
      ['an array', []],
      ['a bare object', Object.create(null)],
    ];
    for (const v of [undefined, null, true, false, 0, 1, Number.NaN, 1n, '', 'text', Symbol('u'), Symbol.for('u'), Symbol.iterator]) {
      cases.push([String(v), v]);
    }
    for (const [what, v] of cases) {
      unknown(v, what);
    }
    fc.assert(
      fc.property(fc.anything(), (v) => {
        unknown(v, 'anything');
      }),
      { numRuns: 300 },
    );
  });

  it('a revoked proxy, and a proxy whose every trap throws: false, no throw, and no trap ever runs', () => {
    let traps = 0;
    const hostile: ProxyHandler<object> = {};
    for (const trap of ['get', 'set', 'has', 'deleteProperty', 'ownKeys', 'getOwnPropertyDescriptor', 'defineProperty', 'getPrototypeOf', 'setPrototypeOf', 'isExtensible', 'preventExtensions'] as const) {
      hostile[trap] = (): never => {
        traps += 1;
        throw new Error(`the ${trap} trap ran`);
      };
    }
    for (const [what, v] of made()) {
      unknown(new Proxy(v, hostile), `${what}, behind throwing traps`);
      const gone = Proxy.revocable(v, {});
      gone.revoke();
      unknown(gone.proxy, `${what}, behind a revoked proxy`);
    }
    unknown(new Proxy(() => 1, hostile), 'a function behind throwing traps');
    assert.equal(traps, 0);
    // the control: the traps do throw for anything that reads a field
    assert.throws(() => (new Proxy({}, hostile) as { readonly kind?: unknown }).kind, /the get trap ran/);
    assert.equal(traps, 1);
  });

  it('the file hands out no set and no way to add to one: its exports are exactly these (R480)', () => {
    assert.deepEqual(Object.keys(auth).sort(), ['PAIR_CODE_CHARS', 'checkOwner', 'isOwnerUpdate', 'isPairClaim', 'pairClaimOf', 'pairCodeFrom', 'pairCodeHash', 'sameHash', 'takeOwnerUpdate']);
  });

  it("the start flag keeps WeakSet's and WeakMap's own methods as they are (the control of s.23.2's last line; the map since step 3k-2)", () => {
    const has = WeakSet.prototype.has;
    assert.throws(() => {
      WeakSet.prototype.has = (): boolean => true;
    }, TypeError);
    assert.equal(WeakSet.prototype.has, has);
    const get = WeakMap.prototype.get;
    assert.throws(() => {
      WeakMap.prototype.get = (): unknown => OWNER;
    }, TypeError);
    assert.equal(WeakMap.prototype.get, get);
    unknown({ kind: 'text', text: '/status' }, 'still a look-alike');
  });
});

describe('which owner an update was checked for, and once (C132; s.24.19)', () => {
  const OTHER = OWNER + 1n;
  const forOwner = (owner: bigint, u: DecodedUpdate): OwnerUpdate => {
    const c = checkOwner(u, owner);
    assert.ok(c.ok);
    return c.update;
  };
  const made = (): readonly (readonly [string, OwnerUpdate])[] => [
    ['a text', forOwner(OWNER, message())],
    ['a confirming tap', forOwner(OWNER, callback())],
    ['a cancelling tap', forOwner(OWNER, callback({ data: `x:${NONCE}` }))],
  ];

  it('true only for exactly that id: another person, zero, a number, a text, an object, nothing are false, and none of them uses the update up', () => {
    const wrong: readonly unknown[] = [OTHER, OWNER - 1n, 0n, -OWNER, 1n, 2n ** 64n + OWNER, Number(OWNER), String(OWNER), `${OWNER}n`, Object(OWNER), { valueOf: () => OWNER }, [OWNER], null, undefined, true, Number.NaN];
    for (const [what, u] of made()) {
      for (const id of wrong) {
        const name = `${what}, asked for ${typeof id} ${typeof id === 'object' ? '' : String(id)}`;
        assert.equal(isOwnerUpdate(u, id as bigint), false, name);
        assert.equal(takeOwnerUpdate(u, id as bigint), false, name);
      }
      assert.equal(isOwnerUpdate(u, OWNER), true, `${what}: still unused after every wrong id (P)`);
      assert.equal(takeOwnerUpdate(u, OWNER), true, `${what}: a wrong id did not use it up (P)`);
    }
  });

  it('taken once: the second time both are false, for this id and any other; asking first does not take it (P)', () => {
    for (const [what, u] of made()) {
      assert.deepEqual([isOwnerUpdate(u, OWNER), isOwnerUpdate(u, OWNER)], [true, true], what);
      assert.equal(takeOwnerUpdate(u, OWNER), true, what);
      for (const id of [OWNER, OTHER]) {
        assert.deepEqual([takeOwnerUpdate(u, id), isOwnerUpdate(u, id), takeOwnerUpdate(u, id)], [false, false, false], what);
      }
    }
  });

  it('two updates of the same words are two: taking one leaves the other; a copy of one is none (P)', () => {
    const [a, b] = [forOwner(OWNER, message({ text: '/kill' })), forOwner(OWNER, message({ text: '/kill' }))];
    assert.deepEqual({ ...a }, { ...b });
    assert.equal(takeOwnerUpdate(a, OWNER), true);
    assert.deepEqual([isOwnerUpdate(a, OWNER), isOwnerUpdate(b, OWNER)], [false, true]);
    for (const copy of [{ ...b }, Object.freeze({ ...b }), structuredClone(b), Object.create(b) as object, new Proxy(b, {})]) {
      assert.deepEqual([isOwnerUpdate(copy, OWNER), takeOwnerUpdate(copy, OWNER)], [false, false]);
    }
    assert.equal(takeOwnerUpdate(b, OWNER), true, 'no copy used it up');
  });

  it('undefined twice, and anything that is no update with any id: false, never "both unknown, so equal" (P)', () => {
    for (const v of [undefined, null, 0, 1n, '', OWNER, Symbol('u'), {}, [], () => 1, checkOwner(message(), OWNER), message()]) {
      for (const id of [undefined, null, OWNER, v]) {
        assert.equal(isOwnerUpdate(v, id as bigint), false);
        assert.equal(takeOwnerUpdate(v, id as bigint), false);
      }
    }
    fc.assert(
      fc.property(fc.anything(), fc.anything(), (v, id) => {
        assert.equal(isOwnerUpdate(v, id as bigint), false);
        assert.equal(takeOwnerUpdate(v, id as bigint), false);
      }),
      { numRuns: 300 },
    );
  });

  it('the id it was checked for, whatever it is, and no other: over any two owners, in any order (property)', () => {
    const ids = fc.bigInt({ min: 1n, max: 2n ** 42n - 1n });
    fc.assert(
      fc.property(ids, ids, fc.boolean(), (owner, other, asked) => {
        const u = forOwner(owner, message({ from: owner, chat: owner, text: '/panic' }));
        assert.equal(isOwnerUpdate(u, other), other === owner);
        if (asked && other !== owner) {
          assert.equal(takeOwnerUpdate(u, other), false);
        }
        assert.equal(takeOwnerUpdate(u, owner), true);
        assert.deepEqual([isOwnerUpdate(u, owner), isOwnerUpdate(u, other), takeOwnerUpdate(u, owner)], [false, false, false]);
      }),
      { numRuns: 200 },
    );
  });

  it('no trap of a proxy runs and no getter is read, in either argument', () => {
    let reads = 0;
    const trap = (): never => {
      reads += 1;
      throw new Error('a trap ran');
    };
    const watched = (): object => new Proxy({}, { get: trap, has: trap, ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap, isExtensible: trap });
    const [u] = made()[0]?.slice(1) as [OwnerUpdate];
    for (const f of [isOwnerUpdate, takeOwnerUpdate]) {
      assert.equal(f(watched(), OWNER), false);
      assert.equal(f(u, watched() as unknown as bigint), false);
      assert.equal(f(watched(), watched() as unknown as bigint), false);
    }
    assert.equal(reads, 0);
    assert.equal(takeOwnerUpdate(u, OWNER), true);
  });
});

describe('the pairing code', () => {
  it('pairCodeFrom: 8 random bytes to 12 characters of a-z and 2-7 (60 bits, at least the 40 asked for)', () => {
    assert.equal(PAIR_CODE_CHARS, 12);
    assert.equal(pairCodeFrom(new Uint8Array(8)), 'aaaaaaaaaaaa');
    assert.equal(pairCodeFrom(new Uint8Array(8).fill(0xff)), '777777777777');
    // the top 60 bits, 5 at a time, RFC 4648 order: 0x0123456789abcdef
    assert.equal(pairCodeFrom(Uint8Array.from([0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef])), 'aerukz4jvpg6');
    for (const bad of [new Uint8Array(7), new Uint8Array(9), [1, 2, 3, 4, 5, 6, 7, 8], Buffer.alloc(16), null]) {
      assert.throws(() => pairCodeFrom(bad as unknown as Uint8Array), TypeError);
    }
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 8, maxLength: 8 }), fc.integer({ min: 0, max: 59 }), (bytes, bit) => {
        const code = pairCodeFrom(bytes);
        assert.match(code, /^[a-z2-7]{12}$/);
        // every one of the top 60 bits counts: flipping any changes the code; the last 4 never do
        const flip = (n: number): Uint8Array => Uint8Array.from(bytes, (b, i) => (i === Math.floor(n / 8) ? b ^ (0x80 >> n % 8) : b));
        return code !== pairCodeFrom(flip(bit)) && code === pairCodeFrom(flip(60 + (bit % 4)));
      }),
      { numRuns: 200 },
    );
  });

  it('pairCodeHash: the sha256 of the code in lower case; anything not a code is a TypeError that never repeats it', () => {
    assert.deepEqual(Buffer.from(pairCodeHash('ABCDEFGH2345')), createHash('sha256').update('abcdefgh2345').digest());
    assert.equal(pairCodeHash('aaaaaaaaaaaa').length, 32);
    for (const bad of ['', 'abcdefgh234', 'abcdefgh23456', 'abcdefgh2341', 'abcdefgh 234', 'abcdefgh234é', 7, null]) {
      assert.throws(
        () => pairCodeHash(bad as unknown as string),
        (e: unknown) => e instanceof TypeError && (typeof bad !== 'string' || bad === '' || !e.message.includes(bad)),
        String(bad),
      );
    }
  });

  it('sameHash: 32 bytes against 32 bytes in constant time; another length is never equal; not bytes is a TypeError', () => {
    const a = pairCodeHash('abcdefgh2345');
    assert.equal(sameHash(a, pairCodeHash('ABCDEFGH2345')), true);
    assert.equal(sameHash(a, pairCodeHash('abcdefgh2346')), false);
    const flipped = Uint8Array.from(a);
    flipped[31] = (flipped[31] ?? 0) ^ 1;
    assert.equal(sameHash(a, flipped), false);
    assert.equal(sameHash(a, a.subarray(0, 31)), false);
    assert.equal(sameHash(a.subarray(0, 16), a.subarray(0, 16)), false, 'only 32-byte hashes are ever equal');
    assert.equal(sameHash(new Uint8Array(0), new Uint8Array(0)), false);
    for (const bad of [null, 'x', [1, 2], a.buffer]) {
      assert.throws(() => sameHash(a, bad as unknown as Uint8Array), TypeError);
      assert.throws(() => sameHash(bad as unknown as Uint8Array, a), TypeError);
    }
  });
});
