# Chat client contract

What a chat client (an SDK, or `@amazon-ivs/chat-messaging` pointed at LVS) must implement to talk to LVS chat as the server code in this repository stands. `@connorhoehn/lvs-client`'s `LvsChatClient` implements it (section 9), and `test/chat-client-sdk.test.js` runs that client against the server code in process. The wire format follows AWS IVS Chat: PascalCase JSON frames over one WebSocket per channel. Everything here is taken from `src/chat/chatWsServer.js`, `src/chat/ChatHub.js`, `src/chat/chatLimits.js`, `src/chat/messageReview.js`, `src/chat/moderationLog.js` and the chat routes in `src/api/channels/`.

## 1. Getting a token

`POST /api/channels/:arn/chat-tokens` (IVS `CreateChatToken`). Note the path is `chat-tokens`, not `chat/tokens`.

- Credential: `Authorization: Bearer $ADMIN_TOKEN` only. This is a server-side call; your backend mints the token and hands it to the browser. No admin token configured on the server → 500; wrong or missing credential → 401; unknown channel → 404.
- Body: `{ userId, capabilities?, attributes?, sessionDurationInMinutes? }`
  - `userId` (string, required, 1 to 128 characters counted as UTF-16 code units, i.e. JavaScript `length`) becomes the token's `sub` and the sender's `UserId`. Longer → 400 (`userId exceeds 128 characters`): it is the same limit `DISCONNECT_USER` puts on the `UserId` it targets (section 4) and the IVS `UserId` limit, so every user who can chat can also be disconnected.
  - `capabilities`: any of `SEND_MESSAGE`, `DELETE_MESSAGE`, `DISCONNECT_USER`, `VIEW_MESSAGES`. `VIEW_MESSAGES` is always added. An unknown name → 400.
  - `attributes`: an object, sent as `Sender.Attributes` on this user's messages.
  - `sessionDurationInMinutes`: positive integer, default 60, clamped to `LVS_CHAT_TOKEN_MAX_SESSION_MINUTES` (default 180). Anything else → 400.
- Response: `{ token, sessionExpirationTime, tokenExpirationTime }` (both times are the same ISO-8601 instant).
- The token is an RS256 JWT with `aud: "chat"`, scoped to that one channel ARN. Rate limit: profile `token.chat` (failed attempts are limited per address; the admin token itself is exempt).

A token cannot be refreshed in place. Mint a new one before `tokenExpirationTime` and reconnect with it.

## 2. Connecting

```
WS /api/channels/<url-encoded arn>/chat/socket
Sec-WebSocket-Protocol: lvs.chat.v1, lvs.bearer.<chat token>
```

The token can reach the server three ways, checked in this order:

1. `Authorization: Bearer <chat token>`, for clients that can set headers on a WebSocket (Node's `ws` package and built-in `WebSocket`, server-side proxies).
2. **Subprotocol** (works everywhere, browsers included): offer two subprotocols, the fixed name `lvs.chat.v1` and an entry `lvs.bearer.<chat token>` — `new WebSocket(url, ['lvs.chat.v1', 'lvs.bearer.' + token])`. A JWT is made of characters a subprotocol may contain, so it needs no encoding. The server selects (echoes in the response's `Sec-WebSocket-Protocol`) only `lvs.chat.v1`, never the token entry, and does not log the header. A token entry offered without `lvs.chat.v1` is refused with 400, because a browser fails a handshake whose response selects none of the offered protocols.
3. `?token=<chat token>`, accepted only when the server runs with `LVS_LEGACY_QUERY_TOKEN_ENABLED=true` (off by default); with the flag off a `?token=` is refused with 401. Avoid it: the token ends up in proxy and access logs.

The stage socket (`WS /api/channels/:arn/ws`) has no equivalent: its token travels in the first frame (`subscribe-channel`), so it needs no subprotocol.

The upgrade is refused with a bare HTTP status (no body) when:

| Status | Cause |
|---|---|
| 400 | A `lvs.bearer.` subprotocol entry without `lvs.chat.v1` |
| 401 | No token; a token that does not verify (bad signature, expired, not minted by LVS); `?token=` with the legacy flag off |
| 401 | A verified token whose type LVS cannot tell: an unknown `aud`, or an `aud: chat` token with a `role` claim or no chat capability (cannot happen for tokens from the route above, which always carry `VIEW_MESSAGES`). A token without a chat capability is not a chat token at all, so it is refused here as unauthenticated rather than forbidden |
| 403 | A valid LVS stage (participant) token (`aud: stage`, or a token without `aud` that carries a media `role`) |
| 403 | The token was minted for a different channel than the ARN in the URL |

Browsers (and Node's built-in `WebSocket`) do not expose the status of a refused upgrade: the client sees an error and a close with code 1006, the same as a dropped connection. Only clients that can read the status (the `ws` package reports `Unexpected server response: 401`) can tell a refused token from a network failure. A client can detect the 403 cases itself before connecting, because the token's claims are readable: `aud` other than `chat`, an `arn` claim that differs from the channel, or an `exp` in the past.

After the upgrade the server may still close the socket at once:

- `4003` if the user is banned from the channel. The ban is checked after the upgrade, so the socket opens first and the close follows.
- `1011` if the subscription failed for another reason (for example a Redis error during the ban lookup).

Do not retry 401/403 upgrades with the same token.

## 3. What arrives on connect

In this order, before any live traffic is guaranteed:

1. **History**: up to the 50 most recent `MESSAGE` frames, oldest first, each exactly as it was delivered (see `MESSAGE` below). Deleted messages have been removed from history and are not replayed; nothing marks the end of the replay. History needs Redis; without it nothing is replayed.
2. **Current pin**: if a message is pinned, one `EVENT` frame with `EventName: "chat:pinned"`, the same frame connected clients got when it was pinned.
3. **Viewer count**: if the pod already knows the channel's audience, one `EVENT` frame with `EventName: "viewer-count:changed"` (section 5).

Clients should de-duplicate on `Id`: a live frame and its history copy can both arrive around the moment of connecting.

A client may send as soon as the socket is open. Frames that arrive while the history and the pin are still being sent are held and handled, in arrival order, right after the pin (so the replay always comes first and a message sent in that window arrives after it). At most 32 frames are held; each one past that is answered with `ERROR 429` (`too many frames before the history replay finished`) and dropped. A socket that closes during the replay is unsubscribed at once.

## 4. Client → server actions

Each frame is a JSON object with `Action` (case-insensitive) and an optional `RequestId` (string, at most 128 characters). The server echoes `RequestId` on an `ERROR` it sends for that action and on the resulting `MESSAGE`. A frame larger than the frame limit (`CHAT_MAX_PAYLOAD_BYTES`, default 8192 bytes) closes the socket with `1009` before it is parsed.

| Action | Capability | Fields and limits |
|---|---|---|
| `SEND_MESSAGE` | `SEND_MESSAGE` | `Content`: string, at most 500 code points (`CHAT_MAX_MESSAGE_LENGTH`; one emoji is one character); missing means empty. `Attributes`: optional object, at most 10 entries (`CHAT_MAX_ATTRIBUTES`) and 1024 bytes of keys plus values (`CHAT_MAX_ATTRIBUTES_BYTES`, non-string values counted as their JSON). |
| `DELETE_MESSAGE` | `DELETE_MESSAGE` | `Id`: required string, at most 128 characters. `Reason`: optional string, at most 256 code points (`CHAT_MAX_REASON_LENGTH`). |
| `DISCONNECT_USER` | `DISCONNECT_USER` | `UserId`: required string, at most 128 characters. `Reason`: optional, as above. Any holder of the capability may disconnect any user, including another moderator. |

Send limits on `SEND_MESSAGE` (per user per channel, shared by every pod through Redis; per pod in memory when Redis is down): a token bucket of 5 messages (`CHAT_SEND_BURST`) refilled at one per second (`CHAT_SEND_REFILL_MS`), plus slow mode when it is on (section 6). Moderators (a token with `DELETE_MESSAGE` or `DISCONNECT_USER`) are exempt from slow mode but not from the bucket. A refused send consumes nothing.

There is no acknowledgement frame for a successful action: success is the broadcast frame (`MESSAGE`, `MESSAGE_DELETED`, `USER_DISCONNECTED`) arriving, including on the sender's own socket. Match a sent message by its `RequestId`. `MESSAGE_DELETED` and `USER_DISCONNECTED` do not carry the `RequestId`; match them by `Id` and `UserId`. An action's `ERROR` does carry it (when it was a string of at most 128 characters).

## 5. Server → client frames

### MESSAGE

```json
{ "Type": "MESSAGE", "Id": "<24 hex>", "RequestId": "<sender's, if given>",
  "Sender": { "UserId": "alice", "Attributes": { } },
  "Content": "hi", "Attributes": { }, "SendTime": "2026-11-10T12:00:00.000Z" }
```

`Sender.Attributes` are the attributes in the sender's chat token. `RequestId` is absent when the sender gave none. When the channel has a message review handler, `Content` and `Attributes` are what the handler returned (it may rewrite them).

### MESSAGE_DELETED

```json
{ "Type": "MESSAGE_DELETED", "Id": "<deleted message Id>", "Reason": "", "DeleteTime": "<ISO-8601>" }
```

`Reason` is always present (`""` when none was given). Remove the message from the UI.

### USER_DISCONNECTED

```json
{ "Type": "USER_DISCONNECTED", "UserId": "bob", "Reason": "", "DisconnectTime": "<ISO-8601>" }
```

Sent to everyone in the channel, the disconnected user included; then that user's sockets on every pod are closed with `4001`. The close reason is `disconnected by admin` on the pod that handled the action and the moderator's `Reason` (or `disconnected by admin` when none) on the other pods. A close frame holds at most 123 bytes of reason, so a longer `Reason` is cut to fit, on a whole UTF-8 character; read the full reason from this frame, not from the close. Should the close itself fail, the socket is terminated (the client sees 1006), so a disconnected user can never keep a socket that sends.

Bans send no frame to the channel: the banned user's sockets are closed with `4003` and nobody else is told.

### EVENT

IVS's `SendEvent` frame shape: `{ Type: "EVENT", Id, EventName, Attributes, SendTime }`, where `Attributes` is a string-to-string map. Today the chat socket carries four event names:

`chat:pinned` (a message was pinned, or the current pin replayed on connect):

| Attribute | Value |
|---|---|
| `MessageId` | the pinned message's `Id` |
| `Content` | its `Content` |
| `SenderUserId` | its `Sender.UserId` |
| `SenderAttributes` | its `Sender.Attributes` as a JSON string |
| `MessageAttributes` | its `Attributes` as a JSON string |
| `MessageSendTime` | its `SendTime` |
| `PinTime` | when it was pinned (also the frame's `SendTime`) |

`chat:unpinned`: `Attributes: { MessageId, Reason }`, `Reason` is `UNPINNED` (a moderator unpinned it) or `MESSAGE_DELETED` (the pinned message was deleted, which unpins it).

`server:going-away`: the pod is draining. `Attributes: { Reason: "draining", Reconnect: "true", RetryAfterMs: "1000" }` (strings, as IVS event attributes are). The socket stays open and keeps delivering frames until the drain closes it with `1001` (section 7). Wait `RetryAfterMs` plus random jitter, then close the socket and reconnect: the load balancer has already taken the pod out of rotation, so the new socket lands on another one.

`viewer-count:changed`: the channel's cluster-wide viewer count (WebRTC viewers plus an estimate of HLS viewers). `Attributes: { ViewerCount: "1230", Approximate: "true" }`, strings as IVS event attributes are; `SendTime` is when the count was taken. Sent once on connect when the pod knows the count, then at most about every 2 seconds (`LVS_VIEWER_COUNT_INTERVAL_MS`) and only when it changed. From 1000 viewers up the count is rounded to three significant figures, `Approximate` is `"true"`, and a frame is sent only when the count moves by at least one rounding step. Each pod pushes it to its own sockets; it does not go through the chat bus, is not stored and is not in history. `LvsChatClient` surfaces it as `viewerCountChanged` and `viewerCount`.

There is one pin per channel; a new pin replaces the old one without a `chat:unpinned` frame. Unknown `EventName` values should be ignored. `POST /:arn/chat/events` does not reach this socket: it publishes a `chat:event` frame on the stage socket (`WS /api/channels/:arn/ws`).

### ERROR

```json
{ "Type": "ERROR", "RequestId": "<if the request had a usable one>", "ErrorCode": 429,
  "ErrorMessage": "message rate limit exceeded", "RetryAfterMs": 840 }
```

| ErrorCode | Causes |
|---|---|
| 400 | The frame is not JSON or not a JSON object (`invalid json`); unknown or missing `Action`; a field breaks the limits in section 4 (wrong type, too long, too many attributes, missing `Id`/`UserId`) |
| 403 | The token lacks the capability for the action (`capability denied`) |
| 406 | The channel's message review handler refused the message (or its fallback result was `DENY`). Nothing was stored or delivered; only the sender is told |
| 429 | Send bucket empty (`message rate limit exceeded`), slow mode (`slow mode is on; wait before sending again`), more than 32 of the sender's messages waiting for the review handler on this pod, or the connection limit (below). The first two carry `RetryAfterMs`: wait at least that long before sending again |
| 500 | Anything else that failed while handling the action. This includes a banned user who still has an open socket and sends (`User is banned from this channel`): the ban closes their sockets, so this is only seen in the moment around a ban |

The connection limit: a user may hold 5 sockets per channel per pod (`CHAT_MAX_CONNECTIONS_PER_USER`). When a sixth opens, the oldest gets `ERROR 429` (`connection limit of 5 per user reached; ...`, no `RetryAfterMs`) and is then closed with `4029`. The newest connection stays.

## 6. Slow mode

A channel owner sets a minimum interval between two messages from the same user with `PUT /:arn/chat/slow-mode` (section 8), 0 to 3600 seconds. It applies on every pod from the next send. A user who sends too soon gets `ERROR 429` with `RetryAfterMs` set to the time left. Users whose token has `DELETE_MESSAGE` or `DISCONNECT_USER` are exempt. Clients are not notified when slow mode changes; read it with `GET /:arn/chat/slow-mode` if the UI needs to show it. That route does not accept a chat token (see **read** in section 8), so a chat-only client learns about slow mode from the `429` refusals unless the app also holds a stage token, a playback token or the stream key.

## 7. Close codes and reconnecting

| Code | Meaning | Reconnect? |
|---|---|---|
| 4001 | Disconnected by a moderator (`DISCONNECT_USER`, HTTP DisconnectUser, or the admin chat-user disconnect). The `USER_DISCONNECTED` frame for this user arrives just before and carries the moderator's reason | No automatic reconnect. The token still works, so a deliberate reconnect is possible; leave that to the user or the app |
| 4003 | Banned (on connect, or when the ban was issued) | No. Every reconnect is closed with 4003 until the ban is lifted or expires |
| 4029 | Too many sockets for this user on this channel; a newer one replaced this one | No. Another tab or client of the same user is now connected |
| 1009 | A frame exceeded the frame size limit | No automatic resend of the same frame. Fix the client; reconnecting is fine |
| 1011 | Server error while subscribing the socket | Yes, with exponential backoff and jitter |
| 1001 | The pod is draining (after the `server:going-away` EVENT, section 5) | Yes, promptly: after what is left of the `RetryAfterMs` wait, or a short random delay (up to a few hundred ms) without the notice. Not the exponential backoff |
| 1005 / 1006 | Closed without a status or the connection dropped | Yes, with backoff. On reconnect, history is replayed again (de-duplicate on `Id`) |

A 401 or 403 on the upgrade means the token is wrong, expired or for another channel: mint a new token rather than retrying. Where the status is not visible (browsers, section 2), retry a failed upgrade with backoff and a freshly minted token, and give up after a bounded number of attempts.

On SIGTERM the pod drains (`src/server.js`, `src/cluster/lifecycle.js`) at the same points as the stage socket: every chat socket gets the `server:going-away` EVENT when the drain starts, and is closed with `1001` (`server going away`) when the drain wait ends, before the process exits.

## 8. HTTP control plane

All paths are under `/api/channels/:arn` with the ARN URL-encoded. These act through Redis and the chat bus, so any pod answers them (they are not redirected to the channel owner). Errors are JSON `{ error }`.

Credentials used below:

- **owner**: the admin token, the service token (`LVS_SERVICE_TOKEN`) or this channel's stream key. A participant (stage) token, a chat token or another channel's stream key → 403; none → 401; unknown channel → 404.
- **moderator**: owner, or a chat token for this channel carrying `DELETE_MESSAGE` or `DISCONNECT_USER`.
- **publisher**: the admin token, the channel's stream key, or a publisher stage token for the channel.
- **read**: the admin token, this channel's stream key, a stage (participant) token for the channel, or a playback token for it. Not a chat token: `channelAuth` (`src/auth/channelAuth.js`) accepts stage tokens only and answers 403 to a chat token.

Rate limits: routes marked `chat.ban` share that budget (300 a minute per verified identity, 30 a minute per address for failed or missing credentials; admin, ops and service tokens are exempt). Over the limit → 429 with `Retry-After`.

| Method and path | Credential | Limit | Body / answer |
|---|---|---|---|
| `DELETE /chat/messages/:messageId` | owner | chat.ban | Body or query `reason?` (at most 256 characters). 200 `{ arn, messageId }`. Same effect as the WS action: `MESSAGE_DELETED` on every pod, removed from history, unpins it if pinned |
| `POST /chat/users/:userId/disconnect` | owner | chat.ban | Body `{ reason? }`. 200 `{ arn, userId }`. Same effect as the WS action |
| `PUT /chat/message-review-handler` | owner | chat.ban | Body `{ uri, fallbackResult?, timeoutMs? }`. 200 `{ arn, messageReviewHandler }`. See `docs/adopting-lvs.md` |
| `DELETE /chat/message-review-handler` | owner | chat.ban | 204 |
| `GET /chat/message-review-handler` | owner | none | 200 `{ arn, messageReviewHandler }` (`null` when unset) |
| `GET /chat/moderation-log?maxResults=&nextToken=` | owner | none | 200 `{ arn, entries, nextToken? }`, newest first |
| `PUT /chat/pin` | moderator | chat.ban | Body `{ messageId }`; the message must be in the recent history (404 otherwise). 200 `{ arn, pinned: { messageId, message, pinnedBy, pinTime } }` |
| `DELETE /chat/pin` | moderator | chat.ban | 204 (also when nothing was pinned) |
| `GET /chat/pin` | read | none | 200 `{ arn, pinned }` (`null` when nothing is pinned) |
| `POST /chat/ban` | publisher | chat.ban | Body `{ userId, reason?, durationSeconds? }` (no duration = permanent). 200 `{ userId, reason, bannedAt, expiresAt }` |
| `DELETE /chat/ban/:userId` | publisher | chat.ban | 204; 404 if not banned |
| `GET /chat/bans` | read | none | Ban list; paginated with `maxResults` / `nextToken` (see `docs/adopting-lvs.md`) |
| `PUT /chat/slow-mode` | stream key or admin token only | chat.ban | Body `{ intervalSeconds }`, integer 0 to 3600. 200 `{ arn, intervalSeconds }` |
| `DELETE /chat/slow-mode` | stream key or admin token only | chat.ban | 204 |
| `GET /chat/slow-mode` | read | none | 200 `{ arn, intervalSeconds }` (0 = off) |

The store behind these is Redis. When Redis is configured but unreachable, writes answer 503 rather than applying to one pod only; without any Redis (single pod) moderation settings and the moderation log live in that pod's memory, and `PUT /chat/pin` answers 503 because pins are kept with the message history, which needs Redis.

Every change made through these routes and the WS moderation actions is recorded in the channel's moderation log with who made it.

## 9. Client SDK

`@connorhoehn/lvs-client` ships `LvsChatClient` (`packages/lvs-client/src/chat.js`), and `@connorhoehn/lvs-react` the `useLVSChat` hook over it. The client implements this document: the token in the subprotocol by default, in browsers and Node alike (`tokenTransport: 'header'` and `'query'` are explicit options); the limits of section 4 checked before sending; `ERROR` frames turned into typed rejections with `retryAfterMs`; history de-duplicated on `Id`; pins and unpins; the close codes of section 7 mapped to outcomes, with 4001 / 4003 / 4029 and refused upgrades never retried, the drain notice and 1001 handled as a prompt move to another pod (`goingAway` event, outcome `going_away`), and everything else retried with exponential backoff and jitter.
