'use strict';

/**
 * Tests for follow routes and QoE history endpoint:
 *   - src/api/users/follow.js  (POST/DELETE follow, GET followers/following)
 *   - src/api/me/qoeHistory.js (GET qoe-history with sessionStore + redis)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');
const { followRoutes } = require('../src/api/users/follow');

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
  return {
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
  };
}

// Mock followService backed by in-memory Maps
function mockFollowService() {
  const followers = new Map(); // targetId -> Set<followerId>
  const following = new Map(); // followerId -> Set<targetId>
  return {
    follow: async (followerId, targetId) => {
      if (followerId === targetId) {
        const e = new Error('cannot follow yourself');
        e.code = 'SELF_FOLLOW';
        throw e;
      }
      if (!followers.has(targetId)) followers.set(targetId, new Set());
      if (!following.has(followerId)) following.set(followerId, new Set());
      const isNew = !followers.get(targetId).has(followerId);
      followers.get(targetId).add(followerId);
      following.get(followerId).add(targetId);
      return isNew;
    },
    unfollow: async (followerId, targetId) => {
      followers.get(targetId)?.delete(followerId);
      following.get(followerId)?.delete(targetId);
    },
    getFollowers: async (targetId) => [...(followers.get(targetId) || [])],
    getFollowing: async (followerId) => [...(following.get(followerId) || [])],
  };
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

function makeFollowApp(followService) {
  const app = express();
  const deps = { followService };
  app.use('/users/:id', followRoutes(deps));
  return app;
}

async function main() {
  const results = [];

  // ---- follow routes ----
  results.push(await run('follow: POST 401 without auth', async () => {
    const svc = mockFollowService();
    const app = makeFollowApp(svc);
    const r = await appFetch(app, 'POST', '/users/target1/follow', {});
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('follow: POST 400 for self-follow', async () => {
    const svc = mockFollowService();
    const app = makeFollowApp(svc);
    const r = await appFetch(app, 'POST', '/users/u1/follow',
      { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
    assert.ok(r.body.error);
  }));

  results.push(await run('follow: POST 201 on first follow', async () => {
    const svc = mockFollowService();
    const app = makeFollowApp(svc);
    const r = await appFetch(app, 'POST', '/users/creator/follow',
      { headers: bearer(userToken('fan1')) });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.following, true);
  }));

  results.push(await run('follow: POST 200 on re-follow (idempotent)', async () => {
    const svc = mockFollowService();
    const app = makeFollowApp(svc);
    await appFetch(app, 'POST', '/users/creator/follow',
      { headers: bearer(userToken('fan2')) });
    const r = await appFetch(app, 'POST', '/users/creator/follow',
      { headers: bearer(userToken('fan2')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.following, true);
  }));

  results.push(await run('follow: DELETE returns {following:false}', async () => {
    const svc = mockFollowService();
    const app = makeFollowApp(svc);
    await appFetch(app, 'POST', '/users/creator/follow',
      { headers: bearer(userToken('fan3')) });
    const r = await appFetch(app, 'DELETE', '/users/creator/follow',
      { headers: bearer(userToken('fan3')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.following, false);
  }));

  results.push(await run('follow: GET /followers returns list', async () => {
    const svc = mockFollowService();
    const app = makeFollowApp(svc);
    await svc.follow('fan1', 'creator');
    await svc.follow('fan2', 'creator');
    const r = await appFetch(app, 'GET', '/users/creator/followers', {});
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.followers));
    assert.strictEqual(r.body.followers.length, 2);
    assert.strictEqual(typeof r.body.total, 'number');
    assert.strictEqual(r.body.total, 2);
  }));

  results.push(await run('follow: GET /following returns list', async () => {
    const svc = mockFollowService();
    const app = makeFollowApp(svc);
    await svc.follow('superfan', 'a');
    await svc.follow('superfan', 'b');
    await svc.follow('superfan', 'c');
    const r = await appFetch(app, 'GET', '/users/superfan/following', {});
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.following));
    assert.strictEqual(r.body.following.length, 3);
  }));

  results.push(await run('follow: GET /followers cursor pagination', async () => {
    const svc = mockFollowService();
    const app = makeFollowApp(svc);
    for (let i = 1; i <= 5; i++) await svc.follow(`fan${i}`, 'creator');
    // Page 1: limit=2
    const r1 = await appFetch(app, 'GET', '/users/creator/followers?limit=2', {});
    assert.strictEqual(r1.body.followers.length, 2);
    assert.ok(r1.body.nextCursor, 'has next cursor');
    // Page 2: continue from cursor
    const r2 = await appFetch(app, 'GET', `/users/creator/followers?limit=2&cursor=${r1.body.nextCursor}`, {});
    assert.strictEqual(r2.body.followers.length, 2);
    // Ensure no overlap
    const p1 = new Set(r1.body.followers);
    assert.ok(!r2.body.followers.some(f => p1.has(f)), 'no overlap between pages');
  }));

  // ---- qoeHistory ----
  const qoeHistoryHandler = require('../src/api/me/qoeHistory');

  results.push(await run('qoeHistory: GET 401 without auth', async () => {
    const redis = mockRedis();
    const app = express();
    app.get('/me/qoe-history', qoeHistoryHandler({
      redisMesh: { client: redis },
      sessionStore: { listByOwner: async () => [] },
    }));
    const r = await appFetch(app, 'GET', '/me/qoe-history', {});
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('qoeHistory: GET 200 empty when no sessions', async () => {
    const redis = mockRedis();
    const app = express();
    app.get('/me/qoe-history', qoeHistoryHandler({
      redisMesh: { client: redis },
      sessionStore: { listByOwner: async () => [] },
    }));
    const r = await appFetch(app, 'GET', '/me/qoe-history',
      { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, []);
  }));

  results.push(await run('qoeHistory: GET returns QoE data for BROADCAST sessions', async () => {
    const redis = mockRedis();
    const sessionId = 'sess123';
    await redis.hSet(`qoe:session:${sessionId}`, {
      ownerId: 'u1', avgBitrateBps: '2500000', droppedFrames: '3',
      rttMs: '42.5', peakViewers: '150',
    });
    const now = new Date().toISOString();
    const app = express();
    app.get('/me/qoe-history', qoeHistoryHandler({
      redisMesh: { client: redis },
      sessionStore: {
        listByOwner: async () => [{
          id: sessionId, title: 'My Stream',
          startedAt: now, endedAt: now, sessionType: 'BROADCAST',
        }],
      },
    }));
    const r = await appFetch(app, 'GET', '/me/qoe-history',
      { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.length, 1);
    assert.strictEqual(r.body[0].sessionId, sessionId);
    assert.strictEqual(r.body[0].avgBitrateBps, 2500000);
    assert.strictEqual(r.body[0].peakViewers, 150);
  }));

  results.push(await run('qoeHistory: GET filters out non-BROADCAST sessions', async () => {
    const redis = mockRedis();
    const now = new Date().toISOString();
    const app = express();
    app.get('/me/qoe-history', qoeHistoryHandler({
      redisMesh: { client: redis },
      sessionStore: {
        listByOwner: async () => [
          { id: 's1', startedAt: now, sessionType: 'BROADCAST' },
          { id: 's2', startedAt: now, sessionType: 'HANGOUT' },
        ],
      },
    }));
    const r = await appFetch(app, 'GET', '/me/qoe-history',
      { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.length, 1);
    assert.strictEqual(r.body[0].sessionId, 's1');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
