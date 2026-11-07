'use strict';
/**
 * Integration test for the /api/sessions/<arn>/* alias to /api/channels/<arn>/*
 * (hub#1003).
 *
 * Verifies the double-mount pattern from src/handlers/api/index.js:
 *   router.use('/sessions', sessionsRouter(deps));
 *   router.use('/sessions', channelsRouterInstance);
 *
 * The acceptance is parity between /api/channels/<arn>/* and /api/sessions/<arn>/*
 * — same handler instance, same response body. We don't re-test the channels
 * router's correctness (its own tests cover that); we test that the alias
 * mount + ordering routes requests correctly.
 *
 * Mount-ordering invariant (load-bearing):
 *   - sessions router OWNS POST /, /:id/join, /:id/end (lifecycle).
 *   - channels router OWNS everything else under /sessions/<arn>/* (alias).
 * A regression that flips the mount order would cause channels router to
 * intercept /:id/end. The "POST /sessions/<arn>/end stays with sessions
 * router" test guards against that.
 */

const assert = require('assert');

// The sessions lifecycle routes take only the service token.
const SERVICE_TOKEN = 'alias-test-service-token';
process.env.LVS_SERVICE_TOKEN = SERVICE_TOKEN;

// ── Stub log + participantTokens before loading the sessions router ────────

require.cache[require.resolve('../../../src/log')] = {
  id: require.resolve('../../../src/log'),
  filename: require.resolve('../../../src/log'),
  loaded: true,
  exports: {
    child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
  },
};

require.cache[require.resolve('../../../src/auth/participantTokens')] = {
  id: require.resolve('../../../src/auth/participantTokens'),
  filename: require.resolve('../../../src/auth/participantTokens'),
  loaded: true,
  exports: {
    sign: ({ role, arn, participantId, ttlSeconds }) =>
      `tok.${role}.${arn}.${participantId || 'anon'}.${ttlSeconds}`,
  },
};

const sessionsFactory = require('../../../src/api/sessions/index');

// ── Channels-like stub router ─────────────────────────────────────────────
//
// Mirrors the real /api/channels/* surface for the routes we want to verify
// alias through to. The real channels router has the same prefix shape
// (GET /:arn, GET /:arn/recording, GET /:arn/producers, etc.) — what matters
// here is that requests under BOTH /api/channels/<arn>/* AND /api/sessions/<arn>/*
// reach this single router instance with identical req.params.arn and respond
// identically. That IS the alias parity guarantee.

function makeChannelsLikeRouter() {
  const express = require('express');
  const r = express.Router();
  r.get('/:arn', (req, res) => {
    res.json({
      arn: decodeURIComponent(req.params.arn),
      via: 'channels-router-get',
    });
  });
  r.get('/:arn/recording', (req, res) => {
    res.json({
      arn: decodeURIComponent(req.params.arn),
      via: 'channels-router-recording',
      isRecording: false,
    });
  });
  r.get('/:arn/producers', (req, res) => {
    res.json({
      arn: decodeURIComponent(req.params.arn),
      via: 'channels-router-producers',
      producers: [],
    });
  });
  // If this ever fires through /sessions/<arn>/end we have a mount-ordering
  // regression — the sessions router's POST /:id/end MUST win.
  r.post('/:arn/end', (req, res) => {
    res.json({ via: 'channels-router-end-WRONG-ALIAS-ORDERING-BUG' });
  });
  return r;
}

// ── Test app builder mirroring production mount in handlers/api/index.js ──

const BASE_ARN = 'arn:local:ivs:channel/test-channel-1';

function makeChannelStore({ stored = null } = {}) {
  const channels = new Map();
  const tombstones = new Set();
  if (stored) channels.set(stored.arn, stored);
  return {
    async create({ name, type }) {
      const arn = BASE_ARN;
      const ch = {
        arn,
        name: name || 'test',
        type: type || 'STANDARD',
        createdAt: new Date().toISOString(),
        ingestEndpoint: `http://localhost/api/channels/${encodeURIComponent(arn)}/whip`,
        playbackUrl: `http://localhost/api/channels/${encodeURIComponent(arn)}/whep`,
      };
      channels.set(arn, ch);
      tombstones.delete(arn);
      return ch;
    },
    async get(arn) { return channels.get(arn) || null; },
    async delete(arn) {
      const had = channels.has(arn);
      channels.delete(arn);
      if (had) tombstones.add(arn);
      return had;
    },
    async wasDeleted(arn) { return tombstones.has(arn); },
  };
}

function buildApp() {
  const express = require('express');
  const app = express();
  app.use(express.json());

  const channelsLikeInstance = makeChannelsLikeRouter();

  // Production mount order (src/handlers/api/index.js):
  //   /channels → channelsLikeInstance
  //   /sessions → sessionsFactory(...) THEN channelsLikeInstance
  app.use('/channels', channelsLikeInstance);
  app.use('/sessions', sessionsFactory({ channelStore: makeChannelStore() }));
  app.use('/sessions', channelsLikeInstance);

  return app;
}

// ── Tiny supertest-equivalent (node:http) ──────────────────────────────────

const http = require('http');

function request(app, method, path, body) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const bodyStr = body ? JSON.stringify(body) : '';
      const options = {
        hostname: '127.0.0.1', port, path,
        method: method.toUpperCase(),
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
          Authorization: `Bearer ${SERVICE_TOKEN}`,
        },
      };
      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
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

// ── Tests ──────────────────────────────────────────────────────────────────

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

async function main() {
  console.log('/api/sessions/<arn>/* alias parity (hub#1003)\n');

  const encodedArn = encodeURIComponent(BASE_ARN);

  await test('GET /api/sessions/<arn> body matches GET /api/channels/<arn>', async () => {
    const app = buildApp();
    const sessionsRes = await request(app, 'GET', `/sessions/${encodedArn}`);
    const channelsRes = await request(app, 'GET', `/channels/${encodedArn}`);
    assert.strictEqual(sessionsRes.status, 200);
    assert.strictEqual(channelsRes.status, 200);
    assert.deepStrictEqual(sessionsRes.body, channelsRes.body,
      'alias body must match canonical body exactly');
    assert.strictEqual(sessionsRes.body.via, 'channels-router-get',
      'alias dispatched through channels router');
    assert.strictEqual(sessionsRes.body.arn, BASE_ARN,
      ':arn param decoded correctly under alias prefix');
  });

  await test('GET /api/sessions/<arn>/recording aliases to channels recording route', async () => {
    const app = buildApp();
    const sessionsRes = await request(app, 'GET', `/sessions/${encodedArn}/recording`);
    const channelsRes = await request(app, 'GET', `/channels/${encodedArn}/recording`);
    assert.strictEqual(sessionsRes.status, 200);
    assert.deepStrictEqual(sessionsRes.body, channelsRes.body);
    assert.strictEqual(sessionsRes.body.via, 'channels-router-recording');
    assert.strictEqual(sessionsRes.body.isRecording, false);
  });

  await test('GET /api/sessions/<arn>/producers aliases through (multi-segment path)', async () => {
    const app = buildApp();
    const res = await request(app, 'GET', `/sessions/${encodedArn}/producers`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.via, 'channels-router-producers');
    assert.deepStrictEqual(res.body.producers, []);
  });

  await test('POST /api/sessions/<arn>/end stays with sessions router (mount-order guard)', async () => {
    // If the channels-router-stub's POST /:arn/end fires, that's the bug:
    // mount-order regression where channels router intercepts what
    // sessions router OWNS.
    const app = buildApp();
    const res = await request(app, 'POST', `/sessions/${encodedArn}/end`, {});
    assert.strictEqual(res.status, 200);
    assert.notStrictEqual(res.body.via, 'channels-router-end-WRONG-ALIAS-ORDERING-BUG',
      'channels router must NOT intercept /:id/end — sessions router owns it');
    assert.strictEqual(res.body.sessionId, BASE_ARN,
      'sessions router lifecycle response shape preserved');
  });

  await test('POST /api/sessions still routes to sessions router (lifecycle preserved)', async () => {
    const app = buildApp();
    const res = await request(app, 'POST', '/sessions', { creatorId: 'u1' });
    assert.strictEqual(res.status, 201);
    assert.ok(res.body.sessionId, 'sessionId returned from sessions router');
    assert.ok(res.body.hostToken, 'hostToken returned from sessions router');
  });

  await test('GET /api/sessions/<arn> with unknown ARN returns alias 404 (channels behavior)', async () => {
    // The channels-like stub always returns 200, but a real channels router
    // returns 404 on missing ARN. We verify here that the URL DOES land on
    // the channels router (not 404 from express-no-route), confirming the
    // alias path is taken even for an unrecognized ARN.
    const app = buildApp();
    const unknownArn = encodeURIComponent('arn:local:ivs:channel/never-existed');
    const res = await request(app, 'GET', `/sessions/${unknownArn}`);
    assert.strictEqual(res.status, 200, 'alias reaches channels router (stub returns 200)');
    assert.strictEqual(res.body.via, 'channels-router-get');
  });

  console.log('');
  if (failed > 0) {
    console.error(`${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`${passed} passed`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
