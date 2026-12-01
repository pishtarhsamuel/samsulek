// Shared identifiers (ARCHITECTURE.md s.3): the strategy list (decision D1: no copy-trading), the
// text allowed in internal ids and addresses used as keys, and the exact grammar of the bot's own ids
// (review AG, security 4), shared by core/rng.ts, which makes them, and the decision log, which takes
// nothing else as a ref.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OWN_ID_KINDS, STRATEGY_IDS, isIdText, isOwnId, isStrategyId, type OwnIdKind } from '../../../src/core/ids.ts';

describe('strategy ids', () => {
  it('knows exactly crowdflow, momentum and launch', () => {
    assert.deepEqual([...STRATEGY_IDS], ['crowdflow', 'momentum', 'launch']);
    assert.ok(Object.isFrozen(STRATEGY_IDS));
    for (const id of STRATEGY_IDS) {
      assert.equal(isStrategyId(id), true);
    }
  });

  it('rejects anything else, copy-trading included', () => {
    for (const bad of ['copy', 'Crowdflow', 'crowdflow ', '', 'toString', 1, null, undefined, {}]) {
      assert.equal(isStrategyId(bad), false, String(bad));
    }
  });
});

describe('id text', () => {
  it('accepts 1-128 characters of A-Z, a-z, 0-9, _ and -', () => {
    for (const ok of ['p1', 'o-1_x', 'So11111111111111111111111111111111111111112', 'a'.repeat(128)]) {
      assert.equal(isIdText(ok), true, ok);
    }
  });

  it('rejects empty, too long, spaces, control characters, path or SQL characters, and non-strings', () => {
    for (const bad of ['', 'a'.repeat(129), 'p 1', 'p1\n', '../x', "x';--", 'p.1', 'mint\u0000', 7, null]) {
      assert.equal(isIdText(bad), false, JSON.stringify(bad));
    }
  });
});

describe('the bot\'s own ids: one exact grammar per kind', () => {
  const SAMPLE: Readonly<Record<OwnIdKind, string>> = {
    token: `tk_${'0123456789abcdef'.repeat(2)}`,
    position: `ps_${'0123456789abcdef'.repeat(2)}`,
    order: `or_${'0123456789abcdef'.repeat(2)}`,
    seed: `sd_${'0123456789abcdef'.repeat(2)}`,
    nonce: `cf_${'0123456789abcdef'.repeat(2)}`,
    intent: `en_${'0123456789'.repeat(4)}`,
  };

  it('knows exactly these kinds, frozen', () => {
    assert.deepEqual([...OWN_ID_KINDS], ['token', 'position', 'order', 'seed', 'nonce', 'intent']);
    assert.ok(Object.isFrozen(OWN_ID_KINDS));
  });

  it('a prefix, an underscore and lower-case hex: 32 characters, 40 for an intent (en_ or ex_)', () => {
    for (const kind of OWN_ID_KINDS) {
      assert.equal(isOwnId(kind, SAMPLE[kind]), true, kind);
      assert.equal(isIdText(SAMPLE[kind]), true, kind);
    }
    assert.equal(isOwnId('intent', `ex_${'f'.repeat(40)}`), true);
  });

  it('refuses every other shape, another kind\'s id included', () => {
    const hex32 = 'a'.repeat(32);
    const bad: readonly [OwnIdKind, unknown][] = [
      ['order', `or${hex32}`], // no underscore (the shape the log wrongly took before)
      ['position', `ps${hex32}`],
      ['token', `tk${hex32}`],
      ['order', `or_${hex32}f`], // one hex too many
      ['order', `or_${'a'.repeat(31)}`], // one too few
      ['order', `or_${'A'.repeat(32)}`], // upper case
      ['order', `or_${'g'.repeat(32)}`], // not hex
      ['order', `or-${hex32}`],
      ['order', ` or_${hex32}`],
      ['order', `or_${hex32}\n`],
      ['order', `ps_${hex32}`], // a position id as an order id
      ['position', `or_${hex32}`],
      ['token', `or_${hex32}`],
      ['seed', `sd${hex32}`],
      ['seed', `cf_${hex32}`], // a confirmation nonce as a paper seed (step 8c)
      ['nonce', `sd_${hex32}`],
      ['nonce', `cf_${hex32}0`],
      ['nonce', `cf${hex32}`],
      ['seed', `sd_${'a'.repeat(40)}`],
      ['intent', `en_${'a'.repeat(39)}`],
      ['intent', `en_${'a'.repeat(41)}`],
      ['intent', `ex-${'a'.repeat(40)}`],
      ['intent', `ez_${'a'.repeat(40)}`],
      ['intent', `en_${hex32}`],
      ['order', ''],
      ['order', null],
      ['order', 7],
    ];
    for (const [kind, value] of bad) {
      assert.equal(isOwnId(kind, value), false, `${kind}: ${JSON.stringify(value)}`);
    }
  });

  it('an unknown kind is never an own id (fail closed)', () => {
    for (const kind of ['toString', 'constructor', '__proto__', 'wallet', ''] as unknown as OwnIdKind[]) {
      assert.equal(isOwnId(kind, SAMPLE.order), false, String(kind));
    }
  });
});
