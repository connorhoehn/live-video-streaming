/**
 * Unit tests for src/api/metrics.js — Prometheus /metrics endpoint.
 *
 * Validates:
 *   1. Happy path: collector initialized → 200 + prometheus format
 *   2. Missing collector → 503 + error message
 *   3. formatPrometheus() throws → 500 + error message
 *   4. Correct content-type header (QoeCollector.PROM_CONTENT_TYPE)
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const makeMetricsHandler = require('../src/api/metrics');
const QoeCollector = require('../src/services/qoeCollector');

// ── Test helpers ─────────────────────────────────────────────────────────────

function makeMockResponse() {
  let statusCode = 200;
  let headers = {};
  let body = null;
  let contentType = null;

  return {
    status(code) {
      statusCode = code;
      return this;
    },
    set(key, value) {
      headers[key] = value;
      return this;
    },
    type(ct) {
      contentType = ct;
      return this;
    },
    send(data) {
      body = data;
      return this;
    },
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBody: () => body,
    getContentType: () => contentType
  };
}

function makeMockRequest() {
  return {};
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('src/api/metrics.js', () => {
  it('returns 200 + prometheus text when collector initialized', async () => {
    const mockCollector = {
      formatPrometheus: () => '# HELP test_metric\ntest_metric 42\n'
    };
    const handler = makeMetricsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    await handler(req, res);

    assert.strictEqual(res.getStatus(), 200);
    assert.strictEqual(res.getHeaders()['Content-Type'], QoeCollector.PROM_CONTENT_TYPE);
    assert.strictEqual(res.getBody(), '# HELP test_metric\ntest_metric 42\n');
  });

  it('returns 503 when qoeCollector not initialized', async () => {
    const handler = makeMetricsHandler({});
    const req = makeMockRequest();
    const res = makeMockResponse();

    await handler(req, res);

    assert.strictEqual(res.getStatus(), 503);
    assert.strictEqual(res.getContentType(), 'text/plain');
    assert.strictEqual(res.getBody(), '# qoeCollector not initialized\n');
  });

  it('returns 503 when qoeCollector is null', async () => {
    const handler = makeMetricsHandler({ qoeCollector: null });
    const req = makeMockRequest();
    const res = makeMockResponse();

    await handler(req, res);

    assert.strictEqual(res.getStatus(), 503);
    assert.strictEqual(res.getContentType(), 'text/plain');
    assert.strictEqual(res.getBody(), '# qoeCollector not initialized\n');
  });

  it('returns 500 when formatPrometheus() throws', async () => {
    const mockCollector = {
      formatPrometheus: () => {
        throw new Error('mock registry error');
      }
    };
    const handler = makeMetricsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    await handler(req, res);

    assert.strictEqual(res.getStatus(), 500);
    assert.strictEqual(res.getContentType(), 'text/plain');
    assert.strictEqual(res.getBody(), '# error: mock registry error\n');
  });

  it('sets correct Content-Type header from QoeCollector.PROM_CONTENT_TYPE', async () => {
    const mockCollector = {
      formatPrometheus: () => 'test_metric 1\n'
    };
    const handler = makeMetricsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    await handler(req, res);

    assert.strictEqual(res.getHeaders()['Content-Type'], QoeCollector.PROM_CONTENT_TYPE);
    // Verify it's the expected prometheus content type
    assert.match(QoeCollector.PROM_CONTENT_TYPE, /^text\/plain/);
  });

  it('handles empty metrics response', async () => {
    const mockCollector = {
      formatPrometheus: () => ''
    };
    const handler = makeMetricsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    await handler(req, res);

    assert.strictEqual(res.getStatus(), 200);
    assert.strictEqual(res.getBody(), '');
  });
});
