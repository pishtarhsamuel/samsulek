# Telegram Bot API re-verification before step 8g

Checked 2026-12-01 (about 20:45 to 21:10 UTC) by the researcher, for step 8g (long-polling client, owner
check, pairing; ENGINE_DESIGN.md s.7, s.10 row 8g, s.11). Paper-only bot; no token was used, nothing was
sent to Telegram, nothing was installed.

Confidence as in VERIFIED_FACTS.md: HIGH = official docs read directly, official source, or a live
read-only call; MEDIUM = official but indirect; LOW = inference; UNVERIFIED = not confirmed. Here
"server source" means Telegram's own open-source Bot API server: HIGH for what that code does, but only
MEDIUM for the claim that api.telegram.org answers exactly the same way, because the live host could not
be reached from this sandbox (see Method).

## Method

| # | Source | URL | Version, commit or date | Result |
|---|---|---|---|---|
| S1 | Bot API reference | https://core.telegram.org/bots/api | newest "Recent changes" entry: Bot API 10.5, November 22, 2026 | HTTP 200, 912,808 bytes, read in full as text |
| S2 | Bot API changelog | https://core.telegram.org/bots/api-changelog | same newest entry | HTTP 200, 227,263 bytes |
| S3 | Bots FAQ | https://core.telegram.org/bots/faq | no date on the page | HTTP 200, 20,272 bytes |
| S4 | Bot features (incl. BotFather guide) | https://core.telegram.org/bots/features | no date on the page | HTTP 200, 117,106 bytes |
| S5 | Bot API dialog IDs | https://core.telegram.org/api/bots/ids | exists; no date | HTTP 200, 11,844 bytes |
| S6 | Bot tutorial (token example, revocation) | https://core.telegram.org/bots/tutorial | no date | HTTP 200, 44,150 bytes |
| S7 | Bot API server source | https://github.com/tdlib/telegram-bot-api | commit `5df614c91dab8662cfbb24a501ec89949fdcfebb`, 2026-11-22T02:50:25+03:00, "Update version to 10.5." (CMakeLists.txt `project(TelegramBotApi VERSION 10.5)`) | read via raw.githubusercontent.com at that commit: telegram-bot-api/Client.cpp, Client.h, ClientManager.cpp, HttpConnection.cpp, Query.cpp, Query.h |
| S8 | TDLib update queue (submodule pinned by S7) | https://github.com/tdlib/td | commit `f10611ee1f03f91ddae8185483a1ccfd3d664668` | tddb/td/db/TQueue.cpp and TQueue.h via raw.githubusercontent.com |

How: pages fetched with curl through the sandbox proxy and turned into text with a small standard-library
script (scratchpad only). S7's commit id came from `git ls-remote` and a metadata-only clone
(`--filter=blob:none --no-checkout`) for its date and message; S8's commit is the `td` submodule entry of
S7's tree.

Blocked:
- `gh api repos/tdlib/telegram-bot-api/...`: refused, HTTP 403 "GitHub access to this repository is not
  enabled for this session". raw.githubusercontent.com was used instead (same files, pinned commit).
- api.telegram.org: all three read-only probes were refused by this session's egress proxy before reaching
  Telegram (`CONNECT tunnel failed, response 403`, "agent proxy: no rule or network setting allows this
  host"). Probes, 10 s apart, obviously fake token: 20:53:54Z `GET /bot123:fake/getMe`; 20:54:05Z
  `POST /bot123:fake/getUpdates` with `Content-Type: application/json` and body
  `{"offset":0,"limit":1,"timeout":0}`; 20:54:15Z `GET /botfake/getMe`. Not retried. So no status code,
  header or error text below was observed live: they come from S1 to S8.

Source discrepancies noticed (resolved by S7/S8 where possible):
- S3 says "All updates with update_id less than or equal to offset will be marked as confirmed"; S1 says an
  update is confirmed once getUpdates is called "with an offset higher than its update_id". S8 (`do_get`
  with forget_previous) drops only ids below the offset: S1 is right, S3 is loosely worded.
- S3 says bots never see other bots' messages "regardless of mode"; S4 and S1 (setMySettings
  `can_communicate_with_bots`) now describe a Bot-to-Bot Communication Mode. S3 looks older than S4.

## 1. Current version and the changes since 10.3

Fact: the current Bot API is **10.5, released 2026-11-22**. Source: S1 "Recent changes", S2, and S7's
CMakeLists.txt (VERSION 10.5). Checked 2026-12-01. Confidence HIGH.

Two releases since the recorded 10.3 (2026-08-24): 10.4 (2026-11-09) and 10.5 (2026-11-22). Changes that
touch the items of this note (quoted or closely paraphrased from S2):

10.5 (2026-11-22):
- "Added the method setMySettings, allowing bots to change their settings, including inline mode
  settings, privacy mode, the ability to be added to groups, forum topic mode in private chats, and the
  mode of receiving callback queries." Its parameters include `can_join_groups`,
  `can_read_all_group_messages` (true = privacy mode off), `can_connect_to_business`,
  `supports_guest_queries`, `can_communicate_with_bots` and `callback_query_mode`. "Settings that aren't
  specified remain unchanged." (S1 setMySettings.) Touches points 5 and 10.
- "Added the ability to receive callback queries from buttons in messages sent by the bot with the field
  inline_message_id instead of the field message in the class CallbackQuery, depending on the parameter
  callback_query_mode of the method setMySettings." Touches point 5 (the owner check reads
  `callback_query.message.chat.id`).
- getMe now returns the new class BotFullInfo; "The fields that were returned only in getMe were removed
  from the class User." BotFullInfo holds `can_join_groups`, `can_read_all_group_messages`,
  `supports_guest_queries`, `can_connect_to_business` and more. Touches point 10 (a start-up check is now
  possible by API).
- "Added the ability for bot owners to invite up to 10 users at once to private chats with the bot by
  pressing the link https://t.me/botinvite/<bot_username>. The bot can send messages to the invited
  users." Touches point 5: other people can be in private chats with the bot; the owner check by id is
  unaffected.

10.4 (2026-11-09):
- sendMessage `chat_id` is now Optional: "required unless the message is sent as an ephemeral reply to a
  callback query" (S1 sendMessage). Touches point 6; the bot always sends it.
- New Update kinds `widget_query` and `shared_widget_query`; new Message fields (`widget`,
  `ton_wallet_transfer`, `paid_messages_waived`); new MessageEntity types `ton_address` and
  `bank_card_number`. Touches point 5 (decoder) only: none are used.
- Ephemeral replies to callback queries "in any chat except channel direct messages chats"; the bot "must
  still answer the callback query using answerCallbackQuery" (S1 EphemeralMessageParameters). Not used.

Unchanged since the 2026-11-04 record (phase0-ops-hosting.md rows 34 to 41): the request form, the
envelope, getUpdates' parameters, the 4,096 text limit, callback_data 1-64 bytes, answerCallbackQuery's
parameters, LinkPreviewOptions, ResponseParameters, the FAQ's rate limits, the 24-hour update retention
and the 48-hour delete rule for incoming private messages (S1 deleteMessage). Confidence HIGH.

## 2. Request form, content types, HTTP statuses

- Form: "All queries to the Telegram Bot API must be served over HTTPS and need to be presented in this
  form: https://api.telegram.org/bot<token>/METHOD_NAME". "We support GET and POST HTTP methods." Four
  ways to pass parameters: URL query string, application/x-www-form-urlencoded, "application/json
  (except for uploading files)", multipart/form-data. "All methods in the Bot API are case-insensitive."
  "All queries must be made using UTF-8." S1 "Making requests". HIGH.
- Path handling (S7 HttpConnection.cpp): the path must start with `/bot`; the token runs to the next `/`;
  an optional `/test` segment selects the test environment; otherwise 404 "Not Found". HIGH (source).
- Response content type: S1 says only "The response contains a JSON object". S7 sets
  `Content-Type: application/json` on every answer, success or error, and adds a `Retry-After: <n>` header
  when retry_after is set (HttpConnection::send_response). HIGH for the server source; MEDIUM for
  api.telegram.org (not observed).
- HTTP status: S1 does not list HTTP statuses and says the `error_code` field's "contents are subject to
  change in the future". In S7 the HTTP status equals the JSON `error_code` (Query::set_error,
  HttpConnection::send_http_error). Statuses and meanings found in S7:

| Status | Description prefix | When (S7) |
|---|---|---|
| 200 | - | success, `{"ok":true,"result":...}` |
| 400 | `Bad Request: ...` | invalid or missing parameters, e.g. "message text is empty", "text is too long", "chat not found"; the backend's own 404s and codes under 400 are turned into 400 |
| 401 | `Unauthorized` / `Unauthorized: invalid token specified` | the token was not accepted or the bot is being logged out (wrong or revoked token); the second text for a malformed token (see point 9) |
| 403 | `Forbidden: ...` | the bot may not act in that chat, e.g. "Forbidden: bot was blocked by the user", "Forbidden: user is deactivated", "Forbidden: bot was kicked from the group chat", "Forbidden: bot is not a member of the supergroup chat" |
| 404 | `Not Found` / `Not Found: method not found` | path not of the `/bot<token>/` form; unknown method |
| 409 | `Conflict: ...` | getUpdates conflicts, point 4 |
| 429 | `Too Many Requests: retry after N` | flood control, point 8 |
| 421 | `Misdirected Request: forbidden token specified` | the token's bot id is outside the id range this server instance serves (ClientManager.cpp); not in the design's list |
| 500 | `Internal Server Error...` | e.g. "Internal Server Error: restart" while the instance closes |

  HIGH for the server source; MEDIUM for api.telegram.org (any front proxy there, and statuses such as
  502 or 504 from it, are UNVERIFIED).

## 3. Response envelope

- S1: "The response contains a JSON object, which always has a Boolean field 'ok' and may have an
  optional String field 'description' with a human-readable description of the result. If 'ok' equals
  True, the request was successful and the result of the query can be found in the 'result' field. In
  case of an unsuccessful request, 'ok' equals False and the error is explained in the 'description'. An
  Integer 'error_code' field is also returned, but its contents are subject to change in the future. Some
  errors may also have an optional field 'parameters' of the type ResponseParameters". HIGH.
- ResponseParameters (S1): `migrate_to_chat_id` Integer, "The group has been migrated to a supergroup
  with the specified identifier" (at most 52 significant bits); `retry_after` Integer, "In case of
  exceeding flood control, the number of seconds left to wait before the request can be repeated". HIGH.
- Server order (S7 Query.h, Query.cpp): success `ok`, `result`, optional `description`; error `ok`
  (false), `error_code`, `description`, `parameters` only when non-empty; on 429 `parameters` is
  `{"retry_after": N}`. HIGH (source).

## 4. getUpdates

- `offset` (S1): "Identifier of the first update to be returned. Must be greater by one than the highest
  among the identifiers of previously received updates. By default, updates starting with the earliest
  unconfirmed update are returned. An update is considered confirmed as soon as getUpdates is called with
  an offset higher than its update_id. The negative offset can be specified to retrieve updates starting
  from -offset update from the end of the updates queue. All previous updates will be forgotten." Notes:
  "In order to avoid getting duplicate updates, recalculate offset after each server response." HIGH.
- Offset in the server (S7 do_get_updates, S8 TQueue::get): parsed as a 32-bit integer; an offset more
  than 10 above the newest id ("in the future") or more than 100,000 below the oldest kept id ("in the
  past") is ignored and the answer starts at the oldest kept update; otherwise every update below the
  offset is dropped (confirmed) and the answer starts at the offset. HIGH (source).
- `update_id` (S1 Update): "Update identifiers start from a certain positive number and increase
  sequentially ... If there are no new updates for at least a week, then the identifier of the next update
  will be chosen randomly instead of sequentially." S8: ids lie in 0 to 1,999,999,999 (`MAX_ID =
  2000000000`); a new queue starts at a random id from 2,000,001 to 1,000,000,000. So an id fits a 32-bit
  signed integer and a JS number, and **after a quiet week the next id can be lower than the stored
  offset**. HIGH.
- `limit` (S1): "Values between 1-100 are accepted. Defaults to 100." S7 clamps out-of-range values
  silently (no error), and forces limit 1 when the same offset is repeated within 0.5 s. HIGH.
- `timeout` (S1): "Timeout in seconds for long polling. Defaults to 0, i.e. usual short polling. Should be
  positive; short polling should be used for testing purposes only." No maximum is documented. S7:
  `LONG_POLL_MAX_TIMEOUT = 50`; larger values are clamped to 50; a repeat of the same offset within 3 s
  with timeout under 3 is raised to 3. HIGH (docs: no maximum; source: 50).
- `allowed_updates` (S1): a JSON list of update type names; an empty list means all types except
  chat_member, message_reaction and message_reaction_count (the default); "If not specified, the previous
  setting will be used." "Please note that this parameter doesn't affect updates created before the call
  to getUpdates, so unwanted updates may be received for a short period of time." S7: the setting is a
  server-side option (`xallowed_update_types`) changed only when the parameter is sent; updates of a type
  not allowed are never queued. So it **persists between calls** (and across restarts of the bot). HIGH.
- Answer size (S7 JsonUpdates): the server stops adding updates once the running total (each update's
  size plus 50 bytes) reaches 4,194,304 bytes (about 4 MiB); one queued update is at most 524,288 bytes
  (S8 `MAX_EVENT_LENGTH`). HIGH (source; real update sizes not measured).
- Retention (S1 "Getting updates"): "Incoming updates are stored on the server until the bot receives them
  either way, but they will not be kept longer than 24 hours." S7: message updates expire 86,400 s after
  the message's date (edit date for edits); callback_query updates expire **150 s** after they are queued
  (not documented). HIGH (24 h from docs; 150 s from source).
- Webhook exclusivity (S1): "This method will not work if an outgoing webhook is set up." HIGH.
- 409 Conflict cases, exact descriptions (S7 Client.cpp):
  1. a webhook is set: "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to
     delete the webhook first" (returned to the getUpdates call itself);
  2. a second poller: "Conflict: terminated by other getUpdates request; make sure that only one bot
     instance is running", returned to the poll that was **waiting** when another getUpdates for the same
     token arrived; the newer request goes on. Two instances therefore take turns getting 409, and one
     process that overlaps its own polls gets it too;
  3. a webhook set while polling: "Conflict: terminated by setWebhook request" (to the waiting poll).
  A 409 within 3 s of the previous one is delayed 3 s. HIGH (source); MEDIUM (official host). S1 and S3
  only say long polling does not work while a webhook is set.

## 5. Update fields used, and id sizes

All from S1 (HIGH) unless marked.
- `update_id` Integer (point 4). "At most one of the optional fields can be present in any given update."
- `message` Message: "New incoming message of any kind - text, photo, sticker, etc."
- `message.chat` Chat (required). `chat.id` Integer: "may have more than 32 significant bits ... But it
  has at most 52 significant bits, so a signed 64-bit integer or double-precision float type is safe".
  `chat.type`: "can be either "private", "group", "supergroup" or "channel"".
- `message.from` User, **Optional**: "Sender of the message; may be empty for messages sent to channels.
  For backward compatibility, if the message was sent on behalf of a chat, the field contains a fake
  sender user in non-channel chats." (Such messages also carry `sender_chat`.)
- `User.id` Integer, at most 52 significant bits; `User.is_bot` Boolean "True, if this user is a bot".
  S7 always writes `is_bot` (JsonUser).
- `message.text` String, Optional: "For text messages, the actual UTF-8 text of the message". Commands
  (S4): "must always start with the / symbol and contain up to 32 characters. They can use Latin letters,
  numbers and underscores".
- `business_connection_id` and `guest_query_id` on a Message: "If non-empty, the message belongs to a
  chat ... independent from any potential bot chat which might share the same identifier." They come in
  `business_message` and `guest_message` updates, which `allowed_updates` = message, callback_query
  excludes (except for the short window noted in point 4).
- `callback_query` CallbackQuery: `id` String; `from` User (required, "Sender"); `message`
  MaybeInaccessibleMessage, Optional; `inline_message_id` String, Optional; `chat_instance` String;
  `data` String, Optional: "Be aware that the message that originated the query can contain no callback
  buttons with this data."; `game_short_name` Optional. "If the button that originated the query belongs
  to a message sent by the bot, the field message will be present, unless the field inline_message_id is
  used instead as specified by the parameter callback_query_mode of the method setMySettings."
- Inaccessible message: InaccessibleMessage has `chat`, `message_id` and `date` "Always 0"; so
  `callback_query.message.chat.id` exists for a deleted or old message too. S7 JsonInaccessibleMessage
  writes exactly these three fields. HIGH.
- `callback_query_mode` (10.5, S1 setMySettings): "default" ("the field message is always used and
  contains an InaccessibleMessage if the message is inaccessible to the bot"), "auto" (inline_message_id
  instead of message when the message is inaccessible), "inline" (inline_message_id always). In "auto" or
  "inline" a callback can have **no chat id at all**. That "default" is the starting value for a bot is
  implied by its name, not stated: MEDIUM.
- Id sizes (S5, HIGH): "a bot API dialog ID ranges from -4000000000000 to 1099511627775". User ids 1 to
  0xffffffffff (1,099,511,627,775 = 2^40 - 1), and "MTProto user IDs are equal to bot API user dialog
  IDs", so a private chat's id is its user's id. Basic groups -999,999,999,999 to -1; supergroups and
  channels -1,997,852,516,352 to -1,000,000,000,001; monoforums down to -4,000,000,000,000; secret chats
  (not on the official instance) -2,002,147,483,648 to -1,997,852,516,353. Every id is below 2^42 in size,
  far under `Number.MAX_SAFE_INTEGER` (2^53 - 1): **a JSON number parses exactly into a JS number**, and a
  bigint made from it is exact. S1 also: "It is safe to use 32-bit signed integers for storing all Integer
  fields unless otherwise noted." The design's "at most 52 significant bits?" is confirmed.

## 6. sendMessage

S1 sendMessage, HIGH unless marked.
- `chat_id` Integer or String ("@username" of a bot, supergroup or channel); Optional since 10.4 only for
  ephemeral replies to a callback query.
- `text` String, required, "1-4096 characters after entities parsing". The unit of this limit is not
  stated (MessageEntity offsets and lengths are "in UTF-16 code units"): UNVERIFIED, and moot for ASCII
  text, where a character is one byte and one UTF-16 unit. S7 refuses text over 32,768 bytes before any
  parsing (400 "Bad Request: text is too long") and empty text (400 "Bad Request: message text is
  empty"); the 4,096 check itself is in Telegram's backend, not in S7.
- `parse_mode` Optional. Unset (S7: also "none") means no parsing: the text is sent as given, with
  entities only from the `entities` parameter. Values in S7: markdown, markdownv2, html (case-insensitive);
  anything else 400 "Unsupported parse_mode". Whether Telegram still auto-detects URLs or mentions in
  plain text is not documented: UNVERIFIED (the design sends no links).
- Link previews: `link_preview_options` LinkPreviewOptions with `is_disabled` ("True, if the link preview
  is disabled"), `url`, `prefer_small_media`, `prefer_large_media`, `show_above_text`. Bot API 7.0
  (2023-12-29, S2): "replaced the parameter disable_web_page_preview with link_preview_options in the
  methods sendMessage and editMessageText". The current S1 lists only `link_preview_options`. S7 still
  reads `disable_web_page_preview` when `link_preview_options` is absent (marked "legacy"): undocumented,
  do not use. Current form: `"link_preview_options": {"is_disabled": true}`.
- `reply_markup` InlineKeyboardMarkup: `inline_keyboard` "Array of button rows, each represented by an
  Array of InlineKeyboardButton objects"; `force_reply` Optional (10.3). InlineKeyboardButton: `text`
  (label), `callback_data` "1-64 bytes"; "Exactly one of the fields other than text,
  icon_custom_emoji_id, and style must be used to specify the type of the button"; `style` Optional
  ("danger", "success" or "primary"); `disabled` (10.3).
- Returns the sent Message.

## 7. answerCallbackQuery and callback_data

- Parameters (S1): `callback_query_id` String, required; `text` Optional, "0-200 characters" (nothing is
  shown if absent); `show_alert` Boolean, default False; `url` Optional (games or t.me/your_bot?start=
  links); `cache_time` Integer, default 0 (S7 accepts 0 to 2,592,000). Returns True. HIGH.
- "After the user presses a callback button, Telegram clients will display a progress bar until you call
  answerCallbackQuery. It is, therefore, necessary to react by calling answerCallbackQuery even if no
  notification to the user is needed". HIGH.
- Time limit to answer: not documented. S7 maps the backend's QUERY_ID_INVALID to 400 "Bad Request: query
  is too old and response timeout expired or query ID is invalid", so a limit exists; its length is
  UNVERIFIED. Callback updates leave the server queue after 150 s (point 4).
- `callback_data`: "1-64 bytes" (S1 InlineKeyboardButton). HIGH. The design's `c:<nonce>` and
  `x:<nonce>` (2 + 35 ASCII characters = 37 bytes) fit.

## 8. Rate limits and the 429

- S3: "In a single chat, avoid sending more than one message per second. We may allow short bursts that
  go over this limit, but eventually you'll begin receiving 429 errors." "In a group, bots are not be able
  to send more than 20 messages per minute." "For bulk notifications, bots are not able to broadcast more
  than about 30 messages per second, unless they enable paid broadcasts" (paid: up to 1,000/s, 0.1 Star
  per message above 30/s, needs 100,000 Stars and 100,000 monthly active users). HIGH (docs; they may
  change).
- How a 429 reports the wait: `parameters.retry_after` = "the number of seconds left to wait before the
  request can be repeated" (S1); S7 also writes the description "Too Many Requests: retry after N" and an
  HTTP `Retry-After: N` header. No maximum is documented; S7 passes Telegram's own value through (any
  positive integer). HIGH (docs, source); MEDIUM for the header on the official host.
- Server-side extras (S7): an overloaded instance answers 429 with retry_after 60 after a 3 s delay; a new
  bot instance per IP is limited to 20 a minute and 600 an hour (irrelevant to one bot). HIGH (source).

## 9. The bot token's format

- Documented only by example (HIGH for the examples):
  S1 "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11"; S4 "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
  S6 "4839574812:AAFD39kkdpWt3ywyRZergyOLMaJhac60qc". Each is a bot id (6, 9, 10 digits), a colon, then 34
  characters from A-Z a-z 0-9 and "-". No grammar, length or alphabet is stated: the real secret part's
  length and alphabet are UNVERIFIED.
- S7 (ClientManager::send) refuses with 401 "Unauthorized: invalid token specified" a token that starts
  with "0", is longer than 80 characters, contains "/", or has no ":"; the part before the first ":" must
  be an integer from 1 to 2^54 - 1 (else 401); an id outside the instance's range gets 421. HIGH (source).
- Bots are users (S1 User: "a Telegram user or bot"), and S5 puts user ids at 1 to 2^40 - 1, so a bot id
  has at most 13 digits. MEDIUM (applies S5's user range to bots).
- For the redactor (core/redact.ts `bot-token`, `\d{6,12}:[A-Za-z0-9_-]{30,}`): it matches all three
  examples; it is unanchored, so a 13-digit id still matches from its second digit; an id of 5 digits or
  fewer would not match (no such example is documented). For an anchored format check in the transport,
  a shape consistent with the facts is: 1 to 13 digits without a leading 0, ":", then 30 or more of
  `[A-Za-z0-9_-]`, 80 characters at most in total (a proposal, not a documented format).

## 10. BotFather, for the owner guide

S4 "BotFather" section, HIGH unless marked:
- `/setjoingroups`: "toggle whether your bot can be added to groups or not. All bots must be able to
  process direct messages, but if your bot was not designed to work in groups, you can disable this."
- `/setprivacy`: "set which messages your bot will receive when added to a group." S4 Privacy Mode:
  "Privacy mode is enabled by default for all bots, except bots that were added to a group as admins".
- `/token`: "If your existing token is compromised or you lost it for some reason, use the /token command
  to generate a new one." S6: "Each bot has a unique token which can also be revoked at any time via
  @BotFather." That the old token stops working at once is implied, not stated: MEDIUM (it shows as 401 on
  the old token's next call).
- `/revoke`: not on any page read: UNVERIFIED. S4: "The latest reference for the full list of available
  commands is @BotFather itself (simply type / in the input field to see the full list)."
- The same settings are under `/mybots` (inline menu) and the BotFather Mini App. Since 10.5 also by API:
  setMySettings `can_join_groups: false`, `can_read_all_group_messages: false`; getMe (BotFullInfo)
  reports `can_join_groups`, `can_read_all_group_messages`, `supports_guest_queries`,
  `can_connect_to_business`. S4 also describes Bot-to-Bot Communication Mode, Guest Mode and Secretary
  (business) mode as switches in BotFather; whether they start off is UNVERIFIED.

## Proposed VERIFIED_FACTS rows (for section 7; they supersede the 2026-11-04 "Telegram Bot API" row)

Source key: [tg8g] = docs/research/telegram-8g.md. Columns as in VERIFIED_FACTS.md (its "Checked" column
is the date).

| Fact | Value | Source | Checked | Confidence |
|---|---|---|---|---|
| Telegram Bot API version | **10.5** (2026-11-22); 10.4 was 2026-11-09. For the bot: setMySettings (privacy, join groups, callback_query_mode, bot-to-bot, guest, business by API); a callback can carry `inline_message_id` instead of `message` when callback_query_mode is "auto" or "inline"; getMe returns BotFullInfo; owners can invite up to 10 users into private chats with the bot; sendMessage `chat_id` optional only for ephemeral replies; new Update kinds and Message fields. Supersedes the version in the 2026-11-04 row | https://core.telegram.org/bots/api (Recent changes), /bots/api-changelog; tdlib/telegram-bot-api 5df614c (CMakeLists VERSION 10.5); [tg8g] s.1 | 2026-12-01 | HIGH |
| Bot API request form | `https://api.telegram.org/bot<token>/METHOD_NAME`, HTTPS only, GET or POST; parameters by query string, x-www-form-urlencoded, `application/json` (not for uploads) or multipart; method names case-insensitive; UTF-8 | /bots/api "Making requests" | 2026-12-01 | HIGH |
| Bot API answers and statuses | JSON object: `ok`; `result` when ok; else `error_code` ("subject to change"), `description`, optional `parameters` (`retry_after`, `migrate_to_chat_id`). Server: `Content-Type: application/json`, HTTP status = error_code, `Retry-After` header on 429. Statuses: 400 bad request; 401 token not accepted or revoked ("Unauthorized", or "Unauthorized: invalid token specified" if malformed); 403 not allowed in that chat (e.g. "Forbidden: bot was blocked by the user"); 404 bad path or "Not Found: method not found"; 409 conflict; 421 token id outside the instance's range; 429 flood; 500 server | /bots/api; tdlib/telegram-bot-api 5df614c Query.cpp, Query.h, HttpConnection.cpp, Client.cpp, ClientManager.cpp; live probe blocked; [tg8g] s.2-3 | 2026-12-01 | HIGH (envelope: docs; statuses and header: server source); MEDIUM for api.telegram.org itself |
| getUpdates | `offset`: an update is confirmed once getUpdates is called with a higher offset; negative offset keeps only the last -offset updates. `limit` 1-100 (default 100, clamped). `timeout` default 0, no documented maximum, server clamps to **50 s**. `allowed_updates` persists until sent again and does not filter updates queued before the call. One answer at most about 4 MiB; one update at most 524,288 bytes | /bots/api getUpdates; telegram-bot-api 5df614c Client.cpp, Client.h; tdlib/td f10611e TQueue.cpp; [tg8g] s.4 | 2026-12-01 | HIGH (sizes and 50 s: source) |
| update_id | Sequential, but after a week with no updates the next id is random and can be below the stored offset. Range 0 to 1,999,999,999 (fits int32); an offset more than 10 above the newest id or 100,000 below the oldest is ignored (answer from the oldest kept update) | /bots/api Update; tdlib/td f10611e TQueue.cpp; [tg8g] s.4 | 2026-12-01 | HIGH |
| getUpdates 409 texts | "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first"; "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running" (to the poll that was waiting); "Conflict: terminated by setWebhook request"; repeats delayed 3 s | telegram-bot-api 5df614c Client.cpp; [tg8g] s.4 | 2026-12-01 | HIGH (source); MEDIUM (official host) |
| Update retention | Kept until received, at most 24 h. Server: message updates expire 86,400 s after the message date; callback_query updates 150 s after queueing (undocumented) | /bots/api "Getting updates"; telegram-bot-api 5df614c Client.cpp | 2026-12-01 | HIGH |
| Update fields | `message.chat` required, `chat.type` private, group, supergroup or channel; `message.from` **optional** (fake user for messages sent on behalf of a chat); `message.text` optional UTF-8; `business_connection_id`/`guest_query_id` mark another chat sharing the id; `User.is_bot` always sent; CallbackQuery `id` (String), `from` (required), `message` optional (Message or InaccessibleMessage with `chat`, `message_id`, `date` 0), `inline_message_id` optional, `data` optional and client-chosen | /bots/api; telegram-bot-api 5df614c JsonUser, JsonCallbackQuery; [tg8g] s.5 | 2026-12-01 | HIGH |
| Telegram id sizes | At most 52 significant bits. Dialog ids -4,000,000,000,000 to 1,099,511,627,775; user ids 1 to 2^40-1 and a user's dialog (private chat) id is the user id; all below 2^42, exact as a JS number. Other Integer fields fit int32 unless noted | /bots/api; https://core.telegram.org/api/bots/ids | 2026-12-01 | HIGH |
| sendMessage | `chat_id`; `text` 1-4,096 characters after entity parsing (unit not stated; server refuses over 32,768 bytes first); `parse_mode` unset = no parsing; `link_preview_options: {"is_disabled": true}` (replaced `disable_web_page_preview` in 7.0, 2023-12-29; old field only as undocumented legacy); `reply_markup` `{"inline_keyboard": [[{"text", "callback_data"}]]}`; returns the Message | /bots/api sendMessage, LinkPreviewOptions, InlineKeyboardMarkup; /bots/api-changelog 7.0; telegram-bot-api 5df614c Client.cpp | 2026-12-01 | HIGH (unit of 4,096 UNVERIFIED) |
| answerCallbackQuery, callback_data | `callback_query_id` (required), `text` 0-200 characters, `show_alert` (default false), `url`, `cache_time` (default 0); call it after every press. callback_data 1-64 bytes. Answer time limit not documented (late: "query is too old and response timeout expired or query ID is invalid") | /bots/api; telegram-bot-api 5df614c Client.cpp | 2026-12-01 | HIGH (time limit UNVERIFIED) |
| Telegram rate limits | One chat: no more than about 1 message/s (bursts, then 429); a group: 20/min; broadcasts about 30/s (paid up to 1,000/s). 429: `parameters.retry_after` = seconds left, description "Too Many Requests: retry after N", `Retry-After` header; no documented maximum | /bots/faq; telegram-bot-api 5df614c Query.cpp, HttpConnection.cpp | 2026-12-01 | HIGH (docs); MEDIUM (header on the official host) |
| Bot token format | Only examples: `123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11`, `110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw`, `4839574812:AAFD39kkdpWt3ywyRZergyOLMaJhac60qc` (id, ":", 34 of A-Z a-z 0-9 -). Server refuses (401) a token starting with 0, over 80 characters, with "/", without ":", or with an id outside 1 to 2^54-1. Bot ids at most 13 digits (user id range) | /bots/api, /bots/features, /bots/tutorial; telegram-bot-api 5df614c ClientManager.cpp; /api/bots/ids | 2026-12-01 | HIGH (examples, server rules); MEDIUM (13 digits); secret length and alphabet UNVERIFIED |
| BotFather settings | `/setjoingroups` toggles adding to groups; `/setprivacy` sets which group messages arrive (privacy mode on by default); `/token` generates a new token when compromised; also `/mybots` and the Mini App; since 10.5 by API (setMySettings `can_join_groups`, `can_read_all_group_messages`; getMe shows them) | /bots/features, /bots/tutorial, /bots/api setMySettings | 2026-12-01 | HIGH; `/revoke`, the old token's instant death, default-off of bot-to-bot/guest/business UNVERIFIED |
| callback_query_mode (10.5) | "default": `message` always present (InaccessibleMessage if inaccessible); "auto": `inline_message_id` instead when inaccessible; "inline": always `inline_message_id`, so no chat id | /bots/api setMySettings, CallbackQuery | 2026-12-01 | HIGH ("default" as the starting value: MEDIUM) |
| api.telegram.org live answers | Not observed: the sandbox's egress proxy refused all three fake-token probes (403 at CONNECT) | [tg8g] Method | 2026-12-01 | UNVERIFIED |

## UNVERIFIED (and what would confirm each)

1. Everything live from api.telegram.org: the real status, `Content-Type`, `Retry-After` header and error
   texts for a bad token, a POST with a JSON body, and an unknown path. Confirm: from a machine whose
   network allows the host (the owner's PC or the VPS), `curl -i https://api.telegram.org/bot123:fake/getMe`
   (fake token, read-only), recorded with the date.
2. The unit of sendMessage's 4,096 limit (UTF-16 units or code points). Moot while texts are at most 1,000
   ASCII characters. Confirm: Telegram documentation, or a test send on the owner's own bot.
3. answerCallbackQuery's time limit in seconds. Confirm: Telegram documentation only (a measurement would
   need a real bot).
4. Whether `/token` invalidates the old token at once, and whether `/revoke` exists. Confirm: BotFather's
   own "/" command list on the owner's phone; after rotation the old token should get 401.
5. The real token's secret length and alphabet (examples show 34 of A-Z a-z 0-9 -). Confirm: the owner
   counts the characters of the real token on the server without showing it to anyone.
6. That callback_query_mode starts as "default", and that bot-to-bot, guest and business modes start off.
   Confirm: getMe on the owner's bot (BotFullInfo shows `supports_guest_queries`,
   `can_connect_to_business`; callback_query_mode itself is not shown in BotFullInfo as listed in S1).
7. Whether Telegram adds automatic entities (URLs, mentions) to plain text sent without `parse_mode`.
8. Real update sizes (4 MiB per answer and 524,288 bytes per update are server caps, not measurements),
   and whether a front proxy at api.telegram.org adds statuses such as 502 or 504.

## Against ENGINE_DESIGN.md s.7 and s.11 (and the 8g row of s.10)

Contradictions or tensions the facts raise:

1. s.11's premise (VERIFIED_FACTS row 131 holds Bot API 10.3) is stale: the API is 10.5. The 2026-11-04 row
   needs the superseding rows above. Its other claims (about 1 msg/s per chat, 4,096 characters,
   callback_data 1-64 bytes, no inbound port for long polling, "Conflict" for a second poller, deleting
   incoming private messages under 48 h) still hold.
2. s.7 "a 429 waits `retry_after` (at most 600 s)" (also s.8's table): `retry_after` is "the number of
   seconds left to wait before the request can be repeated" and has no documented maximum. Capping the
   wait at 600 s means repeating early whenever Telegram asks for more, which just earns another 429. A
   reading that fits the facts: wait the full value; above 600 s, do not retry early, treat it as Telegram
   unreachable (TELEGRAM_DOWN path) and alert.
3. s.8 "Malformed or huge update | strict decoder, 1 MiB cap | the batch is dropped, offset still moves":
   a legitimate getUpdates answer can be up to about 4 MiB (limit 20 x up to 524,288 bytes per update,
   capped near 4 MiB by the server), and anyone can message the bot. If the 1 MiB cap cuts the body, no
   `update_id` has been read, so the offset cannot move and the same batch returns on every poll (until
   the updates expire after 24 h, or the 30-minute TELEGRAM_DOWN opens). The step needs either a cap above
   the server's own bound for getUpdates, or a fallback (for example re-poll with limit 1) that still
   learns an id.
4. s.10 row 8g "strict update decoding (extra, missing, float ids)": if "extra" means unknown keys inside
   Update, Message, User, Chat or CallbackQuery are refused, the facts contradict it. Every recent release
   added fields (10.3 Update.stopped_message_generation; 10.4 Message.widget, paid_messages_waived,
   ton_wallet_transfer, new entity types; 10.5 moved fields from User to BotFullInfo), the request form
   has no version parameter, and S1 says "Optional fields may not be returned when irrelevant". A decoder
   that refuses unknown keys would drop the owner's ordinary commands after a Telegram release. Fitting the
   facts: strict types and presence on the fields used, unknown keys ignored, unknown update kinds dropped,
   the size cap kept.

Facts s.7 does not state yet, which 8g must respect (not contradictions):

5. `update_id` can go down: after a week with no updates the next id is random. Never treat an id below the
   stored offset as a replay or an error; store (highest id in the batch) + 1 even when it is lower than
   the old offset. Rare edge (S8): if the old offset lands 1 to 10 above the new random start, up to 10
   updates are confirmed unseen; at-most-once already accepts a lost command.
6. "One in flight" is required, not just polite: a second getUpdates while one waits ends the waiting one
   with 409, which s.7 treats as fatal. The client's own timeout must exceed the long-poll timeout (25 s)
   with a margin. s.7's 25 s is within the server's 50 s; limit 20 is within 1-100.
7. A callback without `message` (callback_query_mode "auto" or "inline", 10.5) has no chat id: s.7's check
   then drops it (fail closed), which is right; the owner guide should say never to change that mode. An
   InaccessibleMessage (date 0) still has `chat.id`, so the check works for old buttons.
8. `message.from` is optional and may be a fake user for messages sent on behalf of a chat; messages with
   `sender_chat`, `business_connection_id` or `guest_query_id` belong elsewhere. s.7's rule (private chat,
   `from.is_bot` false, `chat.id == from.id ==` paired id) already rejects most; dropping any message that
   carries one of those three fields closes the rest.
9. `allowed_updates` persists server-side and changes only when sent: sending `["message",
   "callback_query"]` on every call keeps a setting left by anyone else holding the token from widening the
   stream; updates queued before the call can still be of other kinds (s.7 drops unknown kinds: right).
10. Statuses s.7 and s.8 do not handle: 403 (for example the owner blocked the bot: "Forbidden: bot was
   blocked by the user"), 400 on a send (a bad text would be refused on every retry), 421 and 500. Without
   a rule, the outbox could retry a 400 or 403 forever.
11. Consistent with the facts, no change needed: 409 = a second poller or a webhook (three texts above,
   including "terminated by setWebhook request"); 401 = wrong or revoked token; outbox 1.2 s per message
   (under about 1 per second per chat); ids compared as exact bigints (all ids are below 2^42, so they
   also parse exactly as JS numbers); callback_data `c:`/`x:` + 35 characters = 37 bytes (limit 64); texts
   of at most 1,000 ASCII characters (limit 4,096) with `parse_mode` unset; link previews off via
   `link_preview_options: {"is_disabled": true}`; confirmation nonces of 60 s (callback updates live 150 s
   in the queue).
