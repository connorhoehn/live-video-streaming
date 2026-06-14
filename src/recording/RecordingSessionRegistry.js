/**
 * RecordingSessionRegistry — Wave 8 Stream 8.7
 *
 * Persists a Redis HASH per active recording session under the key
 * `recording:active:<sessionId>` with a 30s TTL. The pod refreshes the
 * lease every 10s. When a pod dies mid-recording, the TTL expires and the
 * sibling-pod sweeper (src/workers/recording-sweeper.js) finds the orphaned
 * session via SCAN, writes a `state=failed:incomplete` record to channelStore,
 * and increments `lvs_recording_orphan_adopted_total`.
 *
 * Design intent (ADR-003 Wave 8 Pick 4):
 *   - 60s MTTR: pod death → TTL expires (30s) → next sweeper tick (≤30s) = ≤60s
 *   - heartbeatMs (10s) gives three missed heartbeats before TTL expiry
 *   - Sweeper guards via a `sweeperClaims` Set so a local pod never sweeps
 *     its own sessions; also filters out sessions whose pod is still alive
 *   - Feature-gated by RECORDING_CRASH_RECOVERY_ENABLED (default false) for
 *     one deploy cycle, then flip to true when validated in prod
 */

'use strict';

const log = require('../log').child({ subsystem: 'recording-session-registry' });

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 10_000;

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
   * Register a new active recording session. Sets a Redis HASH with a TTL.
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
    const payload = JSON.stringify({
      nodeId: this._nodeId,
      arn: arn || null,
      recordingId: recordingId || null,
      startedAt: startedAt instanceof Date ? startedAt.toISOString() : (startedAt || new Date(now).toISOString()),
      leaseUntil,
    });

    try {
      const key = RecordingSessionRegistry._key(sessionId);
      await client.set(key, payload, { PX: this._ttlMs });
      this._localSessions.add(sessionId);
      this._log.debug({ sessionId, nodeId: this._nodeId, leaseUntil }, 'recording session registered');
    } catch (err) {
      // Registration failure is non-fatal — recording proceeds, but crash
      // recovery won't apply to this session. Log at warn so operators see it.
      this._log.warn({ sessionId, err: err.message }, 'recording session register failed (crash recovery disabled for this session)');
    }
  }

  /**
   * Refresh the TTL for a session. Called on a timer every heartbeatMs.
   * A Redis failure here is silent (best-effort) — the recording continues,
   * and the sweeper will adopt the session after TTL expiry if the heartbeat
   * failures were due to a transient blip.
   *
   * @param {string} sessionId
   */
  async heartbeat(sessionId) {
    if (!sessionId) return;
    const client = this._client();
    if (!client) return;

    try {
      const key = RecordingSessionRegistry._key(sessionId);
      await client.pExpire(key, this._ttlMs);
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
    this._localSessions.delete(sessionId);
    const client = this._client();
    if (!client) return;

    try {
      await client.del(RecordingSessionRegistry._key(sessionId));
      this._log.debug({ sessionId }, 'recording session unregistered');
    } catch (err) {
      this._log.warn({ sessionId, err: err.message }, 'recording session unregister failed');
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
   * Scan Redis for orphaned sessions — sessions whose key has expired
   * (meaning the pod died and the TTL ran out).
   *
   * Strategy: SCAN over `recording:active:*`. Any key whose value is
   * parseable and whose `nodeId` is NOT in `aliveNodeIds` is an orphan.
   * Keys belonging to THIS pod's `_localSessions` are never orphans.
   *
   * @param {Set<string>} aliveNodeIds   - set of currently-alive pod IDs
   *                                       (pass empty Set to recover all expired)
   * @returns {Promise<Array<{sessionId, nodeId, arn, recordingId, startedAt, leaseExpiredAt}>>}
   */
  async listOrphaned(aliveNodeIds = new Set()) {
    const client = this._client();
    if (!client) return [];

    const orphans = [];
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
          // Never sweep a session this pod is actively managing.
          if (this._localSessions.has(sessionId)) continue;

          let raw;
          try { raw = await client.get(key); } catch (_) { continue; }

          if (!raw) {
            // Key expired between SCAN and GET — it was an orphan that already
            // evaporated; skip it. The sweeper will not see partially-expired
            // sessions in this path (they still have a value until the exact
            // moment of expiry). This branch means the SCAN hit a key that
            // expired in the milliseconds between SCAN and GET — harmless skip.
            continue;
          }

          let meta;
          try { meta = JSON.parse(raw); } catch (_) { continue; }
          if (!meta || !meta.nodeId) continue;

          // If the pod that owned this session is still alive, skip.
          if (aliveNodeIds.has(meta.nodeId)) continue;
          // Also skip if this is our own node (belt-and-suspenders).
          if (meta.nodeId === this._nodeId) continue;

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
