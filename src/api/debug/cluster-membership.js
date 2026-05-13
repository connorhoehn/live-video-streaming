// Debug endpoint: full distributed-core membership snapshot for this pod.
//
// Surfaces what ClusterManager.getMembership() actually sees — including
// statuses, lastSeen, gossip-stamped addresses, and computed fresh-vs-stale
// flags — so an operator can watch membership flap in real time without
// having to attach a node inspector.
//
// Why: validate-dcore-gossip.sh asserts "every pod sees every peer", but
// when that fails we want to know specifically:
//   - Is the peer absent entirely from membership, or present-but-DEAD?
//   - When was it last seen? Is the failure detector ticking?
//   - Does its metadata.address match the actual current pod IP, or is it
//     stale from a prior incarnation?
// Surfacing all of this at /api/debug/cluster-membership lets us reproduce
// + diagnose live without an SSH-to-the-pod loop. Added 2026-05-13 while
// chasing the gossip-instability symptom that surfaced after K1/K2.

'use strict';

module.exports = (deps) => (req, res) => {
  try {
    const ca = deps._clusterAdapter;
    if (!ca || !ca._cluster) {
      return res.status(503).json({ error: 'clusterAdapter not initialized (legacy mode?)' });
    }
    const cluster = ca._cluster;
    const cm = cluster.clusterManager;
    const now = Date.now();

    const entries = [];
    for (const [id, info] of cm.getMembership()) {
      const lastSeenMs = typeof info.lastSeen === 'number' ? info.lastSeen : null;
      const ageMs = lastSeenMs != null ? (now - lastSeenMs) : null;
      entries.push({
        id,
        status: info.status || null,
        version: info.version || null,
        lastSeen: lastSeenMs,
        ageMs,
        metadata: info.metadata || null,
        suspectTimeout: info.suspectTimeout || null,
      });
    }

    // Compose the response — include local config snapshot for context.
    const failureDetector = cm.failureDetector;
    res.json({
      localNodeId: ca.nodeId,
      localPodIp: process.env.POD_IP || null,
      now,
      memberCount: entries.length,
      members: entries.sort((a, b) => a.id.localeCompare(b.id)),
      failureDetector: failureDetector ? {
        heartbeatMs: failureDetector.config?.heartbeatMs ?? null,
        deadTimeoutMs: failureDetector.config?.deadTimeoutMs ?? null,
      } : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
};
