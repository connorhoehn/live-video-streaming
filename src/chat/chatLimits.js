// Chat abuse limits: frame size, content and attribute size, per-user send
// rate, per-channel slow mode and per-user connection count.
//
// Defaults follow AWS IVS Chat where IVS has an equivalent (message length,
// attribute size, reason length); the rest are chosen for a human typing in
// a live-stream chat. Every limit is read from the environment with
// parseCapEnv (src/config/caps.js): unset keeps the default, 0 / off /
// unlimited removes the limit.
//
// Send rate and slow mode share one Redis hash per (channel, user) and are
// decided atomically in one Lua script, so every pod enforces the same
// bucket and the same slow-mode interval. When Redis is absent, not
// connected or erroring, the same algorithm runs in process memory: the
// limit then holds per pod only (N pods let a user send up to N times the
// allowance), which is the documented fallback, not the normal mode.

const { parseCapEnv } = require('../config/caps');
const log = require('../log').child({ subsystem: 'chat-limits' });

// Hard bounds that are part of the wire contract rather than tuning knobs.
const MAX_IDENTIFIER_LENGTH = 128;   // RequestId, message Id, UserId (IVS UserId max is 128)
const MAX_SLOW_MODE_SECONDS = 3600;  // longest slow-mode interval a moderator may set

const DEFAULTS = Object.freeze({
  maxPayloadBytes: 8192,       // CHAT_MAX_PAYLOAD_BYTES
  maxMessageLength: 500,       // CHAT_MAX_MESSAGE_LENGTH (code points)
  maxAttributes: 10,           // CHAT_MAX_ATTRIBUTES
  maxAttributesBytes: 1024,    // CHAT_MAX_ATTRIBUTES_BYTES
  maxReasonLength: 256,        // CHAT_MAX_REASON_LENGTH (code points)
  sendBurst: 5,                // CHAT_SEND_BURST
  sendRefillMs: 1000,          // CHAT_SEND_REFILL_MS
  maxConnectionsPerUser: 5,    // CHAT_MAX_CONNECTIONS_PER_USER
});

/**
 * Read the chat limits from `env`. Every value is a positive integer or
 * Infinity ("no limit").
 */
function readChatLimits(env = process.env) {
  return {
    maxPayloadBytes: parseCapEnv('CHAT_MAX_PAYLOAD_BYTES', DEFAULTS.maxPayloadBytes, env),
    maxMessageLength: parseCapEnv('CHAT_MAX_MESSAGE_LENGTH', DEFAULTS.maxMessageLength, env),
    maxAttributes: parseCapEnv('CHAT_MAX_ATTRIBUTES', DEFAULTS.maxAttributes, env),
    maxAttributesBytes: parseCapEnv('CHAT_MAX_ATTRIBUTES_BYTES', DEFAULTS.maxAttributesBytes, env),
    maxReasonLength: parseCapEnv('CHAT_MAX_REASON_LENGTH', DEFAULTS.maxReasonLength, env),
    sendBurst: parseCapEnv('CHAT_SEND_BURST', DEFAULTS.sendBurst, env),
    sendRefillMs: parseCapEnv('CHAT_SEND_REFILL_MS', DEFAULTS.sendRefillMs, env),
    maxConnectionsPerUser: parseCapEnv('CHAT_MAX_CONNECTIONS_PER_USER', DEFAULTS.maxConnectionsPerUser, env),
  };
}

/**
 * A client request that broke a chat limit. `errorCode` is the IVS-style
 * ErrorCode for the ERROR frame; `violation` is a small closed set used for
 * logs (and a metric label once one is declared).
 */
class ChatLimitError extends Error {
  constructor(message, { errorCode, violation, retryAfterMs } = {}) {
    super(message);
    this.name = 'ChatLimitError';
    this.code = 'CHAT_LIMIT';
    this.errorCode = errorCode || 400;
    this.violation = violation || 'invalid_field';
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

const VIOLATIONS = Object.freeze([
  'content_length', 'attributes', 'reason_length', 'invalid_field',
  'rate', 'slow_mode', 'connections',
  // Not a limit as such: a message the channel's review handler (or its
  // fallback result) refused. Counted with the limits so one metric shows
  // every message a sender was told was not delivered.
  'review_denied',
]);

/**
 * The ERROR frame every chat limit violation is reported with. Same keys as
 * the server's existing ERROR frames (Type / RequestId / ErrorCode /
 * ErrorMessage); throttling errors add RetryAfterMs.
 */
function errorFrame({ requestId, errorCode, errorMessage, retryAfterMs }) {
  const frame = { Type: 'ERROR' };
  if (typeof requestId === 'string' && requestId.length <= MAX_IDENTIFIER_LENGTH) frame.RequestId = requestId;
  frame.ErrorCode = errorCode;
  frame.ErrorMessage = errorMessage;
  if (Number.isFinite(retryAfterMs)) frame.RetryAfterMs = Math.max(0, Math.ceil(retryAfterMs));
  return frame;
}

// Length in Unicode code points (IVS counts characters, not bytes or UTF-16
// units, so one emoji is one character).
function codePointLength(s) {
  let n = 0;
  // eslint-disable-next-line no-unused-vars
  for (const _ of s) n++;
  return n;
}

function exceedsLength(s, max) {
  if (!Number.isFinite(max)) return false;
  if (s.length <= max) return false; // code points <= UTF-16 units
  return codePointLength(s) > max;
}

function checkIdentifier(value, field, { required }) {
  if (value === undefined || value === null) {
    if (required) throw new ChatLimitError(`${field} is required`, { violation: 'invalid_field' });
    return;
  }
  if (typeof value !== 'string' || (required && value.length === 0)) {
    throw new ChatLimitError(`${field} must be a string`, { violation: 'invalid_field' });
  }
  if (value.length > MAX_IDENTIFIER_LENGTH) {
    throw new ChatLimitError(`${field} exceeds ${MAX_IDENTIFIER_LENGTH} characters`, { violation: 'invalid_field' });
  }
}

/**
 * Why `userId` cannot be a chat user id, or null when it can. One rule for
 * every place this server mints or accepts one (token mint, chat socket,
 * ban, unban, admin disconnect): 1..128 characters, the IVS UserId limit and
 * the bound DISCONNECT_USER enforces.
 */
function chatUserIdError(userId) {
  if (userId === undefined || userId === null || userId === '') return 'userId required';
  if (typeof userId !== 'string') return 'userId must be a string';
  if (userId.length > MAX_IDENTIFIER_LENGTH) return `userId exceeds ${MAX_IDENTIFIER_LENGTH} characters`;
  return null;
}

function checkReason(reason, limits) {
  if (reason === undefined || reason === null) return;
  if (typeof reason !== 'string') throw new ChatLimitError('Reason must be a string', { violation: 'invalid_field' });
  if (exceedsLength(reason, limits.maxReasonLength)) {
    throw new ChatLimitError(`Reason exceeds ${limits.maxReasonLength} characters`, { violation: 'reason_length' });
  }
}

/** Validate the client-supplied parts of a SEND_MESSAGE. Throws ChatLimitError. */
function validateSendInput({ content, attributes, requestId }, limits) {
  checkIdentifier(requestId, 'RequestId', { required: false });
  if (typeof content !== 'string') throw new ChatLimitError('Content must be a string', { violation: 'invalid_field' });
  if (exceedsLength(content, limits.maxMessageLength)) {
    throw new ChatLimitError(`Content exceeds ${limits.maxMessageLength} characters`, { violation: 'content_length' });
  }
  if (attributes === undefined || attributes === null) return;
  if (typeof attributes !== 'object' || Array.isArray(attributes)) {
    throw new ChatLimitError('Attributes must be an object', { violation: 'attributes' });
  }
  const entries = Object.entries(attributes);
  if (entries.length > limits.maxAttributes) {
    throw new ChatLimitError(`Attributes exceed ${limits.maxAttributes} entries`, { violation: 'attributes' });
  }
  if (Number.isFinite(limits.maxAttributesBytes)) {
    let bytes = 0;
    for (const [k, v] of entries) {
      bytes += Buffer.byteLength(k);
      bytes += Buffer.byteLength(typeof v === 'string' ? v : (JSON.stringify(v) || ''));
    }
    if (bytes > limits.maxAttributesBytes) {
      throw new ChatLimitError(`Attributes exceed ${limits.maxAttributesBytes} bytes`, { violation: 'attributes' });
    }
  }
}

/** Validate a DELETE_MESSAGE from a client. Throws ChatLimitError. */
function validateDeleteInput({ messageId, reason, requestId }, limits) {
  checkIdentifier(requestId, 'RequestId', { required: false });
  checkIdentifier(messageId, 'Id', { required: true });
  checkReason(reason, limits);
}

/** Validate a DISCONNECT_USER from a client. Throws ChatLimitError. */
function validateDisconnectInput({ userId, reason, requestId }, limits) {
  checkIdentifier(requestId, 'RequestId', { required: false });
  checkIdentifier(userId, 'UserId', { required: true });
  checkReason(reason, limits);
}

// ── Send rate + slow mode ──────────────────────────────────────────────

const VERDICT_OK = 0;
const VERDICT_SLOW_MODE = 1;
const VERDICT_RATE = 2;

// Keys use a `{arn}` hash tag so the bucket and the slow-mode setting of one
// channel land in the same slot if Redis is ever clustered (the script
// touches both).
function slowModeKey(arn) {
  return `chat:{${arn}}:slowmode`;
}
function sendStateKey(arn, userId) {
  return `chat:{${arn}}:send:${userId}`;
}

/**
 * Reference implementation of the send decision; SEND_LIMIT_LUA is the same
 * algorithm and the two must stay in step.
 *
 * state: { tokens, ts, last } of the previous accepted send, or null.
 *   burst / refillMs: token bucket (capacity, ms per token); burst 0 = off.
 *   slowModeMs: minimum gap between accepted sends; 0 = off.
 * Slow mode is checked first and a refused send consumes nothing.
 */
function decideSend(state, { now, burst, refillMs, slowModeMs, exemptSlowMode }) {
  const s = state || {};
  const slow = exemptSlowMode ? 0 : slowModeMs;
  if (slow > 0 && Number.isFinite(s.last)) {
    const since = Math.max(0, now - s.last);
    if (since < slow) return { verdict: VERDICT_SLOW_MODE, retryAfterMs: Math.ceil(slow - since) };
  }
  let tokens = 0;
  if (burst > 0) {
    let ts = s.ts;
    tokens = s.tokens;
    if (!Number.isFinite(tokens) || !Number.isFinite(ts)) { tokens = burst; ts = now; }
    const elapsed = Math.max(0, now - ts);
    tokens = Math.min(burst, tokens + elapsed / refillMs);
    // The 1e-6 keeps float noise from the stored token count (Lua writes it
    // back with 14 significant digits) from adding a millisecond.
    if (tokens < 1) return { verdict: VERDICT_RATE, retryAfterMs: Math.ceil((1 - tokens) * refillMs - 1e-6) };
    tokens -= 1;
  }
  return {
    verdict: VERDICT_OK,
    retryAfterMs: 0,
    state: { tokens, ts: now, last: now },
    ttlMs: Math.ceil(Math.max(burst * refillMs, slow)) + 1000,
  };
}

// KEYS[1] = sendStateKey, KEYS[2] = slowModeKey (value: whole seconds)
// ARGV = now_ms, burst (0 = off), refill_ms, exempt_slow_mode ('1' | '0')
// Returns { verdict, retry_after_ms }.
const SEND_LIMIT_LUA = `
local now = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local refill = tonumber(ARGV[3])
local slow = 0
if ARGV[4] ~= '1' then
  slow = (tonumber(redis.call('GET', KEYS[2]) or '0') or 0) * 1000
end
local st = redis.call('HMGET', KEYS[1], 'tokens', 'ts', 'last')
local tokens = tonumber(st[1])
local ts = tonumber(st[2])
local last = tonumber(st[3])
if slow > 0 and last ~= nil then
  local since = now - last
  if since < 0 then since = 0 end
  if since < slow then
    return {1, math.ceil(slow - since)}
  end
end
if burst > 0 then
  if tokens == nil or ts == nil then
    tokens = burst
    ts = now
  end
  local elapsed = now - ts
  if elapsed < 0 then elapsed = 0 end
  tokens = math.min(burst, tokens + elapsed / refill)
  if tokens < 1 then
    return {2, math.ceil((1 - tokens) * refill - 1e-6)}
  end
  tokens = tokens - 1
else
  tokens = 0
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now), 'last', tostring(now))
redis.call('PEXPIRE', KEYS[1], math.ceil(math.max(burst * refill, slow)) + 1000)
return {0, 0}
`;

const LOCAL_GC_INTERVAL_MS = 30_000;
const FALLBACK_WARN_INTERVAL_MS = 60_000;

/**
 * Per-(channel, user) send limiter: token bucket plus slow mode. Uses Redis
 * when `getRedis()` returns a connected mesh, process memory otherwise.
 */
class ChatSendLimiter {
  constructor({ getRedis, limits, now = Date.now } = {}) {
    this._getRedis = typeof getRedis === 'function' ? getRedis : () => null;
    this.limits = limits || readChatLimits();
    this._now = now;
    this._local = new Map();         // `${arn}\0${userId}` -> { tokens, ts, last, expiresAt }
    this._localSlowMode = new Map(); // arn -> seconds
    this._localGcAt = 0;
    this._fallbackWarnAt = 0;
  }

  _bucketParams() {
    const { sendBurst, sendRefillMs } = this.limits;
    const on = Number.isFinite(sendBurst) && Number.isFinite(sendRefillMs);
    return { burst: on ? sendBurst : 0, refillMs: on ? sendRefillMs : 1 };
  }

  _connectedRedis() {
    const mesh = this._getRedis();
    return mesh && mesh.connected && mesh.client ? mesh : null;
  }

  /**
   * Decide whether `userId` may send on `arn` now. Resolves
   * { allowed, verdict, retryAfterMs, backend }.
   */
  async check({ arn, userId, exemptSlowMode = false }) {
    const now = this._now();
    const { burst, refillMs } = this._bucketParams();
    const mesh = this._connectedRedis();
    if (mesh) {
      try {
        const reply = await mesh.client.eval(SEND_LIMIT_LUA, {
          keys: [sendStateKey(arn, userId), slowModeKey(arn)],
          arguments: [String(now), String(burst), String(refillMs), exemptSlowMode ? '1' : '0'],
        });
        const verdict = Number(reply && reply[0]);
        return { allowed: verdict === VERDICT_OK, verdict, retryAfterMs: Number(reply && reply[1]) || 0, backend: 'redis' };
      } catch (e) {
        if (now - this._fallbackWarnAt >= FALLBACK_WARN_INTERVAL_MS) {
          this._fallbackWarnAt = now;
          log.warn({ err: e && e.message }, 'chat send limiter: redis failed, enforcing per-pod in memory');
        }
      }
    }
    return this._checkLocal({ arn, userId, exemptSlowMode, now, burst, refillMs });
  }

  _checkLocal({ arn, userId, exemptSlowMode, now, burst, refillMs }) {
    this._gcLocal(now);
    const key = `${arn}\u0000${userId}`;
    const slowModeMs = (this._localSlowMode.get(arn) || 0) * 1000;
    const d = decideSend(this._local.get(key), { now, burst, refillMs, slowModeMs, exemptSlowMode });
    if (d.verdict === VERDICT_OK) this._local.set(key, { ...d.state, expiresAt: now + d.ttlMs });
    return { allowed: d.verdict === VERDICT_OK, verdict: d.verdict, retryAfterMs: d.retryAfterMs, backend: 'memory' };
  }

  _gcLocal(now) {
    if (now - this._localGcAt < LOCAL_GC_INTERVAL_MS) return;
    this._localGcAt = now;
    for (const [k, v] of this._local) {
      if (v.expiresAt <= now) this._local.delete(k);
    }
  }

  /**
   * Set (seconds > 0) or clear (0) the slow-mode interval for `arn`. With a
   * Redis mesh the setting is persisted for every pod; without one (single
   * pod) it is kept in memory. A mesh that exists but is disconnected is an
   * error: a per-pod setting would silently apply to some users only.
   */
  async setSlowMode(arn, seconds) {
    if (!arn || typeof arn !== 'string') throw new ChatLimitError('arn required', { violation: 'invalid_field' });
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_SLOW_MODE_SECONDS) {
      throw new ChatLimitError(`slow mode interval must be an integer from 0 to ${MAX_SLOW_MODE_SECONDS} seconds`, { violation: 'invalid_field' });
    }
    const mesh = this._getRedis();
    if (mesh) {
      if (!mesh.connected || !mesh.client) {
        throw new ChatLimitError('chat store unavailable; slow mode not changed', { errorCode: 503, violation: 'invalid_field' });
      }
      if (seconds === 0) await mesh.client.del(slowModeKey(arn));
      else await mesh.client.set(slowModeKey(arn), String(seconds));
    }
    if (seconds === 0) this._localSlowMode.delete(arn);
    else this._localSlowMode.set(arn, seconds);
    return { arn, intervalSeconds: seconds, persisted: !!mesh };
  }

  /** Current slow-mode interval for `arn` in seconds (0 = off). */
  async getSlowMode(arn) {
    const mesh = this._connectedRedis();
    if (mesh) {
      try {
        const raw = await mesh.client.get(slowModeKey(arn));
        const n = raw === null || raw === undefined ? 0 : parseInt(raw, 10);
        const seconds = Number.isFinite(n) && n > 0 ? n : 0;
        if (seconds) this._localSlowMode.set(arn, seconds);
        else this._localSlowMode.delete(arn);
        return seconds;
      } catch (e) {
        log.warn({ arn, err: e && e.message }, 'slow mode read failed; using this pod\'s copy');
      }
    }
    return this._localSlowMode.get(arn) || 0;
  }
}

module.exports = {
  DEFAULTS,
  MAX_IDENTIFIER_LENGTH,
  chatUserIdError,
  MAX_SLOW_MODE_SECONDS,
  VIOLATIONS,
  VERDICT_OK,
  VERDICT_SLOW_MODE,
  VERDICT_RATE,
  SEND_LIMIT_LUA,
  ChatLimitError,
  ChatSendLimiter,
  readChatLimits,
  errorFrame,
  codePointLength,
  validateSendInput,
  validateDeleteInput,
  validateDisconnectInput,
  decideSend,
  slowModeKey,
  sendStateKey,
};
