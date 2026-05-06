'use strict';

/**
 * Tests for:
 *   - src/api/search.js      (naiveSearch: empty-q short-circuit, non-naive 501)
 *   - src/api/qoeStreams.js  (503 when no collector, 200 with mock collector)
 *   - src/workers/highlight-reel.js (error paths: no chapters, missing recording)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const { generateHighlightReel } = require('../src/workers/highlight-reel');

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
  const strings = new Map();
  return {
    set: async (key, val) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
    scan: async () => ({ cursor: 0, keys: [] }),
    mGet: async (keys) => keys.map(() => null),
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

async function main() {
  const results = [];

  // ---- search ----
  function makeSearchApp(redis = null) {
    const r = redis || mockRedis();
    const deps = { redisMesh: { client: r } };
    const app = express();
    app.get('/search', require('../src/api/search')(deps));
    return app;
  }

  results.push(await run('search: GET empty query returns empty results', async () => {
    const app = makeSearchApp();
    const r = await appFetch(app, 'GET', '/search?q=', {});
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.creators, []);
    assert.deepStrictEqual(r.body.sessions, []);
    assert.deepStrictEqual(r.body.recordings, []);
  }));

  results.push(await run('search: GET with naive backend scans Redis', async () => {
    const redis = mockRedis();
    const app = makeSearchApp(redis);
    const r = await appFetch(app, 'GET', '/search?q=test&type=sessions', {});
    assert.strictEqual(r.status, 200);
    assert.ok('sessions' in r.body);
    assert.strictEqual(r.body.backend, 'naive');
  }));

  results.push(await run('search: GET 503 when redis unavailable', async () => {
    const deps = { redisMesh: null };
    const app = express();
    app.get('/search', require('../src/api/search')(deps));
    const r = await appFetch(app, 'GET', '/search?q=test', {});
    assert.strictEqual(r.status, 503);
  }));

  // ---- qoeStreams ----
  results.push(await run('qoeStreams: GET 503 when no collector', async () => {
    const deps = { qoeCollector: null };
    const app = express();
    app.get('/qoe', require('../src/api/qoeStreams')(deps));
    const r = await appFetch(app, 'GET', '/qoe', {});
    assert.strictEqual(r.status, 503);
  }));

  results.push(await run('qoeStreams: GET 200 returns node/streams/piped stats', async () => {
    const deps = {
      qoeCollector: {
        getNodeStats: () => ({ cpu: 0.1 }),
        getStreamStats: () => [{ id: 's1' }],
        getPipeStats: () => [],
      },
    };
    const app = express();
    app.get('/qoe', require('../src/api/qoeStreams')(deps));
    const r = await appFetch(app, 'GET', '/qoe', {});
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.node, 'node present');
    assert.ok(Array.isArray(r.body.streams));
  }));

  // ---- highlight-reel error paths ----
  results.push(await run('highlightReel: throws when no chapters', async () => {
    try {
      await generateHighlightReel({ sessionId: 's1', recordingPath: '/tmp/fake.mp4', chapters: [] });
      assert.fail('should have thrown');
    } catch (e) {
      assert.ok(e.message.includes('no chapters'));
    }
  }));

  results.push(await run('highlightReel: throws when recording not found', async () => {
    try {
      await generateHighlightReel({
        sessionId: 's1',
        recordingPath: '/tmp/definitely-does-not-exist-abc123.mp4',
        chapters: [{ startSec: 0, endSec: 10, title: 'Intro' }],
      });
      assert.fail('should have thrown');
    } catch (e) {
      assert.ok(e.message.includes('recording not found'));
    }
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
