'use strict';

/**
 * Tests for session handlers with zero prior coverage:
 *   - src/api/sessions/clips.js           (postLiveClip, listSessionClips)
 *   - src/api/sessions/recordingUrl.js    (getRecordingDownloadUrl, signDownloadToken)
 *   - src/api/sessions/recordingManifest.js (getRecordingManifest)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');
const { postLiveClip, listSessionClips } = require('../src/api/sessions/clips');
const { getRecordingDownloadUrl, signDownloadToken } = require('../src/api/sessions/recordingUrl');
const { getRecordingManifest } = require('../src/api/sessions/recordingManifest');

function userToken(userId) {
  return pt.signChat({ arn: 'arn:test', userId, capabilities: ['SEND_MESSAGE'] });
}

async function run(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function mockRedis() {
  const hashes = new Map();
  const sets = new Map();
  const lists = new Map();
  const sortedSets = new Map();
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key); if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    sAdd: async (key, val) => {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(val);
    },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
    lPush: async (key, val) => {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).unshift(val);
      return lists.get(key).length;
    },
    lTrim: async () => {},
    zAdd: async (key, entry) => {
      if (!sortedSets.has(key)) sortedSets.set(key, []);
      sortedSets.get(key).push(entry);
    },
  };
}

function mockSessionStore(sessions = {}) {
  return { get: async (id) => sessions[id] || null };
}

function makeSession(id = 'sess1', ownerId = 'owner1', status = 'LIVE', visibility = 'public', extra = {}) {
  return { id, ownerId, status, visibility, title: `Session ${id}`, ...extra };
}

function appFetch(app, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const bodyStr = body !== undefined ? JSON.stringify(body) : null;
      const reqHeaders = {
        'Content-Type': 'application/json',
        ...(bodyStr ? { 'Content-Length': String(Buffer.byteLength(bodyStr)) } : {}),
        ...headers,
      };
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: reqHeaders }, res => {
        let data = '';
        res.on('data', d => { data += d; });
        res.on('end', () => {
          server.close();
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      });
      req.on('error', err => { server.close(); reject(err); });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  });
}

const ADMIN = process.env.ADMIN_TOKEN || 'admin';
function admin() { return { Authorization: `Bearer ${ADMIN}` }; }
function bearer(tok) { return { Authorization: `Bearer ${tok}` }; }

async function main() {
  const results = [];

  // ---- clips ----
  function makeClipApp(session = null) {
    const redis = mockRedis();
    const deps = {
      sessionStore: mockSessionStore(session ? { [session.id]: session } : {}),
      redisMesh: { client: redis, connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/clips/live', postLiveClip(deps));
    app.get('/sessions/:id/clips', listSessionClips(deps));
    return { app, redis };
  }

  results.push(await run('clips: POST 404 for unknown session', async () => {
    const { app } = makeClipApp(null);
    const r = await appFetch(app, 'POST', '/sessions/nope/clips/live',
      { body: {}, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('clips: POST 409 when session not LIVE', async () => {
    const { app } = makeClipApp(makeSession('sess1', 'o1', 'ENDED'));
    const r = await appFetch(app, 'POST', '/sessions/sess1/clips/live',
      { body: {}, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 409);
  }));

  results.push(await run('clips: POST 401 without auth', async () => {
    const { app } = makeClipApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/clips/live', { body: {} });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('clips: POST 202 creates pending clip', async () => {
    // Use unique sessionId + userId to avoid hitting the in-memory rate-limit Map
    const sessionId = `cliptest_${Date.now()}`;
    const userId = `clipuser_${Date.now()}`;
    const session = makeSession(sessionId, 'owner1', 'LIVE');
    const { app } = makeClipApp(session);
    const r = await appFetch(app, 'POST', `/sessions/${sessionId}/clips/live`,
      { body: {}, headers: bearer(userToken(userId)) });
    assert.strictEqual(r.status, 202);
    assert.ok(r.body.clipId.startsWith('clip_'));
    assert.strictEqual(r.body.status, 'pending');
  }));

  results.push(await run('clips: POST 429 rate-limited after first clip', async () => {
    const sessionId = `ratelimit_${Date.now()}`;
    const userId = `rl_user_${Date.now()}`;
    const session = makeSession(sessionId, 'owner1', 'LIVE');
    const { app } = makeClipApp(session);
    // First clip succeeds
    const r1 = await appFetch(app, 'POST', `/sessions/${sessionId}/clips/live`,
      { body: {}, headers: bearer(userToken(userId)) });
    assert.strictEqual(r1.status, 202);
    // Second clip immediately → 429
    const r2 = await appFetch(app, 'POST', `/sessions/${sessionId}/clips/live`,
      { body: {}, headers: bearer(userToken(userId)) });
    assert.strictEqual(r2.status, 429);
  }));

  results.push(await run('clips: GET 404 for unknown session', async () => {
    const { app } = makeClipApp(null);
    const r = await appFetch(app, 'GET', '/sessions/nope/clips', {});
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('clips: GET 200 returns empty list', async () => {
    const { app } = makeClipApp(makeSession());
    const r = await appFetch(app, 'GET', '/sessions/sess1/clips', {});
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.clips));
  }));

  // ---- signDownloadToken ----
  results.push(await run('signDownloadToken: returns token and expiresAt', () => {
    const { token, expiresAt } = signDownloadToken('sess1', 'mp4', 'test-secret');
    assert.ok(token.includes('.'), 'token has signature');
    assert.ok(typeof expiresAt === 'number');
    assert.ok(expiresAt > Math.floor(Date.now() / 1000));
  }));

  // ---- getRecordingDownloadUrl ----
  function makeRecordingUrlApp(session = null, redis = null, extra = {}) {
    const r = redis || mockRedis();
    const deps = {
      sessionStore: mockSessionStore(session ? { [session.id]: session } : {}),
      redisMesh: { client: r, connected: true },
      ...extra,
    };
    const app = express();
    app.get('/sessions/:id/recording-download-url', getRecordingDownloadUrl(deps));
    return { app, redis: r };
  }

  results.push(await run('recordingUrl: GET 404 for unknown session', async () => {
    const { app } = makeRecordingUrlApp(null);
    const r = await appFetch(app, 'GET', '/sessions/nope/recording-download-url', { headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('recordingUrl: GET 403 for private session non-owner', async () => {
    const session = makeSession('sess1', 'owner1', 'ENDED', 'private');
    const { app } = makeRecordingUrlApp(session);
    const r = await appFetch(app, 'GET', '/sessions/sess1/recording-download-url',
      { headers: { Authorization: 'Bearer nobody' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('recordingUrl: GET 404 when recording not available', async () => {
    const redis = mockRedis();
    const session = makeSession('sess1', 'owner1', 'ENDED', 'public');
    const { app } = makeRecordingUrlApp(session, redis);
    const r = await appFetch(app, 'GET', '/sessions/sess1/recording-download-url', {});
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('recordingUrl: GET 200 returns signed url when available', async () => {
    const redis = mockRedis();
    await redis.hSet('recording:sess1', { status: 'available', mp4Key: 'recordings/sess1.mp4' });
    const session = makeSession('sess1', 'owner1', 'ENDED', 'public');
    const { app } = makeRecordingUrlApp(session, redis);
    const r = await appFetch(app, 'GET', '/sessions/sess1/recording-download-url?format=mp4', {});
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.url, 'url present');
    assert.strictEqual(r.body.format, 'mp4');
  }));

  // ---- getRecordingManifest ----
  function makeManifestApp(session = null, redis = null) {
    const r = redis || mockRedis();
    const deps = {
      sessionStore: mockSessionStore(session ? { [session.id]: session } : {}),
      redisMesh: { client: r, connected: true },
    };
    const app = express();
    app.get('/sessions/:id/recording', getRecordingManifest(deps));
    return { app, redis: r };
  }

  results.push(await run('recordingManifest: GET 404 for unknown session', async () => {
    const { app } = makeManifestApp(null);
    const r = await appFetch(app, 'GET', '/sessions/nope/recording', { headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('recordingManifest: GET 200 {status:pending} when no recording', async () => {
    const session = makeSession('sess1', 'owner1', 'ENDED', 'public');
    const { app } = makeManifestApp(session);
    const r = await appFetch(app, 'GET', '/sessions/sess1/recording', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, 'pending');
  }));

  results.push(await run('recordingManifest: GET 200 available returns manifest fields', async () => {
    const redis = mockRedis();
    await redis.hSet('recording:sess1', {
      status: 'available', mp4Key: 'recordings/sess1.mp4',
      posterKey: 'thumbnails/sess1.jpg',
    });
    const session = makeSession('sess1', 'owner1', 'ENDED', 'public');
    const { app } = makeManifestApp(session, redis);
    const r = await appFetch(app, 'GET', '/sessions/sess1/recording', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, 'available');
    assert.ok(r.body.mp4Url, 'mp4Url present');
    assert.ok(r.body.posterUrl, 'posterUrl present');
  }));

  results.push(await run('recordingManifest: GET 200 failed returns error', async () => {
    const redis = mockRedis();
    await redis.hSet('recording:sess1', { status: 'failed', error: 'ffmpeg crash' });
    const session = makeSession('sess1', 'owner1', 'ENDED', 'public');
    const { app } = makeManifestApp(session, redis);
    const r = await appFetch(app, 'GET', '/sessions/sess1/recording', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, 'failed');
    assert.strictEqual(r.body.error, 'ffmpeg crash');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
