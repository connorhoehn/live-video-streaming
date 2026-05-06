'use strict';

/**
 * Tests for recently-shipped channel API handlers with zero prior coverage:
 *   - src/api/channels/emojis.js  (POST/GET/DELETE custom emoji, 50-limit)
 *   - src/api/channels/chatHistory.js  (GET cursor-paginated history)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const { getChatHistory } = require('../src/api/channels/chatHistory');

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
  const lists = new Map();
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    hDel: async (key, field) => {
      const m = hashes.get(key);
      if (m) delete m[field];
    },
    hLen: async (key) => Object.keys(hashes.get(key) || {}).length,
    lPush: async (key, ...vals) => {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).unshift(...vals);
    },
    lRange: async (key, start, end) => {
      const l = lists.get(key) || [];
      return end === -1 ? l.slice(start) : l.slice(start, end + 1);
    },
  };
}

function makeDeps(redis) {
  return {
    redisMesh: { client: redis, connected: true },
    storageBackend: { /* no upload — keeps dataUrl as-is */ },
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

function adminHeader() { return { Authorization: `Bearer ${process.env.ADMIN_TOKEN || 'admin'}` }; }

const ARN = encodeURIComponent('arn:test');

function makeEmojiApp(redis) {
  const app = express();
  const router = express.Router({ mergeParams: true });
  router.use(require('../src/api/channels/emojis')(makeDeps(redis)));
  app.use('/channels/:arn/emojis', router);
  return app;
}

async function main() {
  const results = [];

  // ---- emojis ----
  results.push(await run('emojis: GET returns empty object when nothing stored', async () => {
    const redis = mockRedis();
    const app = makeEmojiApp(redis);
    const r = await appFetch(app, 'GET', `/channels/${ARN}/emojis`, {});
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, {});
  }));

  results.push(await run('emojis: POST 403 for unauthenticated (no body userId, no admin)', async () => {
    const redis = mockRedis();
    const app = makeEmojiApp(redis);
    const r = await appFetch(app, 'POST', `/channels/${ARN}/emojis`,
      { body: { name: 'wave', dataUrl: 'data:image/png;base64,abc' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('emojis: POST 400 for invalid name (contains spaces)', async () => {
    const redis = mockRedis();
    const app = makeEmojiApp(redis);
    const r = await appFetch(app, 'POST', `/channels/${ARN}/emojis`,
      { body: { name: 'bad name', dataUrl: 'data:image/png;base64,abc' }, headers: adminHeader() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('emojis: POST 400 for missing dataUrl', async () => {
    const redis = mockRedis();
    const app = makeEmojiApp(redis);
    const r = await appFetch(app, 'POST', `/channels/${ARN}/emojis`,
      { body: { name: 'wave' }, headers: adminHeader() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('emojis: POST 201 stores emoji and returns {name, url}', async () => {
    const redis = mockRedis();
    const app = makeEmojiApp(redis);
    const r = await appFetch(app, 'POST', `/channels/${ARN}/emojis`,
      { body: { name: 'wave', dataUrl: 'https://cdn.example/wave.png' }, headers: adminHeader() });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.name, 'wave');
    assert.ok(r.body.url, 'url present');
  }));

  results.push(await run('emojis: GET returns stored emoji after POST', async () => {
    const redis = mockRedis();
    const app = makeEmojiApp(redis);
    await appFetch(app, 'POST', `/channels/${ARN}/emojis`,
      { body: { name: 'heart', dataUrl: 'https://cdn.example/heart.png' }, headers: adminHeader() });
    const r = await appFetch(app, 'GET', `/channels/${ARN}/emojis`, {});
    assert.strictEqual(r.status, 200);
    assert.ok('heart' in r.body, 'heart present');
    assert.ok(r.body.heart.includes('heart.png'));
  }));

  results.push(await run('emojis: DELETE 204 removes emoji', async () => {
    const redis = mockRedis();
    const app = makeEmojiApp(redis);
    await appFetch(app, 'POST', `/channels/${ARN}/emojis`,
      { body: { name: 'bye', dataUrl: 'https://cdn.example/bye.png' }, headers: adminHeader() });
    const r = await appFetch(app, 'DELETE', `/channels/${ARN}/emojis/bye`,
      { headers: adminHeader() });
    assert.strictEqual(r.status, 204);
    const get = await appFetch(app, 'GET', `/channels/${ARN}/emojis`, {});
    assert.ok(!('bye' in get.body), 'emoji removed');
  }));

  results.push(await run('emojis: POST 422 when at 50-emoji limit', async () => {
    const redis = mockRedis();
    // Fill manifest with 50 entries directly
    const manifest = {};
    for (let i = 0; i < 50; i++) manifest[`emoji${i}`] = `url${i}`;
    await redis.hSet(`channel:arn:test:emojis`, manifest);

    const app = makeEmojiApp(redis);
    const r = await appFetch(app, 'POST', `/channels/${ARN}/emojis`,
      { body: { name: 'overlimit', dataUrl: 'https://cdn.example/x.png' }, headers: adminHeader() });
    assert.strictEqual(r.status, 422);
  }));

  // ---- chatHistory ----
  function makeHistoryApp(redis) {
    const app = express();
    const router = express.Router({ mergeParams: true });
    router.get('/messages', getChatHistory({ redisMesh: { client: redis, connected: true } }));
    app.use('/channels/:arn/chat', router);
    return app;
  }

  results.push(await run('chatHistory: GET returns empty when nothing stored', async () => {
    const redis = mockRedis();
    const app = makeHistoryApp(redis);
    const r = await appFetch(app, 'GET', `/channels/${ARN}/chat/messages`, {});
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.messages, []);
    assert.strictEqual(r.body.nextCursor, null);
  }));

  results.push(await run('chatHistory: GET returns stored messages', async () => {
    const redis = mockRedis();
    const key = `chat:arn:test:messages`;
    const msgs = [
      JSON.stringify({ Id: 'm1', content: 'hello' }),
      JSON.stringify({ Id: 'm2', content: 'world' }),
      JSON.stringify({ Id: 'm3', content: 'bye' }),
    ];
    // lPush reverses order; store in insertion order via direct list setup
    for (const m of msgs) await redis.lPush(key, m);
    const app = makeHistoryApp(redis);
    const r = await appFetch(app, 'GET', `/channels/${ARN}/chat/messages`, {});
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.messages.length > 0, 'messages returned');
  }));

  results.push(await run('chatHistory: GET cursor before= paginates', async () => {
    const redis = mockRedis();
    const key = `chat:arn:test:messages`;
    // Store 5 messages in order (lPush prepends, so store last-first)
    const ids = ['m1', 'm2', 'm3', 'm4', 'm5'];
    // Build list as [m1, m2, m3, m4, m5] by pushing one at a time in reverse
    for (let i = ids.length - 1; i >= 0; i--) {
      await redis.lPush(key, JSON.stringify({ Id: ids[i], content: `msg${i}` }));
    }
    const app = makeHistoryApp(redis);

    // Get full list, then request page before m3
    const full = await appFetch(app, 'GET', `/channels/${ARN}/chat/messages?limit=10`, {});
    assert.ok(full.body.messages.length >= 2, 'has messages');

    // Request messages before m3 — should get m1, m2
    const page = await appFetch(app, 'GET', `/channels/${ARN}/chat/messages?before=m3&limit=10`, {});
    const messageIds = page.body.messages.map(m => m.Id);
    assert.ok(!messageIds.includes('m3'), 'm3 not in before-page');
    assert.ok(!messageIds.includes('m4'), 'm4 not in before-page');
  }));

  results.push(await run('chatHistory: GET respects limit param', async () => {
    const redis = mockRedis();
    const key = `chat:arn:test:messages`;
    for (let i = 9; i >= 0; i--) {
      await redis.lPush(key, JSON.stringify({ Id: `msg${i}`, content: `c${i}` }));
    }
    const app = makeHistoryApp(redis);
    const r = await appFetch(app, 'GET', `/channels/${ARN}/chat/messages?limit=3`, {});
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.messages.length <= 3, `got ${r.body.messages.length}, expected <=3`);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
