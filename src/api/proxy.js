// GET /api/proxy/:nodeId/*  — forwards a GET to the named SFU pod via cluster-known
// host:port. Lets the dashboard probe peer SFUs without needing browser routes
// to k8s pod IPs. Goes through the coordination façade so the membership
// backend can be swapped (see src/cluster/coordination.js).
const http = require('http');

module.exports = ({ coordination }) => async (req, res) => {
  try {
    if (!coordination || !coordination.isConnected()) {
      return res.status(503).json({ error: 'cluster coordination unavailable' });
    }
    const { nodeId } = req.params;
    const subPath = req.params[0] || '';
    const node = await coordination.getMember(nodeId);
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
