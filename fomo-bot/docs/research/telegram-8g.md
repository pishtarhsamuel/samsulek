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

## 11. NODE_DEBUG and NODE_DEBUG_NATIVE (S2)

Checked 2026-12-01 by the researcher (second run; the first stopped before writing). Question: under
Node.js v26.13.0 exactly, what does the global fetch (bundled undici) print under NODE_DEBUG and
NODE_DEBUG_NATIVE, and does any of it carry the request URL, path, query, headers or body (and so the
bot token)? Security condition S2 (ENGINE_DESIGN.md s.17, 8g item; REVIEWS.md row AG, finding 2).

Status: complete (parts 1 to 3 done, 2026-12-01 21:10 to 21:45 UTC).

Short answer: **under NODE_DEBUG the token leaks.** Any value that enables the `undici`, `fetch` or
`websocket` section (in any letter case, by name, in a list, or by a wildcard such as `*` or `f*`) makes
every fetch print its full URL, path and query string, so `/bot<TOKEN>/getUpdates`, to stderr, also when
the connection is refused or times out, over HTTP/1.1 and HTTP/2. Headers and bodies are never printed.
**NODE_DEBUG_NATIVE printed nothing of the request** in any test (all categories on). Details below.

### 11.1 Sources (numbers continue the Method table)

All fetched 2026-12-01 (21:10 to 21:40 UTC) with curl through the sandbox proxy; HTML turned into text with
a standard-library script; nothing installed. Tags: nodejs/node `v26.13.0` = tag object `daaa22a`, commit
`18b32a3b1552e199a01f1a8d9fd64aa756d3b75b`; nodejs/undici `v8.12.2` = commit
`bb6cc0ae9b6827ed273ed5ba344148273629638f` (both by `git ls-remote`).

| # | Source | URL | What was read | Result |
|---|---|---|---|---|
| S9 | Node.js v26.13.0 CLI docs | https://nodejs.org/docs/v26.13.0/api/cli.html | NODE_DEBUG, NODE_DEBUG_NATIVE, NODE_USE_ENV_PROXY, --use-env-proxy, --trace-env, --trace-tls, --tls-keylog, --experimental-network-inspection, --report-* | HTTP 200, 359,810 bytes |
| S10 | Node.js v26.13.0 util docs | https://nodejs.org/docs/v26.13.0/api/util.html | `util.debuglog(section)`, wildcard, `debuglog().enabled` | HTTP 200, 788,619 bytes |
| S11 | Node.js v26.13.0 http docs | https://nodejs.org/docs/v26.13.0/api/http.html | "Built-in Proxy Support" | HTTP 200, 695,119 bytes |
| S12 | Node.js release index | https://nodejs.org/dist/index.json | v26.13.0 entry: date 2026-10-28, LTS "Lithium", OpenSSL 3.5.9 | HTTP 200, 339,616 bytes |
| S13 | Node.js source at tag v26.13.0 | https://raw.githubusercontent.com/nodejs/node/v26.13.0/ + path | `deps/undici/src/package.json` (6,406 bytes), `deps/undici/src/lib/core/diagnostics.js` (6,575), `deps/undici/undici.js` (the bundle Node runs, 828,241), `lib/internal/util/debuglog.js` (12,538), `lib/internal/process/pre_execution.js` (29,504), `src/debug_utils.h` (7,892), `src/debug_utils.cc` (16,324), `src/node.cc` (63,148), `src/crypto/crypto_tls.cc` (80,026), `lib/net.js` (88,394), `lib/internal/tls/wrap.js` (56,019), `lib/internal/stream_base_commons.js` (7,687), `lib/internal/inspector/network_undici.js` (7,774), `lib/internal/http2/core.js` (120,681), `src/node_http2.cc` (134,750), `src/async_wrap.h` (12,578) | all HTTP 200 |
| S14 | undici source at tag v8.12.2 | https://raw.githubusercontent.com/nodejs/undici/v8.12.2/ + path | `docs/docs/api/Debug.md` (the "Debug" page of undici's docs, 3,349 bytes), `lib/core/diagnostics.js` and `package.json` (byte-identical to the S13 copies, checked with cmp) | all HTTP 200 |
| S15 | Local binary | /opt/node26/bin/node | `--version` v26.13.0; `process.versions.undici` 8.12.2; OpenSSL 3.5.9 | read-only |
| S16 | Node.js v26.13.0 trace events docs | https://nodejs.org/docs/v26.13.0/api/tracing.html | category list used in run 21 | HTTP 200, 93,170 bytes |
| S17 | Node.js v26.13.0 process docs | https://nodejs.org/docs/v26.13.0/api/process.html | `process.env`: "On Windows operating systems, environment variables are case-insensitive." | HTTP 200, 718,897 bytes |

Blocked: https://undici.nodejs.org/ (the rendered docs site) was refused by the sandbox egress proxy
(`CONNECT tunnel failed, response 403`), so its Debug page was read from its source file in the undici repo
at the bundled tag (S14) instead. api.github.com for nodejs/undici answered 403 "GitHub access to this
repository is not enabled for this session"; not needed after S14.

### 11.2 What the official docs say (part 1)

- NODE_DEBUG (S9): "`,`-separated list of core modules that should print debug information." NODE_DEBUG_NATIVE
  (S9): "`,`-separated list of core C++ modules that should print debug information." S9 lists no values for
  either. HIGH.
- util.debuglog (S10): output goes to stderr "similar to console.error()" when "the section name appears
  within the value of that environment variable"; line form `FOO 3245: hello from foo [123]`; "The section
  supports wildcard also": `NODE_DEBUG=foo*` enables `foo-bar`. So a wildcard exists, and `*` alone matches
  every section (S13 source below). HIGH.
- undici "Debug" page (S14 Debug.md): undici logs through `util.debuglog()` in three namespaces, `undici`,
  `fetch` and `websocket`; "the variable must be set before the process starts". Its own examples print the
  full URL: `UNDICI 16241: sending request to GET https://nodejs.org/en` and `received response to GET
  https://nodejs.org/en - HTTP 200`; `fetch` "mirrors the `undici` namespace". HIGH (docs show the URL path
  is printed; they do not mention query strings, headers or bodies).
- Proxy (S9, S11): fetch uses HTTP_PROXY, HTTPS_PROXY and NO_PROXY only when `NODE_USE_ENV_PROXY=1` (added
  v24.0.0) or `--use-env-proxy` (added v24.5.0) is set: "When enabled, Node.js parses the HTTP_PROXY,
  HTTPS_PROXY and NO_PROXY environment variables during startup, and routes requests through the specified
  proxy." HIGH (confirmed in source and by experiment, 11.4).

### 11.3 What the v26.13.0 source does (part 2)

Bundled undici: **8.12.2** (S13 `deps/undici/src/package.json` `"version": "8.12.2"`; S15
`process.versions.undici`). HIGH.

Where NODE_DEBUG is read (S13): `pre_execution.js` `setupDebugEnv()` calls
`initializeDebugEnv(process.env.NODE_DEBUG)` before any user code; `debuglog.js` turns the value into one
case-insensitive regex: regex characters escaped, `*` becomes `.*`, `,` becomes `$|^`, anchored `^...$`; an
empty value enables nothing. Sections are upper-cased before the test. So `UNDICI`, `Undici`, `u*`, `*ci`,
`f*` and `*` all enable a section; a value with spaces (`undici, fetch`) does not match ` fetch`. Each line
is written by `process.stderr.write(format('%s %s: %s\n', set, pid, msg))`. **Because the value is read once
at start-up, deleting `process.env.NODE_DEBUG` inside the program does not turn logging off: refusing to
start is the only in-process remedy.** HIGH (source).

undici's debug code (S13 `deps/undici/src/lib/core/diagnostics.js`, same text in the bundle
`deps/undici/undici.js` lines 2643 to 2826, and in S14): it subscribes to diagnostics_channel events when
`util.debuglog('undici').enabled || util.debuglog('fetch').enabled` (the `fetch` logger wins if both), and
for `websocket`. Exact format strings and what fills them:

| Event | Format string | Arguments | Carries the token? |
|---|---|---|---|
| `undici:client:beforeConnect` | `'connecting to %s%s using %s%s'` | host, `:port` if set, protocol, version | no (host only) |
| `undici:client:connected` | `'connected to %s%s using %s%s'` | same | no |
| `undici:client:connectError` | `'connection to %s%s using %s%s errored - %s'` | same + `error.message` | no (host, error text) |
| `undici:client:sendHeaders` | `'sending request to %s %s%s'` | method, **origin, path** | **yes: path is `/bot<TOKEN>/getUpdates` plus any query string** |
| `undici:request:headers` | `'received response to %s %s%s - HTTP %d'` | method, **origin, path**, status | **yes** |
| `undici:request:trailers` | `'trailers received from %s %s%s'` | method, **origin, path** | **yes** |
| `undici:request:error` | `'request to %s %s%s errored - %s'` | method, **origin, path**, `error.message` | **yes** |
| `undici:websocket:close` | `'closed connection to %s - %s %s'` | websocket.url, code, reason | (WebSocket only; not used) |

No format string in diagnostics.js prints request headers or the body. In undici a request's `path`
includes the query string, so a token in a query would print too. The only other debuglog sections in the
bundle are `undici:socks5` and `undici:socks5-proxy` (lines 11251, 11592), used only by a SOCKS5 proxy agent;
`NODE_DEBUG=undici` does not enable them (anchored match) but `*` or `undici*` would; they print host,
port and origin, not the path. HIGH (source).

Node's own JS sections fetch can reach (S13): `net` (`lib/net.js`: e.g. `'connect: attempting to connect to
%s:%d (addressType: %d)'`, `'connect: find host'`, `'createConnection'` with the connect options), `tls`
(`lib/internal/tls/wrap.js`: handshake and session events, `'%s _init'`, errors), `stream`
(`stream_base_commons.js`, `internal/streams/readable.js`: read and write state), `timer`. None of their
format strings takes a URL path, header or body; `net`'s `createConnection` line prints the connect options
object (host, port, servername), checked by experiment in 11.4. `http` and `http2` belong to `node:http` and
`node:http2`, which fetch does not use; Node itself warns that `NODE_DEBUG=http` or `http2` "can expose
sensitive data (such as passwords, tokens and authentication headers)" (`debuglog.js`
`emitWarningIfNeeded`, exact values `HTTP` and `HTTP2` only). HIGH (source and runs 09, 31 in 11.4).

HTTP/2 (S13 bundle): undici's connector sets `allowH2 = allowH2 != null ? allowH2 : true` (line 5772) and
offers ALPN `["http/1.1", "h2"]` (line 5791); an h2 connection goes through `require("node:http2")` (line
8638). So global fetch speaks HTTP/2 to any server that picks h2. The `http2` section's format strings
(`lib/internal/http2/core.js` `debugStream`, `debugSession`: "initiating request", "headers received",
"origin received: %j", ...) take no header value, and `src/node_http2.cc`'s Debug lines print stream ids,
frame types and sizes. HIGH (source and runs 29 to 36).

NODE_DEBUG_NATIVE (S13 `src/debug_utils.h`, `src/debug_utils.cc`, `src/node.cc`): read once per process
(`per_process::enabled_debug_list.Parse(nullptr)` in `InitializeOncePerProcessInternal`, before V8 starts).
Categories: every async provider type (TCPWRAP, TCPCONNECTWRAP, TLSWRAP, GETADDRINFOREQWRAP, ...) plus
BOOTSTRAP, CRYPTO, COMPILE_CACHE, CONTEXTIFY, DIAGNOSTICS, INSPECTOR_SERVER, INSPECTOR_CLIENT,
INSPECTOR_PROFILER, CODE_CACHE, NGTCP2, NGHTTP3, SEA, WASI, MODULE, MKSNAPSHOT, SNAPSHOT_SERDES, PERFETTO,
PERMISSION_MODEL, PLATFORM_MINIMAL, PLATFORM_VERBOSE, QUIC. Matching is a **substring** test per
comma-separated item (`available_category.find(wanted) != npos`, lower-cased): `tls` enables TLSWRAP, `a`
enables every category containing "a", and an **empty item (a leading comma, `,x`) enables every
category**; `*` matches nothing (no category contains `*`). The TLS layer's Debug lines in
`src/crypto/crypto_tls.cc` print counts and states only (`'Read %d bytes of cleartext output'`, `'Writing
%zu bytes, written = %d'`, `'Read %zd bytes from underlying stream'`), never the data. HIGH (source);
the other categories were checked by experiment (11.4: nothing of the request printed).

### 11.4 Local experiment with the real binary (part 3)

Set-up (scripts in the session scratchpad only, not committed): `/opt/node26/bin/node` v26.13.0 (S15).
A server on 127.0.0.1, port 0, started with no debug variable, logging what it received: `node:http`,
`node:https` with a throwaway self-signed certificate for IP 127.0.0.1 (trusted by the client through
`NODE_EXTRA_CA_CERTS`), or `node:http2` `createSecureServer` with HTTP/1.1 allowed. A fake HTTP proxy on
127.0.0.1 that logs the first request line it gets and answers 502 (it forwards nothing). A client that
reads a canary token from an environment variable (as the bot will) and makes three global fetch calls,
each a POST with `content-type: application/json`, header `x-canary: HEADERCANARYabc987` and body
`{"offset":0,"timeout":0,"canary":"BODYCANARYxyz123"}`:
- A: `/bot1234567890:CANARYcanaryCANARYcanary0123456789ab/getUpdates?canary=QUERYCANARY77`, answered 200
  with header `x-resp-canary: RESPHDRCANARY66` and a body holding `RESPBODYCANARY55`;
- B: the same path on a closed ephemeral port (connection refused). A first try with port 1 never
  connected: port 1 is on fetch's bad-port list (bundle line 2875 `badPorts`, line 14463
  `makeNetworkError("bad port")`); replaced by a freed ephemeral port;
- C: `/bot<TOKEN>/slow`, never answered, aborted by `AbortSignal.timeout(300)`.

Every client ran under `env -i` with only the variables named per run, so no real environment value could
appear and no proxy variable was set unless the run set it. stdout and stderr went to files, and every
other file the run wrote was searched too, for the six canaries and for the parts `1234567890`,
`getUpdates` and `/slow`. 38 runs; the table is the final full pass, 2026-12-01 21:24:11 to 21:24:30 UTC
(earlier passes from 21:19 gave the same results, apart from the port-1 fix to run B). "h1" = HTTP/1.1;
the server logged the HTTP version it saw (h2 runs: 2.0).

| Run | Variable or flag (child env) | Proto | Token path | Query | Body | Req. header | Resp. header/body | Notes |
|---|---|---|---|---|---|---|---|---|
| 01 | none | h1 | no | no | no | no | no | stderr empty |
| 02 | `NODE_DEBUG=undici` | h1 | **yes** (6 lines) | **yes** | no | no | no | lines below |
| 03 | `NODE_DEBUG=fetch` | h1 | **yes** | **yes** | no | no | no | prefix `FETCH` |
| 04 | `NODE_DEBUG=undici,fetch,net,http,tls,http2,stream,dns` | h1 | **yes** | **yes** | no | no | no | path only in `FETCH` lines |
| 05 | `NODE_DEBUG=*` | h1 | **yes** | **yes** | no | no | no | 201 lines |
| 06 | `NODE_DEBUG=UNDICI` | h1 | **yes** | **yes** | no | no | no | case-insensitive |
| 07 | `NODE_DEBUG=f*` | h1 | **yes** | **yes** | no | no | no | wildcard |
| 08 | `NODE_DEBUG=websocket` | h1 | **yes** (2 lines) | **yes** | no | no | no | `WEBSOCKET ...: sending request to POST ...`: a fetch, not a WebSocket |
| 09 | `NODE_DEBUG=net,http,tls,http2,stream,dns,timer,http_parser,module` | h1 | no | no | no | no | no | 106 lines NET, STREAM, TIMER, MODULE; NET prints host and port |
| 10 | `NODE_DEBUG=` (empty) | h1 | no | no | no | no | no | stderr empty |
| 38 | `NODE_DEBUG=` one space | h1 | no | no | no | no | no | stderr empty |
| 11 | `NODE_DEBUG_NATIVE=` all 91 category names | h1 | no | no | no | no | no | 88 KB of output |
| 12 | `NODE_DEBUG_NATIVE=,` | h1 | no | no | no | no | no | same volume as 11: the empty item enables every category |
| 13 | `NODE_DEBUG_NATIVE=*` | h1 | no | no | no | no | no | stderr empty: `*` enables nothing |
| 14 | `NODE_DEBUG=*` and `NODE_DEBUG_NATIVE=,` | h1 | **yes** | **yes** | no | no | no | from the FETCH lines only |
| 15 | none | https h1 | no | no | no | no | no | |
| 16 | `NODE_DEBUG=*` | https h1 | **yes** | **yes** | no | no | no | `https://127.0.0.1:<port>/bot<TOKEN>/...` |
| 17 | `NODE_DEBUG_NATIVE=` all names | https h1 | no | no | no | no | no | 108 KB, TLSWRAP lines are counts |
| 18 | `--trace-tls` | https h1 | no | no | no | no | no | records show `Content Type = ApplicationData (23)` and lengths only |
| 19 | `--tls-keylog=keylog.txt` | https h1 | no | no | no | no | no | writes TLS secrets to the file; warning "Using --tls-keylog makes TLS connections insecure by writing secret key material to file keylog.txt" |
| 20 | `--trace-env` | h1 | no | no | no | no | no | names only: `[--trace-env] get "S2_CANARY_TOKEN"` |
| 28 | `NODE_OPTIONS=--trace-env` | h1 | no | no | no | no | no | same as 20: NODE_OPTIONS carries the flag |
| 21 | `--trace-event-categories=v8,node,node.async_hooks,node.http,node.net.native,node.dns.native,node.environment,node.console,node.perf,node.bootstrap` | h1 | no | no | no | no | no | trace file 130 KB, no canary |
| 22 | `--experimental-network-inspection` (no inspector attached) | h1 | no | no | no | no | no | stderr empty |
| 23 | `--report-uncaught-exception --report-dir=.` and an uncaught error | h1 | **yes, in the report file** | no | no | no | no | `"S2_CANARY_TOKEN": "1234567890:CANARY..."` under environmentVariables; stderr clean |
| 24 | `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, `https_proxy` = fake proxy | h1 | no | no | no | no | no | proxy got 0 connections, server got the requests: **fetch ignores proxy variables by default** |
| 25 | `NODE_USE_ENV_PROXY=1` + proxy variables | h1 | **yes, at the proxy** | **yes** | no | no | no | proxy's first line: `POST http://127.0.0.1:<port>/bot1234567890:CANARY.../getUpdates?canary=QUERYCANARY77 HTTP/1.1` |
| 26 | `NODE_USE_ENV_PROXY=1` + proxy variables | https | no | no | no | no | no | proxy saw only `CONNECT 127.0.0.1:<port> HTTP/1.1` |
| 27 | `--use-env-proxy` + proxy variables | h1 | **yes, at the proxy** | **yes** | no | no | no | same as 25 |
| 29 | none | h2 | no | no | no | no | no | server saw HTTP 2.0 |
| 30 | `NODE_DEBUG=undici` | h2 | **yes** | **yes** | no | no | no | `connected to 127.0.0.1:<port>:<port> using https:h2` |
| 31 | `NODE_DEBUG=http2` | h2 | no | no | no | no | no | Node's warning "Setting the NODE_DEBUG environment variable to 'http2' can expose sensitive data ..." |
| 32 | `NODE_DEBUG=*` | h2 | **yes** | **yes** | no | no | no | |
| 33 | `NODE_DEBUG_NATIVE=` all names | h2 | no | no | no | no | no | 111 KB |
| 34 | `NODE_DEBUG_NATIVE=,` | h2 | no | no | no | no | no | |
| 35 | `--trace-tls` | h2 | no | no | no | no | no | |
| 36 | `NODE_DEBUG=websocket` | h2 | **yes** | **yes** | no | no | no | |
| 37 | `NODE_DEBUG=fetch` + `--import` of a preload that deletes `NODE_DEBUG` and `NODE_DEBUG_NATIVE` from `process.env` | h1 | **yes** | **yes** | no | no | no | the preload saw the variable gone, the lines still printed: **scrubbing inside the process is too late** |

The complete stderr of run 02 (canary token; pid and ports vary). Under `fetch` (or `*`) the prefix is
`FETCH`; under `websocket` only the connecting, connected and "sending request to" lines appear:

```
UNDICI 2607: connecting to 127.0.0.1:39377:39377 using http:undefined
UNDICI 2607: connected to 127.0.0.1:39377:39377 using http:h1
UNDICI 2607: sending request to POST http://127.0.0.1:39377/bot1234567890:CANARYcanaryCANARYcanary0123456789ab/getUpdates?canary=QUERYCANARY77
UNDICI 2607: received response to POST http://127.0.0.1:39377/bot1234567890:CANARYcanaryCANARYcanary0123456789ab/getUpdates?canary=QUERYCANARY77 - HTTP 200
UNDICI 2607: trailers received from POST http://127.0.0.1:39377/bot1234567890:CANARYcanaryCANARYcanary0123456789ab/getUpdates?canary=QUERYCANARY77
UNDICI 2607: connecting to 127.0.0.1:36559:36559 using http:undefined
UNDICI 2607: connection to 127.0.0.1:36559:36559 using http:undefined errored - connect ECONNREFUSED 127.0.0.1:36559
UNDICI 2607: request to POST http://127.0.0.1:36559/bot1234567890:CANARYcanaryCANARYcanary0123456789ab/getUpdates?canary=QUERYCANARY77 errored - connect ECONNREFUSED 127.0.0.1:36559
UNDICI 2607: sending request to POST http://127.0.0.1:39377/bot1234567890:CANARYcanaryCANARYcanary0123456789ab/slow
UNDICI 2607: request to POST http://127.0.0.1:39377/bot1234567890:CANARYcanaryCANARYcanary0123456789ab/slow errored - The operation was aborted due to timeout
```

What the runs show (HIGH, observed on v26.13.0):
- The token prints on every request outcome: success, a connection that never opened (the `request to
  ... errored` line, run B) and a timeout. Telegram being unreachable does not stop the leak.
- The `websocket` section alone also prints fetch's "sending request to" line (diagnostics.js wires the
  client events to the websocket logger when only `websocket` is on). A rule that refuses only `undici`
  and `fetch` would miss it.
- Query strings print (path = `url.pathname + url.search`, bundle line 15140). This is not specific to
  Telegram: any fetch whose URL holds a secret (for example an RPC URL with an API key in the query) prints
  it the same way.
- No body, request header, response header or response body canary appeared in any run, in any file.
- Fetch offered ALPN `http/1.1, h2` (run 18's ClientHello); with an h2 server it used HTTP/2 and printed
  the same lines. Whether api.telegram.org picks h2 does not change the verdict.
- The host appears with the port twice (`127.0.0.1:39377:39377`): a cosmetic quirk of undici 8.12.2.

### 11.5 Other variables and flags that expose request data (26.13.0)

| Variable or flag | Effect on the token | Source | Confidence |
|---|---|---|---|
| `NODE_USE_ENV_PROXY=1`, `--use-env-proxy` | fetch then follows HTTP_PROXY, HTTPS_PROXY, NO_PROXY. For an `http://` URL the proxy receives the full URL with the token; for `https://` only `CONNECT host:port` (a proxy that intercepts TLS sees everything: S11 "Proxy security considerations"). Off by default | S9, S11, S13 `pre_execution.js` `setupHttpProxy`; runs 24 to 27 | HIGH |
| `--report-uncaught-exception`, `--report-on-signal`, `--report-on-fatalerror` (and `process.report`) | the diagnostic report includes `environmentVariables`, so a token held in an environment variable is written to the report file; `--report-exclude-env` leaves them out | S9 (`--report-exclude-env`); run 23 | HIGH |
| `--tls-keylog=file` | writes TLS key material; with a packet capture the whole request (path with token) can be decrypted | S9 ("can be used by software (such as Wireshark) to decrypt the TLS traffic"); run 19 (file written, warning) | HIGH |
| `--inspect`, `--inspect-brk`, `--inspect-wait`, `--inspect-port` | open a debugger: whoever attaches can read any value in the process. With `--experimental-network-inspection` too, undici's requests are sent to the debugger as `Network.requestWillBeSent` with `url` = origin + path and the request headers. `--experimental-network-inspection` is not in S9's list of flags allowed in NODE_OPTIONS, so it can only come from the command line; the `--inspect*` flags are allowed there | S9; S13 `lib/internal/inspector/network_undici.js` (lines 73 to 86); not run (it would open a port) | HIGH (docs, source); MEDIUM (not run) |
| SIGUSR1 | on POSIX it can start the inspector in a running process unless `--disable-sigusr1` (added v23.7.0, v22.14.0) is set; needs the right to signal the process | S9 `--disable-sigusr1`, `--inspect-port` | HIGH (docs); outside S2: such a user can already read `/proc/<pid>/environ` |
| `--require`, `--import`, `--experimental-loader` | run any code before the bot, for example a diagnostics_channel subscriber that prints every request | S9; run 37 shows a preload runs before the main module | HIGH |
| `--heapsnapshot-signal`, `--heapsnapshot-near-heap-limit` | a heap snapshot holds the process's strings, so very likely the token | S9 (flags); not run | UNVERIFIED (inference) |
| `--trace-env`, `--trace-env-js-stack`, `--trace-env-native-stack` | names only, "The values are not printed" | S9; runs 20, 28 | HIGH |
| `--trace-tls` | handshake trace; application data only as type and length | S9; runs 18, 35 | HIGH |
| `--trace-events-enabled`, `--trace-event-categories` | no request data in the trace file for fetch | S9, tracing docs; run 21 | HIGH for the categories tested |
| `--experimental-network-inspection` without an inspector | prints nothing | run 22 | HIGH |
| `NODE_OPTIONS` | carries the flags above except `--experimental-network-inspection`: S9's allow-list (read 2026-12-01) includes `--inspect`, `--inspect-brk`, `--inspect-port`, `--inspect-wait`, `--require`, `--import`, `--experimental-loader`, `--report-uncaught-exception`, `--report-on-signal`, `--tls-keylog`, `--use-env-proxy`, `--heapsnapshot-signal`, `--heapsnapshot-near-heap-limit`, `--trace-env`, `--trace-tls` | S9; run 28 | HIGH |

### 11.6 Conclusions for 8g

(a) Verdict, per variable:
- `NODE_DEBUG`: **the token leaks** to stderr whenever the value enables `undici`, `fetch` or `websocket`:
  any letter case, alone or in a comma list, or through a wildcard that matches (`*`, `f*`, `u*`, `w*`,
  `*ci`, ...). Full origin, path and query on every request, on success, refusal and timeout, over
  HTTP/1.1, HTTPS and HTTP/2. Headers and bodies never. Node's own sections (`net`, `http`, `http2`,
  `tls`, `stream`, `dns`, `timer`, `module`) printed no path for fetch. Deleting the variable inside the
  process does not help (read once at start-up). HIGH (source, undici docs, 17 NODE_DEBUG runs).
- `NODE_DEBUG_NATIVE`: **no leak found**: with every category on (by name and via `,`) over HTTP/1.1,
  HTTPS and HTTP/2, no path, query, header or body appeared; the TLS and http2 native lines print counts and
  ids. HIGH for the paths tested, MEDIUM as a general claim (not every native path was exercised, see
  (e)). It still dumps internals; refuse it anyway, as S2 says (nothing needs it).
- Proxy variables: ignored by fetch by default (HIGH). With `NODE_USE_ENV_PROXY=1` or `--use-env-proxy`,
  traffic goes through the proxy; for `https://api.telegram.org` the proxy sees only the host unless it
  intercepts TLS.
- Other flags that put the token where it does not belong: `--report-*` (file), `--tls-keylog` (file of
  keys), `--inspect*` (debugger), preload flags (any code). All can come in through `NODE_OPTIONS`.

(b) Recommended start-up rule (first thing in the entry point: before reading the token, before any
fetch, before the first log write; exit non-zero with a message that names the variable but never prints
its value):
1. Refuse if `NODE_DEBUG` is set and non-empty, whatever the value (whitespace included). Do not parse the
   value: Node's own matcher has wildcards and case folding, and a value without `undici` (`*`, `f*`,
   `websocket`) still leaks.
2. Refuse if `NODE_DEBUG_NATIVE` is set and non-empty, whatever the value (its matcher is a substring test;
   `,` enables everything).
3. Refuse if `NODE_OPTIONS` is set and non-empty. It can carry `--inspect*`, `--require`/`--import`,
   `--report-*`, `--tls-keylog`, `--use-env-proxy`, `--heapsnapshot-*`; the bot needs none. A needed flag
   (for example a heap size) goes on the start command instead, covered by rule 5.
4. Refuse if `NODE_USE_ENV_PROXY` is set and non-empty, unless the owner later decides to run through a
   proxy (that would be a recorded decision, not a default).
5. Refuse if `process.execArgv` holds anything outside an exact allow-list of the flags the bot's own start
   command uses (probably none), so the same flags given on the command line are caught. As a second
   check, refuse if `require('node:inspector').url()` is not `undefined`.
6. Read the variables as `process.env.NAME`. S17: "On Windows operating systems, environment variables
   are case-insensitive", so on the owner's PC this also catches `node_debug`; on Linux Node reads only
   the exact upper-case names (S13: `process.env.NODE_DEBUG`, `SafeGetenv("NODE_DEBUG_NATIVE")`), so
   lower-case variants do nothing there. Windows not tested here, see (e).
7. Apply the rule to every entry point that can make a network call (the bot, any owner CLI that calls
   Telegram or an RPC), not only the Telegram transport: the leak covers every fetch.

(c) What the canary test should assert (each case spawns the real entry point as a child process with an
environment built from scratch, the canary token `1234567890:CANARYcanaryCANARYcanary0123456789ab`, and
the Telegram base URL pointed at a local 127.0.0.1 server that counts requests):
1. For `NODE_DEBUG` in {`undici`, `fetch`, `websocket`, `UNDICI`, `*`, `f*`, `net`, `x`, one space} and
   `NODE_DEBUG_NATIVE` in {`,`, `tls`, `*`, `x`}, plus `NODE_OPTIONS=--trace-env`, `NODE_USE_ENV_PROXY=1`
   and an execArgv flag outside the allow-list: the child exits non-zero with the refusal code; stdout and
   stderr name the variable; neither contains the token, its part after the colon, or the variable's value
   (use a distinctive value such as `undici,CANARYVALUE*` to check the value is not echoed); the local
   server received zero requests.
2. A positive control that is not the bot: a minimal fetch script run under `NODE_DEBUG=fetch` against the
   same local server must print the canary path to stderr. If a Node upgrade makes this control fail, the
   test fails and this note is redone; the suite never silently passes on a changed runtime.
3. A baseline: with none of the variables set, the bot starts, makes its first poll to the local server,
   and stdout and stderr contain no canary.
4. The test asserts `process.version === 'v26.13.0'` (the pinned runtime), so any Node change forces a
   fresh look.

(d) Proposed VERIFIED_FACTS.md rows (source key [tg8g] = this file):

| Fact | Value | Source | Checked | Confidence |
|---|---|---|---|---|
| NODE_DEBUG and fetch (Node v26.13.0, undici 8.12.2) | Sections `undici`, `fetch`, `websocket` print `sending request to <METHOD> <origin><path>`, `received response to ... - HTTP <n>`, `trailers received from ...`, `request to ... errored - <message>`; path includes the query, so the Telegram token prints on every request (success, refused, timeout; HTTP/1.1 and HTTP/2). Headers and bodies are not printed. Matching: case-insensitive, comma list, `*` wildcard; read once at start-up (deleting it later does not stop it). Node's `net`, `http`, `http2`, `tls`, `stream`, `dns`, `timer`, `module` printed no path for fetch | https://raw.githubusercontent.com/nodejs/node/v26.13.0/deps/undici/src/lib/core/diagnostics.js, .../lib/internal/util/debuglog.js, .../lib/internal/process/pre_execution.js; https://raw.githubusercontent.com/nodejs/undici/v8.12.2/docs/docs/api/Debug.md; https://nodejs.org/docs/v26.13.0/api/util.html; [tg8g] s.11.4 runs | 2026-12-01 | HIGH |
| NODE_DEBUG_NATIVE (Node v26.13.0) | `,`-separated, per-item substring match (lower-case): `,` (empty item) enables every category, `*` none; read once per process. With all categories on, fetch over HTTP/1.1, HTTPS and HTTP/2 printed no path, query, header or body; native TLS and http2 lines print counts and ids | https://raw.githubusercontent.com/nodejs/node/v26.13.0/src/debug_utils.cc, .../src/debug_utils.h, .../src/crypto/crypto_tls.cc, .../src/node_http2.cc; https://nodejs.org/docs/v26.13.0/api/cli.html; [tg8g] s.11.4 runs 11-13, 17, 33-34 | 2026-12-01 | HIGH for the paths tested; MEDIUM in general |
| fetch and proxy variables (Node v26.13.0) | HTTP_PROXY, HTTPS_PROXY, NO_PROXY ignored unless `NODE_USE_ENV_PROXY=1` or `--use-env-proxy`; then an `http://` request's full URL goes to the proxy, an `https://` request only `CONNECT host:port` | https://nodejs.org/docs/v26.13.0/api/cli.html, https://nodejs.org/docs/v26.13.0/api/http.html (Built-in Proxy Support); pre_execution.js `setupHttpProxy`; [tg8g] s.11.4 runs 24-27 | 2026-12-01 | HIGH |
| fetch protocol (undici 8.12.2 in Node v26.13.0) | `allowH2` defaults to true; ALPN offers `http/1.1` and `h2`, the server picks; h2 runs on `node:http2` | https://raw.githubusercontent.com/nodejs/node/v26.13.0/deps/undici/undici.js (lines 5772, 5791, 8638); [tg8g] s.11.4 runs 18, 29 | 2026-12-01 | HIGH (api.telegram.org's choice UNVERIFIED) |
| Node flags that expose a token (v26.13.0) | `--report-*` writes environment variables (token included) to the report file unless `--report-exclude-env`; `--tls-keylog` writes TLS secrets; `--inspect*` opens a debugger (with `--experimental-network-inspection` it gets fetch URLs and request headers); preload flags run any code; `--trace-env` prints names only; `--trace-tls` and trace events showed no request data; all but `--experimental-network-inspection` are allowed in NODE_OPTIONS | https://nodejs.org/docs/v26.13.0/api/cli.html; .../lib/internal/inspector/network_undici.js; [tg8g] s.11.4 runs 18-23, 28, 35-37 | 2026-12-01 | HIGH (runs, docs); `--inspect` path MEDIUM (source only); heap snapshots UNVERIFIED |
| Node.js v26.13.0 release | 2026-10-28, LTS "Lithium", bundles undici 8.12.2 and OpenSSL 3.5.9; tag commit 18b32a3b1552e199a01f1a8d9fd64aa756d3b75b | https://nodejs.org/dist/index.json; deps/undici/src/package.json at the tag; `git ls-remote`; local binary | 2026-12-01 | HIGH |

(e) UNVERIFIED (and what would confirm each):
1. Whether api.telegram.org negotiates h2 with Node's fetch (the host is blocked here). The verdict holds
   either way (h1 and h2 both leak). Confirm: from the VPS or the owner's PC, `curl -sv --http2
   https://api.telegram.org/ -o /dev/null` and read the ALPN line (no token needed).
2. The rendered undici docs site (undici.nodejs.org, blocked by the sandbox proxy). Its Debug page was read
   from its source file at the bundled tag (S14). Confirm: open the site's Debug page from an unrestricted
   machine and compare.
3. NODE_DEBUG_NATIVE on paths not exercised: a DNS lookup of a real host name (GETADDRINFOREQWRAP, c-ares),
   TLS certificate errors, proxy paths. Source suggests host names and counts only. Confirm: rerun the
   scratch experiment with a hosts-file name and with an untrusted certificate.
4. `--inspect` plus `--experimental-network-inspection` sending URL and headers to a debugger: source only.
   Confirm: run with `--inspect=127.0.0.1:0` and a DevTools-protocol client, enable Network, and look for
   `Network.requestWillBeSent` with the canary URL.
5. Heap snapshot flags capturing the token: inference. Confirm: `--heapsnapshot-signal=SIGUSR2` with a
   canary, send the signal, search the snapshot file.
6. Windows: that `process.env.NODE_DEBUG` also sees `node_debug`, and that Node on Windows reads it the same
   way. Confirm: on the owner's PC, PowerShell `$env:node_debug='fetch'` and run the canary test.
7. Any other Node or undici version: all of this is for v26.13.0 with undici 8.12.2 only. The canary
   test's positive control (c.2) and version assertion (c.4) are what catch a change.
