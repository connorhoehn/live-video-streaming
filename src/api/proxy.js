// GET /api/proxy/:nodeId/*  — forwards a GET to the named SFU pod via Redis-known
// host:port. Lets the dashboard probe peer SFUs without needing browser routes
// to k8s pod IPs.
const http = require('http');

module.exports = ({ redisMesh }) => async (req, res) => {
  try {
    if (!redisMesh || !redisMesh.connected) {
      return res.status(503).json({ error: 'redis unavailable' });
    }
    const { nodeId } = req.params;
    const subPath = req.params[0] || '';
    const nodes = await redisMesh.getActiveNodes();
    const node = nodes.find(n => n.id === nodeId);
    if (!node) return res.status(404).json({ error: `unknown node ${nodeId}` });

    const upstream = http.request({
      host: node.host, port: node.port, path: '/' + subPath, method: 'GET',
      timeout: 3000
    }, (up) => {
      res.status(up.statusCode || 502);
      const ct = up.headers['content-type'];
      if (ct) res.setHeader('Content-Type', ct);
      up.pipe(res);
    });
    upstream.on('timeout', () => { upstream.destroy(); res.status(504).json({ error: 'upstream timeout' }); });
    upstream.on('error', (e) => { res.status(502).json({ error: e.message }); });
    upstream.end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
