import { TypedEmitter } from './emitter.js';
import { decodeJwtClaims } from './jwt.js';
import { normalizeHttpOrigin, httpToWs } from './sdp.js';
import { goingAwayDelayMs } from './discovery.js';

/**
 * LvsChatClient — client for LVS chat, the IVS Chat-shaped WebSocket at
 * `WS /api/channels/:arn/chat/socket` (server: src/chat/chatWsServer.js and
 * src/chat/ChatHub.js; contract: docs/chat-client-contract.md).
 *
 * One socket per channel, PascalCase IVS frames on the wire, camelCase
 * objects on this API. The client:
 *
 *   - authenticates with a chat token (`aud: chat`), from `token` or from
 *     `getAuthToken()`, which is called before every connect and reconnect;
 *   - sends the token in the WebSocket subprotocol by default (browsers
 *     and Node alike): it offers `lvs.chat.v1` plus `lvs.bearer.<token>`,
 *     and the server selects only `lvs.chat.v1`. `tokenTransport: 'header'`
 *     (Authorization: Bearer, where the WebSocket takes headers) and
 *     `'query'` (`?token=`, accepted only with the server's
 *     LVS_LEGACY_QUERY_TOKEN_ENABLED) are explicit options;
 *   - checks every frame against the server's limits before sending, so a
 *     message the server would refuse (or close the socket over) fails
 *     locally with an LvsChatLimitError;
 *   - turns the server's ERROR frames into rejected promises with a typed
 *     `code` and the server's `retryAfterMs`, and holds further sends back
 *     locally until a rate-limit or slow-mode wait has passed;
 *   - maps close codes to outcomes: a moderator disconnect (4001), a ban
 *     (4003), a newer socket of the same user (4029), or a refused upgrade
 *     (401 / 403) end the session; anything else is retried with
 *     exponential backoff and jitter;
 *   - moves off a draining pod: on the server's `server:going-away` EVENT
 *     it waits the server's RetryAfterMs plus jitter, closes the socket and
 *     reconnects at once (the load balancer has taken the pod out of
 *     rotation, so the new socket lands elsewhere); a 1001 close is the
 *     same move, reconnected after the remaining wait or a short jitter;
 *   - replays nothing twice: history is re-sent by the server on every
 *     connect, so MESSAGE frames are de-duplicated on `Id`.
 *
 * Slow-mode changes are not pushed by the server. `slowMode` is learnt from
 * slow-mode refusals and, when the app passes a channel read credential
 * (`readToken`), from `GET /chat/slow-mode` via refreshSlowMode().
 */

/** The server's defaults (src/chat/chatLimits.js DEFAULTS); override with `limits` when the server's env differs. */
export const CHAT_LIMIT_DEFAULTS = Object.freeze({
  maxPayloadBytes: 8192,       // CHAT_MAX_PAYLOAD_BYTES: larger frames close the socket with 1009
  maxMessageLength: 500,       // CHAT_MAX_MESSAGE_LENGTH, in code points
  maxAttributes: 10,           // CHAT_MAX_ATTRIBUTES
  maxAttributesBytes: 1024,    // CHAT_MAX_ATTRIBUTES_BYTES, keys + values in UTF-8
  maxReasonLength: 256,        // CHAT_MAX_REASON_LENGTH, in code points
  maxIdentifierLength: 128,    // RequestId, message Id, UserId (fixed on the server)
});

/** The subprotocol the server selects; offered with the token entry below. */
export const CHAT_SUBPROTOCOL = 'lvs.chat.v1';
/** Prefix of the subprotocol entry that carries the chat token. */
export const CHAT_TOKEN_SUBPROTOCOL_PREFIX = 'lvs.bearer.';
/** EventName of the server's drain notice (src/chat/chatWsServer.js notifyGoingAway). */
export const CHAT_EVENT_GOING_AWAY = 'server:going-away';
/**
 * EventName of the channel's viewer-count update: the cluster-wide audience,
 * sent when it changes (at most about once per two seconds) and once on
 * connect. Attributes { ViewerCount: '<integer>', Approximate: 'true'|'false' }.
 */
export const CHAT_EVENT_VIEWER_COUNT = 'viewer-count:changed';

/** WebSocket close codes the chat server uses. */
export const CHAT_CLOSE_CODES = Object.freeze({
  GOING_AWAY: 1001,
  DISCONNECTED_BY_MODERATOR: 4001,
  BANNED: 4003,
  CONNECTION_REPLACED: 4029,
  MESSAGE_TOO_BIG: 1009,
  SERVER_ERROR: 1011,
});

// Token capabilities the server treats as a moderator's: exempt from slow
// mode, allowed to pin (ChatHub.js MODERATOR_CAPABILITIES).
const MODERATOR_CAPABILITIES = ['DELETE_MESSAGE', 'DISCONNECT_USER'];

const EVENT_PINNED = 'chat:pinned';
const EVENT_UNPINNED = 'chat:unpinned';

const DEFAULT_RECONNECT = Object.freeze({
  enabled: true,
  baseDelayMs: 500,
  maxDelayMs: 30000,
  maxAttempts: 12,
  // A socket that stayed open this long resets the attempt counter, so a
  // long-lived session that drops gets the short delays again.
  stableAfterMs: 10000,
});

const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_DEDUPE_WINDOW = 1000;
const WS_OPEN = 1;

// ── Errors ────────────────────────────────────────────────────────────

/**
 * Every failure this client reports. `code` is a closed set (see index.d.ts
 * LvsChatErrorCode); `errorCode` is the server's numeric ErrorCode when the
 * error came from an ERROR frame; `retryAfterMs` is set for rate limits and
 * slow mode; `local` is true when the client refused before sending.
 */
export class LvsChatError extends Error {
  constructor(code, message, fields = {}) {
    super(message);
    this.name = 'LvsChatError';
    this.code = code;
    this.local = Boolean(fields.local);
    if (fields.errorCode !== undefined) this.errorCode = fields.errorCode;
    if (fields.retryAfterMs !== undefined) this.retryAfterMs = fields.retryAfterMs;
    if (fields.requestId !== undefined) this.requestId = fields.requestId;
    if (fields.status !== undefined) this.status = fields.status;
    if (fields.cause !== undefined) this.cause = fields.cause;
  }
}

/** A frame or field over one of the server's limits, refused before sending. */
export class LvsChatLimitError extends LvsChatError {
  constructor(code, message, { field, limit, actual } = {}) {
    super(code, message, { local: true });
    this.name = 'LvsChatLimitError';
    this.field = field;
    this.limit = limit;
    this.actual = actual;
  }
}

// ── Pure helpers ──────────────────────────────────────────────────────

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8Bytes(s) {
  if (textEncoder) return textEncoder.encode(s).length;
  return Buffer.byteLength(s);
}

/** Length in Unicode code points, the unit the server counts (one emoji is one). */
export function chatCodePointLength(s) {
  let n = 0;
  // eslint-disable-next-line no-unused-vars
  for (const _ of s) n++;
  return n;
}

function finiteLimit(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function resolveLimits(overrides) {
  const out = { ...CHAT_LIMIT_DEFAULTS };
  if (overrides && typeof overrides === 'object') {
    for (const k of Object.keys(CHAT_LIMIT_DEFAULTS)) {
      const v = overrides[k];
      // Infinity / null mean "no limit", as 0 / off / unlimited do on the server.
      if (v === null || v === Infinity) out[k] = Infinity;
      else if (finiteLimit(v)) out[k] = v;
    }
  }
  return Object.freeze(out);
}

function checkIdentifier(value, field, limits, { required }) {
  if (value === undefined || value === null) {
    if (required) throw new LvsChatLimitError('INVALID_ARGUMENT', `${field} is required`, { field });
    return;
  }
  if (typeof value !== 'string' || (required && value.length === 0)) {
    throw new LvsChatLimitError('INVALID_ARGUMENT', `${field} must be a non-empty string`, { field });
  }
  if (finiteLimit(limits.maxIdentifierLength) && value.length > limits.maxIdentifierLength) {
    throw new LvsChatLimitError('IDENTIFIER_TOO_LONG', `${field} exceeds ${limits.maxIdentifierLength} characters`, {
      field, limit: limits.maxIdentifierLength, actual: value.length,
    });
  }
}

function checkReason(reason, limits) {
  if (reason === undefined || reason === null) return;
  if (typeof reason !== 'string') throw new LvsChatLimitError('INVALID_ARGUMENT', 'reason must be a string', { field: 'reason' });
  if (finiteLimit(limits.maxReasonLength) && reason.length > limits.maxReasonLength) {
    const n = chatCodePointLength(reason);
    if (n > limits.maxReasonLength) {
      throw new LvsChatLimitError('REASON_TOO_LONG', `reason exceeds ${limits.maxReasonLength} characters`, {
        field: 'reason', limit: limits.maxReasonLength, actual: n,
      });
    }
  }
}

/**
 * Check a message against the server's content and attribute limits
 * (src/chat/chatLimits.js validateSendInput). Throws LvsChatLimitError;
 * returns nothing when the message is acceptable. Apps can call it as the
 * user types.
 *
 * @param {{ content: string, attributes?: Record<string, unknown> | null }} msg
 * @param {Partial<typeof CHAT_LIMIT_DEFAULTS>} [limits]
 */
export function validateChatMessage({ content, attributes } = {}, limits) {
  const l = limits && Object.isFrozen(limits) ? limits : resolveLimits(limits);
  if (typeof content !== 'string') {
    throw new LvsChatLimitError('INVALID_ARGUMENT', 'content must be a string', { field: 'content' });
  }
  if (finiteLimit(l.maxMessageLength) && content.length > l.maxMessageLength) {
    const n = chatCodePointLength(content);
    if (n > l.maxMessageLength) {
      throw new LvsChatLimitError('CONTENT_TOO_LONG', `content exceeds ${l.maxMessageLength} characters`, {
        field: 'content', limit: l.maxMessageLength, actual: n,
      });
    }
  }
  if (attributes === undefined || attributes === null) return;
  if (typeof attributes !== 'object' || Array.isArray(attributes)) {
    throw new LvsChatLimitError('INVALID_ARGUMENT', 'attributes must be a plain object', { field: 'attributes' });
  }
  const entries = Object.entries(attributes);
  if (finiteLimit(l.maxAttributes) && entries.length > l.maxAttributes) {
    throw new LvsChatLimitError('TOO_MANY_ATTRIBUTES', `attributes exceed ${l.maxAttributes} entries`, {
      field: 'attributes', limit: l.maxAttributes, actual: entries.length,
    });
  }
  if (finiteLimit(l.maxAttributesBytes)) {
    // Same count as the server: key bytes plus value bytes, a non-string
    // value counted as its JSON.
    let bytes = 0;
    for (const [k, v] of entries) {
      bytes += utf8Bytes(k);
      bytes += utf8Bytes(typeof v === 'string' ? v : (JSON.stringify(v) || ''));
    }
    if (bytes > l.maxAttributesBytes) {
      throw new LvsChatLimitError('ATTRIBUTES_TOO_LARGE', `attributes exceed ${l.maxAttributesBytes} bytes`, {
        field: 'attributes', limit: l.maxAttributesBytes, actual: bytes,
      });
    }
  }
}

/**
 * What a close code means for the session. `reconnect` is whether the
 * client retries by itself.
 *
 * @param {number} code
 * @returns {{ outcome: string, reconnect: boolean }}
 */
export function classifyChatClose(code) {
  switch (code) {
    case CHAT_CLOSE_CODES.DISCONNECTED_BY_MODERATOR: return { outcome: 'kicked', reconnect: false };
    case CHAT_CLOSE_CODES.BANNED: return { outcome: 'banned', reconnect: false };
    case CHAT_CLOSE_CODES.CONNECTION_REPLACED: return { outcome: 'replaced', reconnect: false };
    // The client checks frame size before sending, so this means the
    // server's limit is lower than the client's; reconnecting is safe.
    case CHAT_CLOSE_CODES.MESSAGE_TOO_BIG: return { outcome: 'frame_too_large', reconnect: true };
    case CHAT_CLOSE_CODES.SERVER_ERROR: return { outcome: 'server_error', reconnect: true };
    // The pod is draining; reconnecting lands on another one.
    case CHAT_CLOSE_CODES.GOING_AWAY: return { outcome: 'going_away', reconnect: true };
    default:
      // An application code the server does not document: do not hammer it.
      if (code >= 4000 && code <= 4999) return { outcome: 'rejected', reconnect: false };
      return { outcome: 'connection_lost', reconnect: true };
  }
}

/**
 * Reconnect delay for `attempt` (1-based): exponential from `baseDelayMs`,
 * capped at `maxDelayMs`, with "equal jitter" (half fixed, half random) so
 * every client of a restarted pod does not come back in the same instant.
 */
export function chatBackoffDelayMs(attempt, { baseDelayMs = DEFAULT_RECONNECT.baseDelayMs, maxDelayMs = DEFAULT_RECONNECT.maxDelayMs } = {}, random = Math.random) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(n - 1, 30));
  const r = Math.min(Math.max(Number(random()) || 0, 0), 1);
  return Math.round(cap / 2 + r * (cap / 2));
}

/** Map an ERROR frame to an LvsChatError. */
function errorFromFrame(frame) {
  const errorCode = Number(frame.ErrorCode);
  const message = typeof frame.ErrorMessage === 'string' ? frame.ErrorMessage : 'chat error';
  const retryAfterMs = Number.isFinite(Number(frame.RetryAfterMs)) && frame.RetryAfterMs !== undefined
    ? Math.max(0, Number(frame.RetryAfterMs)) : undefined;
  const requestId = typeof frame.RequestId === 'string' ? frame.RequestId : undefined;
  let code;
  switch (errorCode) {
    case 400: code = 'INVALID_REQUEST'; break;
    case 403: code = 'CAPABILITY_DENIED'; break;
    case 406: code = 'REVIEW_DENIED'; break;
    case 429:
      if (/slow mode/i.test(message)) code = 'SLOW_MODE';
      else if (/connection limit/i.test(message)) code = 'CONNECTION_LIMIT';
      else if (/awaiting delivery/i.test(message)) code = 'TOO_MANY_PENDING';
      else code = 'RATE_LIMITED';
      break;
    case 500: code = /banned/i.test(message) ? 'BANNED' : 'SERVER_ERROR'; break;
    default: code = 'SERVER_ERROR';
  }
  return new LvsChatError(code, message, { errorCode, retryAfterMs, requestId });
}

function parseJsonObject(s) {
  if (typeof s !== 'string' || !s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (_e) {
    return {};
  }
}

function toMessage(frame) {
  const sender = frame.Sender && typeof frame.Sender === 'object' ? frame.Sender : {};
  return {
    id: String(frame.Id),
    requestId: typeof frame.RequestId === 'string' ? frame.RequestId : null,
    content: typeof frame.Content === 'string' ? frame.Content : '',
    attributes: frame.Attributes && typeof frame.Attributes === 'object' ? frame.Attributes : {},
    sendTime: typeof frame.SendTime === 'string' ? frame.SendTime : null,
    sender: {
      userId: typeof sender.UserId === 'string' ? sender.UserId : '',
      attributes: sender.Attributes && typeof sender.Attributes === 'object' ? sender.Attributes : {},
    },
  };
}

function toPinned(frame) {
  const a = frame.Attributes && typeof frame.Attributes === 'object' ? frame.Attributes : {};
  return {
    eventId: typeof frame.Id === 'string' ? frame.Id : null,
    messageId: String(a.MessageId || ''),
    pinTime: a.PinTime || (typeof frame.SendTime === 'string' ? frame.SendTime : null),
    message: {
      id: String(a.MessageId || ''),
      requestId: null,
      content: typeof a.Content === 'string' ? a.Content : '',
      attributes: parseJsonObject(a.MessageAttributes),
      sendTime: a.MessageSendTime || null,
      sender: { userId: String(a.SenderUserId || ''), attributes: parseJsonObject(a.SenderAttributes) },
    },
  };
}

function decodeFrameData(data) {
  if (typeof data === 'string') return data;
  if (data && typeof data === 'object') {
    if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
    if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  }
  return String(data);
}

/** The HTTP status in a failed upgrade's error, when the implementation reports it (the `ws` package does; browsers do not). */
function handshakeStatusFrom(ev) {
  const texts = [];
  if (ev && typeof ev.message === 'string') texts.push(ev.message);
  if (ev && ev.error && typeof ev.error.message === 'string') texts.push(ev.error.message);
  for (const t of texts) {
    const m = t.match(/Unexpected server response:\s*(\d{3})/i);
    if (m) return Number(m[1]);
  }
  return null;
}

function randomRequestId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

// ── Client ────────────────────────────────────────────────────────────

export class LvsChatClient extends TypedEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.endpoint                Cluster origin (http(s):// or ws(s)://).
   * @param {string} [opts.token]                 Chat token from POST /api/channels/:arn/chat-tokens.
   * @param {() => string | Promise<string>} [opts.getAuthToken]
   *        Called before every connect and reconnect; return a fresh chat
   *        token. One of `token` / `getAuthToken` is required.
   * @param {string} [opts.channelArn]            Defaults to the token's `arn` claim.
   * @param {'auto'|'subprotocol'|'header'|'query'} [opts.tokenTransport='auto']
   *        'auto' is 'subprotocol' everywhere.
   * @param {typeof WebSocket} [opts.WebSocketImpl]
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {string | (() => string | Promise<string>)} [opts.readToken]
   *        A channel read credential (stage, playback token or stream key)
   *        for GET /chat/slow-mode; chat tokens are not accepted there.
   * @param {Partial<typeof CHAT_LIMIT_DEFAULTS>} [opts.limits]
   * @param {object|false} [opts.reconnect]
   * @param {number} [opts.requestTimeoutMs=15000]
   * @param {() => number} [opts.random]
   * @param {() => number} [opts.now]
   */
  constructor(opts) {
    super();
    if (!opts || typeof opts !== 'object') throw new Error('LvsChatClient requires an options object');
    if (!opts.endpoint) throw new Error('LvsChatClient requires options.endpoint');
    if (!opts.token && typeof opts.getAuthToken !== 'function') {
      throw new Error('LvsChatClient requires options.token or options.getAuthToken');
    }
    this._httpOrigin = normalizeHttpOrigin(opts.endpoint);
    this._token = typeof opts.token === 'string' && opts.token ? opts.token : null;
    this._getAuthToken = typeof opts.getAuthToken === 'function' ? opts.getAuthToken : null;
    this._claims = (this._token && decodeJwtClaims(this._token)) || null;
    this._channelArn = opts.channelArn || (this._claims && typeof this._claims.arn === 'string' ? this._claims.arn : null);
    if (!this._channelArn && !this._getAuthToken) {
      throw new Error('LvsChatClient could not resolve channelArn from token; pass options.channelArn');
    }
    const transport = opts.tokenTransport || 'auto';
    if (!['auto', 'subprotocol', 'header', 'query'].includes(transport)) {
      throw new Error(`LvsChatClient: tokenTransport must be 'auto', 'subprotocol', 'header' or 'query'; got ${transport}`);
    }
    this._tokenTransport = transport === 'auto' ? 'subprotocol' : transport;
    this._WS = opts.WebSocketImpl || (typeof WebSocket !== 'undefined' ? WebSocket : null);
    if (!this._WS) throw new Error('WebSocket is not available in this environment; pass options.WebSocketImpl');
    this._fetch = opts.fetchImpl || (typeof fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this._readToken = opts.readToken || null;
    this._limits = resolveLimits(opts.limits);
    this._reconnect = opts.reconnect === false
      ? { ...DEFAULT_RECONNECT, enabled: false }
      : { ...DEFAULT_RECONNECT, ...(opts.reconnect && typeof opts.reconnect === 'object' ? opts.reconnect : {}) };
    this._requestTimeoutMs = Number.isFinite(opts.requestTimeoutMs) && opts.requestTimeoutMs > 0
      ? opts.requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
    this._random = typeof opts.random === 'function' ? opts.random : Math.random;
    this._now = typeof opts.now === 'function' ? opts.now : Date.now;
    this._dedupeWindow = Number.isFinite(opts.dedupeWindow) && opts.dedupeWindow > 0 ? opts.dedupeWindow : DEFAULT_DEDUPE_WINDOW;

    this._state = 'disconnected';
    this._ws = null;
    this._generation = 0;         // bumps on every socket and on disconnect(); stale callbacks compare against it
    this._attempt = 0;            // consecutive failed connects since the last stable socket
    this._reconnectTimer = null;
    this._openedAt = 0;
    this._everConnected = false;
    this._connectWaiters = [];    // { resolve, reject } for connect() callers
    this._pending = new Map();    // requestId -> { kind, key, resolve, reject, timer }
    this._seenIds = new Set();    // de-duplication of MESSAGE Ids (insertion ordered)
    this._pinned = null;
    this._viewerCount = null;     // { viewerCount, approximate } from the last viewer-count EVENT
    this._cooldown = null;        // { code, until } after a 429 with RetryAfterMs
    this._slowMode = { intervalSeconds: null, cooldownUntil: null, exempt: false };
    this._lastClose = null;
    this._selfDisconnectReason = null;
    this._moveTimer = null;       // going-away: when to leave the draining pod
    this._moveAt = null;          // ... and the instant it fires (ms)
    this._applyClaims(this._claims);
  }

  // ── Read-only state ─────────────────────────────────────────────────

  /** 'disconnected' | 'connecting' | 'connected' | 'reconnecting' */
  get state() { return this._state; }
  get channelArn() { return this._channelArn; }
  /** The token's `sub` (this user's chat UserId), once a token has been seen. */
  get userId() { return this._claims && typeof this._claims.sub === 'string' ? this._claims.sub : null; }
  get capabilities() { return this._claims && Array.isArray(this._claims.capabilities) ? [...this._claims.capabilities] : []; }
  get isModerator() { return MODERATOR_CAPABILITIES.some((c) => this.can(c)); }
  get limits() { return this._limits; }
  /** The current pin, or null. */
  get pinnedMessage() { return this._pinned; }
  /** The channel's last announced viewer count, or null before the first one. */
  get viewerCount() { return this._viewerCount ? this._viewerCount.viewerCount : null; }
  /** True when the last announced viewer count was rounded or estimated. */
  get viewerCountApproximate() { return this._viewerCount ? this._viewerCount.approximate : false; }
  get slowMode() { return { ...this._slowMode }; }
  /** How the last socket ended, or null while none has. */
  get lastClose() { return this._lastClose; }

  /** Whether the token carries `capability`. Unknown (no decodable token yet) counts as allowed. */
  can(capability) {
    if (!this._claims || !Array.isArray(this._claims.capabilities)) return true;
    return this._claims.capabilities.includes(capability);
  }

  // ── Lifecycle ───────────────────────────────────────────────────────

  /**
   * Open the socket. Resolves once it is open (history and the current pin
   * follow as `message` / `pinned` events); retries transient failures by
   * itself and rejects with an LvsChatError when the session cannot be
   * established (refused token, ban, retries exhausted) or disconnect() is
   * called first. Calling it while connected resolves at once.
   */
  connect() {
    if (this._state === 'connected') return Promise.resolve();
    const p = new Promise((resolve, reject) => this._connectWaiters.push({ resolve, reject }));
    if (this._state === 'disconnected') {
      this._attempt = 0;
      this._lastClose = null;
      this._selfDisconnectReason = null;
      this._openSocket();
    }
    return p;
  }

  /**
   * Close the socket and stop reconnecting. Pending requests reject with
   * `DISCONNECTED`; no timer or socket handler is left behind. Safe to call
   * at any time, any number of times.
   */
  disconnect() {
    this._generation++;
    this._clearReconnectTimer();
    this._clearMove();
    const ws = this._ws;
    this._ws = null;
    if (ws) {
      this._detach(ws);
      try { ws.close(1000, 'client disconnect'); } catch (_e) { /* already closing */ }
    }
    this._rejectPending(new LvsChatError('DISCONNECTED', 'chat client disconnected', { local: true }));
    const wasActive = this._state !== 'disconnected';
    const close = { outcome: 'client', code: 1000, reason: 'client disconnect', willReconnect: false };
    if (wasActive) this._lastClose = close;
    this._failWaiters(new LvsChatError('DISCONNECTED', 'chat client disconnected before the socket opened', { local: true }));
    this._setState('disconnected');
    if (wasActive) this.emit('closed', close);
  }

  // ── Actions ─────────────────────────────────────────────────────────

  /**
   * Send a message. Resolves with the delivered message (the server's
   * broadcast of it, matched by RequestId); rejects with an
   * LvsChatLimitError before sending, or an LvsChatError for the server's
   * refusal (RATE_LIMITED / SLOW_MODE with `retryAfterMs`, REVIEW_DENIED,
   * CAPABILITY_DENIED, ...), a timeout or the socket closing.
   *
   * @param {string} content
   * @param {{ attributes?: Record<string, unknown>, requestId?: string }} [options]
   */
  sendMessage(content, options = {}) {
    const attributes = options.attributes;
    const requestId = options.requestId === undefined ? randomRequestId() : options.requestId;
    try {
      this._requireCapability('SEND_MESSAGE');
      validateChatMessage({ content, attributes }, this._limits);
      checkIdentifier(requestId, 'requestId', this._limits, { required: true });
      this._checkCooldown();
    } catch (err) {
      return Promise.reject(err);
    }
    const frame = { Action: 'SEND_MESSAGE', RequestId: requestId, Content: content };
    if (attributes !== undefined && attributes !== null) frame.Attributes = attributes;
    return this._request('send', requestId, null, frame);
  }

  /**
   * Delete a message for everyone (token capability DELETE_MESSAGE).
   * Resolves when the server's MESSAGE_DELETED for it arrives.
   */
  deleteMessage(id, options = {}) {
    const reason = options.reason;
    const requestId = randomRequestId();
    try {
      this._requireCapability('DELETE_MESSAGE');
      checkIdentifier(id, 'id', this._limits, { required: true });
      checkReason(reason, this._limits);
    } catch (err) {
      return Promise.reject(err);
    }
    const frame = { Action: 'DELETE_MESSAGE', RequestId: requestId, Id: id };
    if (reason !== undefined && reason !== null) frame.Reason = reason;
    return this._request('delete', requestId, id, frame);
  }

  /**
   * Disconnect a user from the channel (token capability DISCONNECT_USER).
   * Resolves when the server's USER_DISCONNECTED for them arrives.
   */
  disconnectUser(userId, options = {}) {
    const reason = options.reason;
    const requestId = randomRequestId();
    try {
      this._requireCapability('DISCONNECT_USER');
      checkIdentifier(userId, 'userId', this._limits, { required: true });
      checkReason(reason, this._limits);
    } catch (err) {
      return Promise.reject(err);
    }
    const frame = { Action: 'DISCONNECT_USER', RequestId: requestId, UserId: userId };
    if (reason !== undefined && reason !== null) frame.Reason = reason;
    return this._request('disconnect', requestId, userId, frame);
  }

  /**
   * Pin a message from the recent history (`PUT /chat/pin`; a moderator
   * chat token). Every connected client, this one included, then gets the
   * `pinned` event.
   */
  async pinMessage(messageId) {
    this._requireCapabilityAny(MODERATOR_CAPABILITIES, 'pinning needs a chat token with DELETE_MESSAGE or DISCONNECT_USER');
    checkIdentifier(messageId, 'messageId', this._limits, { required: true });
    const body = await this._http('PUT', '/chat/pin', await this._currentToken(), { messageId });
    return body && body.pinned ? body.pinned : null;
  }

  /** Remove the pin (`DELETE /chat/pin`; a moderator chat token). */
  async unpinMessage() {
    this._requireCapabilityAny(MODERATOR_CAPABILITIES, 'unpinning needs a chat token with DELETE_MESSAGE or DISCONNECT_USER');
    await this._http('DELETE', '/chat/pin', await this._currentToken());
  }

  /**
   * Read the channel's slow-mode interval (`GET /chat/slow-mode`) and
   * update `slowMode`. Needs `readToken`: the route takes a stage token,
   * playback token or stream key for the channel, not a chat token.
   * Resolves the interval in seconds (0 = off).
   */
  async refreshSlowMode() {
    if (!this._readToken) {
      throw new LvsChatError('INVALID_ARGUMENT', 'refreshSlowMode needs options.readToken (GET /chat/slow-mode does not accept chat tokens)', { local: true });
    }
    const tok = typeof this._readToken === 'function' ? await this._readToken() : this._readToken;
    const body = await this._http('GET', '/chat/slow-mode', tok);
    const seconds = body && Number.isInteger(body.intervalSeconds) ? body.intervalSeconds : 0;
    this._updateSlowMode({ intervalSeconds: seconds, cooldownUntil: seconds === 0 ? null : this._slowMode.cooldownUntil });
    return seconds;
  }

  // ── Internals: connection ───────────────────────────────────────────

  async _openSocket() {
    const gen = ++this._generation;
    this._setState(this._everConnected || this._attempt > 0 ? 'reconnecting' : 'connecting');
    let token;
    try {
      token = await this._resolveToken();
    } catch (err) {
      if (gen !== this._generation) return;
      this._afterFailure(gen, { outcome: 'token_unavailable', code: null, reason: err && err.message ? err.message : String(err), willReconnect: true, cause: err });
      return;
    }
    if (gen !== this._generation) return;
    const refusal = this._checkToken(token);
    if (refusal) {
      this._afterFailure(gen, { ...refusal, code: null, willReconnect: false });
      return;
    }

    const base = `${httpToWs(this._httpOrigin)}/api/channels/${encodeURIComponent(this._channelArn)}/chat/socket`;
    let ws;
    try {
      if (this._tokenTransport === 'query') ws = new this._WS(`${base}?token=${encodeURIComponent(token)}`);
      else if (this._tokenTransport === 'header') ws = new this._WS(base, { headers: { Authorization: `Bearer ${token}` } });
      else ws = new this._WS(base, [CHAT_SUBPROTOCOL, `${CHAT_TOKEN_SUBPROTOCOL_PREFIX}${token}`]);
    } catch (err) {
      this._afterFailure(gen, { outcome: 'connection_lost', code: null, reason: err && err.message ? err.message : String(err), willReconnect: true, cause: err });
      return;
    }
    this._ws = ws;
    let opened = false;
    let handshakeStatus = null;

    ws.onopen = () => {
      if (gen !== this._generation) return;
      opened = true;
      this._openedAt = this._now();
      const reconnected = this._everConnected;
      this._everConnected = true;
      this._setState('connected');
      const waiters = this._connectWaiters;
      this._connectWaiters = [];
      for (const w of waiters) w.resolve();
      this.emit('connected', { reconnected });
    };
    ws.onmessage = (ev) => {
      if (gen !== this._generation) return;
      this._onFrame(ev && ev.data);
    };
    ws.onerror = (ev) => {
      if (gen !== this._generation) return;
      const s = handshakeStatusFrom(ev);
      if (s) handshakeStatus = s;
    };
    ws.onclose = (ev) => {
      if (gen !== this._generation) return;
      const code = ev && Number.isFinite(ev.code) ? ev.code : 1006;
      const reason = ev && typeof ev.reason === 'string' ? ev.reason : '';
      let info;
      if (!opened) {
        // The upgrade was refused or never completed. A 401 / 403 is a token
        // the server will keep refusing; browsers hide the status, so those
        // look like a dropped connection and fall under the attempt cap.
        if (handshakeStatus === 401) info = { outcome: 'unauthorized', code, reason, status: 401, willReconnect: false };
        else if (handshakeStatus === 403) info = { outcome: 'forbidden', code, reason, status: 403, willReconnect: false };
        else info = { outcome: 'handshake_failed', code, reason, ...(handshakeStatus ? { status: handshakeStatus } : {}), willReconnect: true };
      } else {
        const c = classifyChatClose(code);
        info = { outcome: c.outcome, code, reason, willReconnect: c.reconnect };
        if (c.outcome === 'kicked' && this._selfDisconnectReason !== null) info.reason = this._selfDisconnectReason || reason;
      }
      this._socketEnded(gen, ws, info, opened);
    };
  }

  /** A socket ended (closed by the server, the network, or us moving off a draining pod). */
  _socketEnded(gen, ws, info, opened) {
    this._detach(ws);
    if (this._ws === ws) this._ws = null;
    if (opened && this._openedAt && this._now() - this._openedAt >= this._reconnect.stableAfterMs) this._attempt = 0;
    this._rejectPending(new LvsChatError('CONNECTION_CLOSED', `chat socket closed (${info.outcome}) before the server answered; the request may still have been applied`, { local: true }));
    this._afterFailure(gen, info);
  }

  /**
   * The server's `server:going-away` EVENT: tell the app, then leave the
   * draining pod after its RetryAfterMs plus jitter. `Reconnect: 'false'`
   * is reported but not acted on.
   */
  _onGoingAway(attributes) {
    const hint = attributes.RetryAfterMs === undefined || attributes.RetryAfterMs === '' ? NaN : Number(attributes.RetryAfterMs);
    const retryAfterMs = Number.isFinite(hint) && hint >= 0 ? hint : null;
    const reconnect = attributes.Reconnect !== 'false' && this._reconnect.enabled;
    const delayMs = reconnect ? goingAwayDelayMs(retryAfterMs === null ? undefined : retryAfterMs, this._random) : null;
    this.emit('goingAway', {
      reason: typeof attributes.Reason === 'string' && attributes.Reason ? attributes.Reason : 'unknown',
      reconnect,
      retryAfterMs,
      reconnectInMs: delayMs,
    });
    if (delayMs === null || this._moveTimer) return;
    const gen = this._generation;
    this._moveAt = this._now() + delayMs;
    this._moveTimer = setTimeout(() => {
      this._moveTimer = null;
      const ws = this._ws;
      if (gen !== this._generation || !ws) return;
      try { ws.close(1000, 'moving off a draining server'); } catch (_e) { /* already closing */ }
      this._socketEnded(gen, ws, { outcome: 'going_away', code: CHAT_CLOSE_CODES.GOING_AWAY, reason: 'server going away', willReconnect: true }, true);
    }, delayMs);
  }

  /** How long to wait before reconnecting after a going-away close. */
  _goingAwayReconnectDelay() {
    if (this._moveAt !== null) return Math.max(0, Math.round(this._moveAt - this._now()));
    // A 1001 without the notice (or after it was lost): a short jitter only.
    return goingAwayDelayMs(0, this._random);
  }

  _clearMove() {
    if (this._moveTimer) clearTimeout(this._moveTimer);
    this._moveTimer = null;
    this._moveAt = null;
  }

  /** A socket (or the attempt to open one) ended: reconnect or finish. */
  _afterFailure(gen, info) {
    if (gen !== this._generation) return;
    const canRetry = info.willReconnect && this._reconnect.enabled;
    if (canRetry && this._attempt < this._reconnect.maxAttempts) {
      this._attempt++;
      // Leaving a draining pod is planned: the server's hint plus jitter,
      // not the exponential backoff. It still counts as an attempt, so a
      // server that closes every socket with 1001 cannot loop forever.
      const delayMs = info.outcome === 'going_away'
        ? this._goingAwayReconnectDelay()
        : chatBackoffDelayMs(this._attempt, this._reconnect, this._random);
      this._clearMove();
      const close = { ...info, willReconnect: true };
      delete close.cause;
      this._lastClose = close;
      this._setState('reconnecting');
      this.emit('reconnecting', { attempt: this._attempt, delayMs, close });
      this._clearReconnectTimer();
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        if (gen !== this._generation) return;
        this._openSocket();
      }, delayMs);
      return;
    }
    this._clearMove();
    const exhausted = canRetry;
    const close = {
      ...info,
      outcome: exhausted ? 'unreachable' : info.outcome,
      willReconnect: false,
      ...(exhausted ? { lastOutcome: info.outcome } : {}),
    };
    delete close.cause;
    this._generation++;
    this._clearReconnectTimer();
    this._lastClose = close;
    this._setState('disconnected');
    this._failWaiters(new LvsChatError(closeErrorCode(close.outcome), closeMessage(close), {
      local: true, ...(close.status ? { status: close.status } : {}), ...(info.cause ? { cause: info.cause } : {}),
    }));
    this.emit('closed', close);
  }

  _detach(ws) {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _failWaiters(err) {
    const waiters = this._connectWaiters;
    this._connectWaiters = [];
    for (const w of waiters) w.reject(err);
  }

  _setState(next) {
    if (next === this._state) return;
    this._state = next;
    this.emit('stateChanged', next);
  }

  async _resolveToken() {
    let tok = this._token;
    if (this._getAuthToken) {
      tok = await this._getAuthToken();
      if (typeof tok !== 'string' || !tok) throw new Error('getAuthToken returned an empty token');
      this._token = tok;
    }
    return tok;
  }

  async _currentToken() {
    return this._token || this._resolveToken();
  }

  _applyClaims(claims) {
    this._claims = claims || null;
    const exempt = this.isModerator && Boolean(claims);
    if (exempt !== this._slowMode.exempt) this._slowMode = { ...this._slowMode, exempt };
  }

  /**
   * Refuse, before connecting, a token the server is certain to refuse:
   * the wrong token type (server 403), another channel (403), or expired
   * (401). Opaque tokens pass through to the server.
   */
  _checkToken(token) {
    const claims = decodeJwtClaims(token);
    this._applyClaims(claims);
    if (!claims) {
      if (!this._channelArn) return { outcome: 'channel_mismatch', reason: 'the channel ARN is unknown: pass options.channelArn with an opaque token' };
      return null;
    }
    if (claims.aud !== undefined ? claims.aud !== 'chat' : claims.role !== undefined) {
      return { outcome: 'token_type_mismatch', reason: `not a chat token (aud: ${claims.aud === undefined ? 'none' : claims.aud})` };
    }
    if (typeof claims.arn === 'string') {
      if (!this._channelArn) this._channelArn = claims.arn;
      else if (claims.arn !== this._channelArn) {
        return { outcome: 'channel_mismatch', reason: `token is for ${claims.arn}, not ${this._channelArn}` };
      }
    }
    if (!this._channelArn) return { outcome: 'channel_mismatch', reason: 'the token names no channel: pass options.channelArn' };
    if (typeof claims.exp === 'number' && claims.exp * 1000 <= this._now()) {
      return { outcome: 'token_expired', reason: 'chat token expired' };
    }
    return null;
  }

  // ── Internals: requests ─────────────────────────────────────────────

  _requireCapability(cap) {
    if (!this.can(cap)) {
      throw new LvsChatError('CAPABILITY_MISSING', `chat token lacks ${cap}`, { local: true });
    }
  }

  _requireCapabilityAny(caps, message) {
    if (!caps.some((c) => this.can(c))) throw new LvsChatError('CAPABILITY_MISSING', message, { local: true });
  }

  _checkCooldown() {
    const c = this._cooldown;
    if (!c) return;
    const left = c.until - this._now();
    if (left <= 0) {
      this._cooldown = null;
      return;
    }
    throw new LvsChatError(c.code, c.code === 'SLOW_MODE'
      ? 'slow mode is on; wait before sending again'
      : 'message rate limit exceeded', { local: true, errorCode: 429, retryAfterMs: Math.ceil(left) });
  }

  _request(kind, requestId, key, frame) {
    const ws = this._ws;
    if (this._state !== 'connected' || !ws || ws.readyState !== WS_OPEN) {
      return Promise.reject(new LvsChatError('NOT_CONNECTED', 'chat socket is not connected', { local: true }));
    }
    if (this._pending.has(requestId)) {
      return Promise.reject(new LvsChatLimitError('INVALID_ARGUMENT', 'requestId is already in use', { field: 'requestId' }));
    }
    const data = JSON.stringify(frame);
    const bytes = utf8Bytes(data);
    if (finiteLimit(this._limits.maxPayloadBytes) && bytes > this._limits.maxPayloadBytes) {
      // The server would close the whole socket (1009) over this frame.
      return Promise.reject(new LvsChatLimitError('FRAME_TOO_LARGE', `frame of ${bytes} bytes exceeds ${this._limits.maxPayloadBytes}`, {
        field: 'frame', limit: this._limits.maxPayloadBytes, actual: bytes,
      }));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.get(requestId) !== entry) return;
        this._pending.delete(requestId);
        reject(new LvsChatError('TIMEOUT', `no answer from the chat server within ${this._requestTimeoutMs} ms; the request may still be applied`, { local: true, requestId }));
      }, this._requestTimeoutMs);
      const entry = { kind, key, resolve, reject, timer };
      this._pending.set(requestId, entry);
      try {
        ws.send(data);
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(requestId);
        reject(new LvsChatError('NOT_CONNECTED', `chat socket send failed: ${err && err.message ? err.message : err}`, { local: true, cause: err }));
      }
    });
  }

  _settle(requestId, value, err) {
    const entry = this._pending.get(requestId);
    if (!entry) return false;
    this._pending.delete(requestId);
    clearTimeout(entry.timer);
    if (err) entry.reject(err); else entry.resolve(value);
    return true;
  }

  _settleByKey(kind, key, value) {
    for (const [requestId, entry] of this._pending) {
      if (entry.kind === kind && entry.key === key) this._settle(requestId, value);
    }
  }

  _rejectPending(err) {
    const entries = [...this._pending.values()];
    this._pending.clear();
    for (const e of entries) {
      clearTimeout(e.timer);
      e.reject(err);
    }
  }

  async _http(method, path, token, body) {
    if (!this._fetch) throw new LvsChatError('INVALID_ARGUMENT', 'fetch is not available; pass options.fetchImpl', { local: true });
    if (!this._channelArn) throw new LvsChatError('NOT_CONNECTED', 'channel ARN is not known yet', { local: true });
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this._fetch(`${this._httpOrigin}/api/channels/${encodeURIComponent(this._channelArn)}${path}`, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      let detail = '';
      try { const j = await res.json(); detail = j && j.error ? `: ${j.error}` : ''; } catch (_e) { /* no JSON body */ }
      const retryAfter = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('retry-after')) : NaN;
      throw new LvsChatError(res.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR', `${method} ${path} answered ${res.status}${detail}`, {
        status: res.status, ...(Number.isFinite(retryAfter) ? { retryAfterMs: retryAfter * 1000 } : {}),
      });
    }
    if (res.status === 204) return null;
    try { return await res.json(); } catch (_e) { return null; }
  }

  // ── Internals: frames ───────────────────────────────────────────────

  _onFrame(data) {
    let frame;
    try { frame = JSON.parse(decodeFrameData(data)); } catch (_e) { return; }
    if (!frame || typeof frame !== 'object' || typeof frame.Type !== 'string') return;
    switch (frame.Type) {
      case 'MESSAGE': return this._onMessage(frame);
      case 'MESSAGE_DELETED': return this._onDeleted(frame);
      case 'USER_DISCONNECTED': return this._onUserDisconnected(frame);
      case 'EVENT': return this._onEvent(frame);
      case 'ERROR': return this._onError(frame);
      default: return undefined; // unknown frame types are ignored, as the contract asks
    }
  }

  _onMessage(frame) {
    if (typeof frame.Id !== 'string' || !frame.Id) return;
    const msg = toMessage(frame);
    if (msg.requestId) this._settle(msg.requestId, msg);
    if (this._seenIds.has(msg.id)) return;
    this._remember(msg.id);
    this.emit('message', msg);
  }

  _remember(id) {
    this._seenIds.add(id);
    if (this._seenIds.size > this._dedupeWindow) {
      const oldest = this._seenIds.values().next().value;
      this._seenIds.delete(oldest);
    }
  }

  _onDeleted(frame) {
    const id = typeof frame.Id === 'string' ? frame.Id : '';
    const ev = { id, reason: typeof frame.Reason === 'string' ? frame.Reason : '', deleteTime: frame.DeleteTime || null };
    this._settleByKey('delete', id, ev);
    this.emit('messageDeleted', ev);
  }

  _onUserDisconnected(frame) {
    const userId = typeof frame.UserId === 'string' ? frame.UserId : '';
    const self = Boolean(userId) && userId === this.userId;
    const ev = {
      userId,
      reason: typeof frame.Reason === 'string' ? frame.Reason : '',
      disconnectTime: frame.DisconnectTime || null,
      self,
    };
    // Our own socket is about to be closed with 4001; keep the reason for it.
    if (self) this._selfDisconnectReason = ev.reason;
    this._settleByKey('disconnect', userId, ev);
    this.emit('userDisconnected', ev);
  }

  _onEvent(frame) {
    const name = typeof frame.EventName === 'string' ? frame.EventName : '';
    const attributes = frame.Attributes && typeof frame.Attributes === 'object' ? frame.Attributes : {};
    if (name === CHAT_EVENT_GOING_AWAY) {
      this._onGoingAway(attributes);
    } else if (name === EVENT_PINNED) {
      this._pinned = toPinned(frame);
      this.emit('pinned', this._pinned);
    } else if (name === EVENT_UNPINNED) {
      const messageId = String(attributes.MessageId || '');
      // One pin per channel; an unpin for another message is stale.
      if (this._pinned && (!messageId || this._pinned.messageId === messageId)) this._pinned = null;
      this.emit('unpinned', { messageId, reason: typeof attributes.Reason === 'string' ? attributes.Reason : 'UNPINNED' });
    } else if (name === CHAT_EVENT_VIEWER_COUNT) {
      this._onViewerCount(attributes, frame.SendTime);
    }
    this.emit('event', {
      id: typeof frame.Id === 'string' ? frame.Id : null,
      eventName: name,
      attributes,
      sendTime: typeof frame.SendTime === 'string' ? frame.SendTime : null,
    });
  }

  /** A malformed count is ignored; an unchanged one emits nothing. */
  _onViewerCount(attributes, sendTime) {
    const raw = attributes.ViewerCount;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return;
    const viewerCount = Number(raw);
    if (!Number.isSafeInteger(viewerCount)) return;
    const approximate = attributes.Approximate === 'true';
    const prev = this._viewerCount;
    if (prev && prev.viewerCount === viewerCount && prev.approximate === approximate) return;
    this._viewerCount = { viewerCount, approximate };
    this.emit('viewerCountChanged', {
      viewerCount,
      approximate,
      channelArn: this._channelArn,
      occurredAt: typeof sendTime === 'string' ? sendTime : null,
    });
  }

  _onError(frame) {
    const err = errorFromFrame(frame);
    if ((err.code === 'RATE_LIMITED' || err.code === 'SLOW_MODE') && Number.isFinite(err.retryAfterMs)) {
      const until = this._now() + err.retryAfterMs;
      if (!this._cooldown || this._cooldown.until < until) this._cooldown = { code: err.code, until };
      if (err.code === 'SLOW_MODE') {
        this._updateSlowMode({
          intervalSeconds: this._slowMode.intervalSeconds === 0 ? null : this._slowMode.intervalSeconds,
          cooldownUntil: until,
        });
      }
    }
    if (err.requestId && this._settle(err.requestId, undefined, err)) return;
    // Not an answer to anything pending: the connection-limit notice before
    // a 4029, or an answer that arrived after its request timed out.
    this.emit('serverError', err);
  }

  _updateSlowMode(patch) {
    const next = { ...this._slowMode, ...patch };
    if (next.intervalSeconds === this._slowMode.intervalSeconds
      && next.cooldownUntil === this._slowMode.cooldownUntil
      && next.exempt === this._slowMode.exempt) return;
    this._slowMode = next;
    this.emit('slowModeChanged', { ...next });
  }
}

function closeErrorCode(outcome) {
  switch (outcome) {
    case 'banned': return 'BANNED';
    case 'kicked': return 'KICKED';
    case 'replaced': return 'CONNECTION_REPLACED';
    case 'unauthorized': return 'UNAUTHORIZED';
    case 'forbidden': return 'FORBIDDEN';
    case 'token_type_mismatch': return 'TOKEN_TYPE_MISMATCH';
    case 'channel_mismatch': return 'CHANNEL_MISMATCH';
    case 'token_expired': return 'TOKEN_EXPIRED';
    case 'token_unavailable': return 'TOKEN_UNAVAILABLE';
    case 'unreachable': return 'UNREACHABLE';
    default: return 'CONNECTION_CLOSED';
  }
}

function closeMessage(close) {
  const parts = [`chat connection ended: ${close.outcome}`];
  if (close.lastOutcome) parts.push(`after ${close.lastOutcome}`);
  if (close.code) parts.push(`code ${close.code}`);
  if (close.reason) parts.push(close.reason);
  return parts.join(', ');
}
