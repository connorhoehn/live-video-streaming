// Webhook dispatcher for stream.state.change events.
// Emits stream.started / stream.ended JSON POSTs to the channel's webhookUrl.
// Failed deliveries are queued in Redis (webhook:retry:<arn>) and retried with
// exponential backoff (5s, 15s, 60s, 300s) up to 5 attempts total.
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const log = require('../log').child({ subsystem: 'webhook' });

// Status-code-aware POST. Resolves with { status, body } on ANY HTTP response
// (so callers can decide success based on statusCode), rejects on transport
// errors and timeouts. The makeHttpRequest helper in utils/http.js silently
// resolves on res.end regardless of statusCode — using it here meant a 401
// HMAC rejection or a 5xx receiver crash was indistinguishable from a 2xx
// "we persisted it" and got logged as `delivered`. That's why platform-api
// "never received" recordings while LVS said the webhook fired successfully.
function postRaw({ protocol, hostname, port, path, headers, timeoutMs }, body) {
  return new Promise((resolve, reject) => {
    const mod = protocol === 'https:' ? https : http;
    const req = mod.request({ hostname, port, path, method: 'POST', headers }, (res) => {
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

function retryKey(arn) { return `webhook:retry:${arn}`; }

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
  constructor({ channelStore, redisMesh }) {
    this.channelStore = channelStore;
    this.redisMesh = redisMesh;
    this._workerTimer = null;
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
      };
      const secret = process.env.WEBHOOK_HMAC_SECRET;
      if (secret) {
        // Sign the bytes we actually send. Passing the Buffer directly to
        // HMAC.update (rather than re-stringifying) guarantees byte-for-byte
        // parity with the request body.
        const sig = crypto.createHmac('sha256', secret).update(bodyBuf).digest('hex');
        headers['X-LVS-Signature'] = `sha256=${sig}`;
      }
      const res = await postRaw({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers,
        timeoutMs: POST_TIMEOUT_MS,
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
    const item = JSON.stringify({
      url, event, attempt: nextAttempt,
      notBefore: Date.now() + delay
    });
    try {
      await this.client.rPush(retryKey(channelArn), item);
    } catch (err) {
      log.error({ err: err.message, channelArn }, 'enqueue retry failed');
    }
  }

  startRetryWorker() {
    if (this._workerTimer) return;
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

  async _drain() {
    if (!this.connected) return;
    const keys = await this.client.keys('webhook:retry:*');
    for (const key of keys) {
      const arn = key.substring('webhook:retry:'.length);
      const len = await this.client.lLen(key);
      for (let i = 0; i < len; i++) {
        const raw = await this.client.lPop(key);
        if (!raw) break;
        let item;
        try { item = JSON.parse(raw); } catch { continue; }
        if (item.notBefore && item.notBefore > Date.now()) {
          // Not ready; put back at tail.
          await this.client.rPush(key, raw);
          continue;
        }
        await this._deliver(item.url, item.event, item.attempt, arn);
      }
    }
  }
}

module.exports = WebhookDispatcher;
module.exports.buildEventBridgePayload = buildEventBridgePayload;
