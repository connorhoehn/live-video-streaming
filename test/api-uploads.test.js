'use strict';

/**
 * Tests for src/api/uploads.js
 *   POST /uploads, PUT /uploads/:id/data, GET /videos, GET /videos/:id
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const path = require('path');
const os = require('os');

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
  const sortedSets = new Map();
  const lists = new Map();
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    del: async (key) => { hashes.delete(key); },
    zAdd: async (key, entry) => {
      if (!sortedSets.has(key)) sortedSets.set(key, []);
      sortedSets.get(key).push(entry);
    },
    // Simplified: returns values in reverse-insertion order up to count
    zRangeByScore: async (key, min, max, opts) => {
      const entries = sortedSets.get(key) || [];
      const limit = (opts && opts.LIMIT && opts.LIMIT.count) || entries.length;
      return entries.slice().reverse().map(e => e.value).slice(0, limit);
    },
    rPush: async (key, val) => {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).push(val);
    },
    // expose for assertions
    _lists: lists,
  };
}

function makeDeps(redis) {
  return {
    redisMesh: { client: redis, connected: true },
    recordingDir: os.tmpdir(),
    storageBackend: { /* no getUploadUrl — forces local fallback */ },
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

function authHeader(userId = 'user1') { return { Authorization: `Bearer ${userId}` }; }
function adminHeader() { return { Authorization: `Bearer ${process.env.ADMIN_TOKEN || 'admin'}` }; }

async function main() {
  const results = [];
  const uploadsModule = require('../src/api/uploads');

  // ---- POST /uploads ----
  results.push(await run('POST /uploads: 401 for unauthenticated', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/uploads', uploadsModule(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/uploads', { body: { title: 'x' } });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('POST /uploads: 400 for invalid visibility', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/uploads', uploadsModule(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/uploads',
      { body: { visibility: 'secret' }, headers: authHeader() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('POST /uploads: 201 returns uploadId and uploadUrl', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/uploads', uploadsModule(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/uploads',
      { body: { title: 'My Video', visibility: 'public' }, headers: authHeader() });
    assert.strictEqual(r.status, 201);
    assert.ok(r.body.uploadId, 'uploadId present');
    assert.ok(r.body.uploadUrl, 'uploadUrl present');
  }));

  results.push(await run('POST /uploads: stores record in redis with pending status', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/uploads', uploadsModule(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/uploads',
      { body: { title: 'Test', description: 'Desc', visibility: 'unlisted' }, headers: authHeader('user42') });
    const record = await redis.hGetAll(`upload:${r.body.uploadId}`);
    assert.strictEqual(record.status, 'pending');
    assert.strictEqual(record.title, 'Test');
    assert.strictEqual(record.visibility, 'unlisted');
  }));

  // ---- PUT /uploads/:id/data ----
  results.push(await run('PUT /uploads/:id/data: 404 for unknown uploadId', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/uploads', uploadsModule(makeDeps(redis)));
    const r = await appFetch(app, 'PUT', '/uploads/unknownid/data', {});
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('PUT /uploads/:id/data: 202 stores file and enqueues transcode', async () => {
    const redis = mockRedis();
    const deps = makeDeps(redis);
    const app = express();
    app.use('/uploads', uploadsModule(deps));

    // Create upload first
    const created = await appFetch(app, 'POST', '/uploads',
      { body: { title: 'Upload Test' }, headers: authHeader() });
    const { uploadId } = created.body;

    // Now upload binary data via raw PUT
    await new Promise((resolve, reject) => {
      const server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        const bodyBuf = Buffer.from('fakevideodata');
        const req = http.request({
          hostname: '127.0.0.1', port,
          path: `/uploads/${uploadId}/data`,
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': bodyBuf.length },
        }, res => {
          let data = '';
          res.on('data', d => { data += d; });
          res.on('end', () => {
            server.close();
            try {
              const body = JSON.parse(data);
              assert.strictEqual(res.statusCode, 202);
              assert.strictEqual(body.uploadId, uploadId);
              assert.strictEqual(body.status, 'processing');
              resolve();
            } catch (e) { reject(e); }
          });
        });
        req.on('error', err => { server.close(); reject(err); });
        req.write(bodyBuf);
        req.end();
      });
    });

    // Verify transcode job was queued
    const queue = redis._lists.get('transcode:queue');
    assert.ok(queue && queue.length > 0, 'transcode job enqueued');
    const job = JSON.parse(queue[0]);
    assert.strictEqual(job.uploadId, uploadId);
  }));

  // ---- GET /videos/:id ----
  results.push(await run('GET /videos/:id: 404 for unknown id', async () => {
    const redis = mockRedis();
    const app = express();
    app.get('/videos/:id', uploadsModule.videoHandler(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/videos/notexist', {});
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('GET /videos/:id: 200 returns video record', async () => {
    const redis = mockRedis();
    await redis.hSet('video:vid1', {
      id: 'vid1', title: 'My Film', description: '', visibility: 'public',
      status: 'ready', ownerId: 'u1', createdAt: new Date().toISOString(),
    });
    const app = express();
    app.get('/videos/:id', uploadsModule.videoHandler(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/videos/vid1', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.id, 'vid1');
    assert.strictEqual(r.body.title, 'My Film');
    assert.strictEqual(r.body.visibility, 'public');
  }));

  results.push(await run('GET /videos/:id: 403 for private video when not owner', async () => {
    const redis = mockRedis();
    await redis.hSet('video:priv1', {
      id: 'priv1', title: 'Secret', visibility: 'private',
      status: 'ready', ownerId: 'owner99', createdAt: new Date().toISOString(),
    });
    const app = express();
    app.get('/videos/:id', uploadsModule.videoHandler(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/videos/priv1',
      { headers: authHeader('differentuser') });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('GET /videos/:id: 200 for private video when owner', async () => {
    const redis = mockRedis();
    await redis.hSet('video:priv2', {
      id: 'priv2', title: 'Mine', visibility: 'private',
      status: 'ready', ownerId: 'owner42', createdAt: new Date().toISOString(),
    });
    const app = express();
    app.get('/videos/:id', uploadsModule.videoHandler(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/videos/priv2',
      { headers: authHeader('owner42') });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.id, 'priv2');
  }));

  results.push(await run('GET /videos/:id: 200 for private video when admin', async () => {
    const redis = mockRedis();
    await redis.hSet('video:priv3', {
      id: 'priv3', title: 'Admin', visibility: 'private',
      status: 'ready', ownerId: 'someowner', createdAt: new Date().toISOString(),
    });
    const app = express();
    app.get('/videos/:id', uploadsModule.videoHandler(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/videos/priv3', { headers: adminHeader() });
    assert.strictEqual(r.status, 200);
  }));

  // ---- GET /videos (list) ----
  results.push(await run('GET /videos: 200 returns {videos, nextCursor}', async () => {
    const redis = mockRedis();
    const now = Date.now();
    await redis.hSet('video:v1', {
      id: 'v1', title: 'A', visibility: 'public', status: 'ready',
      ownerId: 'u1', createdAt: new Date(now).toISOString(),
    });
    await redis.zAdd('videos:all', { score: now, value: 'v1' });

    const app = express();
    app.get('/videos', uploadsModule.listVideosHandler(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/videos', {});
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.videos));
    assert.ok(r.body.videos.some(v => v.id === 'v1'));
    assert.ok('nextCursor' in r.body);
  }));

  results.push(await run('GET /videos: private videos hidden from non-owner', async () => {
    const redis = mockRedis();
    const now = Date.now();
    await redis.hSet('video:vpub', {
      id: 'vpub', title: 'Public', visibility: 'public', status: 'ready',
      ownerId: 'u1', createdAt: new Date(now).toISOString(),
    });
    await redis.hSet('video:vpriv', {
      id: 'vpriv', title: 'Private', visibility: 'private', status: 'ready',
      ownerId: 'u99', createdAt: new Date(now - 1).toISOString(),
    });
    await redis.zAdd('videos:all', { score: now, value: 'vpub' });
    await redis.zAdd('videos:all', { score: now - 1, value: 'vpriv' });

    const app = express();
    app.get('/videos', uploadsModule.listVideosHandler(makeDeps(redis)));
    const r = await appFetch(app, 'GET', '/videos', { headers: authHeader('u1') });
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.videos.some(v => v.id === 'vpub'), 'public visible');
    assert.ok(!r.body.videos.some(v => v.id === 'vpriv'), 'private hidden');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
