const http = require('http');
const log = require('../../log').child({ subsystem: 'debug-aggregate' });

module.exports = (deps) => async (req, res) => {
  try {
    const nodeId = deps.nodeId || process.env.NODE_ID || 'unknown';
    const nodes = [];

    // Gather all known nodes
    const seen = new Set();
    if (deps.clusterAdapter) {
      for (const n of deps.clusterAdapter.getAliveNodes()) {
        const id = n.id || n.nodeId;
        if (id && !seen.has(id)) { seen.add(id); nodes.push({ id, host: n.host || n.address, port: n.port || 3001 }); }
      }
    }
    if (deps.coordination && deps.coordination.isConnected()) {
      try {
        const members = await deps.coordination.getMembers();
        for (const m of members) {
          const id = m.id || m.nodeId;
          if (id && !seen.has(id)) { seen.add(id); nodes.push({ id, host: m.host, port: m.port || 3001 }); }
        }
      } catch (_) {}
    }
    if (deps.redisMesh && deps.redisMesh.connected) {
      try {
        const members = await deps.redisMesh.getActiveNodes();
        for (const m of members) {
          const id = m.id || m.nodeId;
          if (id && !seen.has(id)) { seen.add(id); nodes.push({ id, host: m.host, port: m.port || 3001 }); }
        }
      } catch (_) {}
    }
    if (!seen.has(nodeId)) {
      nodes.push({ id: nodeId, host: process.env.POD_IP || '127.0.0.1', port: parseInt(process.env.PORT) || 3001 });
    }

    // Fetch /api/debug/state from each node
    const results = await Promise.allSettled(
      nodes.map((node) => {
        if (node.id === nodeId) {
          // Local: call the handler directly via internal fetch
          return fetch(`http://127.0.0.1:${parseInt(process.env.PORT) || 3001}/api/debug/state`)
            .then(r => r.json())
            .then(data => ({ nodeId: node.id, self: true, ...data }));
        }
        return fetchRemoteState(node);
      })
    );

    const aggregate = results.map((r, i) => {
      if (r.status === 'fulfilled') return { nodeId: nodes[i].id, self: nodes[i].id === nodeId, ...r.value };
      return { nodeId: nodes[i].id, self: nodes[i].id === nodeId, error: r.reason?.message || 'unreachable' };
    });

    res.json({ ts: Date.now(), nodes: aggregate });
  } catch (err) {
    log.error({ err: err.message }, 'aggregate state failed');
    res.status(500).json({ error: err.message });
  }
};

function fetchRemoteState(node) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: node.host, port: node.port, path: '/api/debug/state', method: 'GET', timeout: 3000, headers: { 'X-Sfu-Proxied': '1' } },
      (resp) => {
        let data = '';
        resp.on('data', (chunk) => { data += chunk; });
        resp.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch { reject(new Error('invalid JSON from ' + node.id)); }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', (e) => reject(e));
    req.end();
  });
}
