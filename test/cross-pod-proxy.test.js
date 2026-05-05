/**
 * Unit tests for GET /api/proxy/:nodeId/* (cross-pod HTTP proxy).
 *
 * The cross-pod proxy forwards HTTP requests from the browser (which cannot
 * reach pod IPs directly) to other pods in the cluster. Used by the admin UI
 * to fetch per-node diagnostics, stats, and health checks.
 *
 * Validates:
 *   1. Self-redirect: requests to own nodeId redirect to local path
 *   2. Cluster-aware routing: uses clusterAdapter.getAliveNodes() when available
 *   3. K8s DNS fallback: constructs DNS name when node not in cluster registry
 *   4. Timeout handling: returns 504 after 10s timeout
 *   5. Proxy error handling: returns 502 on connection errors
 *   6. Header forwarding: strips connection header, preserves others
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('assert');
const http = require('http');
const proxyHandler = require('../src/api/cross-pod-proxy');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ method = 'GET', headers = {}, params = {}, body = null } = {}) {
  const req = {
    method,
    headers: { ...headers },
    params,
    pipe: body ? (dest) => dest.end(body) : null
  };
  return req;
}

function makeRes() {
  let statusCode = 200;
  const headers = {};
  let body = null;
  const res = {
    status: (code) => { statusCode = code; return res; },
    json: (data) => { body = data; return res; },
    setHeader: (k, v) => { headers[k] = v; },
    redirect: (path) => { body = { redirect: path }; return res; },
    pipe: (source) => { /* mock pipe */ },
    _getStatus: () => statusCode,
    _getHeaders: () => headers,
    _getBody: () => body
  };
  return res;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('cross-pod proxy', () => {
  it('redirects to local path when nodeId === selfNodeId', async () => {
    const dependencies = { nodeId: 'node-1' };
    const handler = proxyHandler(dependencies);
    const req = makeReq({ params: { nodeId: 'node-1', 0: 'api/health' } });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getBody().redirect, '/api/health');
  });

  it('uses clusterAdapter.getAliveNodes() when available', async () => {
    const dependencies = {
      nodeId: 'node-1',
      clusterAdapter: {
        getAliveNodes: () => [
          { id: 'node-2', host: '10.0.2.4', port: 3001 },
          { id: 'node-3', host: '10.0.3.5', port: 3001 }
        ]
      }
    };
    const handler = proxyHandler(dependencies);
    const req = makeReq({ params: { nodeId: 'node-2', 0: 'api/stats' } });
    const res = makeRes();

    // Mock http.request to capture the URL
    let capturedUrl = null;
    const originalRequest = http.request;
    http.request = (url, options, callback) => {
      capturedUrl = url;
      const mockProxyRes = {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        pipe: () => {}
      };
      callback(mockProxyRes);
      return { on: () => {}, end: () => {} };
    };

    await handler(req, res);

    assert.strictEqual(capturedUrl, 'http://10.0.2.4:3001/api/stats');
    http.request = originalRequest;
  });

  it('falls back to k8s DNS when node not in cluster registry', async () => {
    const dependencies = {
      nodeId: 'node-1',
      clusterAdapter: {
        getAliveNodes: () => [] // target not in registry
      }
    };
    const handler = proxyHandler(dependencies);
    const req = makeReq({ params: { nodeId: 'node-99', 0: 'api/health' } });
    const res = makeRes();

    let capturedUrl = null;
    const originalRequest = http.request;
    http.request = (url, options, callback) => {
      capturedUrl = url;
      const mockProxyRes = {
        statusCode: 200,
        headers: {},
        pipe: () => {}
      };
      callback(mockProxyRes);
      return { on: () => {}, end: () => {} };
    };

    await handler(req, res);

    assert.strictEqual(capturedUrl, 'http://node-99.sfu.live-streaming.svc.cluster.local:3001/api/health');
    http.request = originalRequest;
  });

  it('returns 502 on proxy connection error', async () => {
    const dependencies = { nodeId: 'node-1' };
    const handler = proxyHandler(dependencies);
    const req = makeReq({ params: { nodeId: 'node-2', 0: 'api/health' } });
    const res = makeRes();

    const originalRequest = http.request;
    http.request = () => {
      const mockReq = {
        on: (event, callback) => {
          if (event === 'error') callback(new Error('ECONNREFUSED'));
        },
        end: () => {}
      };
      return mockReq;
    };

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 502);
    assert.deepStrictEqual(res._getBody(), { error: 'unreachable' });
    http.request = originalRequest;
  });

  it('returns 504 on proxy timeout', async () => {
    const dependencies = { nodeId: 'node-1' };
    const handler = proxyHandler(dependencies);
    const req = makeReq({ params: { nodeId: 'node-2', 0: 'api/slow' } });
    const res = makeRes();

    const originalRequest = http.request;
    http.request = () => {
      const mockReq = {
        on: (event, callback) => {
          if (event === 'timeout') callback();
        },
        destroy: () => {},
        end: () => {}
      };
      return mockReq;
    };

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 504);
    assert.deepStrictEqual(res._getBody(), { error: 'timeout' });
    http.request = originalRequest;
  });

  it('strips connection header and forwards others', async () => {
    const dependencies = { nodeId: 'node-1' };
    const handler = proxyHandler(dependencies);
    const req = makeReq({
      params: { nodeId: 'node-2', 0: 'api/info' },
      headers: {
        'connection': 'keep-alive',
        'authorization': 'Bearer token123',
        'x-custom-header': 'test'
      }
    });
    const res = makeRes();

    let capturedOptions = null;
    const originalRequest = http.request;
    http.request = (url, options, callback) => {
      capturedOptions = options;
      const mockProxyRes = {
        statusCode: 200,
        headers: {},
        pipe: () => {}
      };
      callback(mockProxyRes);
      return { on: () => {}, end: () => {} };
    };

    await handler(req, res);

    assert.strictEqual(capturedOptions.headers.connection, undefined);
    assert.strictEqual(capturedOptions.headers.authorization, 'Bearer token123');
    assert.strictEqual(capturedOptions.headers['x-custom-header'], 'test');
    http.request = originalRequest;
  });
});
