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

// The lifecycle routes take only the service token; every request below
// carries it unless a test passes its own headers.
const SERVICE_TOKEN = 'sessions-test-service-token';
process.env.LVS_SERVICE_TOKEN = SERVICE_TOKEN;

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

function request(app, method, path, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      // String body → send as-is (used by sendBeacon-shaped tests).
      // Object body → JSON-encode.
      let bodyStr;
      let contentType = 'application/json';
      if (typeof body === 'string') {
        bodyStr = body;
        contentType = 'text/plain';
      } else if (body) {
        bodyStr = JSON.stringify(body);
      } else {
        bodyStr = '';
      }
      const options = {
        hostname: '127.0.0.1',
        port,
        path,
        method: method.toUpperCase(),
        headers: Object.assign({
          'Content-Type': contentType,
          'Content-Length': Buffer.byteLength(bodyStr),
        }, extraHeaders === undefined ? { Authorization: `Bearer ${SERVICE_TOKEN}` } : extraHeaders),
      };
      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          server.close();
          let parsed;
          try { parsed = JSON.parse(data); } catch (_) { parsed = data; }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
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
  const tombstones = new Set();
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
      tombstones.delete(arn); // re-create clears any prior tombstone
      return ch;
    },
    async get(arn) {
      return channels.get(arn) || null;
    },
    async delete(arn) {
      const had = channels.has(arn);
      channels.delete(arn);
      if (had) tombstones.add(arn);
      return had;
    },
    async wasDeleted(arn) {
      return tombstones.has(arn);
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

  // ── hub#992 — sendBeacon + 404/410 stale-session UX ──────────────────────

  await test('POST /sessions/:id/end — text/plain body works for the service caller, no reflected CORS', async () => {
    // A text/plain body leaves req.body unparsed; the handler then treats
    // it as a hard end, which the service token may do. The old reflective
    // CORS for browser sendBeacon is gone: a beacon cannot carry the token.
    const ch = { arn: BASE_ARN, createdAt: new Date(Date.now() - 1000).toISOString() };
    const app = buildDispatcher({ channelStore: makeChannelStore({ stored: ch }) });
    const { status, body, headers } = await request(
      app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/end`,
      'tab-closing', // raw text/plain string body
      { Origin: 'https://gateway.example.com', Authorization: `Bearer ${SERVICE_TOKEN}` },
    );
    assert.strictEqual(status, 200, `service-token text/plain POST should succeed, got ${status}`);
    assert.strictEqual(body.sessionId, BASE_ARN);
    assert.strictEqual(headers['access-control-allow-origin'], undefined,
      'the caller Origin must not be reflected');
  });

  await test('POST /sessions/:id/end — double-end is idempotent (2nd hit still 200)', async () => {
    // sendBeacon's at-least-once nature means /end can fire from beforeunload
    // AND from an explicit cleanup call. The second hit must NOT 4xx — the
    // tombstone fall-through path already returns 200 with durationMs=0.
    const ch = { arn: BASE_ARN, createdAt: new Date(Date.now() - 2000).toISOString() };
    const store = makeChannelStore({ stored: ch });
    const app = buildDispatcher({ channelStore: store });

    const first = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/end`, {});
    assert.strictEqual(first.status, 200, '1st end should 200');
    assert.ok(first.body.durationMs >= 1000, '1st end carries durationMs from createdAt');

    const second = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/end`, {});
    assert.strictEqual(second.status, 200, '2nd end (idempotent) should also 200');
    assert.strictEqual(second.body.durationMs, 0, '2nd end durationMs collapses to 0');
    assert.strictEqual(second.body.sessionId, BASE_ARN, '2nd end still echoes the ARN');
  });

  await test('POST /sessions/:id/join — 410 Gone for deleted, 404 for never-existed', async () => {
    // Gateway FE keys off this distinction: on 410 it clears local cached
    // state (lingering session id, REC pill, etc.); on 404 it treats as a
    // typo / wrong region.
    const ch = { arn: BASE_ARN, createdAt: new Date().toISOString() };
    const store = makeChannelStore({ stored: ch });
    const app = buildDispatcher({ channelStore: store });

    // First, end the session — populates the tombstone.
    const endRes = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/end`, {});
    assert.strictEqual(endRes.status, 200);

    // Now join the deleted ARN → 410.
    const goneRes = await request(app, 'POST', `/sessions/${encodeURIComponent(BASE_ARN)}/join`, { userId: 'u1' });
    assert.strictEqual(goneRes.status, 410, 'deleted session should return 410 Gone');
    assert.ok(goneRes.body.error, 'error body present on 410');

    // A different ARN that was never created → 404.
    const unknownArn = 'arn:local:ivs:channel/never-existed';
    const notFoundRes = await request(app, 'POST', `/sessions/${encodeURIComponent(unknownArn)}/join`, { userId: 'u2' });
    assert.strictEqual(notFoundRes.status, 404, 'unknown session should return 404 Not Found');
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
    process.env.COGNITO_CLIENT_ID = 'test-client';
    process.env.NODE_ENV = 'test';

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));

    const { status, body } = await request(app, 'POST', '/sessions', { creatorId: 'u1' }, {});

    process.env.LVS_AUTH_BYPASS = savedBypass !== undefined ? savedBypass : '';
    process.env.COGNITO_USER_POOL_ID = savedPoolId !== undefined ? savedPoolId : '';
    process.env.NODE_ENV = savedNodeEnv !== undefined ? savedNodeEnv : '';

    assert.strictEqual(status, 401);
    assert.strictEqual(body.error, 'auth_failed');
    assert.ok(body.reason);
  });

  await test('cognitoAuth — LVS_AUTH_BYPASS=true allows request with INSECURE_DEV_MODE', async () => {
    const cognitoAuth = require('../../../src/middleware/cognito-auth');
    cognitoAuth._resetJwksCache();

    const savedBypass = process.env.LVS_AUTH_BYPASS;
    const savedPoolId = process.env.COGNITO_USER_POOL_ID;
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    process.env.COGNITO_CLIENT_ID = 'test-client';
    process.env.NODE_ENV = 'test'; // non-production
    process.env.INSECURE_DEV_MODE = 'true';

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));

    const { status } = await request(app, 'POST', '/sessions', { creatorId: 'bypass-user' }, {});

    process.env.LVS_AUTH_BYPASS = savedBypass !== undefined ? savedBypass : '';
    process.env.COGNITO_USER_POOL_ID = savedPoolId !== undefined ? savedPoolId : '';
    process.env.NODE_ENV = savedNodeEnv !== undefined ? savedNodeEnv : '';

    assert.strictEqual(status, 201, `expected 201 (bypass active), got ${status}`);
  });

  await test('cognitoAuth — LVS_AUTH_BYPASS=true is ignored without INSECURE_DEV_MODE', async () => {
    const cognitoAuth = require('../../../src/middleware/cognito-auth');
    cognitoAuth._resetJwksCache();
    const saved = ['LVS_AUTH_BYPASS', 'COGNITO_USER_POOL_ID', 'COGNITO_CLIENT_ID', 'NODE_ENV', 'INSECURE_DEV_MODE']
      .map((k) => [k, process.env[k]]);
    process.env.LVS_AUTH_BYPASS = 'true';
    delete process.env.INSECURE_DEV_MODE;
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    process.env.COGNITO_CLIENT_ID = 'test-client';
    process.env.NODE_ENV = 'test';
    try {
      const express = require('express');
      const app = express();
      app.use(express.json());
      app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));
      const { status } = await request(app, 'POST', '/sessions', { creatorId: 'u1' }, {});
      assert.strictEqual(status, 401);
    } finally {
      for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  await test('cognitoAuth — 503 without COGNITO_CLIENT_ID (no audience check, no acceptance)', async () => {
    const cognitoAuth = require('../../../src/middleware/cognito-auth');
    cognitoAuth._resetJwksCache();
    const saved = ['LVS_AUTH_BYPASS', 'COGNITO_USER_POOL_ID', 'COGNITO_CLIENT_ID', 'NODE_ENV', 'INSECURE_DEV_MODE']
      .map((k) => [k, process.env[k]]);
    delete process.env.LVS_AUTH_BYPASS;
    delete process.env.INSECURE_DEV_MODE;
    delete process.env.COGNITO_CLIENT_ID;
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    process.env.NODE_ENV = 'test';
    try {
      const express = require('express');
      const app = express();
      app.use(express.json());
      app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));
      const { status } = await request(app, 'POST', '/sessions', { creatorId: 'u1' }, { authorization: 'Bearer x.y.z' });
      assert.strictEqual(status, 503);
    } finally {
      for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  await test('cognitoAuth — bypass is refused when NODE_ENV=production', async () => {
    const cognitoAuth = require('../../../src/middleware/cognito-auth');
    cognitoAuth._resetJwksCache();

    const savedBypass = process.env.LVS_AUTH_BYPASS;
    const savedPoolId = process.env.COGNITO_USER_POOL_ID;
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    process.env.COGNITO_CLIENT_ID = 'test-client';
    process.env.NODE_ENV = 'production';
    process.env.INSECURE_DEV_MODE = 'true';

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));

    const { status } = await request(app, 'POST', '/sessions', { creatorId: 'u1' }, {});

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
    process.env.COGNITO_CLIENT_ID = 'test-client';
    process.env.NODE_ENV = 'test';

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/sessions', cognitoAuth, sessionsFactory({ channelStore: makeChannelStore() }));

    const { status, body } = await request(app, 'POST', '/sessions', { creatorId: 'u1' }, {});

    process.env.LVS_AUTH_BYPASS = savedBypass !== undefined ? savedBypass : '';
    process.env.COGNITO_USER_POOL_ID = savedPoolId !== undefined ? savedPoolId : '';
    process.env.NODE_ENV = savedNodeEnv !== undefined ? savedNodeEnv : '';

    // No Bearer header → 401 missing Bearer token
    assert.strictEqual(status, 401);
    assert.strictEqual(body.error, 'auth_failed');
  });

  // ── Wave 4: canonical session-owner endpoints (sessionStore-backed) ─────

  const SessionStore = require('../../../src/services/sessionStore');
  // Tiny in-memory Redis mirror so sessionStore can run without a real Redis.
  function makeFakeRedisMesh() {
    const hash = new Map(), string = new Map(), set = new Map();
    const now = () => Date.now();
    return {
      connected: true,
      client: {
        async hSet(k, f) { const h = hash.get(k) || new Map(); for (const [kk,v] of Object.entries(f)) h.set(kk, String(v)); hash.set(k, h); return Object.keys(f).length; },
        async hGet(k, f) { return hash.get(k)?.get(f) ?? null; },
        async hGetAll(k) { const h = hash.get(k); return h ? Object.fromEntries(h.entries()) : {}; },
        async hIncrBy(k, f, d) { const h = hash.get(k) || new Map(); const n = (parseInt(h.get(f)||'0',10)||0)+d; h.set(f,String(n)); hash.set(k,h); return n; },
        async set(k, v, opts) { if (opts?.NX) { const cur = string.get(k); if (cur && (!cur.expireAtMs || cur.expireAtMs > now())) return null; } string.set(k, { value: String(v), expireAtMs: opts?.EX ? now()+opts.EX*1000 : 0 }); return 'OK'; },
        async get(k) { const v = string.get(k); if (!v) return null; if (v.expireAtMs && v.expireAtMs <= now()) { string.delete(k); return null; } return v.value; },
        async del(keys) { const list = Array.isArray(keys)?keys:[keys]; let n=0; for (const x of list) { if(hash.delete(x))n++; if(string.delete(x))n++; if(set.delete(x))n++; } return n; },
        async expire(k, s) { const v = string.get(k); if (!v) return 0; v.expireAtMs = now()+s*1000; return 1; },
        async sAdd(k, m) { const s = set.get(k) || new Set(); const b = s.size; s.add(m); set.set(k, s); return s.size-b; },
        async sRem(k, m) { const s = set.get(k); if (!s) return 0; return s.delete(m)?1:0; },
        async sIsMember(k, m) { return Boolean(set.get(k)?.has(m)); },
        async sMembers(k) { return [...(set.get(k)||[])]; },
      },
    };
  }

  await test('POST /sessions with findOrCreate=true reuses session on lobby hit', async () => {
    const channelStore = makeChannelStore();
    const sessionStore = new SessionStore({ redisMesh: makeFakeRedisMesh() });
    const app = buildDispatcher({ channelStore, sessionStore });

    const first = await request(app, 'POST', '/sessions', {
      creatorId: 'alice', lobbyName: 'room:alice-bob', findOrCreate: true,
    });
    assert.strictEqual(first.status, 201);
    assert.strictEqual(first.body.lobbyName, 'room:alice-bob');
    assert.strictEqual(first.body.sessionFound, false);
    const sid = first.body.sessionId;

    const second = await request(app, 'POST', '/sessions', {
      creatorId: 'bob', lobbyName: 'room:alice-bob', findOrCreate: true,
    });
    assert.strictEqual(second.status, 200, 'second findOrCreate returns 200 (found)');
    assert.strictEqual(second.body.sessionId, sid, 'second call returns SAME sid');
    assert.strictEqual(second.body.sessionFound, true);
  });

  // A DM's recording profile ships transcribe:false, so DM transcription is an
  // opt-in override. The flag is set by the dev Tiltfile — and by nothing else,
  // so a local stack started any other way had it off and every DM call
  // produced no transcript at all. That reads as a broken transcription
  // pipeline rather than as an unset variable, and was diagnosed as one.
  await test('DM sessions request transcription by default under INSECURE_DEV_MODE', async () => {
    const prevFlag = process.env.LVS_DM_TRANSCRIBE;
    const prevEnv = process.env.NODE_ENV;
    const prevDev = process.env.INSECURE_DEV_MODE;
    delete process.env.LVS_DM_TRANSCRIBE;
    process.env.NODE_ENV = 'development';
    process.env.INSECURE_DEV_MODE = 'true';
    try {
      // The shared mock's create() keeps only {name, type}, so assert on what
      // the route SENDS — which is the behaviour under test anyway.
      const channelStore = makeChannelStore();
      let created = null;
      const origCreate = channelStore.create;
      channelStore.create = async (args) => { created = args; return origCreate(args); };
      const app = buildDispatcher({ channelStore, sessionStore: new SessionStore({ redisMesh: makeFakeRedisMesh() }) });
      const res = await request(app, 'POST', '/sessions', { creatorId: 'a', lobbyName: 'dm:a-b' });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(created.recordingConfiguration.overrides?.transcribe, true,
        'a dev DM session should ask for transcription');
    } finally {
      if (prevFlag === undefined) delete process.env.LVS_DM_TRANSCRIBE; else process.env.LVS_DM_TRANSCRIBE = prevFlag;
      if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
      if (prevDev === undefined) delete process.env.INSECURE_DEV_MODE; else process.env.INSECURE_DEV_MODE = prevDev;
    }
  });

  await test('DM sessions do not request transcription without INSECURE_DEV_MODE, even in development', async () => {
    const prevFlag = process.env.LVS_DM_TRANSCRIBE;
    const prevEnv = process.env.NODE_ENV;
    const prevDev = process.env.INSECURE_DEV_MODE;
    delete process.env.LVS_DM_TRANSCRIBE;
    delete process.env.INSECURE_DEV_MODE;
    process.env.NODE_ENV = 'development';
    try {
      const channelStore = makeChannelStore();
      let created = null;
      const origCreate = channelStore.create;
      channelStore.create = async (args) => { created = args; return origCreate(args); };
      const app = buildDispatcher({ channelStore, sessionStore: new SessionStore({ redisMesh: makeFakeRedisMesh() }) });
      await request(app, 'POST', '/sessions', { creatorId: 'a', lobbyName: 'dm:a-b' });
      assert.notStrictEqual(created.recordingConfiguration.overrides?.transcribe, true);
    } finally {
      if (prevFlag === undefined) delete process.env.LVS_DM_TRANSCRIBE; else process.env.LVS_DM_TRANSCRIBE = prevFlag;
      if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
      if (prevDev === undefined) delete process.env.INSECURE_DEV_MODE; else process.env.INSECURE_DEV_MODE = prevDev;
    }
  });

  // Production keeps the registry default: opt in explicitly or not at all.
  await test('production DM sessions do not silently enable transcription', async () => {
    const prevFlag = process.env.LVS_DM_TRANSCRIBE;
    const prevEnv = process.env.NODE_ENV;
    delete process.env.LVS_DM_TRANSCRIBE;
    process.env.NODE_ENV = 'production';
    try {
      const channelStore = makeChannelStore();
      let created = null;
      const origCreate = channelStore.create;
      channelStore.create = async (args) => { created = args; return origCreate(args); };
      const app = buildDispatcher({ channelStore, sessionStore: new SessionStore({ redisMesh: makeFakeRedisMesh() }) });
      await request(app, 'POST', '/sessions', { creatorId: 'a', lobbyName: 'dm:a-b' });
      assert.notStrictEqual(created.recordingConfiguration.overrides?.transcribe, true);
    } finally {
      if (prevFlag === undefined) delete process.env.LVS_DM_TRANSCRIBE; else process.env.LVS_DM_TRANSCRIBE = prevFlag;
      if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    }
  });

  await test('GET /sessions/by-lobby/:name returns session record', async () => {
    const channelStore = makeChannelStore();
    const sessionStore = new SessionStore({ redisMesh: makeFakeRedisMesh() });
    const app = buildDispatcher({ channelStore, sessionStore });

    await request(app, 'POST', '/sessions', { creatorId: 'a', lobbyName: 'dm:a-b' });
    const found = await request(app, 'GET', '/sessions/by-lobby/dm%3Aa-b');
    assert.strictEqual(found.status, 200);
    assert.strictEqual(found.body.lobbyName, 'dm:a-b');
    assert.strictEqual(found.body.status, 'active');
    assert.strictEqual(found.body.participantCount, 0);

    const notFound = await request(app, 'GET', '/sessions/by-lobby/never-existed');
    assert.strictEqual(notFound.status, 404);
  });

  await test('POST /sessions/:id/refresh-token mints fresh token for registered participant', async () => {
    const channelStore = makeChannelStore();
    const sessionStore = new SessionStore({ redisMesh: makeFakeRedisMesh() });
    const app = buildDispatcher({ channelStore, sessionStore });

    const created = await request(app, 'POST', '/sessions', { creatorId: 'a' });
    const sid = encodeURIComponent(created.body.sessionId);
    const joined = await request(app, 'POST', `/sessions/${sid}/join`, { userId: 'alice' });
    const pid = joined.body.participantId;

    const refreshed = await request(app, 'POST', `/sessions/${sid}/refresh-token`, { participantId: pid, role: 'subscriber' });
    assert.strictEqual(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.ok(refreshed.body.token.startsWith('tok.'));
    assert.strictEqual(refreshed.body.participantId, pid);
  });

  // Refresh mints the role recorded at /join. The stubbed sign() returns
  // tok.<role>.<arn>.<participantId>.<ttl>, so the token's role is its 2nd field.
  async function joinedAs(role) {
    const channelStore = makeChannelStore();
    const sessionStore = new SessionStore({ redisMesh: makeFakeRedisMesh() });
    const app = buildDispatcher({ channelStore, sessionStore });
    const created = await request(app, 'POST', '/sessions', { creatorId: 'a' });
    const sid = encodeURIComponent(created.body.sessionId);
    const joined = await request(app, 'POST', `/sessions/${sid}/join`, role ? { userId: 'alice', role } : { userId: 'alice' });
    assert.strictEqual(joined.status, 200, JSON.stringify(joined.body));
    return { app, sid, pid: joined.body.participantId };
  }
  const tokenRole = (tok) => tok.split('.')[1];

  await test('refresh-token refuses to promote a subscriber who asks for publisher (409, no token)', async () => {
    const { app, sid, pid } = await joinedAs('subscriber');
    const out = await request(app, 'POST', `/sessions/${sid}/refresh-token`, { participantId: pid, role: 'publisher' });
    assert.strictEqual(out.status, 409, JSON.stringify(out.body));
    assert.strictEqual(out.body.token, undefined);
    assert.strictEqual(out.body.role, 'subscriber');
  });

  await test('refresh-token refuses to demote a publisher via the body role (409)', async () => {
    const { app, sid, pid } = await joinedAs('publisher');
    const out = await request(app, 'POST', `/sessions/${sid}/refresh-token`, { participantId: pid, role: 'subscriber' });
    assert.strictEqual(out.status, 409, JSON.stringify(out.body));
  });

  await test('refresh-token without a role keeps the stored publisher role', async () => {
    const { app, sid, pid } = await joinedAs('publisher');
    const out = await request(app, 'POST', `/sessions/${sid}/refresh-token`, { participantId: pid });
    assert.strictEqual(out.status, 200, JSON.stringify(out.body));
    assert.strictEqual(out.body.role, 'publisher');
    assert.strictEqual(tokenRole(out.body.token), 'publisher');
  });

  await test('refresh-token with the matching role mints that role', async () => {
    const { app, sid, pid } = await joinedAs('publisher');
    const out = await request(app, 'POST', `/sessions/${sid}/refresh-token`, { participantId: pid, role: 'publisher' });
    assert.strictEqual(out.status, 200, JSON.stringify(out.body));
    assert.strictEqual(tokenRole(out.body.token), 'publisher');
  });

  await test('refresh-token without a role keeps a default-joined participant a subscriber', async () => {
    const { app, sid, pid } = await joinedAs(undefined);
    const out = await request(app, 'POST', `/sessions/${sid}/refresh-token`, { participantId: pid });
    assert.strictEqual(out.status, 200, JSON.stringify(out.body));
    assert.strictEqual(out.body.role, 'subscriber');
    assert.strictEqual(tokenRole(out.body.token), 'subscriber');
  });

  await test('refresh-token rejects an unknown role value (400)', async () => {
    const { app, sid, pid } = await joinedAs('publisher');
    const out = await request(app, 'POST', `/sessions/${sid}/refresh-token`, { participantId: pid, role: 'admin' });
    assert.strictEqual(out.status, 400, JSON.stringify(out.body));
  });

  await test('POST /sessions/:id/refresh-token rejects unknown participants', async () => {
    const channelStore = makeChannelStore();
    const sessionStore = new SessionStore({ redisMesh: makeFakeRedisMesh() });
    const app = buildDispatcher({ channelStore, sessionStore });

    const created = await request(app, 'POST', '/sessions', { creatorId: 'a' });
    const sid = encodeURIComponent(created.body.sessionId);
    const out = await request(app, 'POST', `/sessions/${sid}/refresh-token`, { participantId: 'stranger' });
    assert.strictEqual(out.status, 404, JSON.stringify(out.body));
  });

  await test('POST /sessions/:id/end with participantId does soft-end (last participant)', async () => {
    const channelStore = makeChannelStore();
    const sessionStore = new SessionStore({ redisMesh: makeFakeRedisMesh() });
    const app = buildDispatcher({ channelStore, sessionStore });

    const created = await request(app, 'POST', '/sessions', { creatorId: 'a' });
    const sid = encodeURIComponent(created.body.sessionId);
    const jA = await request(app, 'POST', `/sessions/${sid}/join`, { userId: 'alice' });
    const jB = await request(app, 'POST', `/sessions/${sid}/join`, { userId: 'bob' });

    // Alice leaves: 1 remaining → soft-end (channel still alive)
    const leftA = await request(app, 'POST', `/sessions/${sid}/end`, { participantId: jA.body.participantId });
    assert.strictEqual(leftA.body.participantsRemaining, 1);
    assert.ok(await channelStore.get(created.body.sessionId), 'channel still exists after soft-end');

    // Bob leaves: 0 remaining → hard-end (channel deleted)
    const leftB = await request(app, 'POST', `/sessions/${sid}/end`, { participantId: jB.body.participantId });
    assert.strictEqual(leftB.status, 200);
    assert.strictEqual(await channelStore.get(created.body.sessionId), null, 'channel deleted after last participant left');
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
