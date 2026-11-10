// Webhook dispatcher for stream.state.change events.
// Emits stream.started / stream.ended JSON POSTs to the channel's webhookUrl.
// Failed deliveries are queued in a single Redis sorted set `webhook:retry`
// keyed by notBefore (ms epoch) and retried with exponential backoff
// (5s, 15s, 60s, 300s) up to 5 attempts total.
//
// Prior implementation kept one LIST per channel (`webhook:retry:<arn>`)
// and walked them every 2s via `KEYS webhook:retry:*`. Redis KEYS is O(N)
// over the entire keyspace; at >1k channels with retries the per-tick
// scan stalled the same Redis instance that owns mesh state + chatHub
// fan-out, so a flapping receiver could degrade ICE-state propagation
// and chat delivery.
//
// The new layout uses ZRANGEBYSCORE LIMIT 100 to drain only the due
// batch (O(log N + k)) and per-item ZREM to claim atomically — two
// workers (multi-pod deploy) racing the same item: only the one whose
// ZREM returns 1 actually delivers.
//
// Redis keys owned by this module (all on the channel-mesh Redis client):
//   webhook:retry                 ZSET  pending retries (see above)
//   webhook:subscriptions         HASH  global subscription id → JSON {id,url,filter,createdAt}
//   webhook:subscriptions:dedup   HASH  "<filter>\n<url>" → subscription id (one sub per pair)
//   webhook:deadletter            LIST  newest-first, capped at DEAD_LETTER_MAX entries
//   webhook:seq:<channelArn>      STRING per-channel event sequence (INCR), TTL SEQUENCE_TTL_SEC
//
// Global subscriptions are cached per pod and re-read from Redis at most
// every SUBSCRIPTION_CACHE_MS (and on every list call). A TTL cache rather
// than pub/sub invalidation: it needs no second (subscriber-mode)
// connection, and it heals by itself after a Redis blip or a missed message,
// at the cost of a few seconds before another pod's change takes effect here.
// Without Redis, subscriptions live in this pod's memory only and are
// written through once Redis is back.
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const log = require('../log').child({ subsystem: 'webhook' });
const { validateWebhookTarget } = require('../utils/webhookTarget');
const { insecureDevMode } = require('../config/insecureDev');
let metrics;
try { metrics = require('../observability/metrics'); } catch (_) { metrics = null; }

// Status-code-aware POST. Resolves with { status, body } on ANY HTTP response
// (so callers can decide success based on statusCode), rejects on transport
// errors and timeouts. The makeHttpRequest helper in utils/http.js silently
// resolves on res.end regardless of statusCode — using it here meant a 401
// HMAC rejection or a 5xx receiver crash was indistinguishable from a 2xx
// "we persisted it" and got logged as `delivered`. That's why platform-api
// "never received" recordings while LVS said the webhook fired successfully.
//
// `pinnedAddress` (from the delivery-time target check) replaces DNS for this
// request, so the socket goes to the address that was validated — a second
// lookup could otherwise return an internal address (DNS rebinding). TLS
// still verifies the certificate against `hostname`.
function postRaw({ protocol, hostname, port, path, headers, timeoutMs, pinnedAddress }, body) {
  return new Promise((resolve, reject) => {
    const mod = protocol === 'https:' ? https : http;
    const opts = { hostname, port, path, method: 'POST', headers };
    if (pinnedAddress) {
      const family = pinnedAddress.includes(':') ? 6 : 4;
      opts.lookup = (_host, lookupOpts, cb) => {
        if (typeof lookupOpts === 'function') { cb = lookupOpts; lookupOpts = {}; }
        if (lookupOpts && lookupOpts.all) return cb(null, [{ address: pinnedAddress, family }]);
        return cb(null, pinnedAddress, family);
      };
    }
    const req = mod.request(opts, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
    });
    if (timeoutMs && timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`webhook POST timed out after ${timeoutMs}ms`));
      });
    }
    req.on('error', (err) => reject(err));
    req.write(body);
    req.end();
  });
}

const BACKOFF_MS = [5000, 15000, 60000, 300000];
const MAX_ATTEMPTS = 5;
const WORKER_TICK_MS = 2000;
const POST_TIMEOUT_MS = 4000;
const WEBHOOK_FORMAT = (process.env.WEBHOOK_FORMAT || 'native').toLowerCase();

// New unified queue: single Redis sorted set, scored by notBefore (ms epoch).
const RETRY_ZSET = 'webhook:retry';
// Legacy per-arn list keys migrated to RETRY_ZSET on first worker start.
const LEGACY_KEY_PREFIX = 'webhook:retry:';
const LEGACY_SCAN_COUNT = 100;
// One bad receiver must not starve the queue: a single tick processes at
// most this many items even if more are ready.
const DRAIN_BATCH_MAX = 100;

const SUBSCRIPTIONS_HASH = 'webhook:subscriptions';
const SUBSCRIPTIONS_DEDUP_HASH = 'webhook:subscriptions:dedup';
const SUBSCRIPTION_CACHE_MS = 5000;

// Deliveries that will not be retried any more. Newest first; LTRIM keeps
// the list bounded. While Redis is down they are held in this pod's memory
// (at most DEAD_LETTER_LOCAL_MAX) and flushed on the next connected tick.
const DEAD_LETTER_LIST = 'webhook:deadletter';
const DEAD_LETTER_MAX = 1000;
const DEAD_LETTER_LOCAL_MAX = 100;

// Per-channel sequence counters. The TTL is refreshed on every event, so a
// counter only expires (and restarts at 1) after a channel has been silent
// for 30 days.
const SEQUENCE_KEY_PREFIX = 'webhook:seq:';
const SEQUENCE_TTL_SEC = 30 * 86400;

/**
 * X-LVS-Signature-V2 header value for `bodyBuf` (Stripe style):
 * `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, so the timestamp
 * a receiver checks is the one signed. The one implementation, shared by
 * outbound webhooks (_deliver) and the chat message review handler
 * (src/chat/messageReview.js).
 */
function signV2(secret, bodyBuf, nowMs = Date.now()) {
  const t = Math.floor(nowMs / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.`).update(bodyBuf).digest('hex');
  return `t=${t},v1=${v1}`;
}

function dedupField(url, filter) { return `${filter}\n${url}`; }

function isOne(reply) { return reply === true || Number(reply) === 1; }

// The event type survives JSON round-trips only in the native envelope; the
// EventBridge envelope carries it as detail.event_name.
function eventTypeOf(event) {
  if (!event) return undefined;
  return event.type || (event.detail && event.detail.event_name) || undefined;
}

// In production every delivery must be signed. INSECURE_DEV_MODE never
// applies when NODE_ENV=production (config/insecureDev.js); the check is
// spelled out so the intent survives a change there.
function unsignedDeliveryRefused(env = process.env) {
  return env.NODE_ENV === 'production' && !insecureDevMode(env);
}

// ── HMAC secret resolution (cross-repo drift, Audit-4 finding #1) ────────────
//
// LVS signs outbound webhooks; platform-api verifies with its own env var name.
// Both names must resolve to the same secret or HMAC verification fails with a
// silent 401 → no DDB write → recording invisible.  Accept both names, prefer
// the more specific `LVS_WEBHOOK_SECRET`, and log which one is active so
// operators can detect a mis-provisioned pod immediately after startup.
//
// Resolution order:
//   1. Both set, same value  → use it, no complaint.
//   2. Both set, differ      → use LVS_WEBHOOK_SECRET, log error.
//   3. Only LVS_WEBHOOK_SECRET → use it.
//   4. Only WEBHOOK_HMAC_SECRET → use it (legacy path).
//   5. Neither               → null (fail-closed in _deliver).
function resolveHmacSecret() {
  const specific = process.env.LVS_WEBHOOK_SECRET;
  const legacy   = process.env.WEBHOOK_HMAC_SECRET;

  if (specific && legacy) {
    if (specific !== legacy) {
      log.error(
        { vars: ['LVS_WEBHOOK_SECRET', 'WEBHOOK_HMAC_SECRET'] },
        'HMAC env var drift: LVS_WEBHOOK_SECRET and WEBHOOK_HMAC_SECRET are both set ' +
        'but differ — using LVS_WEBHOOK_SECRET. Align both vars to prevent recording loss.'
      );
    }
    log.info({ var_name: 'LVS_WEBHOOK_SECRET' }, 'webhook HMAC signing active');
    try { if (metrics) metrics.incWebhookSigningVar('LVS_WEBHOOK_SECRET'); } catch (_) {}
    return { secret: specific, varName: 'LVS_WEBHOOK_SECRET' };
  }
  if (specific) {
    log.info({ var_name: 'LVS_WEBHOOK_SECRET' }, 'webhook HMAC signing active');
    try { if (metrics) metrics.incWebhookSigningVar('LVS_WEBHOOK_SECRET'); } catch (_) {}
    return { secret: specific, varName: 'LVS_WEBHOOK_SECRET' };
  }
  if (legacy) {
    log.info({ var_name: 'WEBHOOK_HMAC_SECRET' }, 'webhook HMAC signing active (legacy var name)');
    try { if (metrics) metrics.incWebhookSigningVar('WEBHOOK_HMAC_SECRET'); } catch (_) {}
    return { secret: legacy, varName: 'WEBHOOK_HMAC_SECRET' };
  }
  log.error(
    'webhook HMAC signing secret not configured: set LVS_WEBHOOK_SECRET (preferred) ' +
    'or WEBHOOK_HMAC_SECRET. Outbound webhooks will be unsigned — platform-api will ' +
    'reject them with 401 and recordings will not be persisted in the DB.'
  );
  try { if (metrics) metrics.incWebhookSigningVar('none'); } catch (_) {}
  return { secret: null, varName: 'none' };
}

const { secret: _hmacSecret, varName: _hmacVarName } = resolveHmacSecret();

const EB_DETAIL_TYPES = {
  'stream.started': 'IVS Stream State Change',
  'stream.ended': 'IVS Stream State Change',
  'stream.health.degraded': 'IVS Stream Health Change',
  'stream.health.recovered': 'IVS Stream Health Change',
  'session.created': 'IVS Session State Change',
  'session.ended': 'IVS Session State Change',
  'channel.created': 'IVS Channel State Change',
  'channel.updated': 'IVS Channel State Change',
  'channel.deleted': 'IVS Channel State Change',
  'recording.started': 'IVS Recording State Change',
  'recording.completed': 'IVS Recording State Change',
  'stream.thumbnail.updated': 'IVS Stream Thumbnail Update',
  // Publish revoke / grant (src/api/channels/participants.js): participant
  // events, which IVS real-time sends as "IVS Stage Update".
  'participant.publish-revoked': 'IVS Stage Update',
  'participant.publish-granted': 'IVS Stage Update',
};

function buildEventBridgePayload(eventType, channelArn, channel, data) {
  return {
    version: '0',
    id: crypto.randomUUID(),
    'detail-type': EB_DETAIL_TYPES[eventType] || 'IVS Custom Event',
    source: 'aws.ivs',
    account: 'local',
    time: new Date().toISOString(),
    region: 'us-east-1',
    resources: [channelArn],
    detail: {
      event_name: eventType,
      stream_id: channelArn,
      ...(data || {})
    }
  };
}

class WebhookDispatcher {
  constructor({ channelStore, redisMesh, httpPost, targetLookup }) {
    this.channelStore = channelStore;
    this.redisMesh = redisMesh;
    this._workerTimer = null;
    this._migrated = false;
    // HTTP POST is injectable so tests don't need to round-trip a real
    // socket. Defaults to the file-level postRaw.
    this._httpPost = httpPost || postRaw;
    // DNS for the delivery-time target check (tests inject a stub).
    this._targetLookup = targetLookup || null;
    // Global subscriptions: consumers that receive events for ALL channels
    // matching their filter pattern (IVS EventBridge-style rules).
    // Array of { id, url, filter, createdAt } where filter is a detail-type
    // string, an event type, or '*'. This is a per-pod cache of
    // SUBSCRIPTIONS_HASH (see the header comment).
    this._globalSubs = [];
    this._subsLoadedAt = 0;
    this._subsRefreshing = null;
    // Changes made while Redis was unavailable, written through on reconnect.
    this._pendingSubCreates = new Map(); // id → record
    this._pendingSubDeletes = new Set(); // id
    this._localDeadLetters = [];
    this._warned = new Set();
    this.stats = { unsignedRefused: 0, deadLettered: 0 };
  }

  get connected() { return this.redisMesh && this.redisMesh.connected; }
  get client() { return this.redisMesh && this.redisMesh.client; }

  _warnOnce(key, fields, msg) {
    if (this._warned.has(key)) return;
    this._warned.add(key);
    log.warn(fields, msg);
  }

  // ── Global subscriptions ──────────────────────────────────────────────────

  _cacheSub(rec) {
    const idx = this._globalSubs.findIndex(s => s.id === rec.id);
    if (idx >= 0) this._globalSubs[idx] = rec;
    else this._globalSubs.push(rec);
  }

  _uncacheSub(id) {
    const idx = this._globalSubs.findIndex(s => s.id === id);
    if (idx < 0) return false;
    this._globalSubs.splice(idx, 1);
    return true;
  }

  /**
   * Re-read the subscription set from Redis when the cache is older than
   * SUBSCRIPTION_CACHE_MS (or always, with `force`). Writes through any
   * change made while Redis was down first. Without Redis the cache is the
   * source of truth and this is a no-op.
   */
  async _refreshSubscriptions({ force = false } = {}) {
    if (!this.connected) return;
    if (!force && Date.now() - this._subsLoadedAt < SUBSCRIPTION_CACHE_MS) return;
    if (this._subsRefreshing) return this._subsRefreshing;
    this._subsRefreshing = (async () => {
      try {
        await this._flushPendingSubscriptionChanges();
        const all = await this.client.hGetAll(SUBSCRIPTIONS_HASH);
        const list = [];
        for (const raw of Object.values(all || {})) {
          try {
            const rec = JSON.parse(raw);
            if (rec && rec.id && rec.url) list.push(rec);
          } catch (_) { /* skip a corrupt record */ }
        }
        list.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
        // Changes Redis has not accepted yet still apply on this pod.
        for (const rec of this._pendingSubCreates.values()) {
          if (!list.some(s => s.id === rec.id)) list.push(rec);
        }
        this._globalSubs = list.filter(s => !this._pendingSubDeletes.has(s.id));
      } catch (err) {
        this._warnOnce('subs-refresh', { err: err.message },
          'could not read webhook subscriptions from Redis; using this pod\'s cached set');
      } finally {
        // Stamp failures too, so a broken Redis is not hit on every emit.
        this._subsLoadedAt = Date.now();
      }
    })().finally(() => { this._subsRefreshing = null; });
    return this._subsRefreshing;
  }

  async _flushPendingSubscriptionChanges() {
    for (const id of [...this._pendingSubDeletes]) {
      await this._deleteSubscriptionInRedis(id);
      this._pendingSubDeletes.delete(id);
    }
    for (const rec of [...this._pendingSubCreates.values()]) {
      const winner = await this._createSubscriptionInRedis(rec);
      this._pendingSubCreates.delete(rec.id);
      if (winner !== rec.id) {
        // Another pod registered the same (url, filter) meanwhile.
        this._uncacheSub(rec.id);
      }
      log.info({ id: winner, url: rec.url, filter: rec.filter }, 'global subscription written through to Redis');
    }
  }

  // Store `rec`; returns the id that now owns its (url, filter) pair, which
  // is an existing subscription's id when one was already registered.
  async _createSubscriptionInRedis(rec) {
    const client = this.client;
    const field = dedupField(rec.url, rec.filter);
    // Record first, index second: the dedup index then never points at a
    // record that was not written.
    await client.hSet(SUBSCRIPTIONS_HASH, rec.id, JSON.stringify(rec));
    if (isOne(await client.hSetNX(SUBSCRIPTIONS_DEDUP_HASH, field, rec.id))) return rec.id;
    const existingId = await client.hGet(SUBSCRIPTIONS_DEDUP_HASH, field);
    if (existingId && existingId !== rec.id
        && await client.hGet(SUBSCRIPTIONS_HASH, existingId)) {
      await client.hDel(SUBSCRIPTIONS_HASH, rec.id);
      return existingId;
    }
    // The index pointed at a deleted record: take it over.
    await client.hSet(SUBSCRIPTIONS_DEDUP_HASH, field, rec.id);
    return rec.id;
  }

  async _deleteSubscriptionInRedis(id) {
    const client = this.client;
    const raw = await client.hGet(SUBSCRIPTIONS_HASH, id);
    const removed = Number(await client.hDel(SUBSCRIPTIONS_HASH, id)) > 0;
    if (raw) {
      try {
        const rec = JSON.parse(raw);
        const field = dedupField(rec.url, rec.filter);
        if (await client.hGet(SUBSCRIPTIONS_DEDUP_HASH, field) === id) {
          await client.hDel(SUBSCRIPTIONS_DEDUP_HASH, field);
        }
      } catch (_) { /* corrupt record: the hash entry is gone, that is enough */ }
    }
    return removed;
  }

  /**
   * Register a global event subscription. Events matching the filter
   * are POSTed to `url` for ALL channels (no per-channel webhookUrl needed).
   * Stored in Redis so every pod delivers to it and it survives restarts.
   * @param {string} url - Endpoint to POST events to
   * @param {string} [filter='*'] - detail-type filter ('*' = all events,
   *   or a specific detail-type like 'IVS Stream State Change')
   * @returns {Promise<{ id: string }>} subscription handle
   */
  async subscribe(url, filter = '*') {
    // Idempotent on (url, filter): consumers (e.g. platform-api's
    // LVS_WEBHOOK_BOOTSTRAP) re-register on every boot against this
    // long-lived process. Without dedup that accumulated 2,356 identical
    // subscriptions (2026-08-21), so ONE recording event fanned out into
    // thousands of HTTP deliveries through the SFU event loop — starving
    // signaling right as calls started (frozen remote tiles). Dedup is
    // cluster-wide through SUBSCRIPTIONS_DEDUP_HASH.
    const rec = { id: crypto.randomUUID(), url, filter, createdAt: new Date().toISOString() };
    if (this.connected) {
      try {
        const id = await this._createSubscriptionInRedis(rec);
        if (id !== rec.id) {
          log.info({ id, url, filter }, 'global subscription already registered (dedup)');
          const existing = this._globalSubs.find(s => s.id === id);
          if (!existing) await this._refreshSubscriptions({ force: true });
          return { id };
        }
        this._cacheSub(rec);
        log.info({ id, url, filter }, 'global subscription registered');
        return { id };
      } catch (err) {
        log.warn({ err: err.message, url, filter }, 'could not store webhook subscription in Redis; holding it on this pod');
      }
    }
    // No Redis: this pod only, written through when Redis returns.
    const existing = this._globalSubs.find(s => s.url === url && s.filter === filter);
    if (existing) {
      log.info({ id: existing.id, url, filter }, 'global subscription already registered (dedup)');
      return { id: existing.id };
    }
    this._cacheSub(rec);
    this._pendingSubCreates.set(rec.id, rec);
    log.warn({ id: rec.id, url, filter },
      'global subscription registered in this pod\'s memory only (Redis unavailable): other pods will not deliver to it until Redis is back');
    return { id: rec.id };
  }

  async unsubscribe(id) {
    const wasPending = this._pendingSubCreates.delete(id);
    if (this.connected) {
      try {
        const removed = await this._deleteSubscriptionInRedis(id);
        const cached = this._uncacheSub(id);
        if (removed || cached || wasPending) {
          log.info({ id }, 'global subscription removed');
          return true;
        }
        return false;
      } catch (err) {
        log.warn({ err: err.message, id }, 'could not delete webhook subscription in Redis; removing it on this pod');
      }
    }
    const cached = this._uncacheSub(id);
    if (!cached && !wasPending) return false;
    // A record that reached Redis must be deleted there once it is back.
    if (!wasPending) this._pendingSubDeletes.add(id);
    log.info({ id }, 'global subscription removed');
    return true;
  }

  async getSubscriptions() {
    await this._refreshSubscriptions({ force: true });
    return this._globalSubs.map(s => ({ id: s.id, url: s.url, filter: s.filter }));
  }

  // ── Emit ──────────────────────────────────────────────────────────────────

  // Next per-channel sequence number, or undefined when Redis cannot supply
  // one. A per-pod counter would not be monotonic across pods, so the field
  // is omitted rather than filled with a misleading value.
  async _nextSequence(channelArn) {
    if (!channelArn || !this.connected) return undefined;
    const key = SEQUENCE_KEY_PREFIX + channelArn;
    try {
      const seq = Number(await this.client.incr(key));
      if (!Number.isSafeInteger(seq) || seq < 1) return undefined;
      try {
        Promise.resolve(this.client.expire(key, SEQUENCE_TTL_SEC)).catch(() => {});
      } catch (_) { /* the counter is valid even if its TTL is not refreshed */ }
      return seq;
    } catch (err) {
      this._warnOnce('sequence', { err: err.message },
        'could not allocate a webhook sequence number; events go out without `sequence`');
      return undefined;
    }
  }

  async emit(channelArn, eventType, payload) {
    try {
      let event;
      if (WEBHOOK_FORMAT === 'eventbridge') {
        const ch = channelArn ? await this.channelStore.get(channelArn).catch(() => null) : null;
        event = buildEventBridgePayload(eventType, channelArn, ch, payload);
        Object.defineProperty(event, 'type', { value: eventType, enumerable: false });
      } else {
        event = {
          id: crypto.randomUUID(),
          type: eventType,
          channelArn,
          occurredAt: new Date().toISOString(),
          data: payload || {}
        };
      }

      const ch = await this.channelStore.get(channelArn).catch(() => null);
      await this._refreshSubscriptions();
      const detailType = EB_DETAIL_TYPES[eventType] || 'IVS Custom Event';
      const subs = this._globalSubs.filter(sub =>
        sub.filter === '*' || sub.filter === detailType || sub.filter === eventType);
      const channelUrl = ch && ch.webhookUrl;
      if (!channelUrl && subs.length === 0) return;

      // One number per event per channel, shared by every receiver of it,
      // and kept across retries and replays (it is part of the stored event).
      const sequence = await this._nextSequence(channelArn);
      if (sequence !== undefined) event.sequence = sequence;

      // Deliver to per-channel webhookUrl
      if (channelUrl) {
        await this._deliver(channelUrl, event, 1, channelArn);
      }

      // Deliver to global subscribers matching the event's detail-type
      for (const sub of subs) {
        this._deliver(sub.url, event, 1, channelArn).catch(() => {});
      }
    } catch (err) {
      log.error({ err: err.message }, 'emit failed');
    }
  }

  // ── Delivery ──────────────────────────────────────────────────────────────

  /**
   * POST one event. Resolves with the outcome: 'delivered', 'retrying',
   * 'dead-lettered', or 'refused' (target not allowed).
   */
  async _deliver(url, event, attempt, channelArn, firstAttemptAt) {
    const startedAt = firstAttemptAt || new Date().toISOString();
    const eventType = eventTypeOf(event);
    if (!_hmacSecret && unsignedDeliveryRefused()) {
      this.stats.unsignedRefused++;
      try { if (metrics) metrics.recordWebhookDelivery(eventType, 'fail'); } catch (_) {}
      log.error({ channelArn, eventType, url },
        'delivery refused — no webhook signing secret (LVS_WEBHOOK_SECRET) in production; event dead-lettered');
      await this._deadLetter({
        url, event, channelArn, attempts: attempt - 1,
        reason: 'unsigned_refused',
        lastError: 'no webhook signing secret configured; unsigned delivery refused in production',
        firstAttemptAt: startedAt,
      });
      return 'dead-lettered';
    }
    // Re-check the target every attempt: it was validated when registered,
    // but its DNS can change since. A refused target is dropped, not retried.
    const target = await validateWebhookTarget(url,
      this._targetLookup ? { lookup: this._targetLookup } : {});
    if (!target.ok) {
      log.warn({ channelArn, eventType, reason: target.reason }, 'delivery refused — webhook target is not allowed');
      return 'refused';
    }
    try {
      const u = new URL(url);
      // Build the exact bytes once. HMAC must be computed over the SAME
      // buffer we ship, and Content-Length must equal Buffer.byteLength of
      // that buffer (NOT body.length — a multibyte UTF-8 char in the
      // recording filename would shift the byte count by one and the
      // receiver's raw-body parser would either truncate or stall).
      const bodyBuf = Buffer.from(JSON.stringify(event), 'utf8');
      const now = new Date();
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': bodyBuf.length,
        // platform-api's lvsWebhooks receiver pairs HMAC verification with a
        // replay-window check on `x-webhook-timestamp` (±5min, see
        // platform-api/src/lib/webhook-replay.ts). Without this header it
        // rejects with 401 `missing x-webhook-timestamp header`. This header
        // is NOT covered by X-LVS-Signature; X-LVS-Signature-V2 below signs
        // its own timestamp.
        'X-Webhook-Timestamp': now.toISOString(),
      };
      if (_hmacSecret) {
        // Legacy signature over the body bytes only. Unchanged so existing
        // receivers keep verifying; a captured delivery can be replayed with
        // a fresh X-Webhook-Timestamp, which is why V2 exists. Removing this
        // header is a later step, coordinated with every receiver.
        const sig = crypto.createHmac('sha256', _hmacSecret).update(bodyBuf).digest('hex');
        headers['X-LVS-Signature'] = `sha256=${sig}`;
        headers['X-LVS-Signature-V2'] = signV2(_hmacSecret, bodyBuf, now.getTime());
      }
      if (event && event.sequence !== undefined) {
        headers['X-LVS-Sequence'] = String(event.sequence);
      }
      const res = await this._httpPost({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers,
        timeoutMs: POST_TIMEOUT_MS,
        pinnedAddress: target.addresses[0],
      }, bodyBuf);
      // Non-2xx is a delivery failure. Previously we logged `delivered` on
      // any response at all (incl. 401 from a bad HMAC, 404 from a wrong
      // route mount, 500 from a receiver crash) which made the
      // "platform-api never persisted my recording" bug impossible to
      // diagnose from LVS logs alone.
      if (res.status < 200 || res.status >= 300) {
        const snippet = (res.body || '').slice(0, 200);
        const err = new Error(`receiver returned HTTP ${res.status}: ${snippet}`);
        err.httpStatus = res.status;
        throw err;
      }
      log.info({ eventType, channelArn, attempt, status: res.status }, 'delivered');
      return 'delivered';
    } catch (err) {
      log.warn({ attempt, maxAttempts: MAX_ATTEMPTS, channelArn, err: err.message, httpStatus: err.httpStatus }, 'delivery failed');
      return this._enqueueRetry(channelArn, url, event, attempt, {
        lastError: err.message, httpStatus: err.httpStatus, firstAttemptAt: startedAt,
      });
    }
  }

  async _enqueueRetry(channelArn, url, event, attempt, failure = {}) {
    const deadLetter = (reason, lastError) => this._deadLetter({
      url, event, channelArn, attempts: attempt, reason,
      lastError: lastError || failure.lastError,
      httpStatus: failure.httpStatus,
      firstAttemptAt: failure.firstAttemptAt,
    }).then(() => 'dead-lettered');
    if (attempt >= MAX_ATTEMPTS) {
      log.error({ eventType: eventTypeOf(event), channelArn, attempts: attempt }, 'giving up after max attempts; dead-lettered');
      return deadLetter('max_attempts');
    }
    if (!this.connected) {
      log.error({ eventType: eventTypeOf(event), channelArn, attempts: attempt }, 'retry queue unavailable (Redis down); dead-lettered');
      return deadLetter('retry_queue_unavailable');
    }
    const nextAttempt = attempt + 1;
    const delay = BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)];
    const notBefore = Date.now() + delay;
    // Member encodes everything needed to re-deliver. channelArn used to
    // live in the key suffix; it is now part of the JSON body so the
    // sorted-set member is self-contained.
    // A nonce prevents identical retries (same url/event/attempt within a
    // single ms) from collapsing into one ZSET member.
    const member = JSON.stringify({
      url, event, attempt: nextAttempt, channelArn,
      notBefore,
      firstAttemptAt: failure.firstAttemptAt,
      nonce: crypto.randomBytes(6).toString('hex'),
    });
    try {
      await this.client.zAdd(RETRY_ZSET, [{ score: notBefore, value: member }]);
      return 'retrying';
    } catch (err) {
      log.error({ err: err.message, channelArn }, 'enqueue retry failed; dead-lettered');
      return deadLetter('retry_queue_unavailable', `${failure.lastError || 'delivery failed'}; retry enqueue failed: ${err.message}`);
    }
  }

  // ── Dead letters ──────────────────────────────────────────────────────────

  // Entries carry the event, target and failure details — never the signing
  // secret (it is applied per send and not part of the event).
  async _deadLetter({ url, event, channelArn, attempts, reason, lastError, httpStatus, firstAttemptAt }) {
    const now = new Date().toISOString();
    const entry = {
      id: crypto.randomUUID(),
      url,
      channelArn: channelArn || null,
      eventType: eventTypeOf(event) || null,
      event,
      attempts,
      reason,
      lastError: lastError ? String(lastError).slice(0, 500) : null,
      httpStatus: httpStatus || null,
      firstAttemptAt: firstAttemptAt || now,
      deadLetteredAt: now,
    };
    this.stats.deadLettered++;
    if (this.connected) {
      try {
        await this._pushDeadLetter(JSON.stringify(entry));
        return entry;
      } catch (err) {
        log.error({ err: err.message, channelArn }, 'could not write dead letter to Redis; holding it on this pod');
      }
    }
    this._localDeadLetters.unshift(entry);
    if (this._localDeadLetters.length > DEAD_LETTER_LOCAL_MAX) {
      const dropped = this._localDeadLetters.pop();
      log.error({ id: dropped.id, eventType: dropped.eventType, channelArn: dropped.channelArn },
        'in-memory dead-letter buffer full; oldest entry dropped');
    }
    return entry;
  }

  async _pushDeadLetter(raw) {
    await this.client.lPush(DEAD_LETTER_LIST, raw);
    await this.client.lTrim(DEAD_LETTER_LIST, 0, DEAD_LETTER_MAX - 1);
  }

  async _flushLocalDeadLetters() {
    if (!this.connected || this._localDeadLetters.length === 0) return;
    // Oldest first, so the Redis list stays newest-first.
    while (this._localDeadLetters.length > 0) {
      const entry = this._localDeadLetters[this._localDeadLetters.length - 1];
      try {
        await this._pushDeadLetter(JSON.stringify(entry));
      } catch (err) {
        log.error({ err: err.message }, 'dead-letter flush to Redis failed');
        return;
      }
      this._localDeadLetters.pop();
    }
  }

  /** Newest first. Reads Redis when available, else this pod's buffer. */
  async listDeadLetters({ limit = 100 } = {}) {
    const n = Math.max(1, Math.min(Number(limit) || 100, DEAD_LETTER_MAX));
    if (this.connected) {
      await this._flushLocalDeadLetters();
      const raws = await this.client.lRange(DEAD_LETTER_LIST, 0, n - 1);
      const entries = [];
      for (const raw of raws || []) {
        try { entries.push(JSON.parse(raw)); } catch (_) { /* skip corrupt */ }
      }
      // Anything the flush could not move is still worth showing.
      return { source: 'redis', entries: [...this._localDeadLetters, ...entries].slice(0, n) };
    }
    return { source: 'memory', entries: this._localDeadLetters.slice(0, n) };
  }

  /**
   * Remove one dead letter and deliver its event again from attempt 1 (a
   * fresh retry cycle; a failure dead-letters it again). Removal is atomic
   * (LREM), so two pods replaying the same id deliver it once.
   * @returns {Promise<{ found: boolean, outcome?: string }>}
   */
  async replayDeadLetter(id) {
    let entry = null;
    const localIdx = this._localDeadLetters.findIndex(e => e.id === id);
    if (localIdx >= 0) {
      entry = this._localDeadLetters.splice(localIdx, 1)[0];
    } else if (this.connected) {
      const raws = await this.client.lRange(DEAD_LETTER_LIST, 0, -1);
      for (const raw of raws || []) {
        let parsed;
        try { parsed = JSON.parse(raw); } catch (_) { continue; }
        if (parsed && parsed.id === id) {
          if (Number(await this.client.lRem(DEAD_LETTER_LIST, 1, raw)) > 0) entry = parsed;
          break;
        }
      }
    }
    if (!entry) return { found: false };
    log.info({ id, eventType: entry.eventType, channelArn: entry.channelArn }, 'replaying dead-lettered webhook');
    const outcome = await this._deliver(entry.url, entry.event, 1, entry.channelArn);
    return { found: true, outcome };
  }

  startRetryWorker() {
    if (this._workerTimer) return;
    // Fire-and-forget legacy migration on first start. The drain tick may
    // run concurrently; that is safe because migration only writes to the
    // sorted set and deletes legacy list keys, while drain reads/removes
    // from the sorted set — disjoint write sets per item.
    this._migrateLegacyKeys().catch(err => {
      log.error({ err: err.message }, 'legacy migration failed');
    });
    // Load the cluster-wide subscription set before the first event.
    this._refreshSubscriptions({ force: true }).catch(() => {});
    this._workerTimer = setInterval(() => this._drain().catch(err => {
      log.error({ err: err.message }, 'retry worker error');
    }), WORKER_TICK_MS);
    log.info('retry worker started');
  }

  stop() {
    if (this._workerTimer) {
      clearInterval(this._workerTimer);
      this._workerTimer = null;
    }
  }

  /**
   * Cursor-paged SCAN over legacy `webhook:retry:<arn>` lists, migrating
   * each item into the unified sorted set, then deleting the list.
   *
   * Idempotent: a second invocation finds no matching keys and is a no-op.
   * Safe under rolling upgrade — multiple pods may run migration at the
   * same time; LPOP-per-item drains each list serially so no item is
   * double-migrated (the first pod to LPOP wins; the loser sees null).
   */
  async _migrateLegacyKeys() {
    if (!this.connected) return { migrated: 0, lists: 0 };
    if (this._migrated) return { migrated: 0, lists: 0 };
    this._migrated = true;
    const client = this.client;
    if (typeof client.scan !== 'function') {
      log.warn('redis client lacks SCAN; skipping legacy migration');
      return { migrated: 0, lists: 0 };
    }
    let migrated = 0;
    let listsSeen = 0;
    let cursor = '0';
    const seen = new Set();
    do {
      let reply;
      try {
        reply = await client.scan(cursor, { MATCH: `${LEGACY_KEY_PREFIX}*`, COUNT: LEGACY_SCAN_COUNT });
      } catch (_) {
        try {
          reply = await client.scan(cursor, 'MATCH', `${LEGACY_KEY_PREFIX}*`, 'COUNT', LEGACY_SCAN_COUNT);
        } catch (err) {
          log.error({ err: err.message }, 'legacy SCAN failed');
          return { migrated, lists: listsSeen };
        }
      }
      let keys;
      if (Array.isArray(reply)) {
        cursor = String(reply[0]);
        keys = reply[1] || [];
      } else {
        cursor = String(reply.cursor);
        keys = reply.keys || [];
      }
      for (const key of keys) {
        if (seen.has(key)) continue;
        seen.add(key);
        listsSeen++;
        const arn = key.substring(LEGACY_KEY_PREFIX.length);
        // LPOP one at a time so a sibling pod doing migration at the
        // same time can't double-migrate the same payload.
        for (;;) {
          let raw;
          try {
            raw = await client.lPop(key);
          } catch (err) {
            log.error({ err: err.message, key }, 'legacy LPOP failed');
            break;
          }
          if (!raw) break;
          let item;
          try { item = JSON.parse(raw); } catch { continue; }
          const notBefore = Number(item.notBefore) || Date.now();
          const member = JSON.stringify({
            url: item.url,
            event: item.event,
            attempt: item.attempt,
            channelArn: arn,
            notBefore,
            nonce: crypto.randomBytes(6).toString('hex'),
          });
          try {
            await client.zAdd(RETRY_ZSET, [{ score: notBefore, value: member }]);
            migrated++;
          } catch (err) {
            log.error({ err: err.message, key }, 'legacy zAdd failed');
          }
        }
        try { await client.del(key); } catch (_) { /* best-effort */ }
      }
    } while (cursor !== '0');
    if (migrated > 0 || listsSeen > 0) {
      log.info({ migrated, lists: listsSeen }, 'legacy retry keys migrated to sorted set');
    }
    return { migrated, lists: listsSeen };
  }

  async _drain() {
    if (!this.connected) return;
    // Housekeeping that waits for Redis: dead letters and subscription
    // changes held in memory while it was down, and the periodic re-read
    // of subscriptions made on other pods.
    await this._flushLocalDeadLetters();
    await this._refreshSubscriptions();
    const now = Date.now();
    let ready;
    try {
      ready = await this.client.zRangeByScore(
        RETRY_ZSET,
        0,
        now,
        { LIMIT: { offset: 0, count: DRAIN_BATCH_MAX } }
      );
    } catch (err) {
      log.error({ err: err.message }, 'zRangeByScore failed');
      return;
    }
    if (!ready || ready.length === 0) return;
    for (const member of ready) {
      // Atomic claim: ZREM returns 1 if WE removed it, 0 if a sibling
      // pod beat us. Skip on 0 — they own the delivery.
      let removed = 0;
      try {
        removed = await this.client.zRem(RETRY_ZSET, member);
      } catch (err) {
        log.error({ err: err.message }, 'zRem failed');
        continue;
      }
      if (!removed) continue;
      let item;
      try { item = JSON.parse(member); } catch { continue; }
      await this._deliver(item.url, item.event, item.attempt, item.channelArn, item.firstAttemptAt);
    }
  }
}

module.exports = WebhookDispatcher;
module.exports.buildEventBridgePayload = buildEventBridgePayload;
module.exports.postRaw = postRaw;
module.exports.RETRY_ZSET = RETRY_ZSET;
module.exports.LEGACY_KEY_PREFIX = LEGACY_KEY_PREFIX;
module.exports.DRAIN_BATCH_MAX = DRAIN_BATCH_MAX;
module.exports.resolveHmacSecret = resolveHmacSecret;
module.exports.signV2 = signV2;
module.exports.SUBSCRIPTIONS_HASH = SUBSCRIPTIONS_HASH;
module.exports.SUBSCRIPTIONS_DEDUP_HASH = SUBSCRIPTIONS_DEDUP_HASH;
module.exports.SUBSCRIPTION_CACHE_MS = SUBSCRIPTION_CACHE_MS;
module.exports.DEAD_LETTER_LIST = DEAD_LETTER_LIST;
module.exports.DEAD_LETTER_MAX = DEAD_LETTER_MAX;
module.exports.SEQUENCE_KEY_PREFIX = SEQUENCE_KEY_PREFIX;
module.exports.SEQUENCE_TTL_SEC = SEQUENCE_TTL_SEC;
module.exports.MAX_ATTEMPTS = MAX_ATTEMPTS;
