/**
 * Singleton Manager
 *
 * Leader-elects in-process singleton tasks (recording-gc, channel-reaper,
 * metrics-aggregator) so exactly one pod runs each across the cluster.
 *
 * Backing primitive: distributed-core's `FencedLease` (via
 * src/cluster/FencedLeaseStore.js, lane V1). A leader whose renewals stop
 * landing fences itself by its own deadline and stops its worker, instead
 * of running on until a failed heartbeat noticed (the unfenced
 * LeasedKVLock + hand-rolled RedisLeaseStore it replaces). Operator can
 * verify leadership with a plain `redis-cli get singleton:recording-gc`
 * (the value is the owner string; `singleton:<group>:fence` is the token).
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

const FencedLeaseStore = require('./FencedLeaseStore');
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
   * @param {object} [deps.leaseStore]   Inject a FencedLeaseStore for tests.
   */
  constructor(deps = {}) {
    this.deps = deps;
    this.nodeId = deps.nodeId || (deps.clusterAdapter && deps.clusterAdapter.nodeId) || `pod-${process.pid}`;
    this.ttlMs = deps.ttlMs || DEFAULT_LEASE_TTL_MS;
    this._leases = new Map(); // groupId -> { owner, lease, token, worker, claimTimer, running, claiming, failing }
    this._store = null;
    this._started = false;
  }

  /**
   * Start the claim loop for every wired worker.
   *
   * Redis does not have to be reachable: the lease store is built on the
   * channelRedis client object whatever its connection state, because that
   * one client reconnects for the life of the process (redis-mesh-state).
   * While Redis is down an acquire waits in the client's offline queue or
   * fails; either way the claim timer tries again every ttl/3, so a pod that
   * boots during a Redis outage joins the elections once Redis is back. If
   * the client object does not exist yet (connect() not called), the store
   * is built on the first claim tick that finds it.
   */
  async start() {
    if (this._started) return;

    if (!this.deps.leaseStore && !this.deps.channelRedis) {
      log.warn('no lease store and no channelRedis — singletons disabled');
      return;
    }
    this._store = this.deps.leaseStore || this._buildRedisStore();
    if (!this._store) {
      log.warn('channelRedis has no client yet — singleton claims start once it does');
    }
    // Mark started before the first claim so an acquire that lands is kept
    // (_claimOnce releases a lease that lands after stop()).
    this._started = true;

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
      const entry = {
        owner, lease: null, token: null, worker, claimTimer: null, running: false, claiming: null, failing: 0,
      };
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
      const lease = entry.lease;
      entry.lease = null;
      if (lease) {
        try { await lease.release(); }
        catch (err) { log.warn({ group: groupId, err: err.message }, 'lease release failed'); }
      }
      this._updateGauge(groupId, 0);
    }
    this._leases.clear();
    this._started = false;
    log.info('singleton manager stopped');
  }

  isLeader(groupId) {
    const entry = this._leases.get(groupId);
    return !!(entry && entry.lease && entry.lease.isLive());
  }

  /**
   * Per-group snapshot for the operator admin endpoint. Returns an array
   * of `{ group, myOwnerId, isLocalLeader, workerRunning, currentOwner,
   * leaseExpiresAt }` records — one per group this pod is participating
   * in.
   *
   *   - `myOwnerId` is this pod's lease identity (`${nodeId}:${group}`).
   *     Constant for the pod's lifetime; doesn't change with leadership.
   *   - `isLocalLeader` is the local fenced lease's view: does THIS pod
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
    const redisReady = !!this.deps.leaseStore || !!(cr && cr.client && cr.connected);
    const items = await Promise.all(groupIds.map(async (groupId) => {
      const entry = this._leases.get(groupId);
      const isLocalLeader = this.isLeader(groupId);
      const item = {
        group: groupId,
        myOwnerId: entry.owner,
        isLocalLeader,
        workerRunning: !!entry.running,
        fencingToken: isLocalLeader ? entry.token : null,
        currentOwner: null,
        leaseExpiresAt: null,
      };
      if (!redisReady || !this._store) return item;
      try {
        const row = await this._store.read(groupId);
        if (!row) return item;
        if (typeof row.owner === 'string') item.currentOwner = row.owner;
        if (Number.isFinite(row.expiresAt) && row.expiresAt > 0) {
          item.leaseExpiresAt = new Date(row.expiresAt).toISOString();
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

  // Built on the client object regardless of its connection state: the
  // client reconnects forever and queues commands meanwhile, so holding the
  // reference across an outage is safe. Null only when there is no client.
  _buildRedisStore() {
    const cr = this.deps.channelRedis;
    if (!cr || !cr.client) return null;
    return new FencedLeaseStore({ client: cr.client, keyPrefix: 'singleton:', leaseMs: this.ttlMs, logger: log });
  }

  // Attempt to claim the lease for `groupId`. If we win and the worker isn't
  // running, start it. If we already hold it (idempotent re-claim), no-op.
  // Workers themselves are start/stop idempotent — both legacy workers
  // implement that contract — so a double-start here is harmless.
  async _claim(groupId) {
    const entry = this._leases.get(groupId);
    if (!entry) return;
    if (!this._store) this._store = this._buildRedisStore();
    if (!this._store) return;
    if (entry.lease && entry.lease.isLive()) return; // already leader
    if (entry.claiming) return entry.claiming;
    entry.claiming = this._claimOnce(groupId, entry)
      .finally(() => { entry.claiming = null; });
    return entry.claiming;
  }

  async _claimOnce(groupId, entry) {
    let acquired = null;
    try {
      acquired = await this._store.acquire(groupId, {
        owner: entry.owner,
        leaseMs: this.ttlMs,
        onFence: (event) => this._onFence(groupId, acquired && acquired.lease, event),
      });
    } catch (err) {
      // Redis down or erroring: the claim timer retries every ttl/3. Log the
      // first failure of a streak at warn and the rest at debug, so an
      // outage does not write a warning per group every few seconds.
      entry.failing = (entry.failing || 0) + 1;
      if (entry.failing === 1) {
        log.warn({ group: groupId, err: err.message }, 'lease acquire failed — retrying on the claim timer');
      } else {
        log.debug({ group: groupId, err: err.message, consecutiveFailures: entry.failing }, 'lease acquire failed');
      }
      return;
    }
    if (entry.failing) {
      log.info({ group: groupId, failedAttempts: entry.failing }, 'lease acquire reachable again');
      entry.failing = 0;
    }
    if (!acquired) return; // contention — another pod holds the lease
    if (!this._leases.has(groupId) || !this._started) {
      // stop() ran while the acquire was in flight.
      try { await acquired.lease.release(); } catch (_) { /* */ }
      return;
    }
    entry.lease = acquired.lease;
    entry.token = acquired.token;
    if (!acquired.lease.isLive()) {
      // An acquire that sat in the client's offline queue through an outage
      // can land after its own deadline. Give the key back so the next tick
      // can take a fresh lease instead of waiting out the TTL.
      entry.lease = null;
      try { await acquired.lease.release(); } catch (_) { /* expires on its own */ }
      return;
    }

    log.info({ group: groupId, ownerId: entry.owner, fencingToken: acquired.token }, 'lease acquired — starting worker');
    try {
      await Promise.resolve(entry.worker.start());
      if (entry.lease !== acquired.lease || !acquired.lease.isLive()) {
        // Fenced while the worker was starting: the deposed handler saw
        // running=false, so stop it here.
        try { await Promise.resolve(entry.worker.stop()); } catch (_) { /* */ }
        return;
      }
      entry.running = true;
      this._updateGauge(groupId, 1);
    } catch (err) {
      log.error({ group: groupId, err: err.message }, 'worker.start threw — releasing lease');
      entry.lease = null;
      try { await acquired.lease.release(); } catch (_) { /* */ }
    }
  }

  // The fenced lease stopped being live. It never revives; the claim timer
  // takes a NEW lease (larger token) on a later tick if nobody else has.
  _onFence(groupId, lease, event) {
    const entry = this._leases.get(groupId);
    if (!entry || !lease || entry.lease !== lease) return;
    if (event && event.reason === 'released') return;
    entry.lease = null;
    log.warn({ group: groupId, reason: event && event.reason }, 'lease fenced — stopping worker');
    this._handleDeposed(groupId).catch((err) =>
      log.warn({ group: groupId, err: err.message }, 'deposed handler failed'),
    );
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
