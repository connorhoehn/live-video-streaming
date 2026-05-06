'use strict';

// Internal event bus (hub#1230).
// Publish/subscribe over Redis pub/sub with in-process dedup via SETNX.
// Standard topics: session.* | recording.* | transcript.* | moderation.*
//
// Usage:
//   bus.publish('recording.completed', { arn, recordingId, ... })
//   bus.subscribe('recording.completed', handler)
//   bus.subscribe('recording.*', handler)  // prefix wildcard

const log = require('../log').child({ subsystem: 'event-bus' });

const CHANNEL_PREFIX = 'lvs:events:';
const DEDUP_TTL_SEC = 60;

function topicToChannel(topic) {
  return `${CHANNEL_PREFIX}${topic}`;
}

function matchesTopic(pattern, topic) {
  if (pattern === topic) return true;
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -2);
    return topic.startsWith(prefix + '.');
  }
  return false;
}

class EventBus {
  constructor({ redisMesh }) {
    this.redisMesh = redisMesh;
    this._handlers = []; // [{ pattern, fn }]
    this._subscriber = null;
    this._started = false;
  }

  get connected() { return !!(this.redisMesh && this.redisMesh.connected); }
  get client() { return this.redisMesh.client; }

  subscribe(pattern, fn) {
    this._handlers.push({ pattern, fn });
  }

  unsubscribe(pattern, fn) {
    this._handlers = this._handlers.filter(h => h.pattern !== pattern || h.fn !== fn);
  }

  async publish(topic, payload, { dedup = false, dedupKey } = {}) {
    if (!this.connected) return;

    const event = {
      id: require('crypto').randomUUID(),
      topic,
      occurredAt: new Date().toISOString(),
      payload: payload || {},
    };

    // Optional deduplication via Redis SETNX
    if (dedup) {
      const key = `lvs:event:dedup:${dedupKey || `${topic}:${event.id}`}`;
      const set = await this.client.set(key, '1', { NX: true, EX: DEDUP_TTL_SEC });
      if (!set) return; // already published
    }

    // Broadcast to all pods via Redis pub/sub
    try {
      await this.client.publish(topicToChannel(topic), JSON.stringify(event));
    } catch (err) {
      log.warn({ topic, err: err.message }, 'publish failed');
    }

    // Also dispatch to local handlers immediately (same-process subscribers don't need pub/sub roundtrip)
    this._dispatch(event);
  }

  _dispatch(event) {
    const { topic } = event;
    for (const { pattern, fn } of this._handlers) {
      if (matchesTopic(pattern, topic)) {
        Promise.resolve().then(() => fn(event)).catch(err =>
          log.error({ topic, pattern, err: err.message }, 'handler error')
        );
      }
    }
  }

  async start() {
    if (this._started || !this.connected) return;
    this._started = true;

    // Check if the Redis client supports pub/sub subscriber mode (needs duplicate connection)
    try {
      const { createClient } = require('redis');
      // Try to get a subscriber client from the redisMesh
      if (this.redisMesh.subscriberClient) {
        this._subscriber = this.redisMesh.subscriberClient;
      } else {
        // Use pSubscribe if available on main client (redis v4+)
        const client = this.client;
        if (typeof client.pSubscribe === 'function') {
          await client.pSubscribe(`${CHANNEL_PREFIX}*`, (raw, channel) => {
            try {
              const event = JSON.parse(raw);
              this._dispatch(event);
            } catch (err) {
              log.warn({ err: err.message }, 'bad bus message');
            }
          });
        }
      }
      log.info('event bus started');
    } catch (err) {
      log.warn({ err: err.message }, 'event bus subscriber failed — local-only mode');
    }
  }

  async stop() {
    this._started = false;
    if (this._subscriber) {
      try { await this._subscriber.disconnect(); } catch (_) {}
      this._subscriber = null;
    }
  }
}

// Singleton for process-wide use
let _instance = null;
function getInstance(redisMesh) {
  if (!_instance) _instance = new EventBus({ redisMesh });
  return _instance;
}

module.exports = { EventBus, getInstance };
