// Step 8b, part 2 (docs/ENGINE_DESIGN.md s.2 and s.6; s.10 row 8b): the decision log. One JSON line per
// decision, after the database commit, into data/logs/decisions-YYYY-MM-DD.jsonl by the line's UTC day:
// numbers and codes only, never another person's address (D13), never a secret; a line that breaks a rule
// becomes a stub; the day stops at 32 MiB; files older than 14 days are deleted, nothing else is. write()
// never throws. Written before src/ops/decision-log.ts. Every address and id below is fake.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { base58Of, hexOf } from '../../../src/core/encode.ts';
import { idFromBytes } from '../../../src/core/rng.ts';
import { BIP39_ENGLISH } from '../../../src/core/bip39-english.ts';
import * as logFile from '../../../src/ops/decision-log.ts';
import { DECISION_KINDS, LOG_RULES, createDecisionLog, nodeLogFs, type DecisionInput, type LogFs } from '../../../src/ops/decision-log.ts';
import { removeDir, tempDir } from '../storage/helpers.ts';

const DAY_MS = 86_400_000;
const D0 = Date.UTC(2026, 10, 30, 12, 0, 0); // 2026-11-30 12:00 UTC
const MINT = base58Of(new Uint8Array(32).fill(7));
const POOL = base58Of(new Uint8Array(32).fill(9));
const OWN_ORDER = `or_${'f'.repeat(32)}`; // no 0 in it: address-like to the scan, but the bot's own id shape
const OWN_INTENT = `en_${'a'.repeat(40)}`;
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const base58 = (n: number): string => Array.from({ length: n }, (_v, i) => B58[(i * 7 + 3) % 58]).join('');

const line = (o: Partial<DecisionInput> = {}): DecisionInput => ({
  at: D0,
  kind: 'order',
  mode: 'paper',
  ref: { orderId: OWN_ORDER, positionId: 'ps_0123456789abcdef0123456789abcdef', intentId: OWN_INTENT },
  codes: ['order:submitted'],
  nums: { inAmount: 50_000_000n, attempts: 3, closeAfter: false },
  mint: MINT,
  pool: POOL,
  strategy: 'crowdflow',
  ...o,
});

function withDir(fn: (dir: string) => void): void {
  const dir = tempDir('fomo-log-');
  try {
    fn(path.join(dir, 'logs'));
  } finally {
    removeDir(dir);
  }
}

const fileOf = (dir: string, at: number): string => path.join(dir, `decisions-${new Date(at).toISOString().slice(0, 10)}.jsonl`);
const linesOf = (file: string): Record<string, unknown>[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const POSIX = process.platform !== 'win32';

describe('the decision log: its file and its limits', () => {
  it('exports the log, its rules, its kinds and the node file system, and nothing else', () => {
    assert.deepEqual(Object.keys(logFile).sort(), ['DECISION_KINDS', 'LOG_RULES', 'createDecisionLog', 'futureDayFiles', 'nodeLogFs']);
    assert.deepEqual({ ...LOG_RULES }, { lineMaxBytes: 4_096, fileMaxBytes: 33_554_432, keepDays: 14, maxCodes: 16, maxNums: 32 });
    assert.ok(Object.isFrozen(LOG_RULES) && Object.isFrozen(DECISION_KINDS));
    assert.deepEqual([...DECISION_KINDS], ['intent', 'decision', 'order', 'attempt', 'fill', 'settle', 'refusal', 'flag', 'reconcile', 'boot', 'owner', 'telegram', 'health', 'feed']);
  });

  it('writes one line per decision into the file of its UTC day: keys sorted, bigints as digits, ASCII, LF; seq rises by one', () => {
    withDir((dir) => {
      const log = createDecisionLog({ dir });
      assert.equal(log.write(line()), 'ok');
      assert.equal(log.write({ at: D0, kind: 'attempt', mode: 'paper', ref: {}, codes: [], nums: {} }), 'ok');
      log.close();
      const file = fileOf(dir, D0);
      assert.equal(path.basename(file), 'decisions-2026-11-30.jsonl');
      const text = readFileSync(file, 'utf8');
      assert.ok(text.endsWith('\n') && !text.includes('\r') && /^[\x20-\x7e\n]*$/.test(text));
      const [first, second] = text.split('\n');
      assert.equal(
        first,
        `{"at":${D0},"codes":["order:submitted"],"kind":"order","mint":"${MINT}","mode":"paper","nums":{"attempts":3,"closeAfter":false,"inAmount":50000000},"pool":"${POOL}","ref":{"intentId":"${OWN_INTENT}","orderId":"${OWN_ORDER}","positionId":"ps_0123456789abcdef0123456789abcdef"},"seq":1,"strategy":"crowdflow","v":1}`,
      );
      assert.equal(second, `{"at":${D0},"codes":[],"kind":"attempt","mode":"paper","nums":{},"ref":{},"seq":2,"v":1}`);
    });
  });

  it('makes the folder 0700 and the file 0600 (POSIX), and appends to a day file that is there', () => {
    withDir((dir) => {
      if (POSIX) {
        // a folder and a day file already there with wider modes are narrowed
        mkdirSync(dir, { recursive: true, mode: 0o755 });
        writeFileSync(fileOf(dir, D0), '', { mode: 0o644 });
        chmodSync(dir, 0o755);
        chmodSync(fileOf(dir, D0), 0o644);
      }
      const a = createDecisionLog({ dir });
      assert.equal(a.write(line()), 'ok');
      a.close();
      if (POSIX) {
        assert.equal(statSync(dir).mode & 0o777, 0o700);
        assert.equal(statSync(fileOf(dir, D0)).mode & 0o777, 0o600);
      }
      const b = createDecisionLog({ dir }); // a restart: seq starts again, the file grows
      assert.equal(b.write(line()), 'ok');
      b.close();
      assert.deepEqual(linesOf(fileOf(dir, D0)).map((l) => l['seq']), [1, 1]);
    });
  });

  it('the file name is ASCII with no character Windows refuses, joined to the folder by node:path', () => {
    withDir((dir) => {
      const log = createDecisionLog({ dir });
      log.write(line({ at: Date.UTC(2027, 0, 2, 23, 59, 59, 999) }));
      log.close();
      const names = readdirSync(dir);
      assert.deepEqual(names, ['decisions-2027-01-02.jsonl']);
      assert.ok(!/[:<>"|?*\\/\x00-\x1f]/.test(names[0] ?? ':'));
    });
  });

  it('the bounds keep every valid line under 4,096 bytes: the cap is a backstop', () => {
    withDir((dir) => {
      const log = createDecisionLog({ dir });
      const longest = line({
        at: 7_258_118_400_000 - 1,
        kind: 'reconcile',
        ref: { intentId: `ex_${'0'.repeat(40)}`, orderId: `or_${'0'.repeat(32)}`, positionId: `ps_${'0'.repeat(32)}` },
        codes: Array.from({ length: 16 }, (_v, i) => `${'c'.repeat(15)}:${'d'.repeat(15)}:${'e'.repeat(15)}:${'f'.repeat(15)}${i.toString(16)}`),
        nums: Object.fromEntries(Array.from({ length: 32 }, (_v, i) => [`n${'x'.repeat(14)}0${'x'.repeat(14)}${String(i).padStart(2, '0')}`, -((1n << 64n) - 1n)])),
      });
      assert.equal(log.write(longest), 'ok');
      log.close();
      const text = readFileSync(fileOf(dir, longest.at), 'utf8');
      assert.ok(text.length < LOG_RULES.lineMaxBytes, `${text.length} bytes`);
    });
  });

  it('a line of exactly the cap with its LF is written; one byte over becomes a line-too-long stub (a tighter cap, as tests may set)', () => {
    withDir((dir) => {
      const probe = createDecisionLog({ dir: path.join(dir, 'probe') });
      probe.write(line());
      probe.close();
      const bytes = readFileSync(fileOf(path.join(dir, 'probe'), D0)).length;
      const atCap = createDecisionLog({ dir, tighter: { lineMaxBytes: bytes } });
      assert.equal(atCap.write(line()), 'ok');
      atCap.close();
      const over = createDecisionLog({ dir, tighter: { lineMaxBytes: bytes - 1 } });
      assert.equal(over.write(line()), 'stub');
      over.close();
      const [, stub] = linesOf(fileOf(dir, D0));
      assert.deepEqual(stub, { at: D0, codes: ['line-too-long'], kind: 'order', mode: 'paper', nums: {}, ref: line().ref, seq: 1, v: 1 });
      // a looser value never loosens the rules: refused when the log is made (a wiring bug, found at the start)
      for (const tighter of [{ lineMaxBytes: 4_097 }, { fileMaxBytes: LOG_RULES.fileMaxBytes + 1 }, { lineMaxBytes: 0 }, { lineMaxBytes: 1.5 }, { fileMaxBytes: Number.NaN }]) {
        assert.throws(() => createDecisionLog({ dir, tighter }), TypeError, JSON.stringify(tighter));
      }
    });
  });
});

describe('the decision log: what a line may hold (D13, the secret filter)', () => {
  const stubbed: readonly (readonly [string, Partial<DecisionInput>])[] = [
    ['a float', { nums: { price: 1.5 } }],
    ['NaN', { nums: { price: Number.NaN } }],
    ['Infinity', { nums: { price: Number.POSITIVE_INFINITY } }],
    ['an unsafe integer', { nums: { big: 2 ** 53 } }],
    ['a bigint over 2^64 - 1', { nums: { big: 1n << 64n } }],
    ['a bigint under -(2^64 - 1)', { nums: { big: -(1n << 64n) } }],
    ['a string value', { nums: { note: 'text' as unknown as number } }],
    ['33 numbers', { nums: Object.fromEntries(Array.from({ length: 33 }, (_v, i) => [`n${i}`, i])) }],
    ['a number key with a capital first', { nums: { Price: 1 } }],
    ['a number key of 33 characters', { nums: { [`a${'b'.repeat(32)}`]: 1 } }],
    ['a number key that looks like an address', { nums: { [`a${base58(31)}`]: 1 } }],
    ['17 codes', { codes: Array.from({ length: 17 }, (_v, i) => `c${i}`) }],
    ['a code with a capital', { codes: ['Order:submitted'] }],
    ['a code with a space (message text)', { codes: ['the order failed'] }],
    ['a code of 65 characters', { codes: [`${'c'.repeat(20)}:${'d'.repeat(20)}:${'e'.repeat(23)}`] }],
    ['an empty code', { codes: [''] }],
    ['a code that looks like an address', { codes: [`creator:${base58(32).toLowerCase().replace(/[0l]/g, 'a')}`] }],
    ['a code holding a credential word', { codes: ['api-key:abc'] }],
    ['a code holding a URL', { codes: ['https://x'] }],
    ['a seed phrase as codes', { codes: [BIP39_ENGLISH.slice(0, 12).join(':')] }],
    // a paper seed or a confirmation nonce never reaches a line (review AH, security F3): whole, or inside a code
    ['a paper seed as a code', { codes: [`sd_${'0123456789abcdef'.repeat(2)}`] }],
    ['a confirmation nonce as a code', { codes: [`cf_${'fedcba9876543210'.repeat(2)}`] }],
    ['a paper seed inside a code', { codes: [`seed:sd_${'a'.repeat(32)}:x`] }],
    ['a nonce at the end of a code', { codes: [`tap:cf_${'0'.repeat(32)}`] }],
    // and the body itself, bare or under another prefix, in a code or a number key (the re-check, security N2)
    ['a bare seed body as a code', { codes: ['0123456789abcdef'.repeat(2)] }],
    ['a re-prefixed seed body', { codes: [`sd-${'0123456789abcdef'.repeat(2)}`] }],
    ['a nonce body after a colon', { codes: [`cf:${'f'.repeat(32)}`] }],
    ['a body in a number key', { nums: { [`a${'bcdef0123456789a'.repeat(2)}`.slice(0, 32)]: 1 } }],
    ['a mint that is not an address', { mint: `${MINT}x` }],
    ['a pool of 31 bytes', { pool: base58Of(new Uint8Array(31).fill(9)) }],
    ['an unknown strategy', { strategy: 'copy' as 'crowdflow' }],
    ['a mode other than paper', { mode: 'live' as 'paper' }],
    ['an unknown top-level key', { creator: base58(44) } as unknown as Partial<DecisionInput>],
    ['codes that are not an array', { codes: 'order' as unknown as string[] }],
    ['nums that are not a plain object', { nums: new Map() as unknown as DecisionInput['nums'] }],
  ];
  for (const [name, o] of stubbed) {
    it(`a line with ${name} becomes a line-refused stub: its kind and refs, no codes or numbers of its own`, () => {
      withDir((dir) => {
        const log = createDecisionLog({ dir });
        assert.equal(log.write(line(o)), 'stub');
        log.close();
        const [stub] = linesOf(fileOf(dir, D0));
        assert.deepEqual(stub, { at: D0, codes: ['line-refused'], kind: 'order', mode: 'paper', nums: {}, ref: line().ref, seq: 1, v: 1 });
      });
    });
  }

  it('a ref has exactly its field\'s own-id grammar; anything else leaves a stub with the refs that passed (review AG, security 4)', () => {
    withDir((dir) => {
      const log = createDecisionLog({ dir });
      const pos = `ps_${'1'.repeat(32)}`;
      const refused: readonly DecisionInput['ref'][] = [
        { orderId: base58(44), positionId: pos },
        { orderId: `or${'f'.repeat(32)}`, positionId: pos }, // no underscore: not the shape core/rng.ts makes
        { orderId: `or_${'f'.repeat(33)}`, positionId: pos }, // one hex too many
        { orderId: `or_${'g'.repeat(32)}`, positionId: pos }, // not hex
        { orderId: `zz_${'f'.repeat(32)}`, positionId: pos }, // another prefix
        { orderId: `ps_${'f'.repeat(32)}`, positionId: pos }, // a position id as an order id
        { orderId: 'o1', positionId: pos },
        { orderId: `x_${base58(28)}_${base58(16)}`, positionId: pos }, // a split address
        { intentId: `en_${'a'.repeat(39)}`, positionId: pos },
        { intentId: `ex-${'a'.repeat(40)}`, positionId: pos },
        { walletId: 'x', positionId: pos } as unknown as DecisionInput['ref'],
      ];
      for (const ref of refused) {
        assert.equal(log.write(line({ ref })), 'stub', JSON.stringify(ref));
      }
      assert.equal(log.write(line({ ref: { orderId: OWN_ORDER, positionId: pos, intentId: `ex_${'b'.repeat(40)}` } })), 'ok');
      log.close();
      const lines = linesOf(fileOf(dir, D0));
      for (const l of lines.slice(0, refused.length)) {
        assert.deepEqual(l['ref'], { positionId: pos });
        assert.deepEqual(l['codes'], ['line-refused']);
      }
      assert.deepEqual(lines.at(-1)?.['codes'], ['order:submitted']);
    });
  });

  it('every order and position id core/rng.ts makes is a ref the log keeps (the grammar is shared, never copied)', () => {
    withDir((dir) => {
      const log = createDecisionLog({ dir });
      const refs: DecisionInput['ref'][] = [];
      for (let i = 0; i < 64; i += 1) {
        const bytes = (seed: number): Uint8Array => Uint8Array.from({ length: 16 }, (_v, j) => (seed * 31 + j * 17 + i * 7) % 256);
        const orderId = idFromBytes('order', bytes(1));
        const positionId = idFromBytes('position', bytes(2));
        assert.ok(orderId !== null && positionId !== null);
        refs.push({ orderId, positionId, intentId: `en_${hexOf(bytes(3))}${hexOf(bytes(4)).slice(0, 8)}` });
      }
      for (const ref of refs) {
        assert.equal(log.write(line({ ref })), 'ok', JSON.stringify(ref));
      }
      log.close();
      assert.deepEqual(linesOf(fileOf(dir, D0)).map((l) => l['ref']), refs);
    });
  });

  it('every seed and nonce core/rng.ts makes is refused as a code, whole or inside one; near-misses and the outcome codes pass (review AH, security F3)', () => {
    withDir((dir) => {
      const log = createDecisionLog({ dir });
      for (let i = 0; i < 32; i += 1) {
        const bytes = Uint8Array.from({ length: 16 }, (_v, j) => (i * 13 + j * 29) % 256);
        for (const kind of ['seed', 'nonce'] as const) {
          const id = idFromBytes(kind, bytes);
          assert.ok(id !== null);
          assert.equal(log.write(line({ codes: [id] })), 'stub', id);
          assert.equal(log.write(line({ codes: ['ok', `a:${id}:b`] })), 'stub', id);
        }
      }
      // one hex short, or a run broken by a separator: none is a seed or a nonce
      const fine = ['gate-closed', 'seed:missing', `sd_${'a'.repeat(31)}`, `cf-${'0'.repeat(16)}-${'0'.repeat(16)}`, `x:${'f'.repeat(31)}:y`];
      assert.equal(log.write(line({ codes: fine })), 'ok');
      log.close();
    });
  });

  it('a line with no valid time or kind is not written: failed', () => {
    withDir((dir) => {
      mkdirSync(dir, { recursive: true });
      const log = createDecisionLog({ dir });
      assert.equal(log.write(line({ at: 1.5 })), 'failed');
      assert.equal(log.write(line({ at: -1 })), 'failed');
      assert.equal(log.write(line({ kind: 'note' as 'order' })), 'failed');
      assert.equal(log.write(null as unknown as DecisionInput), 'failed');
      const hostile = new Proxy(line(), {
        get: () => {
          throw new Error('trap');
        },
      });
      assert.equal(log.write(hostile), 'failed');
      log.close();
      assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('decisions-')), []);
    });
  });
});

describe('the decision log: days, rotation, the daily cap, fsync and failures', () => {
  it('a new UTC day opens a new file; a line stamped before the open day (a clock step back, of any size) goes into the open file', () => {
    withDir((dir) => {
      const log = createDecisionLog({ dir });
      assert.equal(log.write(line({ at: D0 })), 'ok');
      assert.equal(log.write(line({ at: D0 + DAY_MS })), 'ok');
      assert.equal(log.write(line({ at: D0 - 5_000 })), 'ok');
      assert.equal(log.write(line({ at: D0 - 3 * DAY_MS })), 'ok'); // three days back: still the open file
      assert.equal(log.write(line({ at: D0 + DAY_MS })), 'ok'); // and the log goes on (review AG re-check, security N2)
      log.close();
      assert.equal(linesOf(fileOf(dir, D0)).length, 1);
      assert.deepEqual(linesOf(fileOf(dir, D0 + DAY_MS)).map((l) => l['seq']), [2, 3, 4, 5]);
      assert.ok(!readdirSync(dir).includes(path.basename(fileOf(dir, D0 - 3 * DAY_MS))));
    });
  });

  it('on the first line of a day it deletes the oldest regular file of the exact name 14 or more days older, one at most', () => {
    withDir((dir) => {
      mkdirSync(dir, { recursive: true });
      const name = (daysBack: number): string => path.basename(fileOf(dir, D0 - daysBack * DAY_MS));
      for (const back of [1, 13, 14, 30]) {
        writeFileSync(path.join(dir, name(back)), '{}\n');
      }
      writeFileSync(path.join(dir, `${name(40)}.bak`), 'x');
      writeFileSync(path.join(dir, 'notes.txt'), 'x');
      writeFileSync(path.join(dir, 'decisions-2025-13-01.jsonl'), 'x'); // not a day, and long ago
      writeFileSync(path.join(dir, 'decisions-2025-02-30.jsonl'), 'x');
      writeFileSync(path.join(dir, 'Decisions-2026-01-01.jsonl'), 'x');
      mkdirSync(path.join(dir, name(20)));
      const outside = path.join(dir, '..', 'outside.jsonl');
      writeFileSync(outside, 'keep');
      if (POSIX) {
        symlinkSync(outside, path.join(dir, name(21)));
      }
      const log = createDecisionLog({ dir });
      assert.equal(log.write(line()), 'ok');
      log.close();
      const left = readdirSync(dir).sort();
      const want = [name(0), name(1), name(13), name(14), `${name(40)}.bak`, 'notes.txt', 'decisions-2025-13-01.jsonl', 'decisions-2025-02-30.jsonl', 'Decisions-2026-01-01.jsonl', name(20), ...(POSIX ? [name(21)] : [])].sort();
      assert.deepEqual(left, want);
      assert.equal(readFileSync(outside, 'utf8'), 'keep');
      // at most one file a new day file (the oldest, 30 days back, went first); a new process on the same day, its
      // file there, deletes nothing (review AG, security N3); the next day's new file deletes the next oldest
      const same = createDecisionLog({ dir });
      assert.equal(same.write(line()), 'ok');
      same.close();
      assert.deepEqual(readdirSync(dir).sort(), want);
      const again = createDecisionLog({ dir });
      assert.equal(again.write(line({ at: D0 + DAY_MS })), 'ok');
      again.close();
      assert.ok(!readdirSync(dir).includes(name(14)));
      assert.ok(readdirSync(dir).includes(name(13)));
    });
  });

  it('a line more than a day ahead of the open file is refused and deletes nothing; a far-future first line deletes nothing it should not (review AG)', () => {
    withDir((dir) => {
      mkdirSync(dir, { recursive: true });
      for (let back = 1; back <= 5; back += 1) {
        writeFileSync(fileOf(dir, D0 - back * DAY_MS), '{}\n');
      }
      const all = (): string[] => readdirSync(dir).sort();
      const FAR = Date.UTC(2199, 0, 1);
      const log = createDecisionLog({ dir });
      assert.equal(log.write(line()), 'ok');
      const six = all();
      assert.equal(log.write(line({ at: FAR })), 'failed');
      assert.equal(log.write(line({ at: D0 + 2 * DAY_MS })), 'failed'); // two days ahead: refused as well
      assert.equal(log.write(line()), 'ok'); // the log goes on
      assert.equal(log.write(line({ at: D0 + DAY_MS })), 'ok'); // the next day is fine
      log.close();
      assert.deepEqual(all(), [...six, path.basename(fileOf(dir, D0 + DAY_MS))].sort());
      // a new process whose very first line is far in the future: its file is made, nothing old is deleted, and
      // a correct line after it goes into the open (far-future) file: a running log never reopens an older day
      const later = createDecisionLog({ dir });
      assert.equal(later.write(line({ at: FAR })), 'ok');
      assert.equal(later.write(line()), 'ok');
      later.close();
      assert.deepEqual(all(), [...six, path.basename(fileOf(dir, D0 + DAY_MS)), path.basename(fileOf(dir, FAR))].sort());
      assert.equal(linesOf(fileOf(dir, FAR)).length, 2);
      // while that far-future file is there, nothing is deleted at all: not by restarts whose first line is far
      // ahead (each a different year), nor by a correct restart, even of a file long past keeping (review AG re-check)
      for (let back = 6; back <= 40; back += 1) {
        writeFileSync(fileOf(dir, D0 - back * DAY_MS), '{}\n');
      }
      const kept = all();
      for (const at of [Date.UTC(2150, 0, 1), Date.UTC(2160, 0, 1), Date.UTC(2170, 0, 1), D0 + DAY_MS]) {
        const r = createDecisionLog({ dir });
        assert.equal(r.write(line({ at })), 'ok');
        r.close();
      }
      for (const name of kept) {
        assert.ok(all().includes(name), name);
      }
    });
  });

  it('a start on a day whose file is there deletes nothing: a clock stuck on a wrong day cannot delete a file a start (review AG, security N3)', () => {
    withDir((dir) => {
      mkdirSync(dir, { recursive: true });
      for (let back = 0; back <= 13; back += 1) {
        writeFileSync(fileOf(dir, D0 - back * DAY_MS), '{}\n'); // 14 files, D0 - 13 to D0, all kept
      }
      const FAR = Date.UTC(2199, 0, 1);
      const start = (at: number): void => {
        const l = createDecisionLog({ dir });
        assert.equal(l.write(line({ at })), 'ok');
        l.close();
      };
      start(FAR); // a new file: deletes D0 - 13, as a real next day would
      const after = readdirSync(dir).sort();
      assert.ok(!after.includes(path.basename(fileOf(dir, D0 - 13 * DAY_MS))));
      for (let i = 0; i < 3; i += 1) {
        start(FAR); // the same wrong day again and again (a crash loop on a stuck clock): nothing more
      }
      start(D0); // the real day, its file there: nothing
      assert.deepEqual(readdirSync(dir).sort(), after);
    });
  });

  it('at 32 MiB a day the log stops for that day (failed, nothing more written), and the next day writes again', () => {
    withDir((dir) => {
      let size = LOG_RULES.fileMaxBytes - 1_000;
      const fs: LogFs = {
        ...nodeLogFs,
        fstat: (fd) => ({ ...nodeLogFs.fstat(fd), size }),
        write: (fd, bytes) => {
          size += bytes.length;
          return nodeLogFs.write(fd, bytes);
        },
      };
      const log = createDecisionLog({ dir, fs });
      assert.equal(log.write(line()), 'ok'); // about 400 bytes: fits
      assert.equal(log.write(line({ codes: Array.from({ length: 16 }, () => `${'x'.repeat(30)}:${'y'.repeat(29)}`) })), 'failed'); // would pass the cap
      assert.equal(log.write(line({ codes: [], nums: {} })), 'failed'); // the day is stopped, even for a small line
      size = 0;
      assert.equal(log.write(line({ at: D0 + DAY_MS })), 'ok');
      log.close();
      assert.equal(linesOf(fileOf(dir, D0)).length, 1);
      assert.equal(linesOf(fileOf(dir, D0 + DAY_MS)).length, 1);
    });
  });

  it('fsyncs after fill, settle, flag and owner lines only', () => {
    withDir((dir) => {
      let syncs = 0;
      const fs: LogFs = { ...nodeLogFs, fsync: (fd) => ((syncs += 1), nodeLogFs.fsync(fd)) };
      const log = createDecisionLog({ dir, fs });
      const synced: string[] = [];
      for (const kind of DECISION_KINDS) {
        const before = syncs;
        assert.equal(log.write(line({ kind })), 'ok');
        if (syncs > before) {
          synced.push(kind);
        }
      }
      log.close();
      assert.deepEqual(synced, ['fill', 'settle', 'flag', 'owner']);
    });
  });

  it('never throws: a write, fsync, open or folder that fails gives failed, and the log stays stopped', () => {
    const failing: readonly (readonly [string, Partial<LogFs>])[] = [
      ['write', { write: () => { throw new Error('EIO'); } }],
      ['a short write', { write: () => 1 }],
      ['fsync', { fsync: () => { throw new Error('EIO'); } }],
      ['open', { openAppend: () => { throw new Error('EACCES'); } }],
      ['the folder', { mkdirOwner: () => { throw new Error('EROFS'); } }],
      ['fstat', { fstat: () => { throw new Error('EIO'); } }],
    ];
    for (const [name, o] of failing) {
      withDir((dir) => {
        const log = createDecisionLog({ dir, fs: { ...nodeLogFs, ...o } });
        assert.equal(log.write(line({ kind: 'fill' })), 'failed', name);
        assert.equal(log.write(line({ kind: 'intent', at: D0 + DAY_MS })), 'failed', `${name}: stays stopped`);
        log.close();
      });
    }
  });

  it('refuses a day file that is a link or has a second name, and a folder that is a link: failed, the target untouched', { skip: !POSIX }, () => {
    withDir((dir) => {
      mkdirSync(dir, { recursive: true });
      const target = path.join(dir, '..', 'target.jsonl');
      writeFileSync(target, 'keep\n');
      symlinkSync(target, fileOf(dir, D0));
      const a = createDecisionLog({ dir });
      assert.equal(a.write(line()), 'failed');
      a.close();
      assert.equal(readFileSync(target, 'utf8'), 'keep\n');
      // a hard link: one file, two names
      const other = path.join(dir, 'other');
      mkdirSync(other);
      const hard = fileOf(other, D0);
      writeFileSync(path.join(other, 'x'), 'keep\n');
      chmodSync(path.join(other, 'x'), 0o644);
      linkSync(path.join(other, 'x'), hard);
      const b = createDecisionLog({ dir: other });
      assert.equal(b.write(line()), 'failed');
      b.close();
      assert.equal(readFileSync(path.join(other, 'x'), 'utf8'), 'keep\n');
      assert.equal(statSync(path.join(other, 'x')).mode & 0o777, 0o644, 'its mode untouched: narrowed only after the check');
      // the file opened is not the one the lstat saw (a swap between the two): refused
      const third = path.join(dir, 'third');
      const swapped: LogFs = { ...nodeLogFs, lstat: (p) => { const s = nodeLogFs.lstat(p); return s === null ? null : { ...s, ino: s.ino + 1 }; } };
      const c0 = createDecisionLog({ dir: third, fs: swapped });
      assert.equal(c0.write(line()), 'failed');
      c0.close();
      // a FIFO swapped in after the lstat: the non-blocking open fails at once instead of hanging the bot
      const fifoDir = path.join(dir, 'fifo');
      mkdirSync(fifoDir);
      execFileSync('mkfifo', [fileOf(fifoDir, D0)]);
      const blind: LogFs = { ...nodeLogFs, lstat: (p) => (p === fileOf(fifoDir, D0) ? null : nodeLogFs.lstat(p)) };
      const f0 = createDecisionLog({ dir: fifoDir, fs: blind });
      assert.equal(f0.write(line()), 'failed');
      f0.close();
      // where the open would follow a link (Windows has no O_NOFOLLOW), the lstat before it refuses one
      const follows: LogFs = { ...nodeLogFs, openAppend: (p) => openSync(p, 'a', 0o600) };
      const w = createDecisionLog({ dir, fs: follows });
      assert.equal(w.write(line()), 'failed');
      w.close();
      assert.equal(readFileSync(target, 'utf8'), 'keep\n');
      // the folder itself a link
      const real = path.join(dir, '..', 'real');
      mkdirSync(real);
      const linked = path.join(dir, '..', 'linked');
      symlinkSync(real, linked);
      const c = createDecisionLog({ dir: linked });
      assert.equal(c.write(line()), 'failed');
      c.close();
      assert.deepEqual(readdirSync(real), []);
      assert.ok(lstatSync(linked).isSymbolicLink());
    });
  });
});
