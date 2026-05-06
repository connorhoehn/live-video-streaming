'use strict';

/**
 * Tests for social me-API endpoints and their backing services:
 *   - src/services/blockListService.js
 *   - src/api/me/blocks.js
 *   - src/services/notificationService.js
 *   - src/api/me/notifications.js
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');
const { blockUser, unblockUser, isBlocked, listBlocked } = require('../src/services/blockListService');
const { createNotification, listNotifications, markRead, markAllRead, unreadCount } = require('../src/services/notificationService');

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
  const sets = new Map();
  const sortedSets = new Map();

  return {
    sAdd: async (key, ...vals) => {
      if (!sets.has(key)) sets.set(key, new Set());
      const s = sets.get(key);
      const items = vals.flat();
      for (const v of items) s.add(v);
    },
    sRem: async (key, ...vals) => {
      const s = sets.get(key);
      if (!s) return;
      const items = vals.flat();
      for (const v of items) s.delete(v);
    },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
    sIsMember: async (key, val) => (sets.get(key) || new Set()).has(val),
    sCard: async (key) => (sets.get(key) || new Set()).size,
    del: async (key) => {
      sets.delete(key);
      sortedSets.delete(key);
    },
    zAdd: async (key, entry) => {
      if (!sortedSets.has(key)) sortedSets.set(key, []);
      sortedSets.get(key).push(entry);
      sortedSets.get(key).sort((a, b) => a.score - b.score);
    },
    zRemRangeByRank: async () => {},
    zRangeByScoreWithScores: async (key, min, max, opts) => {
      const entries = sortedSets.get(key) || [];
      const maxScore = max === '+inf' ? Infinity : parseFloat(max);
      const filtered = entries.filter(e => e.score <= maxScore);
      const count = opts && opts.LIMIT ? opts.LIMIT.count : filtered.length;
      return filtered.slice().reverse().slice(0, count);
    },
  };
}

function makeDeps(redis) {
  return { redisMesh: { client: redis, connected: true } };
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

  // ---- blockListService unit ----
  results.push(await run('blockListService: blockUser / isBlocked', async () => {
    const redis = mockRedis();
    await blockUser(redis, 'alice', 'bob');
    const blocked = await isBlocked(redis, 'alice', 'bob');
    assert.strictEqual(blocked, true);
  }));

  results.push(await run('blockListService: unblockUser clears flag', async () => {
    const redis = mockRedis();
    await blockUser(redis, 'alice', 'bob');
    await unblockUser(redis, 'alice', 'bob');
    const blocked = await isBlocked(redis, 'alice', 'bob');
    assert.strictEqual(blocked, false);
  }));

  results.push(await run('blockListService: listBlocked returns array', async () => {
    const redis = mockRedis();
    await blockUser(redis, 'alice', 'bob');
    await blockUser(redis, 'alice', 'carol');
    const list = await listBlocked(redis, 'alice');
    assert.ok(list.includes('bob'));
    assert.ok(list.includes('carol'));
  }));

  results.push(await run('blockListService: isBlocked returns false for null args', async () => {
    const redis = mockRedis();
    assert.strictEqual(await isBlocked(null, 'a', 'b'), false);
    assert.strictEqual(await isBlocked(redis, null, 'b'), false);
    assert.strictEqual(await isBlocked(redis, 'a', null), false);
  }));

  // ---- blocks HTTP ----
  results.push(await run('blocks: GET 401 without auth', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/me/blocks', require('../src/api/me/blocks')(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/me/blocks', {});
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('blocks: POST 400 for missing userId', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/me/blocks', require('../src/api/me/blocks')(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/me/blocks',
      { body: {}, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('blocks: POST 400 for self-block', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/me/blocks', require('../src/api/me/blocks')(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/me/blocks',
      { body: { userId: 'u1' }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
    assert.ok(r.body.error.includes('yourself'));
  }));

  results.push(await run('blocks: POST 200 blocks user', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/me/blocks', require('../src/api/me/blocks')(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/me/blocks',
      { body: { userId: 'target99' }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
  }));

  results.push(await run('blocks: GET returns blocked list', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/me/blocks', require('../src/api/me/blocks')(makeDeps(redis)));
    await appFetch(app, 'POST', '/me/blocks',
      { body: { userId: 'enemy1' }, headers: bearer(userToken('u2')) });
    const r = await appFetch(app, 'GET', '/me/blocks',
      { headers: bearer(userToken('u2')) });
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body));
    assert.ok(r.body.includes('enemy1'));
  }));

  results.push(await run('blocks: DELETE 204 unblocks', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/me/blocks', require('../src/api/me/blocks')(makeDeps(redis)));
    await appFetch(app, 'POST', '/me/blocks',
      { body: { userId: 'tounblock' }, headers: bearer(userToken('u3')) });
    const r = await appFetch(app, 'DELETE', '/me/blocks/tounblock',
      { headers: bearer(userToken('u3')) });
    assert.strictEqual(r.status, 204);
  }));

  // ---- notificationService unit ----
  results.push(await run('notificationService: createNotification returns {id, type, createdAt}', async () => {
    const redis = mockRedis();
    const notif = await createNotification(redis, 'u1', { type: 'invite', payload: { from: 'u2' } });
    assert.ok(notif.id, 'id present');
    assert.strictEqual(notif.type, 'invite');
    assert.deepStrictEqual(notif.payload, { from: 'u2' });
    assert.ok(notif.createdAt);
  }));

  results.push(await run('notificationService: createNotification increments unreadCount', async () => {
    const redis = mockRedis();
    await createNotification(redis, 'u1', { type: 'creator_live', payload: {} });
    await createNotification(redis, 'u1', { type: 'raid', payload: {} });
    const count = await unreadCount(redis, 'u1');
    assert.strictEqual(count, 2);
  }));

  results.push(await run('notificationService: listNotifications returns created items', async () => {
    const redis = mockRedis();
    await createNotification(redis, 'u1', { type: 'invite', payload: {} });
    const { notifications } = await listNotifications(redis, 'u1', {});
    assert.strictEqual(notifications.length, 1);
    assert.strictEqual(notifications[0].type, 'invite');
    assert.strictEqual(notifications[0].unread, true);
  }));

  results.push(await run('notificationService: markRead removes from unread', async () => {
    const redis = mockRedis();
    const n = await createNotification(redis, 'u2', { type: 'invite', payload: {} });
    assert.strictEqual(await unreadCount(redis, 'u2'), 1);
    await markRead(redis, 'u2', [n.id]);
    assert.strictEqual(await unreadCount(redis, 'u2'), 0);
  }));

  results.push(await run('notificationService: markAllRead clears unread set', async () => {
    const redis = mockRedis();
    await createNotification(redis, 'u3', { type: 'raid', payload: {} });
    await createNotification(redis, 'u3', { type: 'recording_ready', payload: {} });
    await markAllRead(redis, 'u3');
    assert.strictEqual(await unreadCount(redis, 'u3'), 0);
  }));

  // ---- notifications HTTP ----
  results.push(await run('notifications: GET 401 without auth', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/me/notifications', require('../src/api/me/notifications')(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/me/notifications', {});
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('notifications: GET 200 returns {notifications, unreadCount}', async () => {
    const redis = mockRedis();
    // Pre-populate via service
    await createNotification(redis, 'u4', { type: 'invite', payload: {} });
    const app = express();
    app.use('/me/notifications', require('../src/api/me/notifications')(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/me/notifications',
      { headers: bearer(userToken('u4')) });
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.notifications));
    assert.strictEqual(typeof r.body.unreadCount, 'number');
  }));

  results.push(await run('notifications: POST /read 400 for empty ids', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/me/notifications', require('../src/api/me/notifications')(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/me/notifications/read',
      { body: { ids: [] }, headers: bearer(userToken('u5')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('notifications: POST /read "all" marks all read', async () => {
    const redis = mockRedis();
    await createNotification(redis, 'u6', { type: 'invite', payload: {} });
    const app = express();
    app.use('/me/notifications', require('../src/api/me/notifications')(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/me/notifications/read',
      { body: { ids: 'all' }, headers: bearer(userToken('u6')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    // Verify unreadCount dropped to 0
    assert.strictEqual(await unreadCount(redis, 'u6'), 0);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
