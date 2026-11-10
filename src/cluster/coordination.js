/**
 * Cluster Coordination Façade
 *
 * Single seam between application code and distributed-core.
 * ChannelOwnershipRouter (Raft-backed) is always wired; the legacy Redis
 * ownership path has been removed.
 *
 * Usage (in `src/app.js`):
 *
 *     const buildCoordination = require('./cluster/coordination');
 *     deps.coordination = buildCoordination(deps);
 */

'use strict';

const crypto = require('crypto');

/**
 * @param {object} deps - the application dependency bag
 * @param {object} deps._clusterAdapter - ClusterAdapter (distributed-core)
 * @param {object} deps._channelOwnershipRouter - ChannelOwnershipRouter (Raft-backed)
 * @param {object} [deps.redisMesh] - Redis for membership fallback
 * @param {object} [deps.channelStore] - channel metadata store
 * @param {function} [deps.findRecordingOwner] - recording owner lookup helper
 * @param {object} [deps.cleanup] - admin cleanup helpers
 * @param {object} [deps.channelRedis] - RedisMeshState; its client backs `lock` when present
 * @param {object} [deps.coordinationLockStore] - FencedLeaseStore override for `lock` (tests)
 * @param {string} [deps.nodeId] - this node's id (lock owner prefix)
 * @returns {object} coordination façade
 */
function buildCoordination(deps) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('coordination(deps): deps must be an object');
  }

  // ── Membership ────────────────────────────────────────────────────────────
  // Returns alive nodes from the distributed-core gossip cluster.
  // Shape: { id, host, port, status, ... } (adapter normalises NodeInfo).

  async function getMembers() {
    // Prefer ClusterAdapter (distributed-core) when available
    if (deps._clusterAdapter && deps._clusterAdapter.started) {
      return deps._clusterAdapter.getAliveNodes();
    }
    if (!deps.redisMesh || !deps.redisMesh.connected) return [];
    return deps.redisMesh.getActiveNodes();
  }

  async function getMember(nodeId) {
    if (!nodeId) return null;
    const nodes = await getMembers();
    return nodes.find((n) => n.id === nodeId) || null;
  }

  // ── Channel ownership ─────────────────────────────────────────────────────
  // Delegates to ChannelOwnershipRouter backed by distributed-core
  // ResourceRouter (Raft). Always wired — no legacy fallback.
  const ownershipBackend = deps._channelOwnershipRouter || deps.channelOwnership;

  async function claimChannel(arn) {
    if (!ownershipBackend) throw new Error('coordination: channelOwnership not wired');
    return ownershipBackend.claim(arn);
  }

  async function releaseChannel(arn) {
    if (!ownershipBackend) throw new Error('coordination: channelOwnership not wired');
    return ownershipBackend.release(arn);
  }

  async function routeChannel(arn) {
    if (!ownershipBackend) throw new Error('coordination: channelOwnership not wired');
    return ownershipBackend.resolve(arn);
  }

  // refreshChannel is a no-op. The legacy Redis-TTL ownership path is gone;
  // the Raft-backed ChannelOwnershipRouter holds ownership without a TTL,
  // so there's nothing to refresh. Retained on the façade so callers don't
  // need to branch on backend type.
  async function refreshChannel(_arn) {
    return { ok: true };
  }

  async function currentEpoch(arn) {
    if (!ownershipBackend) throw new Error('coordination: channelOwnership not wired');
    return ownershipBackend.currentEpoch(arn);
  }

  async function validateEpoch(arn, presentedEpoch) {
    if (!ownershipBackend) throw new Error('coordination: channelOwnership not wired');
    return ownershipBackend.validateEpoch(arn, presentedEpoch);
  }

  // ── Recording owner lookup ────────────────────────────────────────────────
  // Today: helper that lives in src/handlers/api/index.js. The façade method
  // delegates to whatever the app wires up (deps.findRecordingOwner) so we
  // can swap implementations cleanly later.

  async function findRecordingOwner(arnSafe, urlPath) {
    if (typeof deps.findRecordingOwner === 'function') {
      return deps.findRecordingOwner(arnSafe, urlPath);
    }
    throw new Error('coordination: findRecordingOwner not wired');
  }

  // ── Admin cleanup ─────────────────────────────────────────────────────────
  const cleanup = {
    async dryRun(opts) {
      if (deps.cleanup && typeof deps.cleanup.dryRun === 'function') {
        return deps.cleanup.dryRun(opts);
      }
      throw new Error('coordination: cleanup.dryRun not wired');
    },
    async pruneNodes(opts) {
      if (deps.cleanup && typeof deps.cleanup.pruneNodes === 'function') {
        return deps.cleanup.pruneNodes(opts);
      }
      throw new Error('coordination: cleanup.pruneNodes not wired');
    },
    async pruneRecordings(opts) {
      if (deps.cleanup && typeof deps.cleanup.pruneRecordings === 'function') {
        return deps.cleanup.pruneRecordings(opts);
      }
      throw new Error('coordination: cleanup.pruneRecordings not wired');
    }
  };

  // ── Health probe ──────────────────────────────────────────────────────────
  // Cheap "is the underlying coordination backend reachable" check. Useful
  // for /health endpoints to opt-in to without needing to know about Redis.

  function isConnected() {
    return Boolean(deps.channelRedis && deps.channelRedis.connected);
  }

  // ── Distributed locks ─────────────────────────────────────────────────────
  // Mutual exclusion for recording start/stop (RecordingManager) and clip
  // creation (ClipManager).
  //
  //   const handle = await coordination.lock.tryAcquire(`resource:${id}`, { ttlMs: 30000 });
  //   if (!handle) throw { code: 'CONFLICT', message: '...' };
  //   try { ... } finally { await coordination.lock.release(handle); }
  //
  // Backend: whenever the process has a Redis client (deps.channelRedis — the
  // one RedisMeshState client that reconnects for the life of the process)
  // the lock is a FencedLease over that Redis: an atomic SET NX PX + fencing
  // counter, renewed automatically every ttl/3 while held, so a holder that
  // works for longer than `ttlMs` keeps the lock as long as its renewals land.
  // A holder whose renewals stop landing is fenced (`handle.isLive()` turns
  // false) and Redis expires the key within `ttlMs`.
  //
  // distributed-core's own cluster.lock is used only when there is no Redis
  // at all (single-node dev, tests). With the CRDT registry that lock gives
  // no cross-node exclusion — concurrent acquires LWW-merge and every node
  // "wins" — so it must never stand in for Redis in a multi-pod deployment.
  //
  // Redis configured but unreachable: acquire/tryAcquire reject with
  // `code === 'LOCK_UNAVAILABLE'` (immediately when the client reports it
  // is disconnected). They never fall back to cluster.lock.

  const COORD_LOCK_PREFIX = 'lvs:lock:coord:';
  const REDIS_LEASE = Symbol('coordinationRedisLease');
  const heldRedisLocks = new Set();
  let leaseStore = null;
  let leaseStoreClient = null;

  function lockUnavailable(op, message, cause) {
    const err = new Error(`coordination.${op}: ${message}`);
    err.code = 'LOCK_UNAVAILABLE';
    err.retryable = true;
    if (cause) err.cause = cause;
    return err;
  }

  function localNodeId() {
    return deps.nodeId || (deps._clusterAdapter && deps._clusterAdapter.nodeId) || 'unknown-node';
  }

  // The Redis lease store for the lock, or null when this process has no
  // Redis. An injected `deps.coordinationLockStore` (a FencedLeaseStore) wins.
  function redisLockStore() {
    if (deps.coordinationLockStore) return deps.coordinationLockStore;
    const mesh = deps.channelRedis;
    const client = mesh && mesh.client;
    if (!client || typeof client.sendCommand !== 'function') return null;
    if (!leaseStore || leaseStoreClient !== client) {
      const FencedLeaseStore = require('./FencedLeaseStore');
      leaseStore = new FencedLeaseStore({ client, keyPrefix: COORD_LOCK_PREFIX });
      leaseStoreClient = client;
    }
    return leaseStore;
  }

  function redisDown() {
    const mesh = deps.channelRedis;
    return Boolean(!deps.coordinationLockStore && mesh && mesh.connected === false);
  }

  async function redisTryAcquire(store, lockId, options = {}) {
    if (typeof lockId !== 'string' || !lockId) {
      throw new TypeError('coordination.lock: lockId must be a non-empty string');
    }
    if (redisDown()) throw lockUnavailable('lock.tryAcquire', 'Redis is not connected');
    const ttlMs = Math.max(300, Math.floor(Number(options.ttlMs) || 30000));
    const nodeId = localNodeId();
    const owner = `${nodeId}:${crypto.randomUUID()}`;
    let got;
    try {
      got = await store.acquire(lockId, {
        owner,
        leaseMs: ttlMs,
        onFence: (event) => {
          if (event && event.reason !== 'released') {
            console.warn(`[coordination] lock ${lockId} lost while held (${event.reason}); another pod may now hold it`);
          }
        },
      });
    } catch (err) {
      throw lockUnavailable('lock.tryAcquire', `Redis lock acquire failed: ${err.message}`, err);
    }
    if (!got) return null;
    const { lease, token } = got;
    const acquiredAt = Date.now();
    const handle = {
      lockId,
      nodeId,
      owner,
      acquiredAt,
      fencingToken: BigInt(token),
      get expiresAt() { return lease.isLive() ? Date.now() + lease.remainingMs() : 0; },
      isLive() { return lease.isLive(); },
    };
    Object.defineProperty(handle, REDIS_LEASE, { value: lease });
    heldRedisLocks.add(handle);
    return handle;
  }

  async function redisAcquire(store, lockId, options = {}) {
    const timeoutMs = Math.max(0, Number(options.timeoutMs ?? options.acquireTimeoutMs ?? 10000));
    const retryMs = Math.max(10, Number(options.retryIntervalMs) || 100);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const handle = await redisTryAcquire(store, lockId, options);
      if (handle) return handle;
      if (Date.now() + retryMs > deadline) {
        const err = new Error(`coordination.lock.acquire: ${lockId} still held after ${timeoutMs}ms`);
        err.code = 'LOCK_TIMEOUT';
        throw err;
      }
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }

  function resolveLock(op) {
    if (!deps._clusterAdapter || !deps._clusterAdapter.started) {
      throw new Error(`coordination.${op}: clusterAdapter not started`);
    }
    const adapterLock = deps._clusterAdapter.lock;
    if (!adapterLock) {
      throw new Error(`coordination.${op}: cluster.lock not available`);
    }
    return adapterLock;
  }

  const lock = {
    async acquire(lockId, options) {
      const store = redisLockStore();
      if (store) return redisAcquire(store, lockId, options);
      return resolveLock('lock.acquire').acquire(lockId, options);
    },

    async tryAcquire(lockId, options) {
      const store = redisLockStore();
      if (store) return redisTryAcquire(store, lockId, options);
      return resolveLock('lock.tryAcquire').tryAcquire(lockId, options);
    },

    // Compare-and-delete: only removes the key if this handle still owns it,
    // so releasing a lock that expired and was taken by another pod is a
    // no-op for that pod.
    async release(handle) {
      const lease = handle && handle[REDIS_LEASE];
      if (lease) {
        heldRedisLocks.delete(handle);
        await lease.release();
        return;
      }
      return resolveLock('lock.release').release(handle);
    },

    // The Redis lock renews itself while held; extend() forces a renewal now
    // and rejects (code LOCK_LOST) when the lock is no longer this holder's.
    // `additionalMs` is accepted for interface compatibility: each renewal
    // pushes expiry to now + the ttl the lock was acquired with.
    async extend(handle, additionalMs) {
      const lease = handle && handle[REDIS_LEASE];
      if (lease) {
        if (lease.isLive()) await lease.renewNow();
        if (!lease.isLive()) {
          heldRedisLocks.delete(handle);
          const err = new Error(`coordination.lock.extend: ${handle.lockId} is no longer held`);
          err.code = 'LOCK_LOST';
          throw err;
        }
        return handle;
      }
      return resolveLock('lock.extend').extend(handle, additionalMs);
    },

    /** Release every lock this process holds (drain). Never rejects. */
    async releaseAll() {
      const handles = [...heldRedisLocks];
      heldRedisLocks.clear();
      await Promise.allSettled(handles.map((h) => h[REDIS_LEASE].release()));
      const adapterLock = deps._clusterAdapter && deps._clusterAdapter.started && deps._clusterAdapter.lock;
      if (adapterLock && typeof adapterLock.releaseAll === 'function') {
        try { await adapterLock.releaseAll(); } catch (_) { /* best-effort */ }
      }
    },

    /** 'redis' | 'cluster' | null — which backend acquire would use now. */
    backend() {
      if (redisLockStore()) return 'redis';
      return lock.isAvailable() ? 'cluster' : null;
    },

    // True whenever a lock backend exists. With Redis configured this stays
    // true while Redis is down, so callers attempt the lock and see
    // LOCK_UNAVAILABLE instead of silently skipping it.
    isAvailable() {
      if (redisLockStore()) return true;
      return Boolean(
        deps._clusterAdapter &&
        deps._clusterAdapter.started &&
        deps._clusterAdapter.lock
      );
    }
  };

  return {
    getMembers,
    getMember,
    claimChannel,
    releaseChannel,
    routeChannel,
    refreshChannel,
    currentEpoch,
    validateEpoch,
    findRecordingOwner,
    cleanup,
    lock,
    isConnected
  };
}

module.exports = buildCoordination;
