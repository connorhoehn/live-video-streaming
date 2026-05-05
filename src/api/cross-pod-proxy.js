const http = require('http');

module.exports = (dependencies) => async (req, res) => {
  const targetNodeId = req.params.nodeId;
  const targetPath = '/' + (req.params[0] || '');
  const selfNodeId = dependencies.nodeId || process.env.NODE_ID || 'unknown';

  if (targetNodeId === selfNodeId) {
    return res.redirect(targetPath);
  }

  let host, port;
  if (dependencies.clusterAdapter) {
    const nodes = dependencies.clusterAdapter.getAliveNodes();
    const target = nodes.find(n => (n.id || n.nodeId) === targetNodeId);
    if (target) { host = target.host; port = target.port; }
  }
  if (!host) {
    host = `${targetNodeId}.sfu.live-streaming.svc.cluster.local`;
    port = 3001;
  }

  const url = `http://${host}:${port}${targetPath}`;
  const options = {
    method: req.method,
    timeout: 10000,
    headers: { ...req.headers, host: `${host}:${port}` }
  };
  delete options.headers['connection'];

  const proxyReq = http.request(url, options, (proxyRes) => {
    res.status(proxyRes.statusCode);
    Object.entries(proxyRes.headers).forEach(([k, v]) => {
      if (k !== 'transfer-encoding') res.setHeader(k, v);
    });
    proxyRes.pipe(res);
  });
  proxyReq.on('error', () => res.status(502).json({ error: 'unreachable' }));
  proxyReq.on('timeout', () => { proxyReq.destroy(); res.status(504).json({ error: 'timeout' }); });
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    req.pipe(proxyReq);
  } else {
    proxyReq.end();
  }
};
