/**
 * RecordingSessionRegistry — Wave 8 Stream 8.7
 *
 * Persists one JSON record per active recording session under the key
 * `recording:active:<sessionId>`. Its `leaseUntil` field is the lease: 30s
 * ahead, renewed every 10s. The key itself lives for days (RECORD_TTL_MS), so
 * a lapsed lease stays there to be found. When a pod dies mid-recording the
 * lease lapses and the sweeper (src/workers/recording-sweeper.js) finds the
 * session via SCAN, writes a `state=failed:incomplete` record to channelStore,
 * and increments `lvs_recording_orphan_adopted_total`.
 *
 * Design intent (ADR-003 Wave 8 Pick 4):
 *   - 60s MTTR: pod death → lease lapses (30s) → next sweeper tick (≤30s) = ≤60s
 *   - heartbeatMs (10s) gives three missed heartbeats before the lease lapses
 *   - `boot` identifies the process. A pod restarted under the same NODE_ID
 *     has a new one, so it can adopt what its previous process left behind.
 *   - Feature-gated by RECORDING_CRASH_RECOVERY_ENABLED (default false) for
 *     one deploy cycle, then flip to true when validated in prod
 */

'use strict';

const crypto = require('crypto');
const log = require('../log').child({ subsystem: 'recording-session-registry' });

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 10_000;
// How long a record outlives its last heartbeat: long enough for a cluster
// that is down (or runs no sweeper) over a long weekend.
const RECORD_TTL_MS = 7 * 24 * 3600_000;

class RecordingSessionRegistry {
  /**
   * @param {object} opts
   * @param {object} opts.redis         - RedisMeshState instance ({ client, connected })
   * @param {string} opts.nodeId        - this pod's identifier
   * @param {number} [opts.ttlMs]       - lease TTL in ms (default 30 000)
   * @param {number} [opts.heartbeatMs] - heartbeat cadence in ms (default 10 000)
   * @param {object} [opts.logger]      - optional pino child logger override
   */
  constructor({ redis, nodeId, ttlMs = DEFAULT_TTL_MS, heartbeatMs = DEFAULT_HEARTBEAT_MS, logger } = {}) {
    this._redis = redis;
    this._nodeId = nodeId || `pod-${process.pid}`;
    this._ttlMs = ttlMs;
    this._heartbeatMs = heartbeatMs;
    this._log = logger || log;
    this._heartbeatTimer = null;
    // sessionId → true. Tracks sessions registered on THIS pod so the sweeper
    // can skip them (they're not orphaned — the pod is still alive and the
    // session will expire or be explicitly released).
    this._localSessions = new Set();
    this._boot = crypto.randomUUID();
    // sessionId → the record as last written, so a heartbeat can rewrite it.
    this._records = new Map();
    // Sessions finalized while Redis was away: their record must still go, or
    // it would be adopted as a crash. Retried by the heartbeat ticker.
    this._pendingRelease = new Set();
    // sessionId → { leaseUntil, at }: lapsed leases of pods that are still
    // alive, when first seen (see listOrphaned).
    this._lapsedSeen = new Map();
  }

  // ── key helpers ──────────────────────────────────────────────────────────

  static _key(sessionId) {
    return `recording:active:${sessionId}`;
  }

  _client() {
    return this._redis && this._redis.connected ? this._redis.client : null;
  }

  // ── public API ───────────────────────────────────────────────────────────

  /**
   * Register a new active recording session.
   * Call BEFORE spawning ffmpeg so there is never a window where ffmpeg is
   * alive but no lease exists.
   *
   * @param {string} sessionId   - unique id for this session (e.g. recordingId or arn)
   * @param {object} meta        - { arn, recordingId, startedAt }
   */
  async register(sessionId, { arn, recordingId, startedAt } = {}) {
    if (!sessionId) return;
    const client = this._client();
    if (!client) return;

    const now = Date.now();
    const leaseUntil = now + this._ttlMs;
    // nodeId is the pod that IS managing this recording session — i.e. the
    // singleton-elected pod running RecordingManager / ffmpeg.  It is NOT the
    // "producer owner" pod that received the WHIP publish; those two pods can
    // differ in a multi-pod cluster.  The sweeper uses nodeId to (a) skip
    // sessions whose pod is still alive and (b) set lastKnownPodId in the
    // failed:incomplete record so operators know which pod held the lease.
    const record = {
      nodeId: this._nodeId,
      boot: this._boot,
      arn: arn || null,
      recordingId: recordingId || null,
      startedAt: startedAt instanceof Date ? startedAt.toISOString() : (startedAt || new Date(now).toISOString()),
      leaseUntil,
    };

    try {
      const key = RecordingSessionRegistry._key(sessionId);
      await client.set(key, JSON.stringify(record), { PX: RECORD_TTL_MS });
      this._localSessions.add(sessionId);
      this._records.set(sessionId, record);
      this._log.debug({ sessionId, nodeId: this._nodeId, leaseUntil }, 'recording session registered');
    } catch (err) {
      // Registration failure is non-fatal — recording proceeds, but crash
      // recovery won't apply to this session. Log at warn so operators see it.
      this._log.warn({ sessionId, err: err.message }, 'recording session register failed (crash recovery disabled for this session)');
    }
  }

  /**
   * Renew the lease of a session. Called on a timer every heartbeatMs.
   * A Redis failure here is silent (best-effort) — the recording continues
   * and the next heartbeat renews the lease.
   *
   * @param {string} sessionId
   */
  async heartbeat(sessionId) {
    if (!sessionId) return;
    const record = this._records.get(sessionId);
    const client = this._client();
    if (!client || !record) return;

    try {
      const key = RecordingSessionRegistry._key(sessionId);
      record.leaseUntil = Date.now() + this._ttlMs;
      // XX: never bring back a record that was released or adopted.
      await client.set(key, JSON.stringify(record), { XX: true, PX: RECORD_TTL_MS });
    } catch (err) {
      this._log.debug({ sessionId, err: err.message }, 'recording session heartbeat failed (transient)');
    }
  }

  /**
   * Release a session on clean finalize. DELetes the Redis key so the sweeper
   * never sees it. Idempotent.
   *
   * @param {string} sessionId
   */
  async unregister(sessionId) {
    if (!sessionId) return;
    // Only a session registered here can need a retry; a missed DEL of an
    // adopted orphan is found again by the next sweep.
    const mine = this._localSessions.delete(sessionId);
    this._records.delete(sessionId);
    const client = this._client();
    if (!client) {
      if (mine) this._pendingRelease.add(sessionId);
      return;
    }

    try {
      await client.del(RecordingSessionRegistry._key(sessionId));
      this._log.debug({ sessionId }, 'recording session unregistered');
    } catch (err) {
      if (mine) this._pendingRelease.add(sessionId);
      this._log.warn({ sessionId, err: err.message }, 'recording session unregister failed');
    }
  }

  /** Delete the records unregister() could not. */
  async _retryReleases() {
    const client = this._client();
    if (!client) return;
    for (const id of [...this._pendingRelease]) {
      await client.del(RecordingSessionRegistry._key(id));
      this._pendingRelease.delete(id);
    }
  }

  /**
   * Start the periodic heartbeat ticker for all locally-registered sessions.
   * Called once from RecordingManager after the first register() so the
   * interval is shared (not per-session).
   */
  startHeartbeat(getSessionIds) {
    if (this._heartbeatTimer) return;
    this._heartbeatTimer = setInterval(async () => {
      await this._retryReleases().catch(() => {});
      const ids = typeof getSessionIds === 'function'
        ? getSessionIds()
        : [...this._localSessions];
      for (const id of ids) {
        await this.heartbeat(id).catch(() => {});
      }
    }, this._heartbeatMs);
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
  }

  stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  /**
   * Scan Redis for orphaned sessions — sessions whose lease lapsed because
   * the process that held it is gone.
   *
   * Strategy: SCAN over `recording:active:*` and keep lapsed leases of other
   * processes. When the pod is still in `aliveNodeIds` its process either
   * restarted (orphan) or could not reach Redis for a while (still
   * recording, and about to renew), so the lease must still be the same one
   * two heartbeats after it was first seen lapsed. This pod's own NODE_ID
   * needs no such wait: a different `boot` is a previous process.
   *
   * Records without `boot` were written by servers that renewed the key's TTL
   * and never `leaseUntil`; for those only the pod being gone counts.
   *
   * @param {Set<string>} aliveNodeIds   - set of currently-alive pod IDs
   *                                       (pass empty Set to recover all lapsed)
   * @returns {Promise<Array<{sessionId, nodeId, arn, recordingId, startedAt, leaseExpiredAt}>>}
   */
  async listOrphaned(aliveNodeIds = new Set()) {
    const client = this._client();
    if (!client) return [];

    const orphans = [];
    const now = Date.now();
    const lapsed = new Set();
    // node-redis v4 requires cursor as STRING for SCAN ('arguments[1]" must be
    // of type "string | Buffer"' error otherwise). Match the convention used in
    // src/services/webhookDispatcher.js — start at '0' and compare string-wise.
    let cursor = '0';
    const pattern = 'recording:active:*';

    try {
      do {
        const result = await client.scan(cursor, { MATCH: pattern, COUNT: 100 });
        cursor = String(result.cursor);
        const keys = result.keys || [];

        for (const key of keys) {
          const sessionId = key.slice('recording:active:'.length);
          // Never sweep a session this pod is actively managing, or one it
          // finalized and has yet to delete.
          if (this._localSessions.has(sessionId) || this._pendingRelease.has(sessionId)) continue;

          let raw;
          try { raw = await client.get(key); } catch (_) { continue; }

          if (!raw) {
            // Released between SCAN and GET.
            continue;
          }

          let meta;
          try { meta = JSON.parse(raw); } catch (_) { continue; }
          if (!meta || !meta.nodeId) continue;

          const ownNode = meta.nodeId === this._nodeId;
          if (!meta.boot) {
            if (ownNode || aliveNodeIds.has(meta.nodeId)) continue;
          } else {
            if (meta.boot === this._boot || meta.leaseUntil > now) continue;
            if (!ownNode && aliveNodeIds.has(meta.nodeId)) {
              lapsed.add(sessionId);
              const seen = this._lapsedSeen.get(sessionId);
              if (!seen || seen.leaseUntil !== meta.leaseUntil) {
                this._lapsedSeen.set(sessionId, { leaseUntil: meta.leaseUntil, at: now });
                continue;
              }
              if (now - seen.at < 2 * this._heartbeatMs) continue;
            }
          }

          orphans.push({
            sessionId,
            nodeId: meta.nodeId,
            arn: meta.arn || null,
            recordingId: meta.recordingId || null,
            startedAt: meta.startedAt || null,
            leaseExpiredAt: meta.leaseUntil ? new Date(meta.leaseUntil).toISOString() : null,
          });
        }
      } while (cursor !== '0');
      for (const id of this._lapsedSeen.keys()) if (!lapsed.has(id)) this._lapsedSeen.delete(id);
    } catch (err) {
      this._log.warn({ err: err.message }, 'listOrphaned scan failed');
    }

    return orphans;
  }

  /**
   * Return the set of sessions registered on this pod.
   * Used by the heartbeat ticker when no external getter is provided.
   */
  localSessions() {
    return new Set(this._localSessions);
  }
}

module.exports = RecordingSessionRegistry;
