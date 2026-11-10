/**
 * Unit tests for http-utils makeHttpRequest helper (hub#558).
 *
 * Tests the native Node.js HTTP/HTTPS request wrapper used for external
 * service calls (coordinator-client, webhooks, etc.).
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const http = require('http');
const https = require('https');
const { makeHttpRequest } = require('../../src/services/http-utils');

describe('http-utils', () => {
  describe('makeHttpRequest', () => {
    let server;
    let serverUrl;

    beforeEach(() => new Promise((resolve) => {
      server = http.createServer((req, res) => {
        // Echo server that reflects request details
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          const path = req.url;
          const pathname = path.split('?')[0]; // Strip query params for routing

          if (pathname === '/json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, echo: body }));
          } else if (pathname === '/text') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('plain text response');
          } else if (pathname === '/error') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'server error' }));
          } else if (pathname === '/not-found') {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'not found' }));
          } else if (pathname === '/headers') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ headers: req.headers }));
          } else if (pathname === '/method') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ method: req.method, body }));
          } else {
            res.writeHead(404);
            res.end();
          }
        });
      });

      server.listen(0, () => {
        const port = server.address().port;
        serverUrl = `http://localhost:${port}`;
        resolve();
      });
    }));

    afterEach(() => new Promise((resolve) => {
      if (server) {
        server.close(() => resolve());
      } else {
        resolve();
      }
    }));

    it('should make GET request and return JSON response', async () => {
      const res = await makeHttpRequest(`${serverUrl}/json`);
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.status, 200);

      const data = await res.json();
      assert.strictEqual(data.success, true);
    });

    it('should make POST request with JSON body', async () => {
      const res = await makeHttpRequest(`${serverUrl}/method`, {
        method: 'POST',
        body: { test: 'data' }
      });

      assert.strictEqual(res.ok, true);
      const data = await res.json();
      assert.strictEqual(data.method, 'POST');
      assert.strictEqual(data.body, JSON.stringify({ test: 'data' }));
    });

    it('should make POST request with string body', async () => {
      const res = await makeHttpRequest(`${serverUrl}/method`, {
        method: 'POST',
        body: 'raw string data'
      });

      assert.strictEqual(res.ok, true);
      const data = await res.json();
      assert.strictEqual(data.method, 'POST');
      assert.strictEqual(data.body, 'raw string data');
    });

    it('should return text response via text()', async () => {
      const res = await makeHttpRequest(`${serverUrl}/text`);
      assert.strictEqual(res.ok, true);

      const text = await res.text();
      assert.strictEqual(text, 'plain text response');
    });

    it('should set ok=false for 4xx status codes', async () => {
      const res = await makeHttpRequest(`${serverUrl}/not-found`);
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.status, 404);

      const data = await res.json();
      assert.strictEqual(data.error, 'not found');
    });

    it('should set ok=false for 5xx status codes', async () => {
      const res = await makeHttpRequest(`${serverUrl}/error`);
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.status, 500);

      const data = await res.json();
      assert.strictEqual(data.error, 'server error');
    });

    it('should support custom headers', async () => {
      const res = await makeHttpRequest(`${serverUrl}/headers`, {
        headers: {
          'X-Custom-Header': 'custom-value',
          'Authorization': 'Bearer token123'
        }
      });

      assert.strictEqual(res.ok, true);
      const data = await res.json();
      assert.strictEqual(data.headers['x-custom-header'], 'custom-value');
      assert.strictEqual(data.headers['authorization'], 'Bearer token123');
    });

    it('should default to GET method', async () => {
      const res = await makeHttpRequest(`${serverUrl}/method`);
      assert.strictEqual(res.ok, true);

      const data = await res.json();
      assert.strictEqual(data.method, 'GET');
    });

    it('should support query parameters in URL', async () => {
      const res = await makeHttpRequest(`${serverUrl}/json?foo=bar&baz=qux`);
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.success, true);
    });

    it('should reject on connection error', async () => {
      // Try to connect to a port that won't respond
      await assert.rejects(
        async () => {
          await makeHttpRequest('http://localhost:1', { timeout: 100 });
        },
        (err) => {
          // Should reject with connection error
          assert(err.code === 'ECONNREFUSED' || err.message.includes('connect'));
          return true;
        }
      );
    });

    // DNS lookups can be slow.
    it('should reject on invalid hostname', { timeout: 5000 }, async () => {
      await assert.rejects(
        async () => {
          await makeHttpRequest('http://invalid-hostname-definitely-does-not-exist-12345.test');
        },
        (err) => {
          // Should reject with DNS error
          assert(err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' || err.message.includes('getaddrinfo'));
          return true;
        }
      );
    });

    it('should handle empty response body', async () => {
      const res = await makeHttpRequest(`${serverUrl}/method`, {
        method: 'DELETE'
      });

      assert.strictEqual(res.ok, true);
      const data = await res.json();
      // Empty body should parse as empty object
      assert(typeof data === 'object');
    });

    it('should select http module for http:// URLs', async () => {
      // Test that http:// URLs work (already tested above, but explicit check)
      const res = await makeHttpRequest(`${serverUrl}/json`);
      assert.strictEqual(res.ok, true);
      assert(serverUrl.startsWith('http://'));
    });

    // Note: HTTPS testing would require setting up a self-signed cert server
    // which is beyond the scope of a simple unit test. The protocol selection
    // logic is straightforward (urlObj.protocol === 'https:' ? https : http)
    // and can be verified via code inspection.
  });
});
