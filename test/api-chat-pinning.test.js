'use strict';

/**
 * Tests for src/api/channels/chatPinning.js
 *   pinMessage / unpinMessage / getPinnedMessage handlers
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const { pinMessage, unpinMessage, getPinnedMessage } = require('../src/api/channels/chatPinning');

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
  const pubMessages = [];
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    del: async (key) => { hashes.delete(key); },
    publish: async (channel, msg) => { pubMessages.push({ channel, msg }); },
    _published: pubMessages,
  };
}

// channelStore mock that approves any owner-key === 'ownerkey' for arn 'arn:test'
function mockChannelStore(ownerKey = 'ownerkey', arn = 'arn:test') {
  return {
    resolveByKey: async (key) => key === ownerKey ? { arn } : null,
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

function makeApp(redis) {
  const app = express();
  const deps = makeDeps(redis);
  const router = express.Router({ mergeParams: true });
  router.use(express.json({ limit: '4kb' }));
  router.post('/', pinMessage(deps));
  router.delete('/', unpinMessage(deps));
  router.get('/', getPinnedMessage(deps));
  // Mount with encoded ARN param
  app.use('/channels/:arn/chat/pin', (req, res, next) => {
    router(req, res, next);
  });
  return app;
}

const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'admin';
const ARN = encodeURIComponent('arn:test');

async function main() {
  const results = [];

  results.push(await run('POST /pin: 403 for unauthenticated', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    const r = await appFetch(app, 'POST', `/channels/${ARN}/chat/pin`,
      { body: { messageId: 'msg1' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('POST /pin: 403 for non-owner, non-admin token', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    const r = await appFetch(app, 'POST', `/channels/${ARN}/chat/pin`,
      { body: { messageId: 'msg1' }, headers: { Authorization: 'Bearer regularuser' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('POST /pin: 400 for missing messageId', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    const r = await appFetch(app, 'POST', `/channels/${ARN}/chat/pin`,
      { body: {}, headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('POST /pin: 200 stores messageId with admin token', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    const r = await appFetch(app, 'POST', `/channels/${ARN}/chat/pin`,
      { body: { messageId: 'msg42' }, headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.messageId, 'msg42');
    assert.ok(r.body.pinnedAt);
  }));

  results.push(await run('POST /pin: publishes chat_pinned event', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    await appFetch(app, 'POST', `/channels/${ARN}/chat/pin`,
      { body: { messageId: 'msg-event' }, headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.ok(redis._published.length > 0, 'event published');
    const evt = JSON.parse(redis._published[0].msg);
    assert.strictEqual(evt.type, 'chat_pinned');
    assert.strictEqual(evt.messageId, 'msg-event');
  }));

  results.push(await run('DELETE /pin: 404 when nothing pinned', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    const r = await appFetch(app, 'DELETE', `/channels/${ARN}/chat/pin`,
      { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('DELETE /pin: 204 after pinning', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    await appFetch(app, 'POST', `/channels/${ARN}/chat/pin`,
      { body: { messageId: 'unpin-me' }, headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    const r = await appFetch(app, 'DELETE', `/channels/${ARN}/chat/pin`,
      { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.strictEqual(r.status, 204);
  }));

  results.push(await run('GET /pin: returns {pinned: null} when nothing stored', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    const r = await appFetch(app, 'GET', `/channels/${ARN}/chat/pin`, {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.pinned, null);
  }));

  results.push(await run('GET /pin: returns pinned message after POST', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    await appFetch(app, 'POST', `/channels/${ARN}/chat/pin`,
      { body: { messageId: 'getme' }, headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    const r = await appFetch(app, 'GET', `/channels/${ARN}/chat/pin`, {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.pinned.messageId, 'getme');
  }));

  results.push(await run('GET /pin: returns null after DELETE', async () => {
    const redis = mockRedis();
    const app = makeApp(redis);
    await appFetch(app, 'POST', `/channels/${ARN}/chat/pin`,
      { body: { messageId: 'ephemeral' }, headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    await appFetch(app, 'DELETE', `/channels/${ARN}/chat/pin`,
      { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    const r = await appFetch(app, 'GET', `/channels/${ARN}/chat/pin`, {});
    assert.strictEqual(r.body.pinned, null);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
