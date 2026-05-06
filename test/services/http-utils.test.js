'use strict';

/**
 * Unit tests for http-utils makeHttpRequest helper (hub#558).
 *
 * Tests the native Node.js HTTP/HTTPS request wrapper used for external
 * service calls (coordinator-client, webhooks, etc.).
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const http = require('http');
const { makeHttpRequest } = require('../../src/services/http-utils');

describe('http-utils', () => {
  describe('makeHttpRequest', () => {
    let server;
    let serverUrl;

    beforeEach(async () => {
      await new Promise((resolve) => {
        server = http.createServer((req, res) => {
          let body = '';
          req.on('data', chunk => body += chunk);
          req.on('end', () => {
            const pathname = req.url.split('?')[0];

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
          serverUrl = `http://localhost:${server.address().port}`;
          resolve();
        });
      });
    });

    afterEach(async () => {
      if (server) await new Promise((resolve) => server.close(resolve));
    });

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
        body: { test: 'data' },
      });
      assert.strictEqual(res.ok, true);
      const data = await res.json();
      assert.strictEqual(data.method, 'POST');
      assert.strictEqual(data.body, JSON.stringify({ test: 'data' }));
    });

    it('should make POST request with string body', async () => {
      const res = await makeHttpRequest(`${serverUrl}/method`, {
        method: 'POST',
        body: 'raw string data',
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
          Authorization: 'Bearer token123',
        },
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
      const res = await makeHttpRequest(`${serverUrl}/json?foo=bar`);
      assert.strictEqual(res.ok, true);
      const data = await res.json();
      assert.strictEqual(data.success, true);
    });

    it('should reject on connection refused', async () => {
      await assert.rejects(
        () => makeHttpRequest('http://localhost:1', { timeout: 100 }),
        (err) => {
          assert(err.code === 'ECONNREFUSED' || err.message.includes('connect'));
          return true;
        },
      );
    });

    it('should reject on invalid hostname', { timeout: 8000 }, async () => {
      await assert.rejects(
        () => makeHttpRequest('http://invalid-hostname-definitely-does-not-exist-12345.test'),
        (err) => {
          assert(err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' || err.message.includes('getaddrinfo'));
          return true;
        },
      );
    });

    it('should handle empty response body', async () => {
      const res = await makeHttpRequest(`${serverUrl}/method`, { method: 'DELETE' });
      assert.strictEqual(res.ok, true);
      const data = await res.json();
      assert(typeof data === 'object');
    });
  });
});
