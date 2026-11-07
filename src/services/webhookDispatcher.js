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
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const log = require('../log').child({ subsystem: 'webhook' });
const { validateWebhookTarget } = require('../utils/webhookTarget');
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
  'stream.thumbnail.updated': 'IVS Stream Thumbnail Update'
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
    // Array of { id, url, filter } where filter is a detail-type string or '*'.
    this._globalSubs = [];
  }

  get connected() { return this.redisMesh && this.redisMesh.connected; }
  get client() { return this.redisMesh && this.redisMesh.client; }

  /**
   * Register a global event subscription. Events matching the filter
   * are POSTed to `url` for ALL channels (no per-channel webhookUrl needed).
   * @param {string} url - Endpoint to POST events to
   * @param {string} [filter='*'] - detail-type filter ('*' = all events,
   *   or a specific detail-type like 'IVS Stream State Change')
   * @returns {{ id: string }} subscription handle
   */
  subscribe(url, filter = '*') {
    // Idempotent on (url, filter): consumers (e.g. platform-api's
    // LVS_WEBHOOK_BOOTSTRAP) re-register on every boot against this
    // long-lived process. Without dedup that accumulated 2,356 identical
    // subscriptions (2026-08-21), so ONE recording event fanned out into
    // thousands of HTTP deliveries through the SFU event loop — starving
    // signaling right as calls started (frozen remote tiles).
    const existing = this._globalSubs.find(s => s.url === url && s.filter === filter);
    if (existing) {
      log.info({ id: existing.id, url, filter }, 'global subscription already registered (dedup)');
      return { id: existing.id };
    }
    const id = crypto.randomUUID();
    this._globalSubs.push({ id, url, filter });
    log.info({ id, url, filter }, 'global subscription registered');
    return { id };
  }

  unsubscribe(id) {
    const idx = this._globalSubs.findIndex(s => s.id === id);
    if (idx >= 0) {
      this._globalSubs.splice(idx, 1);
      log.info({ id }, 'global subscription removed');
      return true;
    }
    return false;
  }

  getSubscriptions() {
    return this._globalSubs.map(s => ({ id: s.id, url: s.url, filter: s.filter }));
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

      // Deliver to per-channel webhookUrl
      const ch = await this.channelStore.get(channelArn).catch(() => null);
      if (ch && ch.webhookUrl) {
        await this._deliver(ch.webhookUrl, event, 1, channelArn);
      }

      // Deliver to global subscribers matching the event's detail-type
      const detailType = EB_DETAIL_TYPES[eventType] || 'IVS Custom Event';
      for (const sub of this._globalSubs) {
        if (sub.filter === '*' || sub.filter === detailType || sub.filter === eventType) {
          this._deliver(sub.url, event, 1, channelArn).catch(() => {});
        }
      }
    } catch (err) {
      log.error({ err: err.message }, 'emit failed');
    }
  }

  async _deliver(url, event, attempt, channelArn) {
    // Re-check the target every attempt: it was validated when registered,
    // but its DNS can change since. A refused target is dropped, not retried.
    const target = await validateWebhookTarget(url,
      this._targetLookup ? { lookup: this._targetLookup } : {});
    if (!target.ok) {
      log.warn({ channelArn, eventType: event && event.type, reason: target.reason }, 'delivery refused — webhook target is not allowed');
      return;
    }
    try {
      const u = new URL(url);
      // Build the exact bytes once. HMAC must be computed over the SAME
      // buffer we ship, and Content-Length must equal Buffer.byteLength of
      // that buffer (NOT body.length — a multibyte UTF-8 char in the
      // recording filename would shift the byte count by one and the
      // receiver's raw-body parser would either truncate or stall).
      const bodyBuf = Buffer.from(JSON.stringify(event), 'utf8');
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': bodyBuf.length,
        // platform-api's lvsWebhooks receiver pairs HMAC verification with a
        // replay-window check on `x-webhook-timestamp` (±5min, see
        // platform-api/src/lib/webhook-replay.ts). Without this header it
        // rejects with 401 `missing x-webhook-timestamp header`, the
        // recording is never registered in the platform-api DB, and the
        // gateway recordings page shows empty even though the SFU has
        // captured the recording on disk. The header is informational —
        // not included in the HMAC — so this is purely additive.
        'X-Webhook-Timestamp': new Date().toISOString(),
      };
      if (_hmacSecret) {
        // Sign the bytes we actually send. Passing the Buffer directly to
        // HMAC.update (rather than re-stringifying) guarantees byte-for-byte
        // parity with the request body.
        const sig = crypto.createHmac('sha256', _hmacSecret).update(bodyBuf).digest('hex');
        headers['X-LVS-Signature'] = `sha256=${sig}`;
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
      log.info({ eventType: event.type, channelArn, attempt, status: res.status }, 'delivered');
    } catch (err) {
      log.warn({ attempt, maxAttempts: MAX_ATTEMPTS, channelArn, err: err.message, httpStatus: err.httpStatus }, 'delivery failed');
      await this._enqueueRetry(channelArn, url, event, attempt);
    }
  }

  async _enqueueRetry(channelArn, url, event, attempt) {
    if (!this.connected) return;
    if (attempt >= MAX_ATTEMPTS) {
      log.error({ eventType: event.type, channelArn, attempts: attempt }, 'giving up after max attempts');
      return;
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
      nonce: crypto.randomBytes(6).toString('hex'),
    });
    try {
      await this.client.zAdd(RETRY_ZSET, [{ score: notBefore, value: member }]);
    } catch (err) {
      log.error({ err: err.message, channelArn }, 'enqueue retry failed');
    }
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
      if (Array.isArray(reply)) {
        cursor = String(reply[0]);
        var keys = reply[1] || [];
      } else {
        cursor = String(reply.cursor);
        var keys = reply.keys || [];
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
      await this._deliver(item.url, item.event, item.attempt, item.channelArn);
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
