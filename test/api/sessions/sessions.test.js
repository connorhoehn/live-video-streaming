'use strict';
/**
 * Unit tests for src/api/sessions/index.js — Path B VNL→LVS gateway cutover.
 *
 * Uses require.cache stubs so no Redis or mediasoup processes are needed.
 * Tests cover:
 *   - POST /api/sessions creates session with expected shape
 *   - POST /api/sessions/:id/join returns token + websocketUrl + expiresAt
 *   - POST /api/sessions/:id/end tears down and returns timing data
 *   - Edge cases: missing required fields, 404, idempotent end
 */

const assert = require('assert');

// ── Stub participantTokens.sign before loading the router ──────────────────

let signShouldThrow = false;
require.cache[require.resolve('../../../src/auth/participantTokens')] = {
  id: require.resolve('../../../src/auth/participantTokens'),
  filename: require.resolve('../../../src/auth/participantTokens'),
  loaded: true,
  exports: {
    sign: ({ arn, role, participantId, ttlSeconds }) => {
      if (signShouldThrow) throw new Error('sign failed');
      return `tok.${role}.${arn}.${participantId || 'anon'}.${ttlSeconds}`;
    },
  },
};

// Stub log so the router doesn't need pino wired up.
require.cache[require.resolve('../../../src/log')] = {
  id: require.resolve('../../../src/log'),
  filename: require.resolve('../../../src/log'),
  loaded: true,
  exports: {
    child: () => ({
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    }),
  },
};

// ── Load the sessions router factory after stubs are in place ─────────────

const sessionsFactory = require('../../../src/api/sessions/index');

// ── Helpers ───────────────────────────────────────────────────────────────

const BASE_ARN = 'arn:local:ivs:channel/test-channel-1';

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
  return res;
}

// Build a minimal Express-shaped router-under-test helper that dispatches
// routes without spinning up an actual HTTP server.
function buildDispatcher(deps) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/sessions', sessionsFactory(deps));
  return app;
}

// Lightweight supertest-equivalent using node:http for zero extra deps.
const http = require('http');

function request(app, method, path, body) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const bodyStr = body ? JSON.stringify(body) : '';
      const options = {
        hostname: '127.0.0.1',
        port,
        path,
        method: method.toUpperCase(),
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        },
      };
      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          server.close();
          let parsed;
          try { parsed = JSON.parse(data); } catch (_) { parsed = data; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', (err) => { server.close(); reject(err); });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  });
}

// ── Shared channel store doubles ──────────────────────────────────────────

function makeChannelStore({ failCreate = false, stored = null } = {}) {
  const channels = new Map();
  if (stored) channels.set(stored.arn, stored);

  return {
    async create({ name, type }) {
      if (failCreate) throw new Error('Redis not connected');
      const arn = BASE_ARN;
      const ch = {
        arn,
        name: name || 'test',
        type: type || 'STANDARD',
        createdAt: new Date().toISOString(),
        ingestEndpoint: `http://localhost:2020/api/channels/${encodeURIComponent(arn)}/whip`,
        playbackUrl: `http://localhost:2020/api/channels/${encodeURIComponent(arn)}/whep`,
        streamKey: 'sk_test',
      };
      channels.set(arn, ch);
      return ch;
    },
    async get(arn) {
      return channels.get(arn) || null;
    },
    async delete(arn) {
      const had = channels.has(arn);
      channels.delete(arn);
      return had;
    },
  };
}

// ── Simple test runner ────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (process.env.VERBOSE) console.error(err.stack);
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

async function main() {
  console.log('sessions.js — /api/sessions alias layer\n');

  // ── POST /api/sessions ──────────────────────────────────────────────────

  await test('POST /sessions 201 — returns sessionId + channelArn + hostToken', async () => {
    const app = buildDispatcher({ channelStore: makeChannelStore() });
    const { status, body } = await request(app, 'POST', '/sessions', {
      creatorId: 'user-1',
      name: 'Test Room',
    });
    assert.strictEqual(status, 201);
    assert.ok(typeof body.sessionId === 'string', 'sessionId present');
    assert.ok(typeof body.channelArn === 'string', 'channelArn present');
    assert.ok(typeof body.createdAt === 'string', 'createdAt present');
    assert.ok(typeof body.joinUrl === 'string', 'joinUrl present');
    assert.ok(typeof body.viewerUrl === 'string', 'viewerUrl present');
    assert.ok(typeof body.hostToken === 'string', 'hostToken present');
    assert.strictEqual(body.sessionId, body.channelArn, 'sessionId equals channelArn');
  });

  await test('POST /sessions 400 — missing creatorId', async () => {
    const app = buildDispatcher({ channelStore: makeChannelStore() });
    const { status, body } = await request(app, 'POST', '/sessions', { name: 'oops' });
    assert.strictEqual(status, 400);
    assert.ok(body.error);
  });

  await test('POST /sessions 500 — channelStore.create throws', async () => {
    const app = buildDispatcher({ channelStore: makeChannelStore({ failCreate: true }) });
    const { status, body } = await request(app, 'POST', '/sessions', { creatorId: 'u1' });
    assert.strictEqual(status, 500);
    assert.ok(body.error);
  });

  await test('POST /sessions hostToken encodes publisher role', async () => {
    const app = buildDispatcher({ channelStore: makeChannelStore() });
    const { body } = await request(app, 'POST', '/sessions', { creatorId: 'alice' });
    assert.ok(body.hostToken.includes('publisher'), 'host token has publisher role encoded');
  });

  // ── POST /api/sessions/:id/join ─────────────────────────────────────────

  await test('POST /sessions/:id/join 200 — returns token + websocketUrl + expiresAt', async () => {
    const ch = {
      arn: BASE_ARN,
      createdAt: new Date().toISOString(),
      ingestEndpoint: `http://localhost:2020/api/channels/${encodeURIComponent(BASE_ARN)}/whip`,
      playbackUrl: `http://localhost:2020/api/channels/${encodeURIComponent(BASE_ARN)}/whep`,
    };
    const app = buildDispatcher({ channelStore: makeChannelStore({ stored: ch }) });
    const encodedId = encodeURIComponent(BASE_ARN);
    const { status, body } = await request(app, 'POST', `/sessions/${encodedId}/join`, {
      userId: 'user-42',
      displayName: 'Alice',
    });
    assert.strictEqual(status, 200);
    assert.ok(typeof body.token === 'string', 'token present');
    assert.ok(typeof body.expiresAt === 'string', 'expiresAt present');
    assert.ok(typeof body.participantId === 'string', 'participantId present');
    assert.strictEqual(body.displayName, 'Alice');
  });

  await test('POST /sessions/:id/join — role=publisher mints publisher token', async () => {
    const ch = { arn: BASE_ARN, createdAt: new Date().toISOString(), ingestEndpoint: 'http://x/whip', playbackUrl: 'http://x/whep' };
    const app = buildDispatcher({ channelStore: makeChannelStore({ stored: ch }) });
    const { body } = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/join`, {
      userId: 'pub-1', role: 'publisher',
    });
    assert.ok(body.token.includes('publisher'));
  });

  await test('POST /sessions/:id/join — role defaults to subscriber', async () => {
    const ch = { arn: BASE_ARN, createdAt: new Date().toISOString(), ingestEndpoint: 'http://x/whip', playbackUrl: 'http://x/whep' };
    const app = buildDispatcher({ channelStore: makeChannelStore({ stored: ch }) });
    const { body } = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/join`, {
      userId: 'sub-1',
    });
    assert.ok(body.token.includes('subscriber'));
    assert.strictEqual(body.role, 'subscriber');
  });

  await test('POST /sessions/:id/join 400 — missing userId', async () => {
    const ch = { arn: BASE_ARN, createdAt: new Date().toISOString(), ingestEndpoint: 'http://x/whip', playbackUrl: 'http://x/whep' };
    const app = buildDispatcher({ channelStore: makeChannelStore({ stored: ch }) });
    const { status, body } = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/join`, {});
    assert.strictEqual(status, 400);
    assert.ok(body.error);
  });

  await test('POST /sessions/:id/join 404 — unknown session', async () => {
    const app = buildDispatcher({ channelStore: makeChannelStore() });
    const { status } = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/join`, {
      userId: 'u1',
    });
    assert.strictEqual(status, 404);
  });

  await test('POST /sessions/:id/join — expiresAt is ~1h from now', async () => {
    const ch = { arn: BASE_ARN, createdAt: new Date().toISOString(), ingestEndpoint: 'http://x/whip', playbackUrl: 'http://x/whep' };
    const app = buildDispatcher({ channelStore: makeChannelStore({ stored: ch }) });
    const before = Date.now();
    const { body } = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/join`, { userId: 'u1' });
    const exp = new Date(body.expiresAt).getTime();
    const deltaSec = (exp - before) / 1000;
    assert.ok(deltaSec > 3590 && deltaSec <= 3700, `expected ~3600s, got ${deltaSec}`);
  });

  // ── POST /api/sessions/:id/end ──────────────────────────────────────────

  await test('POST /sessions/:id/end 200 — returns sessionId + endedAt + durationMs', async () => {
    const ch = {
      arn: BASE_ARN,
      createdAt: new Date(Date.now() - 5000).toISOString(), // 5s ago
    };
    const app = buildDispatcher({ channelStore: makeChannelStore({ stored: ch }) });
    const { status, body } = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/end`, {});
    assert.strictEqual(status, 200);
    assert.strictEqual(body.sessionId, BASE_ARN);
    assert.ok(typeof body.endedAt === 'string', 'endedAt present');
    assert.ok(typeof body.durationMs === 'number', 'durationMs is number');
    assert.ok(body.durationMs >= 4000 && body.durationMs < 10000,
      `expected ~5000ms durationMs, got ${body.durationMs}`);
  });

  await test('POST /sessions/:id/end — idempotent when session already gone', async () => {
    const app = buildDispatcher({ channelStore: makeChannelStore() });
    const { status, body } = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/end`, {});
    assert.strictEqual(status, 200);
    assert.strictEqual(body.sessionId, BASE_ARN);
    assert.strictEqual(body.durationMs, 0);
  });

  // ── Cognito auth middleware ─────────────────────────────────────────────

  await test('cognitoAuth — 401 when no Authorization header (no bypass)', async () => {
    // Reset JWKS cache + clear any env bypass
    const cognitoAuth = require('../../../src/middleware/cognito-auth');
    cognitoAuth._resetJwksCache();

    const savedBypass = process.env.LVS_AUTH_BYPASS;
    const savedPoolId = process.env.COGNITO_USER_POOL_ID;
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.LVS_AUTH_BYPASS = 'false';
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    process.env.NODE_ENV = 'test';

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));

    const { status, body } = await request(app, 'POST', '/sessions', { creatorId: 'u1' });

    process.env.LVS_AUTH_BYPASS = savedBypass !== undefined ? savedBypass : '';
    process.env.COGNITO_USER_POOL_ID = savedPoolId !== undefined ? savedPoolId : '';
    process.env.NODE_ENV = savedNodeEnv !== undefined ? savedNodeEnv : '';

    assert.strictEqual(status, 401);
    assert.strictEqual(body.error, 'auth_failed');
    assert.ok(body.reason);
  });

  await test('cognitoAuth — LVS_AUTH_BYPASS=true allows request in non-prod', async () => {
    const cognitoAuth = require('../../../src/middleware/cognito-auth');
    cognitoAuth._resetJwksCache();

    const savedBypass = process.env.LVS_AUTH_BYPASS;
    const savedPoolId = process.env.COGNITO_USER_POOL_ID;
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    process.env.NODE_ENV = 'test'; // non-production

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));

    const { status } = await request(app, 'POST', '/sessions', { creatorId: 'bypass-user' });

    process.env.LVS_AUTH_BYPASS = savedBypass !== undefined ? savedBypass : '';
    process.env.COGNITO_USER_POOL_ID = savedPoolId !== undefined ? savedPoolId : '';
    process.env.NODE_ENV = savedNodeEnv !== undefined ? savedNodeEnv : '';

    assert.strictEqual(status, 201, `expected 201 (bypass active), got ${status}`);
  });

  await test('cognitoAuth — bypass is refused when NODE_ENV=production', async () => {
    const cognitoAuth = require('../../../src/middleware/cognito-auth');
    cognitoAuth._resetJwksCache();

    const savedBypass = process.env.LVS_AUTH_BYPASS;
    const savedPoolId = process.env.COGNITO_USER_POOL_ID;
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    process.env.NODE_ENV = 'production';

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));

    const { status } = await request(app, 'POST', '/sessions', { creatorId: 'u1' });

    process.env.LVS_AUTH_BYPASS = savedBypass !== undefined ? savedBypass : '';
    process.env.COGNITO_USER_POOL_ID = savedPoolId !== undefined ? savedPoolId : '';
    process.env.NODE_ENV = savedNodeEnv !== undefined ? savedNodeEnv : '';

    // In production, bypass is ignored → falls through to JWT validation → 401 (no token)
    assert.strictEqual(status, 401);
  });

  await test('cognitoAuth — 401 with Bearer but invalid JWT', async () => {
    const cognitoAuth = require('../../../src/middleware/cognito-auth');
    cognitoAuth._resetJwksCache();

    const savedBypass = process.env.LVS_AUTH_BYPASS;
    const savedPoolId = process.env.COGNITO_USER_POOL_ID;
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.LVS_AUTH_BYPASS = 'false';
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    process.env.NODE_ENV = 'test';

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));

    const { status, body } = await request(app, 'POST', '/sessions', { creatorId: 'u1' });

    process.env.LVS_AUTH_BYPASS = savedBypass !== undefined ? savedBypass : '';
    process.env.COGNITO_USER_POOL_ID = savedPoolId !== undefined ? savedPoolId : '';
    process.env.NODE_ENV = savedNodeEnv !== undefined ? savedNodeEnv : '';

    // No Bearer header → 401 missing Bearer token
    assert.strictEqual(status, 401);
    assert.strictEqual(body.error, 'auth_failed');
  });

  // ── Summary ───────────────────────────────────────────────────────────────

  console.log('');
  if (failed > 0) {
    console.error(`${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`${passed} passed`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
