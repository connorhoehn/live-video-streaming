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

/**
 * @param {object} deps - the application dependency bag
 * @param {object} deps._clusterAdapter - ClusterAdapter (distributed-core)
 * @param {object} deps._channelOwnershipRouter - ChannelOwnershipRouter (Raft-backed)
 * @param {object} [deps.redisMesh] - Redis for membership fallback
 * @param {object} [deps.channelStore] - channel metadata store
 * @param {function} [deps.findRecordingOwner] - recording owner lookup helper
 * @param {object} [deps.cleanup] - admin cleanup helpers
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

  // refreshChannel delegates to the backend if it implements refresh (legacy
  // Redis TTL refresh). In Raft mode the backend's refresh() is a no-op.
  // Returns { ok: true } gracefully when no backend is wired.
  async function refreshChannel(arn) {
    if (ownershipBackend && typeof ownershipBackend.refresh === 'function') {
      return ownershipBackend.refresh(arn);
    }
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
  // Phase 5: distributed locks for clip creation and recording transitions.
  // Delegates to distributed-core's DistributedLock when clusterAdapter is
  // present and started. Returns null if locks are not available (legacy path).
  //
  // Used by:
  // - RecordingManager.startRecording / stopRecording (hub#813)
  // - ClipManager.createClip (hub#909)
  //
  // Pattern:
  //   const handle = await coordination.lock.tryAcquire(`resource:${id}`, { ttlMs: 30000 });
  //   if (!handle) throw { code: 'CONFLICT', message: '...' };
  //   try { ... } finally { await coordination.lock.release(handle); }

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
      return resolveLock('lock.acquire').acquire(lockId, options);
    },

    async tryAcquire(lockId, options) {
      return resolveLock('lock.tryAcquire').tryAcquire(lockId, options);
    },

    async release(handle) {
      return resolveLock('lock.release').release(handle);
    },

    async extend(handle, additionalMs) {
      return resolveLock('lock.extend').extend(handle, additionalMs);
    },

    isAvailable() {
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
