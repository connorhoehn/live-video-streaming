'use strict';

/**
 * Tests for src/api/channels/chatConfig.js (hub#1261)
 *   setChatConfig (PUT HTTP handler)
 *   getChatConfig (direct function)
 *   checkChatPrePublish (slow-mode enforcement)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const { setChatConfig, getChatConfig, checkChatPrePublish } = require('../src/api/channels/chatConfig');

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
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
  };
}

function mockChannelStore(arn = 'arn:test', ownerKey = 'ownerkey') {
  return {
    get: async (a) => a === arn ? { arn } : null,
    resolveByKey: async (k) => k === ownerKey ? { arn } : null,
  };
}

function makeDeps(redis, channelStore) {
  return {
    redisMesh: { client: redis, connected: true },
    channelStore: channelStore || mockChannelStore(),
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

const ARN = encodeURIComponent('arn:test');
const ADMIN = process.env.ADMIN_TOKEN || 'admin';

function makeConfigApp(redis, channelStore) {
  const app = express();
  const router = express.Router({ mergeParams: true });
  router.use(express.json({ limit: '4kb' }));
  router.put('/', setChatConfig(makeDeps(redis, channelStore)));
  app.use('/channels/:arn/chat-config', router);
  return app;
}

async function main() {
  const results = [];

  // ---- setChatConfig HTTP ----
  results.push(await run('setChatConfig: PUT 401 for missing bearer token', async () => {
    const redis = mockRedis();
    const app = makeConfigApp(redis);
    const r = await appFetch(app, 'PUT', `/channels/${ARN}/chat-config`,
      { body: { slowModeSec: 5 } });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('setChatConfig: PUT 403 for invalid credentials', async () => {
    const redis = mockRedis();
    const app = makeConfigApp(redis);
    const r = await appFetch(app, 'PUT', `/channels/${ARN}/chat-config`,
      { body: { slowModeSec: 5 }, headers: { Authorization: 'Bearer wrongkey' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('setChatConfig: PUT 400 for slowModeSec > 600', async () => {
    const redis = mockRedis();
    const app = makeConfigApp(redis);
    const r = await appFetch(app, 'PUT', `/channels/${ARN}/chat-config`,
      { body: { slowModeSec: 601 }, headers: { Authorization: `Bearer ${ADMIN}` } });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('setChatConfig: PUT 400 for followerOnlyMinutes > 10080', async () => {
    const redis = mockRedis();
    const app = makeConfigApp(redis);
    const r = await appFetch(app, 'PUT', `/channels/${ARN}/chat-config`,
      { body: { followerOnlyMinutes: 10081 }, headers: { Authorization: `Bearer ${ADMIN}` } });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('setChatConfig: PUT 200 sets slowModeSec and returns config', async () => {
    const redis = mockRedis();
    const app = makeConfigApp(redis);
    const r = await appFetch(app, 'PUT', `/channels/${ARN}/chat-config`,
      { body: { slowModeSec: 10 }, headers: { Authorization: `Bearer ${ADMIN}` } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.slowModeSec, 10);
    assert.strictEqual(typeof r.body.followerOnlyMinutes, 'number');
  }));

  results.push(await run('setChatConfig: PUT persists to redis', async () => {
    const redis = mockRedis();
    const app = makeConfigApp(redis);
    await appFetch(app, 'PUT', `/channels/${ARN}/chat-config`,
      { body: { slowModeSec: 30, followerOnlyMinutes: 60 }, headers: { Authorization: `Bearer ${ADMIN}` } });
    const config = await getChatConfig('arn:test', { client: redis, connected: true });
    assert.strictEqual(config.slowModeSec, 30);
    assert.strictEqual(config.followerOnlyMinutes, 60);
  }));

  // ---- getChatConfig direct ----
  results.push(await run('getChatConfig: returns zeros when nothing stored', async () => {
    const redis = mockRedis();
    const config = await getChatConfig('arn:fresh', { client: redis, connected: true });
    assert.strictEqual(config.slowModeSec, 0);
    assert.strictEqual(config.followerOnlyMinutes, 0);
  }));

  results.push(await run('getChatConfig: returns defaults when redis unavailable', async () => {
    const config = await getChatConfig('arn:x', null);
    assert.strictEqual(config.slowModeSec, 0);
    assert.strictEqual(config.followerOnlyMinutes, 0);
  }));

  // ---- checkChatPrePublish ----
  results.push(await run('checkChatPrePublish: returns null when slowModeSec = 0', async () => {
    const redis = mockRedis();
    const result = await checkChatPrePublish({
      arn: 'arn:noslow', userId: 'u1',
      redisMesh: { client: redis, connected: true },
    });
    assert.strictEqual(result, null);
  }));

  results.push(await run('checkChatPrePublish: allows first send under slow mode', async () => {
    const redis = mockRedis();
    await redis.hSet('chatconfig:arn:slow', { slowModeSec: '10' });
    const result = await checkChatPrePublish({
      arn: 'arn:slow', userId: 'u1',
      redisMesh: { client: redis, connected: true },
    });
    assert.strictEqual(result, null, 'first send always allowed');
  }));

  results.push(await run('checkChatPrePublish: blocks second send within window', async () => {
    const redis = mockRedis();
    await redis.hSet('chatconfig:arn:slow2', { slowModeSec: '30' });
    // First send — allowed
    await checkChatPrePublish({
      arn: 'arn:slow2', userId: 'u-blocked',
      redisMesh: { client: redis, connected: true },
    });
    // Second send immediately after — blocked
    const result = await checkChatPrePublish({
      arn: 'arn:slow2', userId: 'u-blocked',
      redisMesh: { client: redis, connected: true },
    });
    assert.ok(result && result.includes('slow mode'), `expected slow mode error, got: ${result}`);
  }));

  results.push(await run('checkChatPrePublish: returns null when no userId', async () => {
    const redis = mockRedis();
    await redis.hSet('chatconfig:arn:slow3', { slowModeSec: '30' });
    const result = await checkChatPrePublish({
      arn: 'arn:slow3', userId: null,
      redisMesh: { client: redis, connected: true },
    });
    assert.strictEqual(result, null);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
