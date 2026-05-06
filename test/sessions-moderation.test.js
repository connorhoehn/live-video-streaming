'use strict';

/**
 * Tests for session moderation handlers with zero prior coverage:
 *   - src/api/sessions/cohosts.js   (addCohost/removeCohost/listCohosts/isCohost)
 *   - src/api/sessions/lock.js      (setLock/isSessionLocked)
 *   - src/api/sessions/spotlight.js (setSpotlight/clearSpotlight)
 *   - src/api/sessions/muteAll.js   (muteAll)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');
const { addCohost, removeCohost, listCohosts, isCohost } = require('../src/api/sessions/cohosts');
const { setLock, isSessionLocked } = require('../src/api/sessions/lock');
const { setSpotlight, clearSpotlight } = require('../src/api/sessions/spotlight');
const { muteAll } = require('../src/api/sessions/muteAll');

function ownerToken(userId) {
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
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    set: async (key, val) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
    del: async (key) => { strings.delete(key); sets.delete(key); hashes.delete(key); },
    sAdd: async (key, val) => {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(val);
    },
    sRem: async (key, val) => { const s = sets.get(key); if (s) s.delete(val); },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
  };
}

function mockSessionStore(sessions = {}) {
  return { get: async (id) => sessions[id] || null };
}

function makeDeps(redis, session, extra = {}) {
  const sessionId = session ? session.id : 'sess1';
  return {
    redisMesh: { client: redis, connected: true },
    sessionStore: mockSessionStore({ [sessionId]: session }),
    ...extra,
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
function owner(userId) { return { Authorization: `Bearer ${ownerToken(userId)}` }; }

function makeSession(id = 'sess1', ownerId = 'owner1') {
  return { id, ownerId, status: 'LIVE', visibility: 'public' };
}

function makeRouter(handler, paramName = 'id') {
  const app = express();
  app.use(express.json({ limit: '4kb' }));
  const router = express.Router({ mergeParams: true });
  return { app, router };
}

async function main() {
  const results = [];

  // ---- cohosts ----
  results.push(await run('cohosts: POST 404 for unknown session', async () => {
    const redis = mockRedis();
    const deps = makeDeps(redis, null);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/cohosts', addCohost(deps));
    const r = await appFetch(app, 'POST', '/sessions/unknown/cohosts',
      { body: { userId: 'u2' }, headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('cohosts: POST 403 for non-owner', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/cohosts', addCohost(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/cohosts',
      { body: { userId: 'u2' }, headers: { Authorization: 'Bearer nobody' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('cohosts: POST 400 for missing userId', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/cohosts', addCohost(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/cohosts',
      { body: {}, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('cohosts: POST 400 when adding owner as cohost', async () => {
    const redis = mockRedis();
    const session = makeSession('sess1', 'owner1');
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/cohosts', addCohost(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/cohosts',
      { body: { userId: 'owner1' }, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('cohosts: POST 201 promotes user to cohost', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/cohosts', addCohost(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/cohosts',
      { body: { userId: 'cohost1' }, headers: admin() });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.role, 'cohost');
  }));

  results.push(await run('cohosts: GET lists cohosts', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    await redis.sAdd('cohosts:sess1', 'cohost1');
    const app = express();
    app.use(express.json());
    app.get('/sessions/:id/cohosts', listCohosts(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/cohosts',
      { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.cohosts));
    assert.ok(r.body.cohosts.some(c => c.userId === 'cohost1'));
  }));

  results.push(await run('cohosts: DELETE removes cohost', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    await redis.sAdd('cohosts:sess1', 'toremove');
    const app = express();
    app.use(express.json());
    app.delete('/sessions/:id/cohosts/:userId', removeCohost(deps));
    const r = await appFetch(app, 'DELETE', '/sessions/sess1/cohosts/toremove',
      { headers: admin() });
    assert.strictEqual(r.status, 200);
    const members = await redis.sMembers('cohosts:sess1');
    assert.ok(!members.includes('toremove'));
  }));

  results.push(await run('cohosts: isCohost() util returns correct values', async () => {
    const redis = mockRedis();
    await redis.sAdd('cohosts:s1', 'u2');
    const redisMesh = { client: redis, connected: true };
    assert.strictEqual(await isCohost('s1', 'u2', redisMesh), true);
    assert.strictEqual(await isCohost('s1', 'u3', redisMesh), false);
    assert.strictEqual(await isCohost('s1', null, redisMesh), false);
  }));

  // ---- lock ----
  results.push(await run('lock: POST 400 for non-boolean locked', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/lock', setLock(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/lock',
      { body: { locked: 'yes' }, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('lock: POST true sets lock key', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/lock', setLock(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/lock',
      { body: { locked: true }, headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.locked, true);
    assert.strictEqual(await isSessionLocked('sess1', deps.redisMesh), true);
  }));

  results.push(await run('lock: POST false clears lock key', async () => {
    const redis = mockRedis();
    await redis.set('session:sess1:locked', '1');
    const session = makeSession();
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/lock', setLock(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/lock',
      { body: { locked: false }, headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.locked, false);
    assert.strictEqual(await isSessionLocked('sess1', deps.redisMesh), false);
  }));

  results.push(await run('isSessionLocked: returns false when unavailable', async () => {
    assert.strictEqual(await isSessionLocked('x', null), false);
  }));

  // ---- spotlight ----
  results.push(await run('spotlight: PUT 400 for missing featuredCreatorId', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.put('/sessions/:id/spotlight', setSpotlight(deps));
    const r = await appFetch(app, 'PUT', '/sessions/sess1/spotlight',
      { body: {}, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('spotlight: PUT 200 sets spotlight', async () => {
    const redis = mockRedis();
    const session = makeSession('sess1', 'owner1');
    // sessionStore returns sess1 (host) and featured session
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore({
        sess1: session,
        featured1: { id: 'featured1', status: 'LIVE', visibility: 'public' },
      }),
    };
    const app = express();
    app.use(express.json());
    app.put('/sessions/:id/spotlight', setSpotlight(deps));
    const r = await appFetch(app, 'PUT', '/sessions/sess1/spotlight',
      { body: { featuredCreatorId: 'featured1', featuredCreatorName: 'Creator' }, headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.featuredCreatorId, 'featured1');
  }));

  results.push(await run('spotlight: DELETE 200 clears spotlight', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.delete('/sessions/:id/spotlight', clearSpotlight(deps));
    const r = await appFetch(app, 'DELETE', '/sessions/sess1/spotlight',
      { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
  }));

  // ---- muteAll ----
  results.push(await run('muteAll: POST 403 for non-owner', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/mute-all', muteAll(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/mute-all',
      { headers: { Authorization: 'Bearer nobody' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('muteAll: POST 200 returns {pausedCount, actorId}', async () => {
    const redis = mockRedis();
    const session = makeSession('sess1', 'owner1');
    // No roomManager/transportManager → pausedCount=0
    const deps = makeDeps(redis, session);
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/mute-all', muteAll(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/mute-all',
      { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(typeof r.body.pausedCount, 'number');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
