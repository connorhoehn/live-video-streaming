'use strict';

/**
 * Tests for:
 *   - src/api/sessions/ads.js          (adsHandler)
 *   - src/api/sessions/analytics.js    (analyticsHandler)
 *   - src/services/analyticsCollector.js (computeSummary, recordJoin, recordLeave, etc.)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const adsHandler = require('../src/api/sessions/ads');
const analyticsHandler = require('../src/api/sessions/analytics');
const {
  recordJoin, recordLeave, recordChatMessage, recordReaction, computeSummary,
} = require('../src/services/analyticsCollector');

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
  const strings = new Map();
  const streams = new Map();
  const hlls = new Map();
  const lists = new Map();
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key); if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    hIncrBy: async (key, field, n) => {
      let m = hashes.get(key); if (!m) { m = {}; hashes.set(key, m); }
      m[field] = String((parseInt(m[field] || '0', 10) + n));
      return parseInt(m[field], 10);
    },
    set: async (key, val, _opts) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
    rPush: async (key, val) => { if (!lists.has(key)) lists.set(key, []); lists.get(key).push(val); },
    // Redis Stream mocks
    xAdd: async (key, _id, fields) => {
      if (!streams.has(key)) streams.set(key, []);
      const id = `${Date.now()}-0`;
      streams.get(key).push({ id, message: fields });
      return id;
    },
    xRange: async (key, _start, _end) => [...(streams.get(key) || [])],
    // HyperLogLog mocks (use Set for approximation)
    pfAdd: async (key, ...vals) => {
      if (!hlls.has(key)) hlls.set(key, new Set());
      const before = hlls.get(key).size;
      vals.flat().forEach(v => hlls.get(key).add(v));
      return hlls.get(key).size > before ? 1 : 0;
    },
    pfCount: async (key) => (hlls.get(key) || new Set()).size,
  };
}

function mockSessionStore(sessions = {}) {
  return { get: async (id) => sessions[id] || null };
}

function makeSession(id = 'sess1', ownerId = 'owner1', status = 'LIVE', extra = {}) {
  return { id, ownerId, status, visibility: 'public', ...extra };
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

async function main() {
  const results = [];

  // ---- ads ----
  function makeAdsApp(session = null) {
    const redis = mockRedis();
    const deps = {
      sessionStore: mockSessionStore(session ? { [session.id]: session } : {}),
      redisMesh: { client: redis, connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/ads', adsHandler(deps));
    return { app, redis };
  }

  results.push(await run('ads: POST 404 for unknown session', async () => {
    const { app } = makeAdsApp(null);
    const r = await appFetch(app, 'POST', '/sessions/nope/ads',
      { body: { creativeId: 'ad1' }, headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('ads: POST 403 for non-owner', async () => {
    const { app } = makeAdsApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/ads',
      { body: { creativeId: 'ad1', userId: 'other' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('ads: POST 400 for missing creativeId', async () => {
    const { app } = makeAdsApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/ads',
      { body: {}, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('ads: POST 202 schedules ad delivery', async () => {
    const { app } = makeAdsApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/ads',
      { body: { creativeId: 'ad1', payload: { imageUrl: 'img.png' } }, headers: admin() });
    assert.strictEqual(r.status, 202);
    assert.ok(r.body.adId, 'adId present');
    assert.ok(r.body.scheduledFor, 'scheduledFor present');
  }));

  // ---- analyticsCollector unit tests ----
  results.push(await run('analyticsCollector: recordJoin increments stream', async () => {
    const redis = mockRedis();
    await recordJoin(redis, 'sess1', { userId: 'u1', country: 'US' });
    const entries = await redis.xRange('analytics:sess1', '-', '+');
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].message.event, 'join');
  }));

  results.push(await run('analyticsCollector: computeSummary counts joins and chat', async () => {
    const redis = mockRedis();
    await recordJoin(redis, 'compute1', { userId: 'u1' });
    await recordJoin(redis, 'compute1', { userId: 'u2' });
    await recordLeave(redis, 'compute1', { userId: 'u1', watchMs: 30000 });
    await recordChatMessage(redis, 'compute1');
    await recordChatMessage(redis, 'compute1');
    await recordReaction(redis, 'compute1');

    const summary = await computeSummary(redis, 'compute1');
    assert.strictEqual(summary.sessionId, 'compute1');
    assert.strictEqual(summary.peak, 2);
    assert.strictEqual(summary.chatVolume, 2);
    assert.strictEqual(summary.reactionCount, 1);
    assert.strictEqual(summary.avgWatchTimeSec, 30);
    assert.ok(summary.computedAt);
  }));

  results.push(await run('analyticsCollector: computeSummary uses cached summary', async () => {
    const redis = mockRedis();
    const cached = { sessionId: 'cached1', peak: 99, chatVolume: 0, totalUnique: 0, computedAt: new Date().toISOString() };
    await redis.set('analytics:cached1:summary', JSON.stringify(cached));
    const summary = await computeSummary(redis, 'cached1');
    assert.strictEqual(summary.peak, 99);
  }));

  results.push(await run('analyticsCollector: pfAdd tracks unique viewers', async () => {
    const redis = mockRedis();
    await recordJoin(redis, 'uniq1', { userId: 'u1' });
    await recordJoin(redis, 'uniq1', { userId: 'u2' });
    await recordJoin(redis, 'uniq1', { userId: 'u1' }); // duplicate
    const summary = await computeSummary(redis, 'uniq1');
    assert.strictEqual(summary.totalUnique, 2);
  }));

  // ---- analytics HTTP handler ----
  function makeAnalyticsApp(session = null, redis = null) {
    const r = redis || mockRedis();
    const deps = {
      sessionStore: mockSessionStore(session ? { [session.id]: session } : {}),
      redisMesh: { client: r, connected: true },
    };
    const app = express();
    app.get('/sessions/:id/analytics', analyticsHandler(deps));
    return { app, redis: r };
  }

  results.push(await run('analytics: GET 404 for unknown session', async () => {
    const { app } = makeAnalyticsApp(null);
    const r = await appFetch(app, 'GET', '/sessions/nope/analytics', { headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('analytics: GET 403 for non-owner', async () => {
    const { app } = makeAnalyticsApp(makeSession('sess1', 'owner1'));
    const r = await appFetch(app, 'GET', '/sessions/sess1/analytics?userId=other', {});
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('analytics: GET 200 returns summary for admin', async () => {
    const redis = mockRedis();
    await recordJoin(redis, 'sess1', { userId: 'u1' });
    const { app } = makeAnalyticsApp(makeSession(), redis);
    const r = await appFetch(app, 'GET', '/sessions/sess1/analytics', { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.sessionId, 'sess1');
    assert.ok(typeof r.body.peak === 'number');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
