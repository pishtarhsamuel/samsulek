// Step 3f-1 (PHASE3_DESIGN s.19.3): venues/ gains one exported constant beside PROGRAMS, WSOL, the wrapped SOL mint
// (So111...112, the value ingest/pools.ts and app/data-plane.ts hold today). s.19 does not say that those two files
// must import it, so only the value and its place are pinned here. Written before the code (D14).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { base58Exact } from '../../../src/core/encode.ts';
import { PROGRAMS, WSOL } from '../../../src/venues/programs.ts';
import { WSOL as LAYOUTS_WSOL } from './layouts.ts';

const WSOL_TEXT = 'So11111111111111111111111111111111111111112';

describe('venues/programs.ts exports WSOL beside PROGRAMS (s.19.3)', () => {
  it('its value is the wrapped SOL mint, a 32-byte base58 string (the value the 3c-2 tests use too)', () => {
    assert.equal(WSOL, WSOL_TEXT);
    assert.equal(typeof WSOL, 'string');
    assert.ok(base58Exact(WSOL, 32) !== null);
    assert.equal(WSOL, LAYOUTS_WSOL);
  });

  it('it is beside PROGRAMS, not in it: the log parser names programs, and a mint is none', () => {
    assert.ok(!(Object.values(PROGRAMS) as string[]).includes(WSOL), 'not a PROGRAMS value');
    assert.ok(!Object.keys(PROGRAMS).some((k) => k.toLowerCase().includes('sol') && k !== 'system'), 'no PROGRAMS key for it');
  });

  it('venues/ writes the WSOL literal once, in programs.ts (one constant, no second copy in another venue file)', () => {
    const dir = new URL('../../../src/venues/', import.meta.url);
    const holders = readdirSync(dir)
      .filter((f) => f.endsWith('.ts'))
      .filter((f) => readFileSync(new URL(f, dir), 'utf8').includes(WSOL_TEXT));
    assert.deepEqual(holders, ['programs.ts']);
  });
});
