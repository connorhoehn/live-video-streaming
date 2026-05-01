// Source `dcore_*` cluster-state metrics from the most authoritative view
// available — either the distributed-core kernel (real ALIVE/SUSPECT/DEAD
// from FailureDetector) or the pre-kernel Redis-derived view that hardcodes
// ALIVE for every active node.
//
// Phase 0 of the migration left the metrics defined and the Redis-derived
// updater in place (TD-14). This module is the bridge that closes phase 0:
// when the kernel is wired (`COORDINATION_KERNEL=on`), we read membership
// straight from `cluster.clusterManager.getMembership()` so the metrics
// surface a real failure signal instead of mirroring Redis.
//
// Metric mapping (must stay aligned with cluster-metrics.js comment block):
//   ALIVE   → 2
//   SUSPECT → 1
//   DEAD    → 0
//
// Anything else is treated optimistically as ALIVE — the upstream
// MembershipStatus type is a closed enum, but we never want to emit a
// confusing "unknown" gauge value mid-migration.

'use strict';

const STATUS_ALIVE = 2;
const STATUS_SUSPECT = 1;
const STATUS_DEAD = 0;

function statusToValue(status) {
  switch (String(status || '').toUpperCase()) {
    case 'ALIVE': return STATUS_ALIVE;
    case 'SUSPECT': return STATUS_SUSPECT;
    case 'DEAD': return STATUS_DEAD;
    default: return STATUS_ALIVE;
  }
}

function readKernelMembers(kernel) {
  if (!kernel || !kernel.clusterManager) return null;
  const cm = kernel.clusterManager;
  if (typeof cm.getMembership !== 'function') return null;
  const membership = cm.getMembership();
  if (!membership || typeof membership.values !== 'function') return null;
  const out = [];
  for (const m of membership.values()) {
    if (!m || !m.id) continue;
    out.push({ id: m.id, status: m.status });
  }
  return out;
}

async function readRedisMembers(redisMesh) {
  if (!redisMesh || typeof redisMesh.getActiveNodes !== 'function') return null;
  const nodes = await redisMesh.getActiveNodes();
  return (nodes || [])
    .map((n) => ({ id: n.id || n.nodeId, status: 'ALIVE' }))
    .filter((m) => m.id);
}

/**
 * Update `dcore_*` cluster-state metrics. Returns `{ source, memberCount }`
 * for diagnostics + tests; never throws.
 *
 * @param {object} deps
 * @param {object} [deps.kernel]            - distributed-core Cluster facade.
 * @param {object} [deps.redisMesh]         - pre-kernel fallback.
 * @param {object} [deps.channelOwnership]  - exposes `.list()` for owned-locally count.
 * @param {object} deps.clusterMetrics      - module exporting setClusterSize, setMemberStatus, setOwnedLocally.
 */
async function updateClusterMetrics(deps) {
  const { kernel, redisMesh, channelOwnership, clusterMetrics } = deps || {};
  if (!clusterMetrics) return { source: 'none', memberCount: 0 };

  let members = readKernelMembers(kernel);
  let source = 'kernel';
  if (!members) {
    members = await readRedisMembers(redisMesh);
    source = members ? 'redis' : 'none';
  }
  if (!members) return { source: 'none', memberCount: 0 };

  clusterMetrics.setClusterSize(members.length);
  for (const m of members) {
    clusterMetrics.setMemberStatus(m.id, statusToValue(m.status));
  }

  if (channelOwnership && typeof channelOwnership.list === 'function') {
    try {
      clusterMetrics.setOwnedLocally(channelOwnership.list().length);
    } catch (_) { /* keep going — metrics are best-effort */ }
  }

  return { source, memberCount: members.length };
}

module.exports = {
  updateClusterMetrics,
  statusToValue,
  STATUS_ALIVE,
  STATUS_SUSPECT,
  STATUS_DEAD,
};
