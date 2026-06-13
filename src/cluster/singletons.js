/**
 * Singleton Manager
 *
 * Leader-elects in-process singleton tasks (recording-gc, channel-reaper,
 * metrics-aggregator) so exactly one pod runs each across the cluster.
 *
 * Backing primitive: dcore `LeasedKVLock` over a Redis-backed `LeaseStore`
 * (src/cluster/RedisLeaseStore.js). Lighter than the prior
 * `ClusterLeaderElection` path — no dependency on `clusterAdapter.lock` /
 * `.router`, no entity-registry coupling. Operator can verify leadership
 * with a plain `redis-cli get singleton:recording-gc`.
 *
 * Historical context: `.agent/SINGLETON-SPLIT-BRAIN-2026-05-13.md` flagged
 * a CRDT-mode split-brain that was fixed at the dcore layer via
 * RedisLockProvider. This migration moves us off the cluster-coupled
 * election path to the leaner LeasedKVLock primitive.
 *
 * API surface (preserved):
 *   const mgr = new SingletonManager({ channelRedis, recordingGc, channelReaper, nodeId })
 *   await mgr.start()
 *   mgr.isLeader('recording-gc')  // boolean
 *   await mgr.stop()
 */

'use strict';

const { LeasedKVLock } = require('distributed-core/cluster/locks');
const RedisLeaseStore = require('./RedisLeaseStore');
const log = require('../log').child({ subsystem: 'singletons' });

// Lease TTL — long enough to survive a brief Redis hiccup, short enough that
// a crashed leader is replaced within ~15s. heartbeatIntervalMs defaults to
// ttlMs/3 so we survive two missed renewals before expiry.
const DEFAULT_LEASE_TTL_MS = 15000;

class SingletonManager {
  /**
   * @param {object} deps
   * @param {object} deps.channelRedis   Connected RedisMeshState (or anything with
   *                                     a node-redis-v4-compatible `.client`).
   * @param {string} [deps.nodeId]       Identifier used as the lease owner prefix.
   * @param {object} [deps.recordingGc]  Worker with start/stop methods.
   * @param {object} [deps.channelReaper] Worker with start/stop methods.
   * @param {object} [deps.cloudWatchExporter] Worker with start/stop methods.
   * @param {object} [deps.roomMembershipSweeper] Worker with start/stop
   *                                     methods (typically an adapter
   *                                     calling RoomMembership.start/stop
   *                                     ClusterSweep). Behind the
   *                                     RM_DEAD_POD_SWEEP_ENABLED flag —
   *                                     wired only when the flag is ON.
   * @param {object} [deps.recordingSweeper] Worker with start/stop methods.
   *                                     Wave 8 Stream 8.7 — finds recording
   *                                     sessions orphaned by pod death and
   *                                     transitions them to failed:incomplete.
   *                                     Behind the RECORDING_CRASH_RECOVERY_ENABLED
   *                                     flag — wired only when the flag is ON.
   * @param {object} [deps.clusterAdapter]  Accepted for back-compat; unused
   *                                        by the LeasedKVLock path. Will go
   *                                        away once all callers migrate.
   * @param {number} [deps.ttlMs=DEFAULT_LEASE_TTL_MS]
   * @param {object} [deps.leaseStore]   Inject a custom LeaseStore for tests.
   */
  constructor(deps = {}) {
    this.deps = deps;
    this.nodeId = deps.nodeId || (deps.clusterAdapter && deps.clusterAdapter.nodeId) || `pod-${process.pid}`;
    this.ttlMs = deps.ttlMs || DEFAULT_LEASE_TTL_MS;
    this._leases = new Map(); // groupId -> { lock, worker, claimTimer, running }
    this._started = false;
  }

  async start() {
    if (this._started) return;

    const store = this.deps.leaseStore || this._buildRedisStore();
    if (!store) {
      log.warn('no LeaseStore available (channelRedis not connected), singletons disabled');
      return;
    }

    const candidates = [
      ['recording-gc', this.deps.recordingGc],
      ['channel-reaper', this.deps.channelReaper],
      ['metrics-aggregator', this.deps.cloudWatchExporter],
      // Cluster-aware dead-pod SREM sweep for RoomMembership. Only the
      // singleton leader runs the full-cluster SCAN — other pods are
      // no-ops. Wired by app.js only when RM_DEAD_POD_SWEEP_ENABLED is
      // ON; otherwise the dep stays undefined and this candidate is
      // skipped below.
      ['room-membership-sweeper', this.deps.roomMembershipSweeper],
      // Wave 8 Stream 8.7 — recording crash recovery sweeper. Finds sessions
      // orphaned by pod death and transitions them to state=failed:incomplete.
      // Wired by app.js only when RECORDING_CRASH_RECOVERY_ENABLED=true.
      ['recording-sweeper', this.deps.recordingSweeper],
    ];

    for (const [groupId, worker] of candidates) {
      if (!worker) continue;
      const owner = `${this.nodeId}:${groupId}`;
      const lock = new LeasedKVLock({
        store,
        lockKey: groupId,
        ttlMs: this.ttlMs,
        ownerId: owner,
        // Override LeasedKVLock's default heartbeatIntervalMs which floors at
        // max(1000, ttlMs/3). With short test ttlMs (e.g. 60ms) the floor
        // would suppress every renew inside the test window, manifesting as
        // a "split-brain" / "takeover-fairness" regression. Pinning the
        // heartbeat to ttlMs/3 (no floor) keeps both the production case
        // (ttlMs=10000 → heartbeat=3333ms) and the test case (ttlMs=60 →
        // heartbeat=20ms) correct. See agent investigation 2026-06-09.
        heartbeatIntervalMs: Math.max(1, Math.floor(this.ttlMs / 3)),
        onLeaseLost: () => {
          log.warn({ group: groupId }, 'lease lost — stopping worker');
          this._handleDeposed(groupId).catch((err) =>
            log.warn({ group: groupId, err: err.message }, 'deposed handler failed'),
          );
        },
      });
      const entry = { lock, worker, claimTimer: null, running: false };
      this._leases.set(groupId, entry);
      // Kick off an immediate claim attempt + start the poll loop.
      this._claim(groupId).catch((err) =>
        log.warn({ group: groupId, err: err.message }, 'initial claim attempt failed'),
      );
      entry.claimTimer = setInterval(
        () => this._claim(groupId).catch(() => undefined),
        Math.floor(this.ttlMs / 3),
      );
      if (entry.claimTimer.unref) entry.claimTimer.unref();
    }

    this._started = true;
    log.info({ groups: [...this._leases.keys()], nodeId: this.nodeId }, 'singleton manager started');
  }

  async stop() {
    if (!this._started) return;
    for (const [groupId, entry] of this._leases.entries()) {
      if (entry.claimTimer) {
        clearInterval(entry.claimTimer);
        entry.claimTimer = null;
      }
      if (entry.running) {
        try { await Promise.resolve(entry.worker.stop()); }
        catch (err) { log.warn({ group: groupId, err: err.message }, 'worker.stop failed'); }
        entry.running = false;
      }
      try { await entry.lock.stop(); }
      catch (err) { log.warn({ group: groupId, err: err.message }, 'lease release failed'); }
      this._updateGauge(groupId, 0);
    }
    this._leases.clear();
    this._started = false;
    log.info('singleton manager stopped');
  }

  isLeader(groupId) {
    const entry = this._leases.get(groupId);
    return !!(entry && entry.lock.isLeader());
  }

  /**
   * Per-group snapshot for the operator admin endpoint. Returns an array
   * of `{ group, myOwnerId, isLocalLeader, workerRunning, currentOwner,
   * leaseExpiresAt }` records — one per group this pod is participating
   * in.
   *
   *   - `myOwnerId` is this pod's lease identity (`${nodeId}:${group}`).
   *     Constant for the pod's lifetime; doesn't change with leadership.
   *   - `isLocalLeader` is the local LeasedKVLock's view: does THIS pod
   *     believe it holds the lease right now?
   *   - `workerRunning` reflects whether the underlying worker is
   *     actually started (true after a successful claim that started
   *     the worker; false on deposed or before initial claim).
   *   - `currentOwner` + `leaseExpiresAt` come from the Redis
   *     `singleton:<group>` key. NULL when Redis isn't reachable, the
   *     key is missing, or parse fails — the endpoint surfaces that
   *     gracefully so the operator sees "isLocalLeader=true but Redis
   *     unreachable" vs "isLocalLeader=false, Redis says sfu-2 holds it".
   *     Lets the operator distinguish a split-brain risk from a healthy
   *     election in one glance, without redis-cli.
   *
   * Defensive: never throws. A failed Redis lookup falls through to
   * `currentOwner: null`. Concurrent group lookups are parallelized
   * via Promise.all.
   */
  async snapshot() {
    const groupIds = [...this._leases.keys()];
    const cr = this.deps.channelRedis;
    const redisReady = !!(cr && cr.client && cr.connected);
    const items = await Promise.all(groupIds.map(async (groupId) => {
      const entry = this._leases.get(groupId);
      const item = {
        group: groupId,
        myOwnerId: entry.lock.ownerId,
        isLocalLeader: !!entry.lock.isLeader(),
        workerRunning: !!entry.running,
        currentOwner: null,
        leaseExpiresAt: null,
      };
      if (!redisReady) return item;
      try {
        const raw = await cr.client.get(`singleton:${groupId}`);
        if (!raw) return item;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.owner === 'string') {
          item.currentOwner = parsed.owner;
        }
        if (parsed && Number.isFinite(parsed.expiresAt)) {
          item.leaseExpiresAt = new Date(parsed.expiresAt).toISOString();
        }
      } catch (_) {
        // Best-effort — leave currentOwner/leaseExpiresAt as null.
      }
      return item;
    }));
    return {
      nodeId: this.nodeId,
      ttlMs: this.ttlMs,
      groups: items,
    };
  }

  // ── internals ────────────────────────────────────────────────────────

  _buildRedisStore() {
    const cr = this.deps.channelRedis;
    if (!cr || !cr.client || !cr.connected) return null;
    return new RedisLeaseStore({ client: cr.client });
  }

  // Attempt to claim the lease for `groupId`. If we win and the worker isn't
  // running, start it. If we already hold it (idempotent re-claim), no-op.
  // Workers themselves are start/stop idempotent — both legacy workers
  // implement that contract — so a double-start here is harmless.
  async _claim(groupId) {
    const entry = this._leases.get(groupId);
    if (!entry) return;
    if (entry.lock.isLeader()) return; // already running

    let acquired = false;
    try {
      acquired = await entry.lock.start();
    } catch (err) {
      log.warn({ group: groupId, err: err.message }, 'lease start failed');
      return;
    }
    if (!acquired) return; // contention — another pod holds the lease

    log.info({ group: groupId, ownerId: entry.lock.ownerId }, 'lease acquired — starting worker');
    try {
      await Promise.resolve(entry.worker.start());
      entry.running = true;
      this._updateGauge(groupId, 1);
    } catch (err) {
      log.error({ group: groupId, err: err.message }, 'worker.start threw — releasing lease');
      try { await entry.lock.stop(); } catch (_) { /* */ }
    }
  }

  // Stop the local worker copy when our lease expires. We do NOT need to
  // start a poll timer here — the existing claimTimer keeps polling and
  // will reclaim the lease on the next tick if no other pod has taken it.
  async _handleDeposed(groupId) {
    const entry = this._leases.get(groupId);
    if (!entry) return;
    if (!entry.running) return;
    entry.running = false;
    this._updateGauge(groupId, 0);
    try { await Promise.resolve(entry.worker.stop()); }
    catch (err) { log.warn({ group: groupId, err: err.message }, 'worker.stop failed on deposed'); }
  }

  _updateGauge(group, value) {
    // Prom-client gauge for the operator dashboard.
    try {
      const cm = require('../observability/cluster-metrics');
      cm.setElectionLeader(group, value > 0);
    } catch (_) { /* */ }
    // dcore-side gauge for any cross-node aggregation off clusterAdapter.metrics.
    const metrics = this.deps.clusterAdapter && this.deps.clusterAdapter.metrics;
    if (metrics && metrics.gauge) {
      metrics.gauge('lvs_singleton_leader', { group }).set(value);
    }
  }
}

module.exports = SingletonManager;
