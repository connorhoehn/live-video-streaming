/**
 * Recording-orphan sweeper — Wave 8 Stream 8.7
 *
 * Runs every TICK_MS on exactly ONE pod in the cluster (leader-elected by
 * SingletonManager / LeasedKVLock under the `recording-sweeper` group key).
 *
 * What it does:
 *   1. Call registry.listOrphaned(aliveNodeIds) to find recording sessions
 *      whose lease lapsed because the process that held it is gone.
 *   2. For each orphan: write a `state=failed:incomplete` record to the
 *      channelStore recordings list with structured failure metadata.
 *   3. Increment `lvs_recording_orphan_adopted_total` for Prometheus alerting.
 *   4. DEL the Redis key so subsequent ticks don't re-adopt the same orphan
 *      (idempotent via `sweeperClaims` Set — in-process guard for the same pod).
 *
 * What it does NOT do:
 *   - Re-finalize ffmpeg output (partial ffmpeg containers are not re-muxed here;
 *     that is the RecordingRepair worker's job, driven by a separate enqueue).
 *   - Touch sessions a live process is still renewing.
 *   - Run when RECORDING_CRASH_RECOVERY_ENABLED is false (runtime skip).
 *
 * MTTR math:
 *   pod dies → lease lapses (30s) → next sweep tick (≤30s) = ≤60s
 *   One tick more when another pod sweeps after a restart under the same
 *   NODE_ID, where the pod itself is still alive.
 */

'use strict';

const log = require('../log').child({ subsystem: 'recording-sweeper' });

const DEFAULT_TICK_MS = parseInt(process.env.RECORDING_SWEEPER_TICK_MS, 10) || 30_000;

// Closed set for the `reason` label on lvs_recording_orphan_adopted_total.
// Kept small so Prometheus cardinality stays bounded.
const ADOPT_REASONS = new Set(['pod_died', 'lease_expired', 'unknown']);
function coerceReason(r) {
  return ADOPT_REASONS.has(r) ? r : 'unknown';
}

class RecordingSweeper {
  /**
   * @param {object} opts
   * @param {object} opts.registry        - RecordingSessionRegistry instance
   * @param {object} opts.channelRedis    - RedisMeshState ({ client, connected })
   * @param {object} [opts.coordination]  - optional coordination façade with
   *                                         getMembers() or getAliveNodeIds()
   * @param {number} [opts.tickMs]        - sweep interval (default 30 000)
   * @param {string} [opts.nodeId]        - this pod's id (for logs)
   */
  constructor({ registry, channelRedis, coordination, tickMs = DEFAULT_TICK_MS, nodeId } = {}) {
    this._registry = registry;
    this._channelRedis = channelRedis;
    this._coordination = coordination || null;
    this._tickMs = tickMs;
    this._nodeId = nodeId || `pod-${process.pid}`;
    this._tickTimer = null;
    this._running = false;
    // In-process guard: once a sessionId has been adopted, don't re-adopt.
    this._sweeperClaims = new Set();
  }

  // ── SingletonManager lifecycle ───────────────────────────────────────────

  start() {
    if (this._running) return;
    this._running = true;
    // Kick off an immediate sweep, then schedule the recurring tick.
    this._runSweep().catch((err) =>
      log.warn({ err: err.message }, 'initial sweep tick failed'),
    );
    this._tickTimer = setInterval(() => {
      this._runSweep().catch((err) =>
        log.warn({ err: err.message }, 'sweep tick failed'),
      );
    }, this._tickMs);
    if (this._tickTimer.unref) this._tickTimer.unref();
    log.info({ tickMs: this._tickMs, nodeId: this._nodeId }, 'recording sweeper started');
  }

  stop() {
    if (!this._running) return;
    this._running = false;
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    log.info('recording sweeper stopped');
  }

  // ── core sweep logic ────────────────────────────────────────────────────

  async _runSweep() {
    // Feature gate — default false for the first deploy cycle.
    const enabled = process.env.RECORDING_CRASH_RECOVERY_ENABLED === 'true';
    if (!enabled) return;
    if (!this._registry) return;

    // Resolve the set of alive node IDs. Falls back to an empty set when
    // coordination is unavailable; then every lapsed lease is adopted.
    let aliveNodeIds = new Set();
    if (this._coordination && typeof this._coordination.getAliveNodeIds === 'function') {
      try {
        const ids = await this._coordination.getAliveNodeIds();
        if (Array.isArray(ids)) aliveNodeIds = new Set(ids);
      } catch (err) {
        log.warn({ err: err.message }, 'getAliveNodeIds failed — defaulting to empty alive-set');
      }
    } else if (this._coordination && typeof this._coordination.getMembers === 'function') {
      // The coordination façade (src/cluster/coordination.js) has this one.
      try {
        const members = await this._coordination.getMembers();
        aliveNodeIds = new Set((members || []).map((m) => m && (m.id || m.nodeId)).filter(Boolean));
      } catch (err) {
        log.warn({ err: err.message }, 'getMembers failed — defaulting to empty alive-set');
      }
    }

    let orphans;
    try {
      orphans = await this._registry.listOrphaned(aliveNodeIds);
    } catch (err) {
      log.warn({ err: err.message }, 'listOrphaned failed');
      return;
    }

    if (orphans.length === 0) return;

    log.info({ count: orphans.length }, 'recording sweeper found orphaned sessions');

    for (const orphan of orphans) {
      await this._adoptOrphan(orphan).catch((err) =>
        log.warn({ sessionId: orphan.sessionId, err: err.message }, 'adoptOrphan failed'),
      );
    }
  }

  async _adoptOrphan({ sessionId, nodeId, arn, recordingId, startedAt, leaseExpiredAt }) {
    if (this._sweeperClaims.has(sessionId)) return; // already adopted this run

    if (!arn) {
      log.warn({ sessionId, nodeId }, 'orphaned session has no arn — skipping persist');
      // Still claim so we don't loop on it.
      this._sweeperClaims.add(sessionId);
      await this._registry.unregister(sessionId).catch(() => {});
      return;
    }

    const record = {
      recordingId: recordingId || sessionId,
      startedAt: startedAt || null,
      endedAt: leaseExpiredAt || new Date().toISOString(),
      durationMs: null,
      state: 'failed:incomplete',
      reason: 'pod-died',
      leaseExpiredAt: leaseExpiredAt || null,
      // lastKnownPodId = the singleton-elected pod that held the recording
      // lease (i.e. the pod running RecordingManager/ffmpeg).  This is the
      // nodeId stored in the recording:active:<id> Redis key by
      // RecordingSessionRegistry.register().  It is NOT necessarily the
      // same as the WHIP-producer's owner pod.
      lastKnownPodId: nodeId || null,
      destination: 'unknown',
      segments: [],
      totalSize: 0,
      // Structural markers so listRecordings consumers can distinguish
      // crash-recovery records from normal finalized records.
      crashRecovery: true,
      nodeId: this._nodeId, // pod that adopted this orphan (the sweeper pod)
    };

    // Persist to the Redis recordings list for this ARN (same key as
    // RecordingManager._persistRecord uses: `recordings:<arn>`).
    const redis = this._channelRedis;
    const client = redis && redis.connected ? redis.client : null;

    if (client) {
      try {
        // A finalized recording whose lease was never deleted (Redis away,
        // process gone right after) already has its record.
        const known = await client.lRange(`recordings:${arn}`, 0, -1);
        if (known.some((r) => { try { return JSON.parse(r).recordingId === record.recordingId; } catch (_) { return false; } })) {
          log.info({ sessionId, arn, recordingId: record.recordingId }, 'lapsed lease of a recording already on record — released');
          this._sweeperClaims.add(sessionId);
          await this._registry.unregister(sessionId).catch(() => {});
          return;
        }
        await client.rPush(`recordings:${arn}`, JSON.stringify(record));
        const cap = parseInt(process.env.LVS_RECORDING_LIST_MAX_ENTRIES, 10) || 500;
        await client.lTrim(`recordings:${arn}`, -cap, -1);
        log.info(
          { sessionId, arn, recordingId: record.recordingId, lastKnownPodId: nodeId },
          'recording orphan adopted — failed:incomplete record persisted',
        );
      } catch (err) {
        log.error({ sessionId, arn, err: err.message }, 'orphan persist failed');
        return; // don't claim — try again next tick
      }
    } else {
      log.warn({ sessionId, arn }, 'Redis unavailable — orphan persist skipped; will retry next tick');
      return;
    }

    // Mark claimed so we don't re-adopt on the next tick.
    this._sweeperClaims.add(sessionId);

    // DEL the Redis key — idempotent and prevents re-discovery.
    await this._registry.unregister(sessionId).catch(() => {});

    // Increment the metric. Require lazily so tests can stub metrics.
    try {
      const metrics = require('../observability/metrics');
      if (typeof metrics.incRecordingOrphanAdopted === 'function') {
        metrics.incRecordingOrphanAdopted(coerceReason('pod_died'));
      }
    } catch (_) { /* metrics are best-effort */ }
  }
}

module.exports = RecordingSweeper;
