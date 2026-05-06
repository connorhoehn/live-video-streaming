'use strict';

/**
 * Tests for session engagement handlers with zero prior coverage:
 *   - src/api/sessions/reactions.js  (postReaction + rate limiting)
 *   - src/api/sessions/viewers.js    (getViewers + 15s cache)
 *   - src/api/sessions/raid.js       (POST raid)
 *   - src/api/sessions/attendance.js (getAttendance)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const { postReaction } = require('../src/api/sessions/reactions');
const { getViewers, _clearCache } = require('../src/api/sessions/viewers');
const raidRoutes = require('../src/api/sessions/raid');
const { getAttendance } = require('../src/api/sessions/attendance');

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
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key); if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    set: async (key, val) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
    sAdd: async (key, val) => {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(val);
    },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
    rPush: async (key, val) => {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).push(val);
    },
    lTrim: async () => {},
  };
}

function mockSessionStore(sessions = {}) {
  return { get: async (id) => sessions[id] || null };
}

function makeSession(id = 'sess1', ownerId = 'owner1', status = 'LIVE') {
  return { id, ownerId, status, visibility: 'public', title: 'Test Stream' };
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

  // ---- reactions ----
  function makeReactionApp(session) {
    const redis = mockRedis();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore(session ? { [session.id]: session } : {}),
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/reactions', postReaction(deps));
    return { app, redis };
  }

  results.push(await run('reactions: POST 404 for unknown session', async () => {
    const { app } = makeReactionApp(null);
    const r = await appFetch(app, 'POST', '/sessions/unknown/reactions',
      { body: { emojiType: '❤️', userId: 'u1' } });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('reactions: POST 409 when session not live', async () => {
    const { app } = makeReactionApp(makeSession('s1', 'o1', 'ENDED'));
    const r = await appFetch(app, 'POST', '/sessions/s1/reactions',
      { body: { emojiType: '❤️', userId: 'u1' } });
    assert.strictEqual(r.status, 409);
  }));

  results.push(await run('reactions: POST 400 for missing userId', async () => {
    const { app } = makeReactionApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/reactions',
      { body: { emojiType: '❤️' } });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('reactions: POST 400 for disallowed emojiType', async () => {
    const { app } = makeReactionApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/reactions',
      { body: { emojiType: '🤖', userId: 'u1' } });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('reactions: POST 201 stores reaction', async () => {
    const { app, redis } = makeReactionApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/reactions',
      { body: { emojiType: '❤️', userId: 'unique_reaction_user' } });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.emojiType, '❤️');
    assert.ok(r.body.timestamp);
  }));

  results.push(await run('reactions: POST 429 after rate limit (6 rapid)', async () => {
    // Use a unique userId to avoid cross-test bucket state
    const { app } = makeReactionApp(makeSession());
    const userId = `ratelimited_${Date.now()}`;
    let lastStatus = 201;
    for (let i = 0; i < 7; i++) {
      const r = await appFetch(app, 'POST', '/sessions/sess1/reactions',
        { body: { emojiType: '🔥', userId } });
      lastStatus = r.status;
      if (lastStatus === 429) break;
    }
    assert.strictEqual(lastStatus, 429);
  }));

  // ---- viewers ----
  results.push(await run('viewers: GET 404 for unknown session', async () => {
    _clearCache();
    const deps = { sessionStore: mockSessionStore({}) };
    const app = express();
    app.get('/sessions/:id/viewers', getViewers(deps));
    const r = await appFetch(app, 'GET', '/sessions/unknown/viewers', {});
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('viewers: GET 200 returns count', async () => {
    _clearCache();
    const session = makeSession();
    const deps = {
      sessionStore: mockSessionStore({ sess1: session }),
      viewerTracker: null, // no tracker → count stays 0
    };
    const app = express();
    app.get('/sessions/:id/viewers', getViewers(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/viewers', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(typeof r.body.count, 'number');
  }));

  results.push(await run('viewers: GET uses viewerTracker when available', async () => {
    _clearCache();
    const session = { ...makeSession(), claimedResources: { channelArn: 'arn:ch1' } };
    const deps = {
      sessionStore: mockSessionStore({ sess1: session }),
      viewerTracker: { getViewerCount: async () => 42 },
    };
    const app = express();
    app.get('/sessions/:id/viewers', getViewers(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/viewers', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.count, 42);
  }));

  // ---- raid ----
  function makeRaidApp(sessions = {}) {
    const redis = mockRedis();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore(sessions),
    };
    const app = express();
    app.use('/sessions/:id/raid', raidRoutes(deps));
    return { app, redis };
  }

  results.push(await run('raid: POST 403 for non-owner', async () => {
    const source = makeSession('src', 'owner1', 'LIVE');
    const { app } = makeRaidApp({ src: source });
    const r = await appFetch(app, 'POST', '/sessions/src/raid',
      { body: { userId: 'other', targetSessionId: 'tgt' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('raid: POST 400 for missing targetSessionId', async () => {
    const source = makeSession('src', 'owner1', 'LIVE');
    const { app } = makeRaidApp({ src: source });
    const r = await appFetch(app, 'POST', '/sessions/src/raid',
      { body: { userId: 'owner1' }, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('raid: POST 400 for self-raid', async () => {
    const source = makeSession('src', 'owner1', 'LIVE');
    const { app } = makeRaidApp({ src: source });
    const r = await appFetch(app, 'POST', '/sessions/src/raid',
      { body: { targetSessionId: 'src' }, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('raid: POST 404 for unknown target', async () => {
    const source = makeSession('src', 'owner1', 'LIVE');
    const { app } = makeRaidApp({ src: source });
    const r = await appFetch(app, 'POST', '/sessions/src/raid',
      { body: { targetSessionId: 'notexist' }, headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('raid: POST 409 when target not live', async () => {
    const source = makeSession('src', 'owner1', 'LIVE');
    const target = makeSession('tgt', 'owner2', 'ENDED');
    const { app } = makeRaidApp({ src: source, tgt: target });
    const r = await appFetch(app, 'POST', '/sessions/src/raid',
      { body: { targetSessionId: 'tgt' }, headers: admin() });
    assert.strictEqual(r.status, 409);
  }));

  results.push(await run('raid: POST 200 valid raid returns {ok, targetSessionId}', async () => {
    const source = makeSession('src', 'owner1', 'LIVE');
    const target = makeSession('tgt', 'owner2', 'LIVE');
    const { app } = makeRaidApp({ src: source, tgt: target });
    const r = await appFetch(app, 'POST', '/sessions/src/raid',
      { body: { targetSessionId: 'tgt', message: 'Come join!' }, headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(r.body.targetSessionId, 'tgt');
  }));

  // ---- attendance ----
  results.push(await run('attendance: GET 403 for non-owner', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore({ sess1: session }),
    };
    const app = express();
    app.get('/sessions/:id/attendance', getAttendance(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/attendance',
      { headers: { Authorization: 'Bearer nobody' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('attendance: GET 200 returns empty list', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore({ sess1: session }),
    };
    const app = express();
    app.get('/sessions/:id/attendance', getAttendance(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/attendance',
      { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.attendance, []);
  }));

  results.push(await run('attendance: GET 200 returns records with durationSec', async () => {
    const redis = mockRedis();
    const session = makeSession();
    await redis.sAdd('attendance:sess1', 'u1');
    const joined = new Date(Date.now() - 300_000).toISOString();
    const left = new Date(Date.now() - 60_000).toISOString();
    await redis.hSet('attendance:sess1:u1', {
      userId: 'u1', displayName: 'Fan', role: 'subscriber', joinedAt: joined, leftAt: left,
    });
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore({ sess1: session }),
    };
    const app = express();
    app.get('/sessions/:id/attendance', getAttendance(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/attendance',
      { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.attendance.length, 1);
    assert.strictEqual(r.body.attendance[0].userId, 'u1');
    assert.ok(r.body.attendance[0].durationSec > 0);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
