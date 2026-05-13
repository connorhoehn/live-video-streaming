/**
 * kind-proxy-server.js — lightweight HTTP server for kind-based Playwright tests.
 *
 * Serves the vite-built dashboard static files and proxies K8s API calls
 * (paths starting with /api, /apis, /openapi, /version) to the kubectl proxy
 * that is assumed to be running on K8S_PROXY_PORT (default: 8001).
 *
 * Usage:
 *   K8S_PROXY_PORT=8001 node test/ui/kind-proxy-server.js
 *
 * The server listens on PORT (default: 9100) — the same port expected by
 * playwright.config.ts when K8S_TEST=1.
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT ?? '9100', 10);
const K8S_PROXY_PORT = parseInt(process.env.K8S_PROXY_PORT ?? '8001', 10);
const STATIC_DIR = path.resolve(__dirname, '../../src/controlplane/ui/static');

const MIME = {
  '.html': 'text/html',
  '.js':   'application/javascript',
  '.mjs':  'application/javascript',
  '.css':  'text/css',
  '.svg':  'image/svg+xml',
  '.json': 'application/json',
  '.ico':  'image/x-icon',
};

// K8s API path prefixes to proxy through to kubectl proxy
const K8S_PREFIXES = ['/api/', '/api', '/apis/', '/apis', '/openapi', '/version'];

function isK8sPath(url) {
  return K8S_PREFIXES.some((p) => url === p || url.startsWith(p + '/') || url.startsWith(p + '?'));
}

function proxyToK8s(req, res) {
  const options = {
    hostname: '127.0.0.1',
    port: K8S_PROXY_PORT,
    path: req.url,
    method: req.method,
    headers: { ...req.headers, host: `127.0.0.1:${K8S_PROXY_PORT}` },
  };

  const proxyReq = http.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res, { end: true });
  });

  proxyReq.on('error', (err) => {
    console.error('[proxy error]', err.message);
    res.writeHead(502);
    res.end(JSON.stringify({ message: `kubectl proxy not reachable on port ${K8S_PROXY_PORT}: ${err.message}` }));
  });

  req.pipe(proxyReq, { end: true });
}

function serveStatic(req, res) {
  const urlPath = req.url.split('?')[0];
  const filePath = path.join(STATIC_DIR, urlPath === '/' ? 'index.html' : urlPath);

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA fallback: serve index.html for unknown routes
      const indexPath = path.join(STATIC_DIR, 'index.html');
      fs.readFile(indexPath, (e2, data) => {
        if (e2) { res.writeHead(404); res.end('Not found'); return; }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(data);
      });
      return;
    }

    const ext = path.extname(filePath);
    const ct = MIME[ext] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': ct });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const { url, method } = req;

  // Health endpoint for playwright webServer readiness check
  if (url === '/api/health' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (isK8sPath(url)) {
    proxyToK8s(req, res);
  } else {
    serveStatic(req, res);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[kind-proxy-server] listening on http://127.0.0.1:${PORT}`);
  console.log(`[kind-proxy-server] K8s API proxied to http://127.0.0.1:${K8S_PROXY_PORT}`);
  console.log(`[kind-proxy-server] static files from ${STATIC_DIR}`);
});
