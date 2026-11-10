const http = require('http');
const log = require('../log').child({ subsystem: 'signaling-proxy' });
const interPodHop = require('../cluster/interPodHop');
const { forwardedRequestHeaders } = require('../utils/constants');

/**
 * Relay a signaling request to the channel's owner pod. The hop is marked
 * `X-Sfu-Proxied: 1` and signed (src/cluster/interPodHop.js) so the owner
 * serves it instead of routing it again; without LVS_PICKOFF_SECRET the
 * marker goes unsigned and the owner treats the request as a fresh one.
 *
 * @param {object} o
 * @param {string} [o.senderNodeId]  this pod's node id (default NODE_ID)
 */
async function proxySignalingRequest(req, res, { coordination, targetNodeId, path, senderNodeId = process.env.NODE_ID || '' }) {
  try {
    if (!coordination || !coordination.isConnected()) {
      log.warn({ targetNodeId, path }, 'proxy: coordination unavailable');
      res.status(503).type('text/plain').send('cluster coordination unavailable');
      return;
    }

    const node = await coordination.getMember(targetNodeId);
    if (!node) {
      log.warn({ targetNodeId, path }, 'proxy: target node unknown');
      res.status(502).type('text/plain').send(`owner node ${targetNodeId} not reachable`);
      return;
    }

    // Settles when the upstream response ends or the hop fails; a synchronous
    // throw inside (e.g. from http.request) rejects into the catch below.
    await new Promise((resolve) => {
      const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';

      const headers = {
        ...forwardedRequestHeaders(req),
        ...interPodHop.signHeaders({ method: req.method, path: path + qs, proxied: true, senderNodeId }),
      };

      log.info({ targetNodeId, host: node.host, port: node.port, path: path + qs }, 'proxying signaling request');

      const upstream = http.request(
        {
          host: node.host,
          port: node.port,
          path: path + qs,
          method: req.method,
          headers,
          timeout: 10000,
        },
        (up) => {
          res.status(up.statusCode || 502);
          for (const [k, v] of Object.entries(up.headers)) {
            if (k === 'connection' || k === 'transfer-encoding') continue;
            res.setHeader(k, v);
          }
          up.pipe(res);
          up.on('end', resolve);
        }
      );

      upstream.on('timeout', () => {
        upstream.destroy();
        if (!res.headersSent) res.status(504).type('text/plain').send('upstream timeout');
        resolve();
      });
      upstream.on('error', (e) => {
        log.error({ err: e.message, targetNodeId, path }, 'proxy upstream error');
        if (!res.headersSent) res.status(502).type('text/plain').send(e.message);
        resolve();
      });

      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        let payload = null;
        if (typeof req.body === 'string') payload = req.body;
        else if (Buffer.isBuffer(req.body)) payload = req.body;
        else if (req.body && Object.keys(req.body).length > 0) payload = JSON.stringify(req.body);
        if (payload) upstream.write(payload);
      }
      upstream.end();
    });
  } catch (err) {
    log.error({ err: err.message, targetNodeId, path }, 'proxy error');
    if (!res.headersSent) res.status(500).type('text/plain').send(err.message);
  }
}

module.exports = { proxySignalingRequest };
