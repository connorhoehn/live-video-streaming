/**
 * Unit tests for src/api/debug/singletons.js
 *
 * Covers:
 *   - 200 + correct shape on happy path (keyed by group name, leader +
 *     leaseExpiresAt + isLocal + lastHeartbeat per group)
 *   - ALL_GROUPS always present in response regardless of which groups
 *     are registered on this pod
 *   - leader string strips the ":groupId" suffix from currentOwner
 *   - isLocal reflects entry.isLocalLeader
 *   - 401 without admin token (adminAuth gate)
 *   - Absent singletonManager → all-null response
 *   - snapshot() throw → 500
 *   - Numbers consistent with mocked snapshot data
 *
 * Run: node --test test/api/debug/singletons.test.js
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const handler = require('../../../src/api/debug/singletons');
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
    get _status()  { return statusCode; },
    get _body()    { return body; },
    get _headers() { return headers; },
  };
}

async function invoke(deps) {
  const res = makeRes();
  await handler(deps)(makeReq(), res);
  return res;
}

// The four canonical groups the endpoint always surfaces.
const ALL_GROUPS = [
  'recording-gc',
  'channel-reaper',
  'metrics-aggregator',
  'room-membership-sweeper',
];

// ---------------------------------------------------------------------------
// Auth tests via HTTP server
// ---------------------------------------------------------------------------

const ADMIN_TOKEN = 'debug-singletons-test-token';

function buildAuthApp(deps) {
  const app = express();
  app.get('/api/debug/singletons', adminAuth, handler(deps));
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

function get(port, path, hdrs = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path, headers: hdrs },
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

describe('api/debug/singletons', () => {

  // ── Missing singletonManager ──────────────────────────────────────────────

  describe('absent singletonManager', () => {
    it('returns 200 with all four groups present when singletonManager is not wired', async () => {
      const res = await invoke({});
      assert.equal(res._status, 200);
      for (const group of ALL_GROUPS) {
        assert.ok(group in res._body, `group "${group}" should be present`);
      }
    });

    it('all group entries are { leader: null, leaseExpiresAt: null, isLocal: false, lastHeartbeat: null }', async () => {
      const res = await invoke({});
      for (const group of ALL_GROUPS) {
        const entry = res._body[group];
        assert.deepEqual(entry, {
          leader: null,
          leaseExpiresAt: null,
          isLocal: false,
          lastHeartbeat: null,
        }, `group "${group}" should be all-null`);
      }
    });

    it('sets Cache-Control: no-cache', async () => {
      const res = await invoke({});
      assert.equal(res._headers['Cache-Control'], 'no-cache');
    });
  });

  // ── Happy path with snapshot data ─────────────────────────────────────────

  describe('happy path', () => {
    it('surfaces leader, leaseExpiresAt, isLocal for a wired group', async () => {
      const singletonManager = {
        snapshot: async () => ({
          nodeId: 'sfu-0',
          ttlMs: 15000,
          groups: [
            {
              group: 'recording-gc',
              myOwnerId: 'sfu-0:recording-gc',
              isLocalLeader: true,
              workerRunning: true,
              currentOwner: 'sfu-0:recording-gc',
              leaseExpiresAt: '2026-06-13T12:00:00.000Z',
            },
          ],
        }),
      };

      const res = await invoke({ singletonManager });
      assert.equal(res._status, 200);

      const gc = res._body['recording-gc'];
      assert.equal(gc.leader, 'sfu-0', 'leader should strip ":recording-gc" suffix');
      assert.equal(gc.leaseExpiresAt, '2026-06-13T12:00:00.000Z');
      assert.equal(gc.isLocal, true);
      assert.equal(gc.lastHeartbeat, null);
    });

    it('strips the ":groupId" suffix from currentOwner to produce the leader field', async () => {
      const singletonManager = {
        snapshot: async () => ({
          nodeId: 'sfu-2',
          ttlMs: 15000,
          groups: [
            {
              group: 'channel-reaper',
              myOwnerId: 'sfu-2:channel-reaper',
              isLocalLeader: false,
              workerRunning: false,
              currentOwner: 'sfu-5:channel-reaper',
              leaseExpiresAt: '2026-06-13T13:00:00.000Z',
            },
          ],
        }),
      };

      const res = await invoke({ singletonManager });
      const reaper = res._body['channel-reaper'];
      assert.equal(reaper.leader, 'sfu-5', 'leader should be "sfu-5"');
      assert.equal(reaper.isLocal, false);
    });

    it('sets leader to null when currentOwner is null (Redis unreachable)', async () => {
      const singletonManager = {
        snapshot: async () => ({
          nodeId: 'sfu-1',
          ttlMs: 15000,
          groups: [
            {
              group: 'metrics-aggregator',
              myOwnerId: 'sfu-1:metrics-aggregator',
              isLocalLeader: false,
              workerRunning: false,
              currentOwner: null,
              leaseExpiresAt: null,
            },
          ],
        }),
      };

      const res = await invoke({ singletonManager });
      const agg = res._body['metrics-aggregator'];
      assert.equal(agg.leader, null);
      assert.equal(agg.leaseExpiresAt, null);
    });

    it('groups not in snapshot still appear with all-null values', async () => {
      // snapshot only includes 'recording-gc' — other 3 should be null
      const singletonManager = {
        snapshot: async () => ({
          nodeId: 'sfu-0',
          ttlMs: 15000,
          groups: [
            {
              group: 'recording-gc',
              myOwnerId: 'sfu-0:recording-gc',
              isLocalLeader: true,
              workerRunning: true,
              currentOwner: 'sfu-0:recording-gc',
              leaseExpiresAt: '2026-06-13T14:00:00.000Z',
            },
          ],
        }),
      };

      const res = await invoke({ singletonManager });
      // recording-gc should be populated
      assert.equal(res._body['recording-gc'].leader, 'sfu-0');
      // others should be null
      for (const group of ['channel-reaper', 'metrics-aggregator', 'room-membership-sweeper']) {
        const entry = res._body[group];
        assert.ok(group in res._body, `group "${group}" should still be present`);
        assert.equal(entry.leader, null);
        assert.equal(entry.leaseExpiresAt, null);
        assert.equal(entry.isLocal, false);
      }
    });

    it('all four canonical groups are always present in the response', async () => {
      const singletonManager = {
        snapshot: async () => ({ nodeId: 'sfu-0', ttlMs: 15000, groups: [] }),
      };
      const res = await invoke({ singletonManager });
      for (const group of ALL_GROUPS) {
        assert.ok(group in res._body, `group "${group}" missing from response`);
      }
    });

    it('consistent multi-group snapshot', async () => {
      const singletonManager = {
        snapshot: async () => ({
          nodeId: 'sfu-0',
          ttlMs: 15000,
          groups: [
            { group: 'recording-gc',        myOwnerId: 'sfu-0:recording-gc',        isLocalLeader: true,  workerRunning: true,  currentOwner: 'sfu-0:recording-gc',        leaseExpiresAt: '2026-06-13T00:01:00.000Z' },
            { group: 'channel-reaper',       myOwnerId: 'sfu-0:channel-reaper',       isLocalLeader: true,  workerRunning: true,  currentOwner: 'sfu-0:channel-reaper',       leaseExpiresAt: '2026-06-13T00:02:00.000Z' },
            { group: 'metrics-aggregator',   myOwnerId: 'sfu-0:metrics-aggregator',   isLocalLeader: false, workerRunning: false, currentOwner: 'sfu-1:metrics-aggregator',   leaseExpiresAt: '2026-06-13T00:03:00.000Z' },
            { group: 'room-membership-sweeper', myOwnerId: 'sfu-0:room-membership-sweeper', isLocalLeader: false, workerRunning: false, currentOwner: 'sfu-2:room-membership-sweeper', leaseExpiresAt: '2026-06-13T00:04:00.000Z' },
          ],
        }),
      };

      const res = await invoke({ singletonManager });
      assert.equal(res._status, 200);

      assert.equal(res._body['recording-gc'].leader,  'sfu-0');
      assert.equal(res._body['recording-gc'].isLocal, true);

      assert.equal(res._body['channel-reaper'].leader,  'sfu-0');
      assert.equal(res._body['channel-reaper'].isLocal, true);

      assert.equal(res._body['metrics-aggregator'].leader,  'sfu-1');
      assert.equal(res._body['metrics-aggregator'].isLocal, false);

      assert.equal(res._body['room-membership-sweeper'].leader,  'sfu-2');
      assert.equal(res._body['room-membership-sweeper'].isLocal, false);

      // lastHeartbeat is always null (not tracked by LeasedKVLock)
      for (const group of ALL_GROUPS) {
        assert.equal(res._body[group].lastHeartbeat, null);
      }
    });
  });

  // ── Error envelope ────────────────────────────────────────────────────────

  describe('error envelope', () => {
    it('returns 500 + { error } when snapshot() throws', async () => {
      const singletonManager = {
        snapshot: async () => { throw new Error('synthetic-snapshot-failure'); },
      };
      const res = await invoke({ singletonManager });
      assert.equal(res._status, 500);
      assert.ok(typeof res._body.error === 'string');
      assert.match(res._body.error, /synthetic-snapshot-failure/);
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
      const { status, body } = await get(port, '/api/debug/singletons');
      assert.equal(status, 401);
      assert.equal(body.error, 'admin token required');
    });

    it('returns 401 with wrong Bearer token', async () => {
      const { status, body } = await get(port, '/api/debug/singletons', {
        authorization: 'Bearer bad-token',
      });
      assert.equal(status, 401);
      assert.equal(body.error, 'admin token required');
    });

    it('returns 200 with correct Bearer token', async () => {
      const { status, body } = await get(port, '/api/debug/singletons', {
        authorization: `Bearer ${ADMIN_TOKEN}`,
      });
      assert.equal(status, 200);
      // All four groups should be present
      for (const group of ALL_GROUPS) {
        assert.ok(group in body, `"${group}" should be present in 200 response`);
      }
    });
  });
});
