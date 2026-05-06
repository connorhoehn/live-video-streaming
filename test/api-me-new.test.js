'use strict';

/**
 * Tests for recently-shipped API handlers:
 *   - src/api/me/profile.js  (GET/PUT profile, GET/PUT preferences)
 *   - src/api/me/pushSubscriptions.js
 *   - src/api/sessions/feedback.js
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');

// Generate a real signed token so resolveOwnerId succeeds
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
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      if (fields && typeof fields === 'object') Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    sAdd: async (key, val) => {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(val);
    },
    sRem: async (key, val) => { const s = sets.get(key); if (s) s.delete(val); },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
    sCard: async (key) => (sets.get(key) || new Set()).size,
    sRandMember: async (key) => { const s = sets.get(key); return s && s.size ? [...s][0] : null; },
    _getSet: (key) => sets.get(key) || new Set(),
  };
}

function makeDeps() {
  const redis = mockRedis();
  return { redisMesh: { client: redis, connected: true }, _redis: redis };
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

function bearer(token) { return { Authorization: `Bearer ${token}` }; }

async function main() {
  const results = [];

  // ---- profile ----
  results.push(await run('profile: GET returns defaults when nothing stored', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/me', require('../src/api/me/profile')(deps));
    const r = await appFetch(app, 'GET', '/me/profile', { headers: bearer(userToken('user1')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(typeof r.body.displayName, 'string');
  }));

  results.push(await run('profile: PUT stores displayName and bio', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/me', require('../src/api/me/profile')(deps));
    const r = await appFetch(app, 'PUT', '/me/profile',
      { body: { displayName: 'Alice', bio: 'Hi!' }, headers: bearer(userToken('user1')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.displayName, 'Alice');
    assert.strictEqual(r.body.bio, 'Hi!');
  }));

  results.push(await run('profile: PUT rejects empty body with 400', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/me', require('../src/api/me/profile')(deps));
    const r = await appFetch(app, 'PUT', '/me/profile', { body: {}, headers: bearer(userToken('user1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('preferences: GET returns boolean fields', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/me', require('../src/api/me/profile')(deps));
    const r = await appFetch(app, 'GET', '/me/preferences', { headers: bearer(userToken('user1')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(typeof r.body.pushNotifications, 'boolean');
    assert.strictEqual(typeof r.body.emailNotifications, 'boolean');
  }));

  results.push(await run('preferences: PUT persists emailNotifications=true', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/me', require('../src/api/me/profile')(deps));
    await appFetch(app, 'PUT', '/me/preferences',
      { body: { emailNotifications: true }, headers: bearer(userToken('u2')) });
    const r = await appFetch(app, 'GET', '/me/preferences', { headers: bearer(userToken('u2')) });
    assert.strictEqual(r.body.emailNotifications, true);
  }));

  // ---- pushSubscriptions ----
  results.push(await run('push: POST stores subscription', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/push', require('../src/api/me/pushSubscriptions')(deps));
    const r = await appFetch(app, 'POST', '/push',
      { body: { endpoint: 'https://p.example/1', keys: { p256dh: 'k', auth: 'a' } },
        headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.ok, true);
  }));

  results.push(await run('push: POST deduplicates same endpoint', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/push', require('../src/api/me/pushSubscriptions')(deps));
    const sub = { endpoint: 'https://p.example/dup', keys: { p256dh: 'k', auth: 'a' } };
    await appFetch(app, 'POST', '/push', { body: sub, headers: bearer(userToken('u1')) });
    await appFetch(app, 'POST', '/push', { body: sub, headers: bearer(userToken('u1')) });
    const count = deps._redis.sCard('push:subs:u1');
    assert.ok((await count) <= 1, 'deduplicated');
  }));

  results.push(await run('push: POST rejects missing keys', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/push', require('../src/api/me/pushSubscriptions')(deps));
    const r = await appFetch(app, 'POST', '/push',
      { body: { endpoint: 'https://e.com' }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('push: DELETE removes subscription', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/push', require('../src/api/me/pushSubscriptions')(deps));
    const sub = { endpoint: 'https://p.example/del', keys: { p256dh: 'k', auth: 'a' } };
    await appFetch(app, 'POST', '/push', { body: sub, headers: bearer(userToken('u2')) });
    const r = await appFetch(app, 'DELETE', '/push',
      { body: { endpoint: sub.endpoint }, headers: bearer(userToken('u2')) });
    assert.strictEqual(r.status, 204);
  }));

  results.push(await run('push: GET vapid-public-key returns publicKey field', async () => {
    const deps = makeDeps();
    const app = express();
    app.use('/push', require('../src/api/me/pushSubscriptions')(deps));
    const r = await appFetch(app, 'GET', '/push/vapid-public-key', {});
    assert.strictEqual(r.status, 200);
    assert.ok('publicKey' in r.body);
  }));

  // ---- feedback ----
  const { postFeedback, getFeedback } = require('../src/api/sessions/feedback');

  results.push(await run('feedback: POST 201 for valid 1-5 rating', async () => {
    const deps = makeDeps();
    const app = express();
    const router = express.Router();
    router.post('/:id/feedback', express.json(), postFeedback(deps));
    app.use('/sessions', router);
    const r = await appFetch(app, 'POST', '/sessions/s1/feedback',
      { body: { rating: 4, comment: 'Great!' }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 201);
  }));

  results.push(await run('feedback: POST 400 for rating > 5', async () => {
    const deps = makeDeps();
    const app = express();
    const router = express.Router();
    router.post('/:id/feedback', express.json(), postFeedback(deps));
    app.use('/sessions', router);
    const r = await appFetch(app, 'POST', '/sessions/s1/feedback',
      { body: { rating: 6 }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('feedback: GET returns stored rating for admin', async () => {
    const deps = makeDeps();
    const app = express();
    const router = express.Router();
    router.post('/:id/feedback', express.json(), postFeedback(deps));
    router.get('/:id/feedback', getFeedback(deps));
    app.use('/sessions', router);
    await appFetch(app, 'POST', '/sessions/s2/feedback',
      { body: { rating: 5 }, headers: bearer(userToken('user1')) });
    const r = await appFetch(app, 'GET', '/sessions/s2/feedback',
      { headers: bearer(process.env.ADMIN_TOKEN || 'admin') });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.rating, 5);
  }));

  results.push(await run('feedback: GET 403 for non-admin', async () => {
    const deps = makeDeps();
    const app = express();
    const router = express.Router();
    router.get('/:id/feedback', getFeedback(deps));
    app.use('/sessions', router);
    const r = await appFetch(app, 'GET', '/sessions/s3/feedback',
      { headers: bearer('regularuser') });
    assert.strictEqual(r.status, 403);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
