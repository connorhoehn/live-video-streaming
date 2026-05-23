// Webhook dispatcher for stream.state.change events.
// Emits stream.started / stream.ended JSON POSTs to the channel's webhookUrl.
// Failed deliveries are queued in Redis (webhook:retry:<arn>) and retried with
// exponential backoff (5s, 15s, 60s, 300s) up to 5 attempts total.
const crypto = require('crypto');
const { URL } = require('url');
const { makeHttpRequest } = require('../utils/http');
const log = require('../log').child({ subsystem: 'webhook' });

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
      const body = JSON.stringify(event);
      // HMAC-sign the body when WEBHOOK_HMAC_SECRET is configured.
      // The receiver (platform-api lvsWebhooks.ts) verifies via the
      // same SHA-256 HMAC over raw bytes — without this header, the
      // receiver rejects with 401 and recordings never persist.
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      };
      const secret = process.env.WEBHOOK_HMAC_SECRET;
      if (secret) {
        const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
        headers['X-LVS-Signature'] = `sha256=${sig}`;
      }
      await makeHttpRequest({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        timeout: POST_TIMEOUT_MS,
        headers,
      }, body);
      log.info({ eventType: event.type, channelArn, attempt }, 'delivered');
    } catch (err) {
      log.warn({ attempt, maxAttempts: MAX_ATTEMPTS, channelArn, err: err.message }, 'delivery failed');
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
