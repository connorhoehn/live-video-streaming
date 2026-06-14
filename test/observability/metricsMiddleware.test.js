'use strict';

/**
 * Unit tests for src/observability/metricsMiddleware.js
 *
 * Validates:
 *   1. Basic: GET /metrics returns text/plain with `# HELP` lines
 *   2. requireAuth + authChecker false → 401
 *   3. requireAuth + authChecker true → 200 + body
 *   4. cacheSeconds: serves cached body on second request within window
 *   5. Error path: registry.metrics() throws → 500
 *   6. node_id default label: registry.setDefaultLabels() called with node_id
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const metricsMiddleware = require('../../src/observability/metricsMiddleware');

// ── Test helpers ──────────────────────────────────────────────────────────────

function makeMockRegistry(opts = {}) {
  const {
    metricsBody = '# HELP test_metric A test metric\ntest_metric 1\n',
    contentType = 'text/plain; version=0.0.4; charset=utf-8',
    shouldThrow = false,
    throwMessage = 'registry error',
  } = opts;

  const setDefaultLabelsCalls = [];

  return {
    contentType,
    setDefaultLabels(labels) {
      setDefaultLabelsCalls.push(labels);
    },
    async metrics() {
      if (shouldThrow) throw new Error(throwMessage);
      return metricsBody;
    },
    _setDefaultLabelsCalls: setDefaultLabelsCalls,
  };
}

function makeMockRes() {
  let statusCode = 200;
  const headers = {};
  let body = null;
  let typeVal = null;

  return {
    status(code) { statusCode = code; return this; },
    set(key, value) { headers[key] = value; return this; },
    type(ct) { typeVal = ct; return this; },
    send(data) { body = data; return this; },
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBody: () => body,
    getType: () => typeVal,
  };
}

const makeReq = () => ({});

// ── Tests ─────────────────────────────────────────────────────────────────────

test('basic: returns 200 with # HELP lines and correct Content-Type', async () => {
  const registry = makeMockRegistry({
    metricsBody: '# HELP sfu_test A test metric\nsfu_test 42\n',
    contentType: 'text/plain; version=0.0.4; charset=utf-8',
  });
  const handler = metricsMiddleware({ registry });
  const res = makeMockRes();

  await handler(makeReq(), res);

  assert.equal(res.getStatus(), 200);
  assert.match(res.getBody(), /# HELP sfu_test/);
  assert.equal(res.getHeaders()['Content-Type'], 'text/plain; version=0.0.4; charset=utf-8');
  assert.equal(res.getHeaders()['Cache-Control'], 'no-cache');
});

test('requireAuth with authChecker returning false → 401 unauthorized', async () => {
  const registry = makeMockRegistry();
  const handler = metricsMiddleware({
    registry,
    requireAuth: true,
    authChecker: () => false,
  });
  const res = makeMockRes();

  await handler(makeReq(), res);

  assert.equal(res.getStatus(), 401);
  assert.equal(res.getBody(), 'unauthorized');
  assert.equal(res.getType(), 'text/plain');
});

test('requireAuth with authChecker returning true → 200 + body', async () => {
  const registry = makeMockRegistry({ metricsBody: '# HELP ok ok\nok 1\n' });
  const handler = metricsMiddleware({
    registry,
    requireAuth: true,
    authChecker: () => true,
  });
  const res = makeMockRes();

  await handler(makeReq(), res);

  assert.equal(res.getStatus(), 200);
  assert.match(res.getBody(), /# HELP ok/);
});

test('requireAuth: no authChecker supplied → request passes through (no 401)', async () => {
  // authChecker is undefined — the guard condition is requireAuth && authChecker && ...
  // so it short-circuits and the request is allowed through.
  const registry = makeMockRegistry();
  const handler = metricsMiddleware({
    registry,
    requireAuth: true,
    // authChecker intentionally omitted
  });
  const res = makeMockRes();

  await handler(makeReq(), res);

  assert.equal(res.getStatus(), 200);
});

test('cacheSeconds: second request within window receives cached body', async () => {
  let callCount = 0;
  const registry = {
    contentType: 'text/plain',
    setDefaultLabels() {},
    async metrics() {
      callCount += 1;
      return `# HELP call_count calls\ncall_count ${callCount}\n`;
    },
  };

  const handler = metricsMiddleware({ registry, cacheSeconds: 60 });
  const res1 = makeMockRes();
  const res2 = makeMockRes();

  await handler(makeReq(), res1);
  await handler(makeReq(), res2);

  // registry.metrics() should have been called only once
  assert.equal(callCount, 1, 'registry.metrics() called only once — cache served second request');
  // Both responses get the same body
  assert.equal(res1.getBody(), res2.getBody());
  // Cache-Control header reflects the configured window
  assert.equal(res1.getHeaders()['Cache-Control'], 'public, max-age=60');
  assert.equal(res2.getHeaders()['Cache-Control'], 'public, max-age=60');
});

test('cacheSeconds=0: every request hits registry.metrics() (no cache)', async () => {
  let callCount = 0;
  const registry = {
    contentType: 'text/plain',
    setDefaultLabels() {},
    async metrics() { callCount += 1; return `count ${callCount}\n`; },
  };

  const handler = metricsMiddleware({ registry, cacheSeconds: 0 });
  const res1 = makeMockRes();
  const res2 = makeMockRes();

  await handler(makeReq(), res1);
  await handler(makeReq(), res2);

  assert.equal(callCount, 2, 'registry.metrics() called on each request when cacheSeconds=0');
});

test('error path: registry.metrics() throws → 500 with message', async () => {
  const registry = makeMockRegistry({ shouldThrow: true, throwMessage: 'prom serialize failed' });
  const handler = metricsMiddleware({ registry });
  const res = makeMockRes();

  await handler(makeReq(), res);

  assert.equal(res.getStatus(), 500);
  assert.equal(res.getType(), 'text/plain');
  assert.match(res.getBody(), /metrics serialize error: prom serialize failed/);
});

test('node_id default label: setDefaultLabels called with node_id at creation', () => {
  const registry = makeMockRegistry();

  // Pass an explicit nodeIdLabel
  metricsMiddleware({ registry, nodeIdLabel: 'test-node-42' });

  assert.ok(
    registry._setDefaultLabelsCalls.some(c => c.node_id === 'test-node-42'),
    'setDefaultLabels called with node_id=test-node-42'
  );
});

test('node_id default label: falls back to HOSTNAME env or "unknown"', () => {
  const registry = makeMockRegistry();

  // No explicit nodeIdLabel — factory reads process.env.HOSTNAME
  const savedHostname = process.env.HOSTNAME;
  process.env.HOSTNAME = 'sfu-pod-7';
  metricsMiddleware({ registry });
  process.env.HOSTNAME = savedHostname !== undefined ? savedHostname : '';

  assert.ok(
    registry._setDefaultLabelsCalls.some(c => c.node_id === 'sfu-pod-7'),
    'setDefaultLabels called with node_id from HOSTNAME env'
  );
});

test('default registry falls back to metrics.js register when none supplied', async () => {
  // Omitting registry option — the factory should require('./metrics').register.
  // We just confirm it does not throw and returns a handler.
  const handler = metricsMiddleware({});
  assert.equal(typeof handler, 'function', 'returns a function even with default registry');

  const res = makeMockRes();
  // The real prom-client registry should produce some prometheus text.
  await handler(makeReq(), res);
  // Body should be a string (either real prom text or empty from stub).
  assert.equal(typeof res.getBody(), 'string');
});
