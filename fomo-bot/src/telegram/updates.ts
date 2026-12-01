// The update decoder (ENGINE_DESIGN s.7, s.29 items 1 to 3 and 5; VERIFIED_FACTS s.12, Bot API 10.5): a
// getUpdates answer's text in, a frozen batch out. Pure; only app/telegram-loop.ts may import it at runtime.
// - Strict types and presence on every field the bot reads; unknown keys ignored, because Telegram adds fields
//   in nearly every release and has no version parameter (refusing them would drop the owner's commands after
//   a release); an update of any kind but message and callback_query refused as 'unknown-kind'.
// - Ids are read losslessly (core/json.ts: plain digits become bigints): a chat id within +-(2^42 - 1) and not
//   0, a sender id from 1 to 2^42 - 1, an update id from 0 to 1,999,999,999. A float (1.0, 1e3), a string or an
//   id out of range refuses the update; the update id alone decides whether the batch can be read at all.
// - A message carrying sender_chat, via_bot, forward_origin, is_automatic_forward, business_connection_id or
//   guest_query_id belongs elsewhere: it is marked foreign (any value, null included) for the owner check.
// - The next offset is the highest update id + 1, even when lower than the stored one (after a quiet week the
//   ids restart at random): never a replay. Refused updates count for it (they are dropped, not retried).
// - A batch that cannot be read as a whole (not JSON, not `{"ok": true, "result": [...]}`, more than 100
//   updates, an item that is not an update with a readable id, or one id twice) is 'malformed', with the next
//   offset past the highest id that could still be read, or none.
// Nothing refused or malformed carries any text of the answer: a stranger's words, name or ids stay inside it.
import { parseLossless, type Json } from '../core/json.ts';

/** The largest update id Telegram's queue hands out (VERIFIED_FACTS s.12, TQueue MAX_ID - 1). */
export const MAX_UPDATE_ID = 1_999_999_999;
/** Every Telegram user and chat id is smaller than this in size (VERIFIED_FACTS s.12: below 2^42). */
export const ID_BOUND = 2n ** 42n;
/** No getUpdates answer holds more (its limit is 1 to 100). */
export const MAX_BATCH = 100;
/** A message's text is at most 4,096 characters (sendMessage's limit; a longer one is not Telegram's). */
export const MAX_MESSAGE_CHARS = 4_096;
/** callback_data is 1 to 64 bytes (InlineKeyboardButton). */
const MAX_DATA_BYTES = 64;
/** A callback query's id is echoed to answerCallbackQuery: a plain token of bounded length only. */
const QUERY_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The keys that mark a message as belonging to another chat or sender than the one it names (s.29 item 5). */
const FOREIGN_KEYS: readonly string[] = Object.freeze(['sender_chat', 'via_bot', 'forward_origin', 'is_automatic_forward', 'business_connection_id', 'guest_query_id']);

const ENCODER = new TextEncoder();

export interface Sender {
  readonly id: bigint;
  readonly isBot: boolean;
}

export type RefusedWhy = 'unknown-kind' | 'two-kinds' | 'bad-message' | 'bad-callback';

export type DecodedUpdate =
  | {
      readonly kind: 'message';
      readonly updateId: number;
      readonly chatId: bigint;
      readonly privateChat: boolean;
      /** null: the message has no sender (a channel post). */
      readonly from: Sender | null;
      /** null: not a text message. */
      readonly text: string | null;
      readonly foreign: boolean;
    }
  | {
      readonly kind: 'callback';
      readonly updateId: number;
      readonly queryId: string;
      readonly from: Sender;
      /** null: no message, so no chat (callback_query_mode "auto" or "inline"). */
      readonly chatId: bigint | null;
      /** null: no data (a game button). */
      readonly data: string | null;
    }
  | { readonly kind: 'refused'; readonly updateId: number; readonly why: RefusedWhy };

export type UpdateBatch =
  | { readonly kind: 'batch'; readonly updates: readonly DecodedUpdate[]; readonly nextOffset: number | null }
  | { readonly kind: 'malformed'; readonly nextOffset: number | null };

type JsonObject = { readonly [key: string]: Json };

function objectOf(v: Json | undefined): JsonObject | null {
  return v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : null;
}

/** The value of an own key, or undefined when the key is absent (a key named like a prototype member included). */
function own(o: JsonObject, key: string): Json | undefined {
  return Object.hasOwn(o, key) ? o[key] : undefined;
}

function updateIdOf(item: Json): number | null {
  const o = objectOf(item);
  const id = o === null ? undefined : own(o, 'update_id');
  return typeof id === 'bigint' && id >= 0n && id <= BigInt(MAX_UPDATE_ID) ? Number(id) : null;
}

/** A chat id: an exact integer within +-(2^42 - 1), not 0. */
function chatIdOf(v: Json | undefined): bigint | null {
  return typeof v === 'bigint' && v !== 0n && v < ID_BOUND && v > -ID_BOUND ? v : null;
}

function senderOf(v: Json | undefined): Sender | null {
  const o = objectOf(v);
  if (o === null) {
    return null;
  }
  const id = own(o, 'id');
  const isBot = own(o, 'is_bot');
  if (typeof id !== 'bigint' || id < 1n || id >= ID_BOUND || typeof isBot !== 'boolean') {
    return null;
  }
  return Object.freeze({ id, isBot });
}

/** The chat of a message: its id, and its type as text (null when either is not as Telegram writes it). */
function chatOf(v: Json | undefined): { readonly id: bigint; readonly type: string } | null {
  const o = objectOf(v);
  if (o === null) {
    return null;
  }
  const id = chatIdOf(own(o, 'id'));
  const type = own(o, 'type');
  return id === null || typeof type !== 'string' ? null : { id, type };
}

function messageOf(updateId: number, v: Json | undefined): DecodedUpdate {
  const refused = Object.freeze({ kind: 'refused', updateId, why: 'bad-message' } as const);
  const m = objectOf(v);
  if (m === null) {
    return refused;
  }
  const chat = chatOf(own(m, 'chat'));
  const rawFrom = own(m, 'from');
  const from = rawFrom === undefined ? null : senderOf(rawFrom);
  const rawText = own(m, 'text');
  if (chat === null || (rawFrom !== undefined && from === null)) {
    return refused;
  }
  if (rawText !== undefined && (typeof rawText !== 'string' || rawText.length > MAX_MESSAGE_CHARS)) {
    return refused;
  }
  return Object.freeze({
    kind: 'message',
    updateId,
    chatId: chat.id,
    privateChat: chat.type === 'private',
    from,
    text: rawText === undefined ? null : rawText,
    foreign: FOREIGN_KEYS.some((key) => Object.hasOwn(m, key)),
  });
}

function callbackOf(updateId: number, v: Json | undefined): DecodedUpdate {
  const refused = Object.freeze({ kind: 'refused', updateId, why: 'bad-callback' } as const);
  const c = objectOf(v);
  if (c === null) {
    return refused;
  }
  const queryId = own(c, 'id');
  const from = senderOf(own(c, 'from'));
  if (typeof queryId !== 'string' || !QUERY_ID.test(queryId) || from === null) {
    return refused;
  }
  const rawMessage = own(c, 'message');
  let chatId: bigint | null = null;
  if (rawMessage !== undefined) {
    // a Message or an InaccessibleMessage (date 0): either has its chat
    const m = objectOf(rawMessage);
    const chat = m === null ? null : objectOf(own(m, 'chat'));
    chatId = chat === null ? null : chatIdOf(own(chat, 'id'));
    if (chatId === null) {
      return refused;
    }
  }
  const rawData = own(c, 'data');
  if (rawData !== undefined && (typeof rawData !== 'string' || rawData.length === 0 || ENCODER.encode(rawData).byteLength > MAX_DATA_BYTES)) {
    return refused;
  }
  return Object.freeze({ kind: 'callback', updateId, queryId, from, chatId, data: rawData === undefined ? null : rawData });
}

function updateOf(updateId: number, u: JsonObject): DecodedUpdate {
  const hasMessage = Object.hasOwn(u, 'message');
  const hasCallback = Object.hasOwn(u, 'callback_query');
  if (hasMessage && hasCallback) {
    return Object.freeze({ kind: 'refused', updateId, why: 'two-kinds' });
  }
  if (hasMessage) {
    return messageOf(updateId, own(u, 'message'));
  }
  if (hasCallback) {
    return callbackOf(updateId, own(u, 'callback_query'));
  }
  return Object.freeze({ kind: 'refused', updateId, why: 'unknown-kind' });
}

const NOTHING: UpdateBatch = Object.freeze({ kind: 'malformed', nextOffset: null });

/** A getUpdates answer's text, decoded (s.29); a TypeError only for a body that is not text. */
export function decodeUpdates(bodyText: string): UpdateBatch {
  if (typeof bodyText !== 'string') {
    throw new TypeError('the decoder reads the answer as text');
  }
  let parsed: Json;
  try {
    parsed = parseLossless(bodyText);
  } catch {
    return NOTHING; // not JSON, or nested too deep: no id can be read
  }
  const envelope = objectOf(parsed);
  const result = envelope === null ? undefined : own(envelope, 'result');
  if (envelope === null || own(envelope, 'ok') !== true || !Array.isArray(result)) {
    return NOTHING;
  }
  const items = result as readonly Json[];
  const ids = items.map(updateIdOf);
  let highest = -1;
  for (const id of ids) {
    if (id !== null && id > highest) {
      highest = id;
    }
  }
  const nextOffset = highest < 0 ? null : highest + 1;
  const readable = ids.filter((id): id is number => id !== null);
  if (items.length > MAX_BATCH || readable.length !== items.length || new Set(readable).size !== readable.length) {
    return Object.freeze({ kind: 'malformed', nextOffset });
  }
  const updates = items.map((item, i) => updateOf(readable[i] as number, item as JsonObject));
  return Object.freeze({ kind: 'batch', updates: Object.freeze(updates), nextOffset });
}
