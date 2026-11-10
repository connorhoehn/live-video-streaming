'use strict';

// Message review handler: a per-channel HTTPS hook that sees every chat
// message before it is delivered and answers ALLOW (optionally rewriting
// Content / Attributes) or DENY. The LVS equivalent of the AWS IVS Chat
// room's `messageReviewHandler`, which invokes a Lambda; here the handler
// is a webhook URL.
//
// Request (POST, JSON; IVS's Lambda request shape):
//   { MessageId, Content, Attributes, RoomArn, Sender: { UserId, Attributes } }
// Response (2xx, JSON):
//   { ReviewResult: 'ALLOW'|'DENY', Content?, Attributes? }
//
// The request is signed exactly like outbound webhooks
// (src/services/webhookDispatcher.js): `X-Webhook-Timestamp` and
// `X-LVS-Signature-V2: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`
// with the webhook signing secret (LVS_WEBHOOK_SECRET, or the legacy
// WEBHOOK_HMAC_SECRET). In production an unsigned call is refused, as
// webhooks are; the fallback result then applies.
//
// The target is checked with validateWebhookTarget when configured AND
// before every call, and the connection is pinned to the address that
// passed the check (no second DNS lookup, so DNS rebinding cannot redirect
// it inside the network). A passing check is reused for at most
// TARGET_CACHE_MS; the socket still only ever goes to a vetted address.
//
// Failure handling. The configured `fallbackResult` (ALLOW or DENY) is
// applied, without calling out or after a failed call, when:
//   - the call times out (hard deadline over the whole review, DNS included)
//   - the handler answers non-2xx, non-JSON, an unknown ReviewResult, more
//     than MAX_RESPONSE_BYTES, or a rewrite that breaks the chat limits
//   - the target now fails the address check
//   - this pod already has CHAT_REVIEW_MAX_IN_FLIGHT reviews in flight for
//     the channel (load shedding: a slow handler cannot pile up requests)
//   - the circuit breaker is open: after CHAT_REVIEW_BREAKER_FAILURES
//     consecutive failures no call is made for CHAT_REVIEW_BREAKER_COOLDOWN_MS;
//     then one trial call is let through (half-open) and its outcome closes
//     or re-opens the breaker.
// In-flight counts and breaker state are per pod.

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');
const log = require('../log').child({ subsystem: 'chat-review' });
const { validateWebhookTarget } = require('../utils/webhookTarget');
const { insecureDevMode } = require('../config/insecureDev');
const { ChatLimitError, validateSendInput } = require('./chatLimits');

const REVIEW_ALLOW = 'ALLOW';
const REVIEW_DENY = 'DENY';
const REVIEW_RESULTS = Object.freeze([REVIEW_ALLOW, REVIEW_DENY]);

const MAX_URI_LENGTH = 2048;
const MIN_TIMEOUT_MS = 50;
const DEFAULT_TIMEOUT_MS = 1000;
const HARD_MAX_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const TARGET_CACHE_MS = 5000;

const REVIEW_DEFAULTS = Object.freeze({
  maxTimeoutMs: 3000,        // CHAT_REVIEW_MAX_TIMEOUT_MS (ceiling for a channel's timeoutMs)
  maxInFlight: 32,           // CHAT_REVIEW_MAX_IN_FLIGHT (per channel, per pod)
  breakerFailures: 5,        // CHAT_REVIEW_BREAKER_FAILURES
  breakerCooldownMs: 30_000, // CHAT_REVIEW_BREAKER_COOLDOWN_MS
});

function intEnv(env, name, def, min, max) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < min) {
    log.warn({ name, value: raw, defaultValue: def }, 'invalid review-handler env value; using default');
    return def;
  }
  return Math.min(n, max);
}

function readReviewLimits(env = process.env) {
  return {
    maxTimeoutMs: intEnv(env, 'CHAT_REVIEW_MAX_TIMEOUT_MS', REVIEW_DEFAULTS.maxTimeoutMs, MIN_TIMEOUT_MS, HARD_MAX_TIMEOUT_MS),
    maxInFlight: intEnv(env, 'CHAT_REVIEW_MAX_IN_FLIGHT', REVIEW_DEFAULTS.maxInFlight, 1, 10_000),
    breakerFailures: intEnv(env, 'CHAT_REVIEW_BREAKER_FAILURES', REVIEW_DEFAULTS.breakerFailures, 1, 1000),
    breakerCooldownMs: intEnv(env, 'CHAT_REVIEW_BREAKER_COOLDOWN_MS', REVIEW_DEFAULTS.breakerCooldownMs, 100, 3_600_000),
  };
}

function reviewHandlerKey(arn) {
  return `chat:{${arn}}:review-handler`;
}

function badConfig(message) {
  return new ChatLimitError(message, { errorCode: 400, violation: 'invalid_field' });
}

/**
 * Validate and normalise a review-handler configuration. Resolves
 * { uri, fallbackResult, timeoutMs }; throws ChatLimitError (400).
 */
async function validateReviewHandlerConfig(input, { reviewLimits, lookup, allowedHosts } = {}) {
  const limits = reviewLimits || readReviewLimits();
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badConfig('review handler must be an object');
  const { uri } = input;
  if (typeof uri !== 'string' || uri.length === 0) throw badConfig('uri is required');
  if (uri.length > MAX_URI_LENGTH) throw badConfig(`uri exceeds ${MAX_URI_LENGTH} characters`);
  const fallbackResult = input.fallbackResult === undefined || input.fallbackResult === null
    ? REVIEW_ALLOW : input.fallbackResult;
  if (!REVIEW_RESULTS.includes(fallbackResult)) throw badConfig('fallbackResult must be ALLOW or DENY');
  const timeoutMs = input.timeoutMs === undefined || input.timeoutMs === null
    ? Math.min(DEFAULT_TIMEOUT_MS, limits.maxTimeoutMs) : input.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > limits.maxTimeoutMs) {
    throw badConfig(`timeoutMs must be an integer from ${MIN_TIMEOUT_MS} to ${limits.maxTimeoutMs}`);
  }
  const target = await validateWebhookTarget(uri, {
    ...(lookup ? { lookup } : {}),
    ...(allowedHosts ? { allowedHosts } : {}),
  });
  if (!target.ok) throw badConfig(`uri refused: ${target.reason}`);
  return { uri, fallbackResult, timeoutMs };
}

/** Parse a stored config; null when absent or unreadable. */
function parseStoredConfig(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    const c = JSON.parse(raw);
    if (c && typeof c.uri === 'string' && REVIEW_RESULTS.includes(c.fallbackResult) && Number.isInteger(c.timeoutMs)) {
      return { uri: c.uri, fallbackResult: c.fallbackResult, timeoutMs: c.timeoutMs };
    }
  } catch (_) { /* fall through */ }
  return null;
}

/**
 * Signature headers for `bodyBuf`, the same scheme webhookDispatcher._deliver
 * uses for X-LVS-Signature-V2 (Stripe style: HMAC-SHA256 over "<t>.<body>").
 * The legacy body-only X-LVS-Signature is not sent: it can be replayed with a
 * fresh timestamp, and no existing receiver depends on it here.
 */
function signatureHeaders(secret, bodyBuf, now = new Date()) {
  const headers = { 'X-Webhook-Timestamp': now.toISOString() };
  if (secret) {
    const t = Math.floor(now.getTime() / 1000);
    const v1 = crypto.createHmac('sha256', secret).update(`${t}.`).update(bodyBuf).digest('hex');
    headers['X-LVS-Signature-V2'] = `t=${t},v1=${v1}`;
  }
  return headers;
}

let _secretMemo;
function defaultGetSecret() {
  if (_secretMemo === undefined) {
    // Same resolution (and the same env var precedence) as outbound webhooks.
    const { resolveHmacSecret } = require('../services/webhookDispatcher');
    _secretMemo = resolveHmacSecret().secret || null;
  }
  return _secretMemo;
}

function unsignedCallRefused(env = process.env) {
  return env.NODE_ENV === 'production' && !insecureDevMode(env);
}

/**
 * POST `body` to the pinned address. Resolves { status, body } for any HTTP
 * response; rejects on transport errors, on `signal` abort and when the
 * response exceeds `maxResponseBytes`.
 */
function postPinned({ protocol, hostname, port, path, headers, pinnedAddress, signal, maxResponseBytes }, body) {
  return new Promise((resolve, reject) => {
    const mod = protocol === 'https:' ? https : http;
    const family = pinnedAddress.includes(':') ? 6 : 4;
    const opts = {
      hostname, port, path, method: 'POST', headers, agent: false,
      lookup: (_host, lookupOpts, cb) => {
        if (typeof lookupOpts === 'function') { cb = lookupOpts; lookupOpts = {}; }
        if (lookupOpts && lookupOpts.all) return cb(null, [{ address: pinnedAddress, family }]);
        return cb(null, pinnedAddress, family);
      },
    };
    if (signal) opts.signal = signal;
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    const req = mod.request(opts, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          req.destroy();
          done(reject, Object.assign(new Error(`response exceeds ${maxResponseBytes} bytes`), { reason: 'response_too_large' }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => done(resolve, { status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => done(reject, e));
    });
    req.on('error', (e) => done(reject, e));
    req.end(body);
  });
}

class ReviewFailure extends Error {
  constructor(reason, message) {
    super(message || reason);
    this.reason = reason;
  }
}

class MessageReviewer {
  /**
   * @param {object} [opts]
   * @param {object} [opts.reviewLimits]  readReviewLimits() shape
   * @param {Function} [opts.lookup]      DNS override for the target check (tests)
   * @param {string[]} [opts.allowedHosts] defaults to LVS_WEBHOOK_ALLOWED_HOSTS
   * @param {Function} [opts.getSecret]   signing secret; defaults to the webhook secret
   * @param {Function} [opts.httpPost]    transport override (tests)
   * @param {number} [opts.targetCacheMs] reuse a passing target check this long
   * @param {object} [opts.chatLimits]    content/attribute limits for rewrites
   * @param {Function} [opts.now]
   */
  constructor({ reviewLimits, lookup, allowedHosts, getSecret, httpPost, targetCacheMs, chatLimits, now = Date.now } = {}) {
    this.limits = reviewLimits || readReviewLimits();
    this.chatLimits = chatLimits;
    this._lookup = lookup || null;
    this._allowedHosts = allowedHosts || null;
    this._getSecret = typeof getSecret === 'function' ? getSecret : defaultGetSecret;
    this._httpPost = httpPost || postPinned;
    this._targetCacheMs = Number.isFinite(targetCacheMs) ? Math.max(0, targetCacheMs) : TARGET_CACHE_MS;
    this._now = now;
    this._inFlight = new Map();  // arn -> count
    this._breakers = new Map();  // `${arn}\0${uri}` -> { failures, openUntil, trialInFlight }
    this._targets = new Map();   // uri -> { address, expiresAt }
  }

  _targetOpts() {
    return {
      ...(this._lookup ? { lookup: this._lookup } : {}),
      ...(this._allowedHosts ? { allowedHosts: this._allowedHosts } : {}),
    };
  }

  validateConfig(input) {
    return validateReviewHandlerConfig(input, { reviewLimits: this.limits, ...this._targetOpts() });
  }

  /** Breaker snapshot for `arn` + `uri` (inspection and tests). */
  breakerState(arn, uri) {
    const b = this._breakers.get(`${arn}\u0000${uri}`);
    if (!b) return { state: 'closed', failures: 0 };
    if (b.openUntil > 0) {
      return { state: this._now() < b.openUntil ? 'open' : 'half-open', failures: b.failures, openUntil: b.openUntil };
    }
    return { state: 'closed', failures: b.failures };
  }

  inFlight(arn) {
    return this._inFlight.get(arn) || 0;
  }

  /** Forget breaker and target state for `arn` (config changed or channel deleted). */
  reset(arn) {
    for (const k of Array.from(this._breakers.keys())) {
      if (k.startsWith(`${arn}\u0000`)) this._breakers.delete(k);
    }
  }

  /**
   * Review one message. Never rejects. Resolves
   *   { result: 'ALLOW'|'DENY', content, attributes, source: 'handler'|'fallback', reason? }
   * `content` / `attributes` are the (possibly rewritten) values to deliver.
   */
  async review(arn, config, { messageId, content, attributes, sender }) {
    const fallback = (reason) => {
      log.debug({ arn, reason, fallbackResult: config.fallbackResult }, 'review handler fallback applied');
      return { result: config.fallbackResult, content, attributes, source: 'fallback', reason };
    };

    const bKey = `${arn}\u0000${config.uri}`;
    let b = this._breakers.get(bKey);
    if (!b) { b = { failures: 0, openUntil: 0, trialInFlight: false }; this._breakers.set(bKey, b); }
    let trial = false;
    if (b.openUntil > 0) {
      if (this._now() < b.openUntil || b.trialInFlight) return fallback('breaker_open');
      trial = true;                 // half-open: this call decides
      b.trialInFlight = true;
    }

    const n = this._inFlight.get(arn) || 0;
    if (n >= this.limits.maxInFlight) {
      if (trial) b.trialInFlight = false;
      return fallback('concurrency');
    }
    this._inFlight.set(arn, n + 1);

    const ac = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new ReviewFailure('timeout', `review handler did not answer within ${config.timeoutMs}ms`);
        ac.abort(err);
        reject(err);
      }, config.timeoutMs);
    });
    try {
      const verdict = await Promise.race([
        this._call(arn, config, { messageId, content, attributes, sender }, ac.signal),
        deadline,
      ]);
      b.failures = 0;
      b.openUntil = 0;
      return { ...verdict, source: 'handler' };
    } catch (err) {
      const reason = (err && err.reason) || 'transport';
      b.failures += 1;
      if (trial || b.failures >= this.limits.breakerFailures) {
        b.openUntil = this._now() + this.limits.breakerCooldownMs;
        log.warn({ arn, failures: b.failures, cooldownMs: this.limits.breakerCooldownMs, reason },
          'review handler circuit breaker open');
      }
      log.debug({ arn, reason, err: err && err.message }, 'review handler call failed');
      return fallback(reason);
    } finally {
      clearTimeout(timer);
      if (trial) b.trialInFlight = false;
      const left = (this._inFlight.get(arn) || 1) - 1;
      if (left <= 0) this._inFlight.delete(arn); else this._inFlight.set(arn, left);
    }
  }

  async _target(uri) {
    const now = this._now();
    const cached = this._targets.get(uri);
    if (cached && cached.expiresAt > now) return cached.address;
    const target = await validateWebhookTarget(uri, this._targetOpts());
    if (!target.ok) {
      this._targets.delete(uri);
      throw new ReviewFailure('target_refused', target.reason);
    }
    const address = target.addresses[0];
    if (this._targetCacheMs > 0) {
      if (this._targets.size > 1000) this._targets.clear();
      this._targets.set(uri, { address, expiresAt: now + this._targetCacheMs });
    }
    return address;
  }

  async _call(arn, config, { messageId, content, attributes, sender }, signal) {
    const secret = this._getSecret();
    if (!secret && unsignedCallRefused()) {
      throw new ReviewFailure('unsigned_refused', 'no webhook signing secret configured; unsigned review call refused in production');
    }
    const pinnedAddress = await this._target(config.uri);
    if (signal.aborted) throw signal.reason;

    const bodyBuf = Buffer.from(JSON.stringify({
      MessageId: messageId,
      Content: content,
      Attributes: attributes || {},
      RoomArn: arn,
      Sender: { UserId: sender.UserId, Attributes: sender.Attributes || {} },
    }), 'utf8');
    const u = new URL(config.uri);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': bodyBuf.length,
      ...signatureHeaders(secret, bodyBuf),
    };
    let res;
    try {
      res = await this._httpPost({
        protocol: u.protocol,
        hostname: u.hostname.replace(/^\[|\]$/g, ''),
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers,
        pinnedAddress,
        signal,
        maxResponseBytes: MAX_RESPONSE_BYTES,
      }, bodyBuf);
    } catch (e) {
      if (e instanceof ReviewFailure) throw e;
      throw new ReviewFailure((e && e.reason) || 'transport', e && e.message);
    }
    if (!res || res.status < 200 || res.status >= 300) {
      throw new ReviewFailure('http_status', `review handler answered HTTP ${res && res.status}`);
    }
    if (typeof res.body === 'string' && Buffer.byteLength(res.body) > MAX_RESPONSE_BYTES) {
      throw new ReviewFailure('response_too_large');
    }
    let parsed;
    try { parsed = JSON.parse(res.body); } catch (_) { throw new ReviewFailure('invalid_response', 'response is not JSON'); }
    if (!parsed || typeof parsed !== 'object' || !REVIEW_RESULTS.includes(parsed.ReviewResult)) {
      throw new ReviewFailure('invalid_response', 'ReviewResult must be ALLOW or DENY');
    }
    if (parsed.ReviewResult === REVIEW_DENY) {
      return { result: REVIEW_DENY, content, attributes };
    }
    const newContent = parsed.Content === undefined || parsed.Content === null ? content : parsed.Content;
    const newAttributes = parsed.Attributes === undefined || parsed.Attributes === null ? attributes : parsed.Attributes;
    if (this.chatLimits) {
      try {
        validateSendInput({ content: newContent, attributes: newAttributes }, this.chatLimits);
      } catch (e) {
        throw new ReviewFailure('invalid_rewrite', e && e.message);
      }
    }
    return { result: REVIEW_ALLOW, content: newContent, attributes: newAttributes };
  }
}

module.exports = {
  MessageReviewer,
  REVIEW_ALLOW,
  REVIEW_DENY,
  REVIEW_RESULTS,
  REVIEW_DEFAULTS,
  MAX_URI_LENGTH,
  MIN_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  HARD_MAX_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  readReviewLimits,
  reviewHandlerKey,
  validateReviewHandlerConfig,
  parseStoredConfig,
  signatureHeaders,
  postPinned,
};
