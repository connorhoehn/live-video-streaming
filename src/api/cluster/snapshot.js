// GET /api/cluster/snapshot
//
// Operator-facing JSON snapshot of cluster state. Mirrors the Prometheus
// dcore_* metrics that already drive the Grafana panel, but in a structured
// shape an admin UI / CLI can consume without re-implementing prom-text
// parsing.
//
// Response shape (stable; consumers may pin):
//   {
//     "members": [{"nodeId": str, "status": "ALIVE|SUSPECT|DEAD"}],
//     "ownedLocally": int,
//     "orphanedTotal": int,
//     "duplicateClaimTotal": int,
//     "lockHeldLocally": int,
//     "source": "kernel" | "redis" | "none",
//     "ts": ISO8601
//   }
//
// Source resolution mirrors src/cluster/metrics-bridge.js:
//   - When COORDINATION_KERNEL=on AND the kernel is wired, members come
//     from cluster.clusterManager.getMembership() (real ALIVE/SUSPECT/DEAD).
//   - Else, fall back to redisMesh.getActiveNodes() (every node ALIVE).
//   - If neither, return an empty member list with source="none".
//
// CORS open. Read-only. Cheap (single Redis hash read or kernel snapshot).

'use strict';

const log = require('../../log').child({ subsystem: 'api-cluster' });
const STATUS_NUM_TO_STR = { 0: 'DEAD', 1: 'SUSPECT', 2: 'ALIVE' };

function corsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
}

function readKernelMembers(kernel) {
  if (!kernel || !kernel.clusterManager) return null;
  if (typeof kernel.clusterManager.getMembership !== 'function') return null;
  const membership = kernel.clusterManager.getMembership();
  if (!membership || typeof membership.values !== 'function') return null;
  const out = [];
  for (const m of membership.values()) {
    if (!m || !m.id) continue;
    out.push({
      nodeId: m.id,
      status: String(m.status || 'ALIVE').toUpperCase(),
    });
  }
  return out;
}

async function readRedisMembers(redisMesh) {
  if (!redisMesh || typeof redisMesh.getActiveNodes !== 'function') return null;
  const nodes = await redisMesh.getActiveNodes();
  return (nodes || [])
    .map((n) => ({ nodeId: n.id || n.nodeId, status: 'ALIVE' }))
    .filter((m) => m.nodeId);
}

/**
 * Read a metric value from cluster-metrics, defaulting to 0 when the metric
 * isn't accessible (test contexts, prom-client not loadable, etc.).
 */
async function readMetricValue(deps, name, labelMatch) {
  try {
    const cm = deps.clusterMetrics || require('../../observability/cluster-metrics');
    if (!cm || !cm.register) return 0;
    const json = await cm.register.getMetricsAsJSON();
    const m = json.find((x) => x.name === name);
    if (!m || !Array.isArray(m.values)) return 0;
    if (!labelMatch) {
      // Sum across all label series (matches prom-client's "current value"
      // semantics for an unlabeled gauge with no labels parameter).
      let total = 0;
      for (const v of m.values) total += Number(v.value) || 0;
      return total;
    }
    const hit = m.values.find((v) => {
      for (const [k, want] of Object.entries(labelMatch)) {
        if (v.labels[k] !== want) return false;
      }
      return true;
    });
    return hit ? Number(hit.value) || 0 : 0;
  } catch (_) {
    return 0;
  }
}

const handler = (deps) => async (req, res) => {
  corsHeaders(res);
  try {
    let members = readKernelMembers(deps.kernel);
    let source = 'kernel';
    if (!members) {
      members = await readRedisMembers(deps.redisMesh);
      source = members ? 'redis' : 'none';
    }
    if (!members) members = [];

    const [
      ownedLocally,
      orphanedTotal,
      duplicateClaimTotal,
      lockHeldLocally,
    ] = await Promise.all([
      readMetricValue(deps, 'dcore_router_owned_locally'),
      readMetricValue(deps, 'dcore_router_orphaned_total'),
      readMetricValue(deps, 'dcore_router_duplicate_claim_total'),
      readMetricValue(deps, 'dcore_lock_held_locally'),
    ]);

    res.setHeader('Cache-Control', 'no-cache');
    res.json({
      members,
      ownedLocally,
      orphanedTotal,
      duplicateClaimTotal,
      lockHeldLocally,
      source,
      ts: new Date().toISOString(),
    });
  } catch (err) {
    log.error({ err: err.message }, 'cluster/snapshot failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = handler;
module.exports.handler = handler;
module.exports.STATUS_NUM_TO_STR = STATUS_NUM_TO_STR;
