// Synthetic transactions and block notes in the shape recorded on 2027-01-01 (VERIFIED_FACTS s.2, "PublicNode's message
// shapes"; the version 1 layout: s.11, U18). Every key and signature is made up here: no third-party address (D13).
import { base58Of, base64Of } from '../../../src/core/encode.ts';

/** A made-up key; its first byte keeps it apart from the signatures' bytes. */
export const keyBytes = (n: number): Uint8Array => Uint8Array.from({ length: 32 }, (_v, i) => (i === 0 ? 9 : i === 30 ? n >> 8 : i === 31 ? n & 255 : 5));
export const keyText = (n: number): string => base58Of(keyBytes(n));
/** A made-up signature: all its bytes tell which one it is. */
export const sigBytes = (n: number): Uint8Array => Uint8Array.from({ length: 64 }, (_v, i) => (i * 3 + n * 17 + 1) & 255);
export const sigText = (n: number): string => base58Of(sigBytes(n));

export interface TxParts {
  /** The signatures, by number; the first is the transaction's id. */
  readonly sigs?: readonly number[];
  readonly keys?: readonly Uint8Array[];
  /** Version 1: the config mask. */
  readonly mask?: number;
  /** Version 1: each instruction's count of accounts and of data bytes. */
  readonly ix?: readonly (readonly [accounts: number, data: number])[];
}

const u16 = (n: number): number[] => [n & 255, n >> 8];
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const bitsOf = (mask: number): number => mask.toString(2).replaceAll('0', '').length * Number(mask !== 0);
const repeat = (n: number, v: number): number[] => new Array<number>(n).fill(v);

/** Version 1: the message first, the signatures at the end. */
export function txV1({ sigs = [1, 2], keys = [keyBytes(1), keyBytes(2), keyBytes(3)], mask = 15, ix = [[2, 5], [0, 0], [1, 300]] }: TxParts = {}): Uint8Array {
  return Uint8Array.from([
    0x81, sigs.length, 0, 1, ...u32(mask), ...repeat(32, 7), ix.length, keys.length,
    ...keys.flatMap((k) => [...k]),
    ...repeat(4 * bitsOf(mask), 1),
    ...ix.flatMap(([accounts, data]) => [2, accounts, ...u16(data)]),
    ...ix.flatMap(([accounts, data]) => [...repeat(accounts, 1), ...repeat(data, 0xee)]),
    ...sigs.flatMap((n) => [...sigBytes(n)]),
  ]);
}

/** Legacy and version 0: the signatures first. */
export function txOld(version: 'legacy' | 0, { sigs = [1, 2], keys = [keyBytes(1), keyBytes(2), keyBytes(3)] }: TxParts = {}): Uint8Array {
  return Uint8Array.from([sigs.length, ...sigs.flatMap((n) => [...sigBytes(n)]), ...(version === 0 ? [0x80] : []), sigs.length, 0, 1, keys.length, ...keys.flatMap((k) => [...k]), ...repeat(32, 7), 1, 2, 1, 0, 2, 0xee, 0xee]);
}

export interface ItemParts {
  readonly bytes?: Uint8Array;
  /** JSON text, each: the whole `transaction`, `version`, and the three fields of `meta` that are read. */
  readonly transaction?: string;
  readonly version?: string;
  readonly err?: string;
  readonly logs?: string;
  readonly loaded?: string;
  /** JSON text in place of the whole meta. */
  readonly meta?: string;
}

const LINES = ['Program log: one', 'Program log: two'];

/** One trade of a block note, as text. */
export function itemText(o: ItemParts = {}): string {
  const bytes = o.bytes ?? txV1();
  const meta =
    o.meta ??
    `{"err":${o.err ?? 'null'},"status":{"Ok":null},"fee":10000,"preBalances":[1],"postBalances":[1],"innerInstructions":[],"logMessages":${o.logs ?? JSON.stringify(LINES)},"preTokenBalances":[],"postTokenBalances":[],"rewards":null,"loadedAddresses":${o.loaded ?? '{"readonly":[],"writable":[]}'},"computeUnitsConsumed":1,"costUnits":1}`;
  return `{"transaction":${o.transaction ?? `["${base64Of(bytes)}","base64"]`},"meta":${meta},"version":${o.version ?? '1'}}`;
}

export interface BlockParts {
  readonly context?: string;
  readonly valueSlot?: string;
  readonly err?: string;
  readonly block?: string;
}

/** The `result` of a blockNotification, as text. */
export function blockText(slot: bigint, items: readonly string[], o: BlockParts = {}): string {
  const block = o.block ?? `{"previousBlockhash":"${keyText(50)}","blockhash":"${keyText(51)}","parentSlot":${slot - 1n},"transactions":[${items.join(',')}],"blockTime":1767300000,"blockHeight":${slot - 20_000_000n}}`;
  return `{"context":${o.context ?? `{"slot":${slot}}`},"value":{"slot":${o.valueSlot ?? slot},"block":${block},"err":${o.err ?? 'null'}}}`;
}
