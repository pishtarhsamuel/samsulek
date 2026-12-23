// What every repository checks (STORAGE_DESIGN.md s.1.4): a write changed exactly the rows it must,
// a required row is there (never replaced by a default, contract 1), and a value from a fixed list
// is one of them, both on the way in (bad-param) and on the way out (bad-cell, naming the column).
// A repository checks a command's preconditions before its first write, so a refusal leaves nothing
// written even when a caller catches it.
import { timingSafeEqual } from 'node:crypto';
import { isOwnId } from '../core/ids.ts';
import { assertNoAddress, assertNoSecrets } from '../core/redact.ts';
import { codeCell, mintParam } from './codec.ts';
import { StorageError, type Row } from './sqlite.ts';

/** Audit ids stay exact as JS numbers, and the links to them in flags and halt_reasons take them. */
export const MAX_AUDIT_ID = Number.MAX_SAFE_INTEGER;

export function expectChanges(changes: number, want: number, what: string): void {
  if (changes !== want) {
    throw new StorageError('row-count', `${what}: ${changes} rows changed, ${want} expected`);
  }
}

export function required<T>(row: T | undefined, what: string): T {
  if (row === undefined) {
    throw new StorageError('row-missing', `${what} is missing`);
  }
  return row;
}

/** A value from a fixed list; a typed caller cannot get it wrong, anything else is refused. */
export function oneOf<T extends string>(value: unknown, list: readonly T[], what: string): T {
  if (typeof value !== 'string' || !(list as readonly string[]).includes(value)) {
    throw new StorageError('bad-param', `expected ${what}`);
  }
  return value as T;
}

/** A stored code from a fixed list: anything else is a bad cell, never a guess. */
export function cellOneOf<T extends string>(r: Row, col: string, list: readonly T[]): T {
  const text = codeCell(r, col);
  if (!(list as readonly string[]).includes(text)) {
    throw new StorageError('bad-cell', `column ${col} does not hold one of its known values`);
  }
  return text as T;
}

/** Two texts of the same length compared in constant time (a different length is never equal). */
export function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A checked tap's three parts (telegram/auth.ts OwnerUpdate), each read once. */
export function tapParts(tap: unknown): { readonly nonce: string; readonly choice: 'confirm' | 'cancel' } {
  if (typeof tap !== 'object' || tap === null) {
    throw new StorageError('bad-param', 'expected a checked button press');
  }
  const t = tap as { readonly kind?: unknown; readonly nonce?: unknown; readonly choice?: unknown };
  if (t.kind !== 'tap') {
    throw new StorageError('bad-param', 'expected a checked button press');
  }
  const nonce = t.nonce;
  if (!isOwnId('nonce', nonce)) {
    throw new StorageError('bad-param', 'expected an own confirmation nonce');
  }
  return { nonce, choice: oneOf(t.choice, ['confirm', 'cancel'] as const, 'confirm or cancel') };
}

/** The named fields of a record, each read once into a frozen copy; no other field is read. A missing one is refused. */
export function fieldsOf<K extends string>(record: unknown, names: readonly K[], what: string): Readonly<Record<K, unknown>> {
  if (typeof record !== 'object' || record === null) {
    throw new StorageError('bad-param', `expected ${what}`);
  }
  const missing = (name: K): StorageError => new StorageError('bad-param', `expected ${what} with its field ${name}`);
  const out: Partial<Record<K, unknown>> = {};
  for (const name of names) {
    let value: unknown;
    try {
      value = (record as Readonly<Record<K, unknown>>)[name];
    } catch {
      throw missing(name); // a getter that throws: what it said is not repeated
    }
    if (value === undefined) {
      throw missing(name);
    }
    out[name] = value;
  }
  return Object.freeze(out as Record<K, unknown>);
}

/** A whole number from `min` to `max`, as SQLite takes it. */
export function wholeParam(v: unknown, min: number, max: number, what: string): bigint {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
    throw new StorageError('bad-param', `expected ${what}: a whole number from ${min} to ${max}`);
  }
  return BigInt(v);
}

/** Every string in plain data, inner ones too. */
function textsIn(value: unknown): readonly string[] {
  if (typeof value === 'string') {
    return [value];
  }
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(textsIn) : [];
}

/**
 * The two scans every Phase 3 row passes before it is written (C22, C61; PHASE3_DESIGN s.22.3): no address in it but its own
 * mint, no text like a secret but its own mint, which its maker chose and mintParam checks (P165). `what` is a fixed label.
 */
export function assertRecord(record: object, mint: string | null, what: string): void {
  assertNoAddress(record, mint === null ? [] : [mintParam(mint)], what);
  for (const [name, value] of Object.entries(record)) {
    if (mint === null || name !== 'mint') {
      for (const text of textsIn(value)) {
        assertNoSecrets(text, what);
      }
    }
  }
}
