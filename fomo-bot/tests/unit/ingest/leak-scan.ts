// The checker of C61's property (step 3g-7; PHASE3_DESIGN s.20.12's last bullet, s.5.9's list of forms): does an object
// hold a third party's bytes in any form a writer could print?
// - A form: base58, base64, base64url, hex in either case, a list of byte numbers, or the decimal digits of the bytes read
//   as a big- or little-endian integer. For a key, its 32 bytes; for a signature or a payload, every 32-byte window and
//   the whole of it (base58 and decimals of a longer text do not hold those of its parts).
// - The walk is over the object itself, not over its JSON: keys count like values, bigints as their digits.
// - First every run that could be one of the forms is collected; what 3g hands on has none, so a clean object costs one
//   walk. A run that is there is then looked for among the secrets; one that is nobody's is reported too ('unexplained').
// - R156 the decimal digits of a window are searched from 39 digits up (2 to the 128 and more). A window of a payload that
//   is mostly zeros reads as a small number, which a real amount can equal: s.20.12's "contains none" cannot be asked of
//   it. A lamport or token sum of u64 amounts stays under 30 digits.
// Written before the code (D14); tests/property/ingest/no-address.property.test.ts holds its canaries.
import { base58Of, base64Of, base64UrlOf, hexOf } from '../../../src/core/encode.ts';

export type SecretWhat = 'user' | 'mint' | 'pool' | 'program' | 'signature' | 'payload';
export interface Secret {
  readonly what: SecretWhat;
  readonly bytes: Uint8Array;
}
export type LeakForm = 'base58' | 'base64' | 'base64url' | 'hex' | 'byte-list' | 'decimal-be' | 'decimal-le';

const WINDOW = 32;
const MIN_DIGITS = 39;
const RUN = /[A-Za-z0-9+/_-]{32,}/g;
const BYTES_AS_TEXT = /(?:\d{1,3}[\s,;:]+){31,}\d{1,3}/g;

export function bigOf(b: Uint8Array, little: boolean): bigint {
  return (little ? [...b].reverse() : [...b]).reduce((n: bigint, x: number) => n * 256n + BigInt(x), 0n);
}
/** One run of bytes in one form, as the text a writer would print. */
export function written(b: Uint8Array, form: LeakForm): string {
  switch (form) {
    case 'base58':
      return base58Of(b);
    case 'base64':
      return base64Of(b);
    case 'base64url':
      return base64UrlOf(b);
    case 'hex':
      return hexOf(b);
    case 'byte-list':
      return [...b].join(',');
    case 'decimal-be':
      return bigOf(b, false).toString();
    case 'decimal-le':
      return bigOf(b, true).toString();
  }
}

/** The parts of a secret that are searched: its 32-byte windows, and the whole of it. */
function partsOf(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at + WINDOW <= b.length; at += 1) {
    out.push(b.subarray(at, at + WINDOW));
  }
  return b.length === WINDOW ? out : [...out, b];
}

interface Candidates {
  readonly runs: string[];
  readonly lists: string[];
  readonly digits: string[];
  /** Said at once: raw bytes, a tag, something that is not plain data. */
  readonly found: Set<string>;
}

function collect(x: unknown, tags: ReadonlySet<string>, allow: ReadonlySet<string>): Candidates {
  const c: Candidates = { runs: [], lists: [], digits: [], found: new Set() };
  const text = (t: string): void => {
    c.runs.push(...(t.match(RUN) ?? []));
    c.digits.push(...(t.match(/\d+/g) ?? []).filter((d: string) => d.length >= MIN_DIGITS));
    c.lists.push(...(t.match(BYTES_AS_TEXT) ?? []).map((l: string) => l.split(/[\s,;:]+/).join(',')));
    if (t.length >= 22 && [...tags].some((tag: string) => t.includes(tag))) {
      c.found.add('tag');
    }
  };
  const walk = (v: unknown, depth: number): void => {
    if (typeof v === 'string') {
      if (!allow.has(v)) {
        text(v);
      }
    } else if (typeof v === 'bigint') {
      text(v.toString());
    } else if (typeof v === 'object' && v !== null) {
      if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) {
        c.found.add('raw bytes');
        return;
      }
      const proto: unknown = Object.getPrototypeOf(v);
      if (depth > 16 || (proto !== Object.prototype && proto !== Array.prototype && proto !== null)) {
        c.found.add('not plain data');
        return;
      }
      const values: unknown[] = [];
      for (const k of Reflect.ownKeys(v)) {
        if (Array.isArray(v) && k === 'length') {
          continue;
        }
        text(String(k));
        const own: unknown = Object.getOwnPropertyDescriptor(v, k)?.value;
        values.push(own);
        walk(own, depth + 1);
      }
      let list: string[] = [];
      for (const n of [...values, null]) {
        if ((typeof n === 'number' || typeof n === 'bigint') && n >= 0 && n <= 255) {
          list.push(String(n));
        } else {
          if (list.length >= WINDOW) {
            c.lists.push(list.join(','));
          }
          list = [];
        }
      }
    } else if (typeof v === 'function' || typeof v === 'symbol') {
      c.found.add('not plain data');
    }
  };
  walk(x, 0);
  return c;
}

/**
 * What `x` leaks: `<what> as <form>` for each secret found, 'tag', 'raw bytes', 'not plain data', and 'unexplained run'
 * for a run of 32 characters, 32 byte numbers or 39 digits that is nobody's; [] when clean. `allow`: the record's own mint.
 */
export function leaksIn(x: unknown, secrets: readonly Secret[], tags: ReadonlySet<string> = new Set(), allow: readonly string[] = []): readonly string[] {
  const c = collect(x, tags, new Set(allow));
  const { runs, lists, digits, found } = c;
  if (runs.length + lists.length + digits.length === 0) {
    return [...found];
  }
  const lower = runs.map((r: string) => r.toLowerCase());
  const before = found.size;
  const seen = new Set<Uint8Array>();
  for (const s of secrets) {
    if (seen.has(s.bytes)) {
      continue;
    }
    seen.add(s.bytes);
    for (const p of partsOf(s.bytes)) {
      const say = (form: LeakForm, hit: boolean): void => {
        if (hit) {
          found.add(`${s.what} as ${form}`);
        }
      };
      if (runs.length > 0) {
        // base64 of a longer text holds the first 42 characters of a window that starts at a multiple of 3 bytes in it
        const cut = p.length === WINDOW ? 42 : undefined;
        for (const [form, hay, needle] of [
          ['base58', runs, written(p, 'base58')],
          ['base64', runs, written(p, 'base64').replace(/=+$/, '').slice(0, cut)],
          ['base64url', runs, written(p, 'base64url').slice(0, cut)],
          ['hex', lower, written(p, 'hex')],
        ] as const) {
          say(form, hay.some((r: string) => r.includes(needle)));
        }
      }
      if (lists.length > 0) {
        const needle = `,${written(p, 'byte-list')},`;
        say('byte-list', lists.some((l: string) => `,${l},`.includes(needle)));
      }
      if (digits.length > 0) {
        for (const form of ['decimal-be', 'decimal-le'] as const) {
          const needle = written(p, form);
          say(form, needle.length >= MIN_DIGITS && digits.some((d: string) => d.includes(needle)));
        }
      }
    }
  }
  if (found.size === before) {
    found.add('unexplained run');
  }
  return [...found].sort();
}

/** Every string value in `x` (keys left out). */
export function stringsIn(x: unknown): readonly string[] {
  return typeof x === 'string' ? [x] : typeof x === 'object' && x !== null ? Object.values(x).flatMap((v: unknown) => [...stringsIn(v)]) : [];
}
