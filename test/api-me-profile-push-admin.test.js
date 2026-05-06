'use strict';

/**
 * Tests for:
 *   - src/api/me/pushSubscriptions.js  (GET vapid-key, POST, DELETE)
 *   - src/api/me/profile.js            (GET/PUT profile, GET/PUT preferences)
 *   - src/api/admin/auditLog.js        (GET 403/200)
 *   - src/api/admin/reports.js         (GET 401/200, POST resolve)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');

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
  const strings = new Map();
  const lists = new Map();
  const streams = new Map();
  let streamSeq = 0;
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key); if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    hGet: async (key, field) => (hashes.get(key) || {})[field] || null,
    set: async (key, val) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
    sAdd: async (key, val) => { if (!sets.has(key)) sets.set(key, new Set()); sets.get(key).add(val); },
    sRem: async (key, val) => { const s = sets.get(key); if (s) s.delete(val); },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
    sCard: async (key) => (sets.get(key) || new Set()).size,
    sRandMember: async (key) => { const s = [...(sets.get(key) || new Set())]; return s[0] || null; },
    lPush: async (key, val) => { if (!lists.has(key)) lists.set(key, []); lists.get(key).unshift(val); return lists.get(key).length; },
    lRange: async (key, start, end) => { const l = lists.get(key) || []; return l.slice(start, end + 1); },
    xAdd: async (key, _id, fields) => {
      if (!streams.has(key)) streams.set(key, []);
      const id = `${Date.now()}-${++streamSeq}`;
      streams.get(key).push({ id, message: { ...fields } });
      return id;
    },
    xRevRange: async (key, start, end, _opts) => [...(streams.get(key) || [])].reverse(),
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

const ADMIN = process.env.ADMIN_TOKEN || 'admin';
function admin() { return { Authorization: `Bearer ${ADMIN}` }; }
function bearer(tok) { return { Authorization: `Bearer ${tok}` }; }

async function main() {
  const results = [];

  // ---- pushSubscriptions ----
  function makePushApp(redis) {
    const app = express();
    app.use('/me/push-subscriptions', require('../src/api/me/pushSubscriptions')({ redisMesh: { client: redis } }));
    return app;
  }

  results.push(await run('pushSubs: GET vapid-public-key returns key', async () => {
    const redis = mockRedis();
    const app = makePushApp(redis);
    const r = await appFetch(app, 'GET', '/me/push-subscriptions/vapid-public-key', {});
    assert.strictEqual(r.status, 200);
    assert.ok('publicKey' in r.body);
  }));

  results.push(await run('pushSubs: POST 401 without auth', async () => {
    const redis = mockRedis();
    const app = makePushApp(redis);
    const r = await appFetch(app, 'POST', '/me/push-subscriptions',
      { body: { endpoint: 'https://push.example.com', keys: { p256dh: 'abc', auth: 'def' } } });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('pushSubs: POST 400 for missing endpoint', async () => {
    const redis = mockRedis();
    const app = makePushApp(redis);
    const r = await appFetch(app, 'POST', '/me/push-subscriptions',
      { body: { keys: { p256dh: 'a', auth: 'b' } }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('pushSubs: POST 201 stores subscription', async () => {
    const redis = mockRedis();
    const app = makePushApp(redis);
    const r = await appFetch(app, 'POST', '/me/push-subscriptions',
      { body: { endpoint: 'https://push.example.com/sub1', keys: { p256dh: 'p256', auth: 'authkey' } },
        headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.ok, true);
  }));

  results.push(await run('pushSubs: DELETE 401 without auth', async () => {
    const redis = mockRedis();
    const app = makePushApp(redis);
    const r = await appFetch(app, 'DELETE', '/me/push-subscriptions',
      { body: { endpoint: 'https://push.example.com/sub1' } });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('pushSubs: DELETE 204 removes subscription', async () => {
    const redis = mockRedis();
    const userId = 'deluser1';
    await redis.sAdd(`push:subs:${userId}`, JSON.stringify({ endpoint: 'https://push.example.com/sub2', keys: {} }));
    const app = makePushApp(redis);
    const r = await appFetch(app, 'DELETE', '/me/push-subscriptions',
      { body: { endpoint: 'https://push.example.com/sub2' }, headers: bearer(userToken(userId)) });
    assert.strictEqual(r.status, 204);
  }));

  // ---- profile ----
  function makeProfileApp(redis) {
    const app = express();
    app.use('/me', require('../src/api/me/profile')({ redisMesh: { client: redis } }));
    return app;
  }

  results.push(await run('profile: GET /profile 401 without auth', async () => {
    const redis = mockRedis();
    const app = makeProfileApp(redis);
    const r = await appFetch(app, 'GET', '/me/profile', {});
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('profile: GET /profile 200 returns fields', async () => {
    const redis = mockRedis();
    await redis.hSet('user:profile:u1', { displayName: 'Alice', bio: 'Streamer' });
    const app = makeProfileApp(redis);
    const r = await appFetch(app, 'GET', '/me/profile', { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.displayName, 'Alice');
    assert.strictEqual(r.body.bio, 'Streamer');
  }));

  results.push(await run('profile: PUT /profile 400 for no valid fields', async () => {
    const redis = mockRedis();
    const app = makeProfileApp(redis);
    const r = await appFetch(app, 'PUT', '/me/profile',
      { body: { foo: 'bar' }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('profile: PUT /profile 200 updates displayName', async () => {
    const redis = mockRedis();
    const app = makeProfileApp(redis);
    const r = await appFetch(app, 'PUT', '/me/profile',
      { body: { displayName: 'Bob', bio: 'New bio' }, headers: bearer(userToken('u2')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.displayName, 'Bob');
  }));

  results.push(await run('profile: GET /preferences 200 returns defaults', async () => {
    const redis = mockRedis();
    const app = makeProfileApp(redis);
    const r = await appFetch(app, 'GET', '/me/preferences', { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(typeof r.body.emailNotifications, 'boolean');
    assert.strictEqual(typeof r.body.pushNotifications, 'boolean');
  }));

  results.push(await run('profile: PUT /preferences 200 updates prefs', async () => {
    const redis = mockRedis();
    const app = makeProfileApp(redis);
    const r = await appFetch(app, 'PUT', '/me/preferences',
      { body: { emailNotifications: true, pushNotifications: false }, headers: bearer(userToken('u3')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.emailNotifications, true);
    assert.strictEqual(r.body.pushNotifications, false);
  }));

  // ---- admin/auditLog ----
  function makeAuditLogApp(redis) {
    const app = express();
    app.get('/admin/audit-log', require('../src/api/admin/auditLog')({ redisMesh: { client: redis } }));
    return app;
  }

  results.push(await run('admin auditLog: GET 403 for non-admin', async () => {
    const redis = mockRedis();
    const app = makeAuditLogApp(redis);
    const r = await appFetch(app, 'GET', '/admin/audit-log', { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('admin auditLog: GET 200 returns entries', async () => {
    const redis = mockRedis();
    await redis.xAdd('audit-log', '*', { actorId: 'u1', actionType: 'session.ended', sessionId: 's1', targetId: '', details: '{}', ts: String(Date.now()) });
    const app = makeAuditLogApp(redis);
    const r = await appFetch(app, 'GET', '/admin/audit-log', { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.entries));
    assert.ok(r.body.entries.some(e => e.actionType === 'session.ended'));
  }));

  // ---- admin/reports ----
  function makeReportsApp(redis) {
    const app = express();
    app.use('/admin/reports', require('../src/api/admin/reports')({ redisMesh: { client: redis } }));
    return app;
  }

  results.push(await run('admin reports: GET 401 for non-admin', async () => {
    const redis = mockRedis();
    const app = makeReportsApp(redis);
    const r = await appFetch(app, 'GET', '/admin/reports', { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('admin reports: GET 200 returns empty reports', async () => {
    const redis = mockRedis();
    const app = makeReportsApp(redis);
    const r = await appFetch(app, 'GET', '/admin/reports', { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.reports));
  }));

  results.push(await run('admin reports: POST resolve 400 for invalid action', async () => {
    const redis = mockRedis();
    const app = makeReportsApp(redis);
    const r = await appFetch(app, 'POST', '/admin/reports/rpt_123/resolve',
      { body: { action: 'invalid', sessionId: 's1' }, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('admin reports: POST resolve 404 for unknown report', async () => {
    const redis = mockRedis();
    const app = makeReportsApp(redis);
    const r = await appFetch(app, 'POST', '/admin/reports/rpt_notexist/resolve',
      { body: { action: 'dismiss', sessionId: 's1' }, headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('admin reports: POST resolve 200 dismisses report', async () => {
    const redis = mockRedis();
    const reportId = 'rpt_test1';
    await redis.hSet(`report:sess1:${reportId}`, { id: reportId, status: 'pending', msgId: 'msg1', reportedUserId: 'u2' });
    const app = makeReportsApp(redis);
    const r = await appFetch(app, 'POST', `/admin/reports/${reportId}/resolve`,
      { body: { action: 'dismiss', sessionId: 'sess1' }, headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(r.body.action, 'dismiss');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
