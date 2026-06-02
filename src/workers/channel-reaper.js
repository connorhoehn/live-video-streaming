// Channel-reaper singleton worker.
//
// Periodically prunes channels that no live pod has claimed ownership of
// for longer than `olderThanMs`. Same heuristic as the admin endpoint at
// src/api/admin/channels.js (which stays mounted for ad-hoc operator
// invocation) — this is just the scheduled version.
//
// Ownership signal: `channel:owner:<arn>` Redis key written by
// channelOwnership.js with a 60s TTL on every WHIP heartbeat. Absence ⇒
// no pod has had an active publisher in the last minute. Combined with
// `channel.createdAt > olderThan` it's a strong "ghost" signal.
//
// Run model: registered with SingletonManager alongside RecordingGc.
// Only the elected leader runs the tick loop; on leader change the
// worker stops on the old leader and starts on the new one. Replaces
// the curlimages/curl CronJob at k8s/cron-channel-reaper.yaml.

'use strict';

const log = require('../log').child({ subsystem: 'channel-reaper' });

const DEFAULT_OLDER_THAN_MS = parseInt(process.env.CHANNEL_REAPER_OLDER_THAN_MS || String(4 * 60 * 60 * 1000), 10); // 4h
const DEFAULT_TICK_MS       = parseInt(process.env.CHANNEL_REAPER_TICK_MS       || String(5 * 60 * 1000), 10);      // 5m
const DEFAULT_LIMIT         = parseInt(process.env.CHANNEL_REAPER_LIMIT         || '500', 10);

class ChannelReaper {
  /**
   * @param {object} opts
   * @param {object} opts.channelStore   - must expose .list(), .delete(arn), .redis.client
   * @param {object} [opts.sessionStore] - optional; when present, channel deletion is gated on
   *                                       sessionStore.isReapable(sid) — sessions with live
   *                                       participants OR recent activity are preserved.
   * @param {number} [opts.olderThanMs]  - age threshold; default 4h
   * @param {number} [opts.tickMs]       - sweep cadence; default 5m
   * @param {number} [opts.limit]        - max deletions per tick; default 500
   * @param {function} [opts.now]        - test seam; defaults to Date.now
   */
  constructor({
    channelStore,
    sessionStore,
    olderThanMs,
    tickMs,
    limit,
    now = () => Date.now(),
  } = {}) {
    this.channelStore = channelStore || null;
    this.sessionStore = sessionStore || null;
    this.olderThanMs = Number.isFinite(olderThanMs) ? olderThanMs : DEFAULT_OLDER_THAN_MS;
    this.tickMs = Number.isFinite(tickMs) ? tickMs : DEFAULT_TICK_MS;
    this.limit = Number.isFinite(limit) ? limit : DEFAULT_LIMIT;
    this.now = now;
    this.timer = null;
    this.stats = { runs: 0, deleted: 0, kept: 0, errors: 0, sessionKept: 0 };
  }

  _isReady() {
    const cs = this.channelStore;
    return Boolean(cs && cs.redis && cs.redis.client && typeof cs.list === 'function' && typeof cs.delete === 'function');
  }

  /**
   * One sweep. Returns the per-tick delta. Idempotent: safe to call
   * concurrently across pods — SingletonManager guarantees only one
   * leader pod actually invokes us, so we don't need our own lock.
   */
  async runOnce() {
    const delta = { deleted: 0, kept: 0, errors: 0 };
    if (!this._isReady()) return delta;

    const redis = this.channelStore.redis.client;
    const cutoff = this.now() - this.olderThanMs;

    let channels;
    try { channels = await this.channelStore.list(); }
    catch (e) {
      log.warn({ err: e.message }, 'channelStore.list failed');
      delta.errors += 1;
      this.stats.errors += 1;
      return delta;
    }

    const candidates = [];
    for (const ch of channels) {
      const arn = ch && ch.arn;
      if (!arn) continue;
      const createdAtMs = ch.createdAt ? Date.parse(ch.createdAt) : NaN;
      if (!Number.isFinite(createdAtMs) || createdAtMs >= cutoff) {
        delta.kept += 1;
        continue;
      }
      let owner = null;
      try { owner = await redis.get(`channel:owner:${arn}`); }
      catch (_) { delta.kept += 1; continue; } // fail-safe: keep when redis flaps
      if (owner) { delta.kept += 1; continue; }

      // SessionStore gate (Wave 4): channels with a live session (any
      // participantCount > 0 OR lastActiveAt within idleTtl) are NOT
      // candidates — even if the publisher's owner-key TTL expired.
      // Without this, a brief WHIP-stall after a publisher rejoin could
      // race the reaper and delete a still-live call.
      if (this.sessionStore && this.sessionStore.connected) {
        let reapable;
        try { reapable = await this.sessionStore.isReapable(arn, { now: this.now() }); }
        catch (_) { reapable = true; } // fail-safe: don't block reaper on store error
        if (!reapable) {
          delta.kept += 1;
          this.stats.sessionKept += 1;
          continue;
        }
      }

      candidates.push({ arn, createdAt: ch.createdAt });
      if (candidates.length >= this.limit) break;
    }

    for (const c of candidates) {
      try {
        if (this.sessionStore && this.sessionStore.connected) {
          await this.sessionStore.end(c.arn).catch(() => undefined);
        }
        await this.channelStore.delete(c.arn);
        delta.deleted += 1;
      } catch (e) {
        log.warn({ arn: c.arn, err: e.message }, 'channel delete failed');
        delta.errors += 1;
      }
    }

    if (delta.deleted > 0 || delta.errors > 0) {
      log.info({ delta, olderThanMs: this.olderThanMs }, 'reap tick complete');
    }
    this.stats.runs += 1;
    this.stats.deleted += delta.deleted;
    this.stats.kept   += delta.kept;
    this.stats.errors += delta.errors;
    return delta;
  }

  start() {
    if (this.timer) return;
    if (!this._isReady()) {
      log.warn('channelStore.redis absent — start() is a no-op');
      return;
    }
    log.info({ tickMs: this.tickMs, olderThanMs: this.olderThanMs }, 'reaper start');
    // Don't fire immediately — pods need to settle. First tick fires after tickMs.
    this.timer = setInterval(
      () => this.runOnce().catch(() => {}),
      this.tickMs
    );
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      log.info('reaper stop');
    }
  }
}

module.exports = ChannelReaper;
