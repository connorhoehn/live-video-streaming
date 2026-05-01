// GET /api/endpoints — returns list of healthy SFU nodes with URLs so browser
// clients can pick the least-loaded one for WHIP/WHEP. Source:
//   1. redisMesh.getActiveNodes()    — authoritative list (+ rooms/participants)
//   2. self-info from dependencies   — for the responding pod
//
// Response shape:
//   [ { nodeId, url, connections, cpu, healthy, self }, ... ]
//
// Fails soft: if Redis is empty/unavailable, returns a single-entry list
// describing the responding pod so single-pod dev keeps working.

const log = require('../log').child({ subsystem: 'api-endpoints' });

module.exports = (dependencies) => async (req, res) => {
  try {
    const { redisMesh, nodeId, metricsManager, peerManager } = dependencies;

    // Build "self" entry from live in-process state.
    const selfUrl = buildSelfUrl(req);
    const selfConnections = peerManager ? peerManager.getActivePeerCount() : 0;
    let selfCpu = 0;
    try {
      if (metricsManager && typeof metricsManager.getMetrics === 'function') {
        const m = metricsManager.getMetrics();
        selfCpu = (m.nodeStats && typeof m.nodeStats.load === 'number') ? m.nodeStats.load : 0;
      }
    } catch (_) {}

    const selfEntry = {
      nodeId,
      url: selfUrl,
      connections: selfConnections,
      cpu: selfCpu,
      healthy: true,
      self: true,
    };

    if (!redisMesh || !redisMesh.connected) {
      return res.json([selfEntry]);
    }

    const nodes = await redisMesh.getActiveNodes();
    if (!nodes || nodes.length === 0) {
      return res.json([selfEntry]);
    }

    // Prefer the browser-reachable URL when it matches this pod; otherwise
    // the direct host:port the node registered in Redis. Browsers in k8s dev
    // typically can't reach pod IPs — so callers should combine this list
    // with the /api/proxy/:nodeId/* pattern when direct URLs aren't reachable.
    const out = nodes.map((n) => {
      const isSelf = n.id === nodeId;
      const url = isSelf ? selfUrl : `http://${n.host}:${n.port}`;
      return {
        nodeId: n.id,
        url,
        connections: (n.participants || 0) + (n.rooms || 0),
        cpu: 0,
        healthy: true,
        self: isSelf,
      };
    });

    // If self wasn't in Redis yet, include it so first boot still works.
    if (!out.some((e) => e.self)) out.unshift(selfEntry);

    res.json(out);
  } catch (err) {
    log.error({ err: err.message }, 'list failed');
    res.status(500).json({ error: err.message });
  }
};

function buildSelfUrl(req) {
  // Trust the Host header the browser used so it's reachable from the same
  // origin (localhost:3001, a port-forward, an ingress, etc.).
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = req.headers['host'] || 'localhost';
  return `${proto}://${host}`;
}
