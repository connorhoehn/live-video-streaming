'use strict';

// Polls SCHEDULED sessions and:
// - Emits `session.ready` event 10min before scheduledFor (once per session, flag in Redis)
// - Auto-cancels sessions still SCHEDULED more than 60min after scheduledFor

const log = require('../log').child({ subsystem: 'scheduled-session-tracker' });

const POLL_INTERVAL_MS = parseInt(process.env.SESSION_TRACKER_INTERVAL_MS) || 60_000;
const READY_LEAD_MS = 10 * 60 * 1000;   // 10 min
const CANCEL_AFTER_MS = 60 * 60 * 1000; // 60 min

class ScheduledSessionTracker {
  constructor({ sessionStore, webhookDispatcher, poolService, redisMesh } = {}) {
    this.sessionStore = sessionStore;
    this.webhookDispatcher = webhookDispatcher;
    this.poolService = poolService;
    this.redisMesh = redisMesh;
    this._timer = null;
  }

  get _redis() { return this.redisMesh && this.redisMesh.client; }

  async run() {
    try {
      const sessions = await this.sessionStore.listByStatus('SCHEDULED');
      const now = Date.now();

      for (const s of sessions) {
        if (!s.scheduledFor) continue;
        const t = new Date(s.scheduledFor).getTime();
        if (isNaN(t)) continue;

        // Auto-cancel: 60min past scheduledFor and still waiting
        if (now >= t + CANCEL_AFTER_MS) {
          log.info({ sessionId: s.id }, 'auto-cancelling stale scheduled session');
          await this.sessionStore.setStatus(s.id, 'CANCELLED').catch(() => {});
          if (this.poolService && s.claimedResources) {
            const { channelArn, stageId, chatRoomArn } = s.claimedResources;
            if (channelArn) this.poolService.release('CHANNEL', channelArn).catch(() => {});
            if (stageId) this.poolService.release('STAGE', stageId).catch(() => {});
            if (chatRoomArn) this.poolService.release('ROOM', chatRoomArn).catch(() => {});
          }
          continue;
        }

        // session.ready: within the 10min lead-time window
        if (now >= t - READY_LEAD_MS) {
          const flagKey = `session:${s.id}:ready_emitted`;
          const alreadySent = this._redis ? await this._redis.get(flagKey) : null;
          if (!alreadySent) {
            log.info({ sessionId: s.id, scheduledFor: s.scheduledFor }, 'emitting session.ready');
            if (this.webhookDispatcher && s.claimedResources && s.claimedResources.channelArn) {
              this.webhookDispatcher.emit(s.claimedResources.channelArn, 'session.ready', {
                sessionId: s.id,
                scheduledFor: s.scheduledFor,
              }).catch(() => {});
            }
            if (this._redis) {
              // TTL: 2h — prevents re-emit even after restart until cancelled
              await this._redis.set(flagKey, '1', { EX: 7200 }).catch(() => {});
            }
          }
        }
      }
    } catch (err) {
      log.error({ err: err.message }, 'scheduled session tracker run failed');
    }
  }

  start() {
    this.run().catch(() => {});
    this._timer = setInterval(() => this.run(), POLL_INTERVAL_MS);
    log.info({ intervalMs: POLL_INTERVAL_MS }, 'scheduled session tracker started');
    return this;
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

module.exports = ScheduledSessionTracker;
