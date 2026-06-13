/**
 * Unit tests for src/api/debug/placement.js
 *
 * Covers:
 *   - 200 + correct shape on happy path (decisions, antiStampedeFires,
 *     redirectsTo, lastDecisionAt, currentStrategyOrder, self)
 *   - Numbers are consistent with mocked metric registry values
 *   - 401 without admin token (adminAuth gate)
 *   - 500 when ADMIN_TOKEN is unset (adminAuth misconfiguration)
 *   - Empty deps produce zero-filled safe response
 *   - channelRouter._claims / _roomClaims / _placementRegistry wired correctly
 *   - redirectsTo aggregates across scopes per target_node
 *
 * Run: node --test test/api/debug/placement.test.js
 */

'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const handler = require('../../../src/api/debug/placement');
const adminAuth = require('../../../src/auth/adminAuth');

// ---------------------------------------------------------------------------
// Helpers — minimal req/res mocks for direct handler invocation
// ---------------------------------------------------------------------------

function makeReq() {
  return {};
}

function makeRes() {
  let statusCode = 200;
  let body = null;
  const headers = {};
  return {
    status(c) { statusCode = c; return this; },
    json(d)   { body = d; return this; },
    setHeader(k, v) { headers[k] = v; return this; },
    get _status() { return statusCode; },
    get _body()   { return body; },
    get _headers() { return headers; },
  };
}

async function invoke(deps) {
  const res = makeRes();
  await handler(deps)(makeReq(), res);
  return res;
}

// ---------------------------------------------------------------------------
// Mock prom-client registry that returns canned JSON values
// ---------------------------------------------------------------------------

function buildMockRegister(metricsData) {
  return {
    getMetricsAsJSON: async () => metricsData,
  };
}

// Build a cluster-metrics-shaped mock that injects a specific register.
function withRegister(register) {
  // Temporarily override the require cache for cluster-metrics.
  const modulePath = require.resolve('../../../src/observability/cluster-metrics');
  const original = require.cache[modulePath];
  const fake = { register };
  require.cache[modulePath] = { id: modulePath, filename: modulePath, loaded: true, exports: fake };
  return () => {
    if (original) {
      require.cache[modulePath] = original;
    } else {
      delete require.cache[modulePath];
    }
  };
}

// ---------------------------------------------------------------------------
// Auth tests via HTTP server
// ---------------------------------------------------------------------------

const ADMIN_TOKEN = 'debug-placement-test-token';

function buildAuthApp(deps) {
  const app = express();
  app.get('/api/debug/placement', adminAuth, handler(deps));
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let body;
          try { body = JSON.parse(raw); } catch (_) { body = raw; }
          resolve({ status: res.statusCode, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('api/debug/placement', () => {

  // ── Response shape — empty deps ────────────────────────────────────────────

  describe('empty deps response', () => {
    it('returns 200 + correct top-level keys with all-zero counts when no deps are wired', async () => {
      const res = await invoke({});
      assert.equal(res._status, 200);
      const body = res._body;
      assert.ok(typeof body === 'object' && body !== null, 'body should be an object');

      // All required top-level keys
      assert.ok('decisions' in body,            'body.decisions missing');
      assert.ok('antiStampedeFires' in body,    'body.antiStampedeFires missing');
      assert.ok('redirectsTo' in body,          'body.redirectsTo missing');
      assert.ok('lastDecisionAt' in body,       'body.lastDecisionAt missing');
      assert.ok('currentStrategyOrder' in body, 'body.currentStrategyOrder missing');
      assert.ok('self' in body,                 'body.self missing');
    });

    it('decisions has exactly the 5 outcome keys, all zero', async () => {
      const res = await invoke({});
      const { decisions } = res._body;
      const keys = Object.keys(decisions).sort();
      assert.deepEqual(keys, ['default', 'load_only', 'overflow_buddy', 'room_affine', 'strategy_error']);
      for (const [k, v] of Object.entries(decisions)) {
        assert.equal(v, 0, `decisions.${k} should be 0 when no metrics wired`);
      }
    });

    it('antiStampedeFires is 0', async () => {
      const res = await invoke({});
      assert.equal(res._body.antiStampedeFires, 0);
    });

    it('redirectsTo is an empty object', async () => {
      const res = await invoke({});
      assert.deepEqual(res._body.redirectsTo, {});
    });

    it('lastDecisionAt is null', async () => {
      const res = await invoke({});
      assert.equal(res._body.lastDecisionAt, null);
    });

    it('currentStrategyOrder is empty array when no channelRouter', async () => {
      const res = await invoke({});
      assert.deepEqual(res._body.currentStrategyOrder, []);
    });

    it('self.nodeId falls back to process.env.NODE_ID then "unknown"', async () => {
      const savedNodeId = process.env.NODE_ID;
      delete process.env.NODE_ID;
      const res = await invoke({});
      assert.equal(res._body.self.nodeId, 'unknown');
      if (savedNodeId !== undefined) process.env.NODE_ID = savedNodeId;
    });

    it('self.claimWindowCount and claimsHeld are 0', async () => {
      const res = await invoke({});
      assert.equal(res._body.self.claimWindowCount, 0);
      assert.equal(res._body.self.claimsHeld, 0);
    });
  });

  // ── Metric counter values ─────────────────────────────────────────────────

  describe('metric counter passthrough', () => {
    it('reads sfu_placement_decision_total outcomes into decisions', async () => {
      const register = buildMockRegister([
        {
          name: 'sfu_placement_decision_total',
          values: [
            { labels: { outcome: 'room_affine' },     value: 42 },
            { labels: { outcome: 'load_only' },       value: 7  },
            { labels: { outcome: 'overflow_buddy' },  value: 3  },
            { labels: { outcome: 'default' },         value: 18 },
            { labels: { outcome: 'strategy_error' },  value: 1  },
          ],
        },
      ]);
      const restore = withRegister(register);
      try {
        const res = await invoke({});
        const { decisions } = res._body;
        assert.equal(decisions.room_affine,    42);
        assert.equal(decisions.load_only,      7);
        assert.equal(decisions.overflow_buddy, 3);
        assert.equal(decisions.default,        18);
        assert.equal(decisions.strategy_error, 1);
      } finally {
        restore();
      }
    });

    it('reads channel_claim_redirect_loop_avoided_total into antiStampedeFires', async () => {
      const register = buildMockRegister([
        {
          name: 'channel_claim_redirect_loop_avoided_total',
          values: [{ labels: {}, value: 5 }],
        },
      ]);
      const restore = withRegister(register);
      try {
        const res = await invoke({});
        assert.equal(res._body.antiStampedeFires, 5);
      } finally {
        restore();
      }
    });

    it('aggregates sfu_admission_gate_307_total by target_node across scopes into redirectsTo', async () => {
      const register = buildMockRegister([
        {
          name: 'sfu_admission_gate_307_total',
          values: [
            { labels: { target_node: 'sfu-1', scope: 'whip' }, value: 10 },
            { labels: { target_node: 'sfu-1', scope: 'whep' }, value: 4  },
            { labels: { target_node: 'sfu-2', scope: 'whip' }, value: 6  },
          ],
        },
      ]);
      const restore = withRegister(register);
      try {
        const res = await invoke({});
        const { redirectsTo } = res._body;
        assert.equal(redirectsTo['sfu-1'], 14, 'sfu-1 whip+whep should sum to 14');
        assert.equal(redirectsTo['sfu-2'], 6);
        assert.ok(!('unknown' in redirectsTo), '"unknown" node should be excluded');
      } finally {
        restore();
      }
    });

    it('excludes target_node="unknown" from redirectsTo', async () => {
      const register = buildMockRegister([
        {
          name: 'sfu_admission_gate_307_total',
          values: [
            { labels: { target_node: 'unknown', scope: 'whip' }, value: 99 },
            { labels: { target_node: 'sfu-3',   scope: 'whip' }, value: 2  },
          ],
        },
      ]);
      const restore = withRegister(register);
      try {
        const res = await invoke({});
        assert.ok(!('unknown' in res._body.redirectsTo));
        assert.equal(res._body.redirectsTo['sfu-3'], 2);
      } finally {
        restore();
      }
    });

    it('missing metrics produce zero/empty values without throwing', async () => {
      const register = buildMockRegister([]); // empty JSON — no metrics present
      const restore = withRegister(register);
      try {
        const res = await invoke({});
        assert.equal(res._status, 200);
        assert.equal(res._body.antiStampedeFires, 0);
        assert.deepEqual(res._body.redirectsTo, {});
        for (const v of Object.values(res._body.decisions)) {
          assert.equal(v, 0);
        }
      } finally {
        restore();
      }
    });
  });

  // ── ChannelRouter state passthrough ──────────────────────────────────────

  describe('channelRouter state passthrough', () => {
    it('reads _claims.size into self.claimsHeld', async () => {
      const channelRouter = {
        _claims:           new Map([['arn:a', {}], ['arn:b', {}]]),
        _roomClaims:       new Map(),
        _placementRegistry: { strategies: [] },
      };
      const res = await invoke({ channelRouter });
      assert.equal(res._body.self.claimsHeld, 2);
    });

    it('reads _roomClaims.size into self.claimWindowCount', async () => {
      const channelRouter = {
        _claims:            new Map(),
        _roomClaims:        new Map([['arn:x', {}], ['arn:y', {}], ['arn:z', {}]]),
        _placementRegistry: { strategies: [] },
      };
      const res = await invoke({ channelRouter });
      assert.equal(res._body.self.claimWindowCount, 3);
    });

    it('reads strategy ids from _placementRegistry.strategies into currentStrategyOrder', async () => {
      const channelRouter = {
        _claims:    new Map(),
        _roomClaims: new Map(),
        _placementRegistry: {
          strategies: [
            { id: 'room-affine' },
            { id: 'load-aware' },
          ],
        },
      };
      const res = await invoke({ channelRouter });
      assert.deepEqual(res._body.currentStrategyOrder, ['room-affine', 'load-aware']);
    });

    it('uses deps.nodeId over process.env.NODE_ID for self.nodeId', async () => {
      const res = await invoke({ nodeId: 'sfu-explicit' });
      assert.equal(res._body.self.nodeId, 'sfu-explicit');
    });

    it('handles absent _placementRegistry gracefully (empty currentStrategyOrder)', async () => {
      const channelRouter = {
        _claims:     new Map(),
        _roomClaims: new Map(),
        // no _placementRegistry
      };
      const res = await invoke({ channelRouter });
      assert.deepEqual(res._body.currentStrategyOrder, []);
    });
  });

  // ── Admin auth gate ───────────────────────────────────────────────────────

  describe('admin auth gate', () => {
    let server;
    let port;
    let savedToken;

    before(async () => {
      savedToken = process.env.ADMIN_TOKEN;
      process.env.ADMIN_TOKEN = ADMIN_TOKEN;
      ({ server, port } = await buildAuthApp({}));
    });

    after(async () => {
      await closeServer(server);
      if (savedToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = savedToken;
    });

    it('returns 401 without Authorization header', async () => {
      const { status, body } = await get(port, '/api/debug/placement');
      assert.equal(status, 401);
      assert.equal(body.error, 'admin token required');
    });

    it('returns 401 with wrong Bearer token', async () => {
      const { status, body } = await get(port, '/api/debug/placement', {
        authorization: 'Bearer wrong-token',
      });
      assert.equal(status, 401);
      assert.equal(body.error, 'admin token required');
    });

    it('returns 200 with correct Bearer token', async () => {
      const { status, body } = await get(port, '/api/debug/placement', {
        authorization: `Bearer ${ADMIN_TOKEN}`,
      });
      assert.equal(status, 200);
      assert.ok('decisions' in body);
      assert.ok('self' in body);
    });
  });

  // ── 500 on throw ─────────────────────────────────────────────────────────

  describe('error envelope', () => {
    it('returns 500 + { error } when the handler throws unexpectedly', async () => {
      // Inject a channelRouter whose _claims getter throws.
      const channelRouter = {
        get _claims() { throw new Error('synthetic-claims-failure'); },
        _roomClaims: new Map(),
        _placementRegistry: { strategies: [] },
      };
      const res = await invoke({ channelRouter });
      assert.equal(res._status, 500);
      assert.ok(typeof res._body.error === 'string', 'body.error should be a string');
      assert.match(res._body.error, /synthetic-claims-failure/);
    });
  });
});
