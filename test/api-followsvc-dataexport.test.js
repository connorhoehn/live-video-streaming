'use strict';

/**
 * Tests for:
 *   - src/services/followService.js  (real Redis-backed FollowService class)
 *   - src/workers/data-export.js     (createJob / getJob)
 *   - src/api/me/dataExport.js       (POST / GET HTTP layer)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');
const FollowService = require('../src/services/followService');
const { createJob, getJob } = require('../src/workers/data-export');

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
  const expirations = new Map();

  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    expire: async (key, ttl) => { expirations.set(key, ttl); },
    sAdd: async (key, val) => {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(val);
    },
    sRem: async (key, val) => { const s = sets.get(key); if (s) s.delete(val); },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
    sCard: async (key) => (sets.get(key) || new Set()).size,
    set: async (key, val) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
    del: async (key) => { strings.delete(key); sets.delete(key); hashes.delete(key); },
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

async function main() {
  const results = [];

  // ---- FollowService unit tests ----
  results.push(await run('FollowService: follow() returns true on first follow', async () => {
    const redis = mockRedis();
    const svc = new FollowService({ redisMesh: { client: redis } });
    const created = await svc.follow('fan1', 'creator1');
    assert.strictEqual(created, true);
  }));

  results.push(await run('FollowService: follow() returns false on re-follow (idempotent)', async () => {
    const redis = mockRedis();
    const svc = new FollowService({ redisMesh: { client: redis } });
    await svc.follow('fan1', 'creator1');
    const second = await svc.follow('fan1', 'creator1');
    assert.strictEqual(second, false);
  }));

  results.push(await run('FollowService: follow() throws SELF_FOLLOW on self', async () => {
    const redis = mockRedis();
    const svc = new FollowService({ redisMesh: { client: redis } });
    try {
      await svc.follow('u1', 'u1');
      assert.fail('should have thrown');
    } catch (err) {
      assert.strictEqual(err.code, 'SELF_FOLLOW');
    }
  }));

  results.push(await run('FollowService: isFollowing() true after follow, false after unfollow', async () => {
    const redis = mockRedis();
    const svc = new FollowService({ redisMesh: { client: redis } });
    await svc.follow('fan1', 'creator1');
    assert.strictEqual(await svc.isFollowing('fan1', 'creator1'), true);
    await svc.unfollow('fan1', 'creator1');
    assert.strictEqual(await svc.isFollowing('fan1', 'creator1'), false);
  }));

  results.push(await run('FollowService: getFollowers() returns correct members', async () => {
    const redis = mockRedis();
    const svc = new FollowService({ redisMesh: { client: redis } });
    await svc.follow('fan1', 'creator');
    await svc.follow('fan2', 'creator');
    const followers = await svc.getFollowers('creator');
    assert.ok(followers.includes('fan1'));
    assert.ok(followers.includes('fan2'));
  }));

  results.push(await run('FollowService: getFollowerCount() returns number', async () => {
    const redis = mockRedis();
    const svc = new FollowService({ redisMesh: { client: redis } });
    await svc.follow('a', 'creator');
    await svc.follow('b', 'creator');
    await svc.follow('c', 'creator');
    const count = await svc.getFollowerCount('creator');
    assert.strictEqual(count, 3);
  }));

  results.push(await run('FollowService: getFollowingCount() reflects following set', async () => {
    const redis = mockRedis();
    const svc = new FollowService({ redisMesh: { client: redis } });
    await svc.follow('superfan', 'x');
    await svc.follow('superfan', 'y');
    const count = await svc.getFollowingCount('superfan');
    assert.strictEqual(count, 2);
  }));

  results.push(await run('FollowService: unfollow() removes all keys', async () => {
    const redis = mockRedis();
    const svc = new FollowService({ redisMesh: { client: redis } });
    await svc.follow('fan', 'creator');
    await svc.unfollow('fan', 'creator');
    assert.strictEqual(await svc.isFollowing('fan', 'creator'), false);
    assert.strictEqual(await svc.getFollowerCount('creator'), 0);
    assert.strictEqual(await svc.getFollowingCount('fan'), 0);
  }));

  // ---- data-export worker unit tests ----
  results.push(await run('createJob: returns jobId and stores pending status', async () => {
    const redis = mockRedis();
    const jobId = await createJob(redis, 'user1');
    assert.ok(jobId, 'jobId returned');
    const job = await getJob(redis, jobId);
    assert.strictEqual(job.userId, 'user1');
    assert.strictEqual(job.status, 'pending');
    assert.ok(job.createdAt);
  }));

  results.push(await run('getJob: returns null for unknown jobId', async () => {
    const redis = mockRedis();
    const job = await getJob(redis, 'doesnotexist');
    assert.strictEqual(job, null);
  }));

  results.push(await run('getJob: returns job record by id', async () => {
    const redis = mockRedis();
    const jobId = await createJob(redis, 'u2');
    const job = await getJob(redis, jobId);
    assert.strictEqual(job.jobId, jobId);
    assert.strictEqual(job.userId, 'u2');
  }));

  // ---- dataExport HTTP layer ----
  const dataExportRouter = require('../src/api/me/dataExport');

  function makeExportApp(redis) {
    const app = express();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: { listByOwner: async () => [] },
    };
    app.use('/me/data-export', dataExportRouter(deps));
    return app;
  }

  results.push(await run('dataExport: POST 401 without auth', async () => {
    const redis = mockRedis();
    const app = makeExportApp(redis);
    const r = await appFetch(app, 'POST', '/me/data-export', {});
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('dataExport: POST 202 returns jobId', async () => {
    const redis = mockRedis();
    const app = makeExportApp(redis);
    const r = await appFetch(app, 'POST', '/me/data-export',
      { body: {}, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 202);
    assert.ok(r.body.jobId, 'jobId in response');
  }));

  results.push(await run('dataExport: GET /:jobId 404 for unknown', async () => {
    const redis = mockRedis();
    const app = makeExportApp(redis);
    const r = await appFetch(app, 'GET', '/me/data-export/unknownjob',
      { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('dataExport: GET /:jobId 200 returns job status', async () => {
    const redis = mockRedis();
    const app = makeExportApp(redis);
    const created = await appFetch(app, 'POST', '/me/data-export',
      { body: {}, headers: bearer(userToken('u3')) });
    const { jobId } = created.body;
    const r = await appFetch(app, 'GET', `/me/data-export/${jobId}`,
      { headers: bearer(userToken('u3')) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.jobId, jobId);
    assert.ok(['pending', 'processing', 'done', 'error'].includes(r.body.status));
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
