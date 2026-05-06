const express = require('express');
const http = require('http');

module.exports = (dependencies) => {
  const router = express.Router();
  // GET /nodes — cluster node discovery
  router.get('/', (req, res) => {
    if (dependencies.clusterAdapter) {
      return res.json(dependencies.clusterAdapter.getAliveNodes());
    }
    const nodes = dependencies.clusterCoordinator ?
      dependencies.clusterCoordinator.getNodes() :
      dependencies.metricsManager.getAllSfuNodes();
    const nodeId = dependencies.nodeId || process.env.NODE_ID || 'unknown';
    const self = { id: nodeId, nodeId, host: process.env.POD_IP || '127.0.0.1', port: parseInt(process.env.PORT) || 3001, self: true };
    const hasMe = nodes.some(n => (n.id || n.nodeId) === nodeId);
    res.json(hasMe ? nodes : [self, ...nodes]);
  });

  // GET /nodes/probe — auto-detect port of an external SFU node
  router.get('/probe', async (req, res) => {
    const { nodeId } = req.query;
    if (!nodeId) return res.status(400).json({ error: 'nodeId query param required' });
    const host = `${nodeId}.sfu.live-streaming.svc.cluster.local`;
    const port = 3001;
    try {
      await new Promise((resolve, reject) => {
        const r = http.get(`http://${host}:${port}/api/health`, { timeout: 2000 }, (resp) => {
          resp.resume();
          resolve();
        });
        r.on('error', reject);
        r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); });
      });
      res.json({ nodeId, host, port, source: 'dns-probe' });
    } catch {
      return res.status(404).json({ error: `node ${nodeId} not reachable at ${host}:${port}` });
    }
  });

  // POST /nodes/register-sfu — SFU node registration (from signaling server)
  router.post('/register-sfu', (req, res) => {
    const { nodeId, port, capabilities } = req.body;
    dependencies.metricsManager.addSfuNode(nodeId, {
      port,
      capabilities,
      connections: 0,
      status: 'active'
    });
    if (dependencies.webSocketHandler) {
      dependencies.webSocketHandler.broadcastToAll('sfu-registered', { nodeId, port, capabilities });
    }
    res.json({ success: true, nodeId });
  });

  // POST /nodes/select — smart SFU node selection for multi-node streaming
  router.post('/select', (req, res) => {
    try {
      const { streamId, operation, excludeNodes = [] } = req.body;
      if (dependencies.clusterAdapter) {
        const aliveNodes = dependencies.clusterAdapter.getAliveNodes();
        const candidates = aliveNodes
          .filter(n => !excludeNodes.includes(n.nodeId))
          .sort((a, b) => a.load - b.load);
        if (candidates.length === 0) {
          return res.status(503).json({ error: 'No SFU nodes available' });
        }
        return res.json({
          nodeId: candidates[0].nodeId,
          host: candidates[0].host,
          port: candidates[0].port,
        });
      }
      const selectedNode = dependencies.metricsManager.selectBestSfuNode(excludeNodes);
      if (!selectedNode) {
        return res.status(503).json({ error: 'No SFU nodes available' });
      }
      res.json({
        nodeId: selectedNode.nodeId,
        host: 'localhost',
        port: selectedNode.port,
        capabilities: selectedNode.capabilities
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  return router;
};
