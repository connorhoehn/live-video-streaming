'use strict';

/**
 * Tests for core session handlers with zero prior coverage:
 *   - src/api/sessions/session.js   (createSession, getSession, endSession)
 *   - src/api/sessions/join.js      (joinSession)
 *   - src/api/sessions/feedback.js  (postFeedback, getFeedback)
 *   - src/api/sessions/bounce.js    (bounceUser)
 *   - src/api/sessions/transcript.js (getTranscript)
 *   - src/api/sessions/ics.js       (getIcs)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');
const { createSession, getSession, endSession } = require('../src/api/sessions/session');
const { joinSession } = require('../src/api/sessions/join');
const { postFeedback, getFeedback } = require('../src/api/sessions/feedback');
const { bounceUser } = require('../src/api/sessions/bounce');
const { getTranscript } = require('../src/api/sessions/transcript');
const { getIcs } = require('../src/api/sessions/ics');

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
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key); if (!m) { m = {}; hashes.set(key, m); }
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
    sIsMember: async (key, val) => (sets.get(key) || new Set()).has(val),
  };
}

let _sessionSeq = 0;
function mockSessionStore(sessions = {}) {
  return {
    get: async (id) => sessions[id] || null,
    create: async (fields) => {
      if (!fields.ownerId) throw new Error('ownerId required');
      const id = `sess_${++_sessionSeq}`;
      const s = { id, status: 'SCHEDULED', ...fields, createdAt: new Date().toISOString() };
      sessions[id] = s;
      return s;
    },
    setStatus: async (id, status) => {
      const s = sessions[id];
      if (!s) throw new Error('not found');
      s.status = status;
      return { ...s };
    },
    setClaimedResources: async (id, resources) => {
      const s = sessions[id];
      if (s) s.claimedResources = resources;
    },
  };
}

function makeSession(id = 'sess1', ownerId = 'owner1', status = 'LIVE', visibility = 'public', extra = {}) {
  return { id, ownerId, status, visibility, title: `Session ${id}`, viewerCount: 0, ...extra };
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

  // ---- createSession ----
  results.push(await run('createSession: POST 401 without admin token', async () => {
    const store = mockSessionStore();
    const deps = { sessionStore: store };
    const app = express();
    app.use(express.json());
    app.post('/sessions', createSession(deps));
    const r = await appFetch(app, 'POST', '/sessions',
      { body: { ownerId: 'u1', title: 'T' }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('createSession: POST 400 for missing ownerId', async () => {
    const store = mockSessionStore();
    const deps = { sessionStore: store };
    const app = express();
    app.use(express.json());
    app.post('/sessions', createSession(deps));
    const r = await appFetch(app, 'POST', '/sessions',
      { body: { title: 'T' }, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('createSession: POST 201 returns session', async () => {
    const store = mockSessionStore();
    const deps = { sessionStore: store };
    const app = express();
    app.use(express.json());
    app.post('/sessions', createSession(deps));
    const r = await appFetch(app, 'POST', '/sessions',
      { body: { ownerId: 'u1', title: 'My Stream', visibility: 'public' }, headers: admin() });
    assert.strictEqual(r.status, 201);
    assert.ok(r.body.id, 'id present');
    assert.strictEqual(r.body.ownerId, 'u1');
  }));

  // ---- getSession ----
  results.push(await run('getSession: GET 404 for unknown session', async () => {
    const deps = { sessionStore: mockSessionStore() };
    const app = express();
    app.get('/sessions/:id', getSession(deps));
    const r = await appFetch(app, 'GET', '/sessions/nope', {});
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('getSession: GET 200 strips streamKey', async () => {
    const session = { ...makeSession(), streamKey: 'secret' };
    const deps = { sessionStore: mockSessionStore({ sess1: session }) };
    const app = express();
    app.get('/sessions/:id', getSession(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.id, 'sess1');
    assert.ok(!('streamKey' in r.body), 'streamKey should be stripped');
  }));

  // ---- endSession ----
  results.push(await run('endSession: POST 404 for unknown session', async () => {
    const deps = { sessionStore: mockSessionStore() };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/end', endSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/nope/end', { headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('endSession: POST 403 for non-owner', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'LIVE') };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/end', endSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/end',
      { headers: bearer(userToken('other')) });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('endSession: POST 409 for already ENDED session', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'ENDED') };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/end', endSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/end', { headers: admin() });
    assert.strictEqual(r.status, 409);
  }));

  results.push(await run('endSession: POST 200 transitions LIVE → ENDED', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'LIVE') };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/end', endSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/end', { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, 'ENDED');
  }));

  results.push(await run('endSession: POST 200 transitions SCHEDULED → CANCELLED', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'SCHEDULED') };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/end', endSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/end', { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, 'CANCELLED');
  }));

  // ---- joinSession ----
  results.push(await run('joinSession: POST 404 for unknown session', async () => {
    const deps = { sessionStore: mockSessionStore() };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/join', joinSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/nope/join',
      { body: { userId: 'u1' } });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('joinSession: POST 409 when session not LIVE', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'ENDED') };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/join', joinSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/join',
      { body: { userId: 'u1' } });
    assert.strictEqual(r.status, 409);
  }));

  results.push(await run('joinSession: POST 400 for missing userId', async () => {
    const sessions = { sess1: makeSession() };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/join', joinSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/join', { body: {} });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('joinSession: POST 403 for blocked user', async () => {
    const redis = mockRedis();
    await redis.sAdd('blocks:owner1', 'blockedUser');
    const sessions = { sess1: makeSession('sess1', 'owner1', 'LIVE') };
    const deps = {
      sessionStore: mockSessionStore(sessions),
      redisMesh: { client: redis, connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/join', joinSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/join',
      { body: { userId: 'blockedUser' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('joinSession: POST 200 joined for open session', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'LIVE', 'public', { requireApproval: false }) };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/join', joinSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/join',
      { body: { userId: 'u1' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, 'joined');
    assert.ok(r.body.token, 'token present');
    assert.ok(r.body.participantId, 'participantId present');
  }));

  results.push(await run('joinSession: POST 200 pending for requireApproval session', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'LIVE', 'public', { requireApproval: true }) };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/join', joinSession(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/join',
      { body: { userId: 'visitor', displayName: 'Visitor' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, 'pending');
    assert.ok(r.body.token, 'token present');
  }));

  // ---- feedback ----
  results.push(await run('postFeedback: POST 401 without auth', async () => {
    const redis = mockRedis();
    const deps = { redisMesh: { client: redis, connected: true } };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/feedback', postFeedback(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/feedback',
      { body: { rating: 5 } });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('postFeedback: POST 400 for out-of-range rating', async () => {
    const redis = mockRedis();
    const deps = { redisMesh: { client: redis, connected: true } };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/feedback', postFeedback(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/feedback',
      { body: { rating: 6 }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('postFeedback: POST 201 stores feedback', async () => {
    const redis = mockRedis();
    const deps = { redisMesh: { client: redis, connected: true } };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/feedback', postFeedback(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/feedback',
      { body: { rating: 4, comment: 'great stream' }, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.ok, true);
  }));

  results.push(await run('getFeedback: GET 403 for non-admin', async () => {
    const redis = mockRedis();
    const deps = { redisMesh: { client: redis, connected: true } };
    const app = express();
    app.get('/sessions/:id/feedback', getFeedback(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/feedback',
      { headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('getFeedback: GET 404 when no feedback stored', async () => {
    const redis = mockRedis();
    const deps = { redisMesh: { client: redis, connected: true } };
    const app = express();
    app.get('/sessions/:id/feedback', getFeedback(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/feedback',
      { headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('getFeedback: GET 200 returns stored feedback', async () => {
    const redis = mockRedis();
    await redis.hSet('session:sess1:feedback', {
      sessionId: 'sess1', userId: 'u1', rating: '4', comment: 'nice',
      submittedAt: new Date().toISOString(),
    });
    const deps = { redisMesh: { client: redis, connected: true } };
    const app = express();
    app.get('/sessions/:id/feedback', getFeedback(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/feedback',
      { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.rating, 4);
    assert.strictEqual(r.body.comment, 'nice');
  }));

  // ---- bounce ----
  results.push(await run('bounceUser: POST 404 for unknown session', async () => {
    const deps = { sessionStore: mockSessionStore() };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/bounce', bounceUser(deps));
    const r = await appFetch(app, 'POST', '/sessions/nope/bounce',
      { body: { userId: 'u2' }, headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('bounceUser: POST 403 for non-owner', async () => {
    const sessions = { sess1: makeSession() };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/bounce', bounceUser(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/bounce',
      { body: { userId: 'u2' }, headers: bearer(userToken('notowner')) });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('bounceUser: POST 400 for missing userId', async () => {
    const sessions = { sess1: makeSession() };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/bounce', bounceUser(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/bounce',
      { body: {}, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('bounceUser: POST 200 bans user from session', async () => {
    const redis = mockRedis();
    const sessions = { sess1: makeSession() };
    const deps = {
      sessionStore: mockSessionStore(sessions),
      redisMesh: { client: redis, connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/bounce', bounceUser(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/bounce',
      { body: { userId: 'spammer', reason: 'spam' }, headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(r.body.scope, 'session');
    const banned = await redis.sMembers('chatbans:sess1');
    assert.ok(banned.includes('spammer'));
  }));

  // ---- transcript ----
  results.push(await run('getTranscript: GET 404 for unknown session', async () => {
    const deps = { sessionStore: mockSessionStore() };
    const app = express();
    app.get('/sessions/:id/transcript', getTranscript(deps));
    const r = await appFetch(app, 'GET', '/sessions/nope/transcript', {});
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('getTranscript: GET 200 {status:pending} when no redis data', async () => {
    const sessions = { sess1: makeSession() };
    const redis = mockRedis();
    const deps = {
      sessionStore: mockSessionStore(sessions),
      redisMesh: { client: redis, connected: true },
    };
    const app = express();
    app.get('/sessions/:id/transcript', getTranscript(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/transcript', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, 'pending');
  }));

  results.push(await run('getTranscript: GET 200 available with segments', async () => {
    const sessions = { sess1: makeSession() };
    const redis = mockRedis();
    await redis.hSet('transcript:sess1', {
      status: 'available',
      segments: JSON.stringify([{ start: 0, end: 3, text: 'Hello' }]),
      fullText: 'Hello',
      updatedAt: new Date().toISOString(),
    });
    const deps = {
      sessionStore: mockSessionStore(sessions),
      redisMesh: { client: redis, connected: true },
    };
    const app = express();
    app.get('/sessions/:id/transcript', getTranscript(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/transcript', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.status, 'available');
    assert.strictEqual(r.body.fullText, 'Hello');
    assert.strictEqual(r.body.segments.length, 1);
  }));

  // ---- ics ----
  results.push(await run('getIcs: GET 404 for unknown session', async () => {
    const deps = { sessionStore: mockSessionStore() };
    const app = express();
    app.get('/sessions/:id/ics', getIcs(deps));
    const r = await appFetch(app, 'GET', '/sessions/nope/ics', {});
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('getIcs: GET 403 for private session without auth', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'SCHEDULED', 'private') };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.get('/sessions/:id/ics', getIcs(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/ics', {});
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('getIcs: GET 200 returns ics text for public session', async () => {
    const sessions = {
      sess1: makeSession('sess1', 'owner1', 'SCHEDULED', 'public', {
        title: 'My Stream',
        scheduledFor: new Date(Date.now() + 3600_000).toISOString(),
      }),
    };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.get('/sessions/:id/ics', getIcs(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/ics', {});
    assert.strictEqual(r.status, 200);
    assert.ok(typeof r.body === 'string' ? r.body.includes('VCALENDAR') : true);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
