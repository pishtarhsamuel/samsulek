// The owner check and the pairing claim (ENGINE_DESIGN s.7, s.17 8g, s.22.2 and s.22.4 8g, s.29 item 5): the
// only maker of the CheckedUpdate brand, which OwnerUpdate and PairClaim carry (an architecture rule holds every
// other file to that), and only app/telegram-loop.ts may import it at runtime (app/owner.ts isOwnerUpdate and
// takeOwnerUpdate alone). Pure.
// - The brand holds at run time too (PHASE3_DESIGN s.23): each update and claim made here is remembered by identity, one
//   set per kind, and isOwnerUpdate and isPairClaim say whether a value is one of them. A copy or a look-alike is not.
//   An update is remembered with the owner it was checked for, and counts once: takeOwnerUpdate uses it up (C132).
// - A message counts only if it is not foreign, its chat is private, it has a sender who is not a bot, and the
//   sender's id and the chat's id both equal the paired id, compared as exact bigints; then only its text.
// - A button press counts only from a sender who is not a bot, in a known chat, the sender's id and the chat's id
//   both the paired id, with data `c:` (confirm) or `x:` (cancel) and an own nonce (isOwnId('nonce'), checked
//   here, before any constant-time compare of the nonce later).
// - Before pairing only `/pair CODE` is looked at: from a private chat, not foreign, from a person whose id is the
//   chat's; the claim holds the sender's id and the sha256 of the code in lower case (the store compares it in
//   constant time with sameHash; tries, expiry and burning are the store's).
// Everything else is dropped with a code only: no text, name or id of the update comes out.
import { createHash, timingSafeEqual } from 'node:crypto';
import { isOwnId } from '../core/ids.ts';
import type { DecodedUpdate } from './updates.ts';

declare const checked: unique symbol;

/** The brand: only this file makes a value that carries it. */
export interface CheckedUpdate {
  readonly [checked]: true;
}

/** A command or a button press from the paired owner, in the owner's private chat. */
export type OwnerUpdate = CheckedUpdate &
  (
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'tap'; readonly queryId: string; readonly choice: 'confirm' | 'cancel'; readonly nonce: string }
  );

/** `/pair CODE` from a person in their private chat, before any owner is paired. */
export type PairClaim = CheckedUpdate & { readonly kind: 'pair'; readonly fromId: bigint; readonly codeHash: Uint8Array };

export type DropReason =
  | 'refused'
  | 'foreign'
  | 'not-private'
  | 'no-sender'
  | 'bot-sender'
  | 'not-owner'
  | 'other-chat'
  | 'no-chat'
  | 'no-text'
  | 'bad-data'
  | 'not-pair';

export type OwnerCheck = { readonly ok: true; readonly update: OwnerUpdate } | { readonly ok: false; readonly reason: DropReason };
export type PairCheck = { readonly ok: true; readonly claim: PairClaim } | { readonly ok: false; readonly reason: DropReason };

/** Characters of a pairing code: 12 of RFC 4648 base32, 60 bits (at least the 40 asked for, s.17 8g). */
export const PAIR_CODE_CHARS = 12;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const PAIR_COMMAND = /^\/pair ([A-Za-z2-7]{12})$/;
const PAIR_CODE = /^[A-Za-z2-7]{12}$/;
const TAP_DATA = /^([cx]):(.*)$/s;
const HASH_BYTES = 32;
/** updates.ts's ID_BOUND, repeated: only the loop may import that file at runtime (a test holds the two equal). */
const ID_BOUND = 2n ** 42n;

/** What this file made, by identity (PHASE3_DESIGN s.23.2). */
const ownerUpdates = new WeakMap<object, bigint>();
const pairClaims = new WeakSet();

/**
 * True only for an update checkOwner made for exactly this owner and nobody took yet, by identity. Never throws and reads
 * no field; no type predicate on purpose.
 */
export function isOwnerUpdate(v: unknown, ownerId: unknown): boolean {
  const checkedFor = ownerUpdates.get(v as object); // anything but an object is not in it
  return checkedFor !== undefined && checkedFor === ownerId;
}

/** The same, true once: afterwards the update is nobody's. Another owner's id does not use it up. */
export function takeOwnerUpdate(v: unknown, ownerId: unknown): boolean {
  return isOwnerUpdate(v, ownerId) && ownerUpdates.delete(v as object);
}

/** True only for a claim pairClaimOf made, by identity. Never throws and reads no field. */
export function isPairClaim(v: unknown): boolean {
  return pairClaims.has(v as object);
}

type UpdateFields = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'tap'; readonly queryId: string; readonly choice: 'confirm' | 'cancel'; readonly nonce: string };

function ownerUpdate(owner: bigint, fields: UpdateFields): OwnerCheck {
  const update = Object.freeze(fields) as OwnerUpdate;
  ownerUpdates.set(update, owner);
  return Object.freeze({ ok: true, update });
}

const drop = <T extends OwnerCheck | PairCheck>(reason: DropReason): T => Object.freeze({ ok: false, reason }) as T;

/** The checks every message shares, before the ids: in this order, so each failing alone has its own code. */
function messageProblem(u: Extract<DecodedUpdate, { kind: 'message' }>): DropReason | null {
  if (u.foreign) {
    return 'foreign';
  }
  if (!u.privateChat) {
    return 'not-private';
  }
  if (u.from === null) {
    return 'no-sender';
  }
  return u.from.isBot ? 'bot-sender' : null;
}

function checkedOwnerId(ownerId: bigint): bigint {
  if (typeof ownerId !== 'bigint' || ownerId < 1n || ownerId >= ID_BOUND) {
    throw new TypeError('the paired id is the bigint id of a person, 1 to 2^42 - 1');
  }
  return ownerId;
}

/** The owner check (s.7): the paired owner's text or button press, else a drop with its code. */
export function checkOwner(u: DecodedUpdate, ownerId: bigint): OwnerCheck {
  const owner = checkedOwnerId(ownerId);
  if (u.kind === 'refused') {
    return drop('refused');
  }
  if (u.kind === 'message') {
    const problem = messageProblem(u);
    if (problem !== null) {
      return drop(problem);
    }
    if (u.from?.id !== owner || u.chatId !== owner) {
      return drop('not-owner');
    }
    if (u.text === null) {
      return drop('no-text');
    }
    return ownerUpdate(owner, { kind: 'text', text: u.text });
  }
  if (u.from.isBot) {
    return drop('bot-sender');
  }
  if (u.chatId === null) {
    return drop('no-chat');
  }
  if (u.from.id !== owner || u.chatId !== owner) {
    return drop('not-owner');
  }
  const tap = u.data === null ? null : TAP_DATA.exec(u.data);
  const nonce = tap?.[2];
  if (tap === null || !isOwnId('nonce', nonce)) {
    return drop('bad-data');
  }
  const choice = tap[1] === 'c' ? 'confirm' : 'cancel';
  return ownerUpdate(owner, { kind: 'tap', queryId: u.queryId, choice, nonce });
}

/** Before pairing (s.7): `/pair CODE` from a person in their private chat, as a claim; else a drop with its code. */
export function pairClaimOf(u: DecodedUpdate): PairCheck {
  if (u.kind === 'refused') {
    return drop('refused');
  }
  if (u.kind === 'callback') {
    return drop('not-pair');
  }
  const problem = messageProblem(u);
  if (problem !== null) {
    return drop(problem);
  }
  if (u.from?.id !== u.chatId) {
    return drop('other-chat');
  }
  if (u.text === null) {
    return drop('no-text');
  }
  const code = PAIR_COMMAND.exec(u.text)?.[1];
  if (code === undefined) {
    return drop('not-pair');
  }
  const claim = Object.freeze({ kind: 'pair', fromId: u.chatId, codeHash: pairCodeHash(code) }) as PairClaim;
  pairClaims.add(claim);
  return Object.freeze({ ok: true, claim });
}

/** A pairing code from 8 random bytes: their top 60 bits, 5 at a time, as RFC 4648 base32 in lower case. */
export function pairCodeFrom(random: Uint8Array): string {
  if (!(random instanceof Uint8Array) || random.length !== 8) {
    throw new TypeError('a pairing code is made from 8 random bytes');
  }
  let bits = 0n;
  for (const b of random) {
    bits = (bits << 8n) | BigInt(b);
  }
  let code = '';
  for (let i = 0; i < PAIR_CODE_CHARS; i += 1) {
    code += BASE32[Number((bits >> BigInt(59 - 5 * i)) & 31n)];
  }
  return code;
}

/** The sha256 of a pairing code in lower case (32 bytes); a TypeError, never repeating it, for anything else. */
export function pairCodeHash(code: string): Uint8Array {
  if (typeof code !== 'string' || !PAIR_CODE.test(code)) {
    throw new TypeError(`a pairing code is ${PAIR_CODE_CHARS} characters of a-z and 2-7`);
  }
  return new Uint8Array(createHash('sha256').update(code.toLowerCase()).digest());
}

/** Two 32-byte hashes compared in constant time; any other length is never equal. */
export function sameHash(a: Uint8Array, b: Uint8Array): boolean {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) {
    throw new TypeError('hashes are bytes');
  }
  return a.length === HASH_BYTES && b.length === HASH_BYTES && timingSafeEqual(a, b);
}
