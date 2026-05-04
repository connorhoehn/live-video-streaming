/**
 * Cluster Coordination Façade
 *
 * Single seam between application code and the underlying coordination
 * backend (Redis today; `distributed-core` after migration §1).
 *
 * Read first: `docs/proposals/distributed-core-integration/MIGRATION-READINESS.md` §1.
 *
 * Today this delegates to the existing services (`redisMesh`,
 * `channelOwnership`, `channelStore`, etc). Phase 1 of the migration plan
 * swaps the implementations behind these same method signatures.
 *
 * Usage (in `src/app.js`):
 *
 *     const buildCoordination = require('./cluster/coordination');
 *     // after services are initialized:
 *     deps.coordination = buildCoordination(deps);
 *
 * Once a caller depends on a specific method here, do **not** silently
 * change its return shape — it is the migration contract.
 *
 * **Future replacement (upstream Tier 2, post-publish):** when
 * `distributed-core` ships `cluster.scope('domain')` returning a sealed
 * { router, lock, election } trio (per the 2026-04-26 cross-team agreement),
 * this ~150-line façade collapses to ~10 lines wrapping
 * `cluster.scope('channels')`. We keep the file as the swap point —
 * callers continue to import `coordination.claimChannel(arn)` etc.,
 * the body just becomes a one-line delegation per method.
 */

'use strict';

class NotWiredError extends Error {
  constructor(method, requiredService) {
    super(
      `coordination.${method} not available: required service ` +
      `'${requiredService}' is not present in deps. This façade method ` +
      `is reserved for a future migration phase (see ` +
      `docs/proposals/distributed-core-integration/MIGRATION-READINESS.md §1).`
    );
    this.code = 'COORDINATION_NOT_WIRED';
    this.requiredService = requiredService;
  }
}

/**
 * @param {object} deps - the application dependency bag
 * @param {object} [deps.redisMesh] - RedisMeshState instance (current backend)
 * @param {object} [deps.channelOwnership] - channel claim service (future)
 * @param {object} [deps.channelStore] - channel metadata store
 * @param {function} [deps.findRecordingOwner] - recording owner lookup helper (future)
 * @param {object} [deps.cleanup] - admin cleanup helpers (future)
 * @returns {object} coordination façade
 */
function buildCoordination(deps) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('coordination(deps): deps must be an object');
  }

  // ── Membership ────────────────────────────────────────────────────────────
  // Delegates to redisMesh today. Returns the same node shape Redis emits:
  //   { id, host, port, status, lastSeen, rooms, participants }
  // After migration, returns whatever distributed-core's NodeRegistry yields
  // — adapter code lives here, not in callers.

  async function getMembers() {
    // Prefer ClusterAdapter (distributed-core) when available
    if (deps._clusterAdapter && deps._clusterAdapter._started) {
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
  // Today: thin pass-throughs to deps.channelOwnership (when present).
  // Future: distributed-core ResourceRouter.

  async function claimChannel(arn) {
    if (!deps.channelOwnership || typeof deps.channelOwnership.claim !== 'function') {
      throw new NotWiredError('claimChannel', 'channelOwnership.claim');
    }
    return deps.channelOwnership.claim(arn);
  }

  async function releaseChannel(arn) {
    if (!deps.channelOwnership || typeof deps.channelOwnership.release !== 'function') {
      throw new NotWiredError('releaseChannel', 'channelOwnership.release');
    }
    return deps.channelOwnership.release(arn);
  }

  async function routeChannel(arn) {
    if (!deps.channelOwnership || typeof deps.channelOwnership.resolve !== 'function') {
      throw new NotWiredError('routeChannel', 'channelOwnership.resolve');
    }
    return deps.channelOwnership.resolve(arn);
  }

  async function refreshChannel(arn) {
    if (!deps.channelOwnership || typeof deps.channelOwnership.refresh !== 'function') {
      throw new NotWiredError('refreshChannel', 'channelOwnership.refresh');
    }
    return deps.channelOwnership.refresh(arn);
  }

  // Fencing helpers — writers stamp currentEpoch on persisted state, readers
  // call validateEpoch to detect stale-leader writes (TD-6 / split-brain).
  async function currentEpoch(arn) {
    if (!deps.channelOwnership || typeof deps.channelOwnership.currentEpoch !== 'function') {
      throw new NotWiredError('currentEpoch', 'channelOwnership.currentEpoch');
    }
    return deps.channelOwnership.currentEpoch(arn);
  }

  async function validateEpoch(arn, presentedEpoch) {
    if (!deps.channelOwnership || typeof deps.channelOwnership.validateEpoch !== 'function') {
      throw new NotWiredError('validateEpoch', 'channelOwnership.validateEpoch');
    }
    return deps.channelOwnership.validateEpoch(arn, presentedEpoch);
  }

  // ── Recording owner lookup ────────────────────────────────────────────────
  // Today: helper that lives in src/handlers/api/index.js. The façade method
  // delegates to whatever the app wires up (deps.findRecordingOwner) so we
  // can swap implementations cleanly later.

  async function findRecordingOwner(arnSafe, urlPath) {
    if (typeof deps.findRecordingOwner === 'function') {
      return deps.findRecordingOwner(arnSafe, urlPath);
    }
    throw new NotWiredError('findRecordingOwner', 'findRecordingOwner');
  }

  // ── Admin cleanup ─────────────────────────────────────────────────────────
  // Today: helpers that will live in src/api/admin/cleanup.js. Surface them
  // through the façade so the dashboard-side admin API can swap backends
  // without touching its handlers.

  const cleanup = {
    async dryRun(opts) {
      if (deps.cleanup && typeof deps.cleanup.dryRun === 'function') {
        return deps.cleanup.dryRun(opts);
      }
      throw new NotWiredError('cleanup.dryRun', 'cleanup.dryRun');
    },
    async pruneNodes(opts) {
      if (deps.cleanup && typeof deps.cleanup.pruneNodes === 'function') {
        return deps.cleanup.pruneNodes(opts);
      }
      throw new NotWiredError('cleanup.pruneNodes', 'cleanup.pruneNodes');
    },
    async pruneRecordings(opts) {
      if (deps.cleanup && typeof deps.cleanup.pruneRecordings === 'function') {
        return deps.cleanup.pruneRecordings(opts);
      }
      throw new NotWiredError('cleanup.pruneRecordings', 'cleanup.pruneRecordings');
    }
  };

  // ── Health probe ──────────────────────────────────────────────────────────
  // Cheap "is the underlying coordination backend reachable" check. Useful
  // for /health endpoints to opt-in to without needing to know about Redis.

  function isConnected() {
    return Boolean(deps.redisMesh && deps.redisMesh.connected);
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

  const lock = {
    async acquire(lockId, options) {
      if (!deps._clusterAdapter || !deps._clusterAdapter._started) {
        throw new NotWiredError('lock.acquire', '_clusterAdapter');
      }
      const cluster = deps._clusterAdapter._cluster;
      if (!cluster || !cluster.lock) {
        throw new NotWiredError('lock.acquire', 'cluster.lock');
      }
      return cluster.lock.acquire(lockId, options);
    },

    async tryAcquire(lockId, options) {
      if (!deps._clusterAdapter || !deps._clusterAdapter._started) {
        throw new NotWiredError('lock.tryAcquire', '_clusterAdapter');
      }
      const cluster = deps._clusterAdapter._cluster;
      if (!cluster || !cluster.lock) {
        throw new NotWiredError('lock.tryAcquire', 'cluster.lock');
      }
      return cluster.lock.tryAcquire(lockId, options);
    },

    async release(handle) {
      if (!deps._clusterAdapter || !deps._clusterAdapter._started) {
        throw new NotWiredError('lock.release', '_clusterAdapter');
      }
      const cluster = deps._clusterAdapter._cluster;
      if (!cluster || !cluster.lock) {
        throw new NotWiredError('lock.release', 'cluster.lock');
      }
      return cluster.lock.release(handle);
    },

    async extend(handle, additionalMs) {
      if (!deps._clusterAdapter || !deps._clusterAdapter._started) {
        throw new NotWiredError('lock.extend', '_clusterAdapter');
      }
      const cluster = deps._clusterAdapter._cluster;
      if (!cluster || !cluster.lock) {
        throw new NotWiredError('lock.extend', 'cluster.lock');
      }
      return cluster.lock.extend(handle, additionalMs);
    },

    isAvailable() {
      return Boolean(
        deps._clusterAdapter &&
        deps._clusterAdapter._started &&
        deps._clusterAdapter._cluster &&
        deps._clusterAdapter._cluster.lock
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

buildCoordination.NotWiredError = NotWiredError;

module.exports = buildCoordination;
