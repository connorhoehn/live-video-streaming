'use strict';

/**
 * Tests for session handlers with zero prior coverage:
 *   - src/api/sessions/breakouts.js         (breakoutRoutes + breakoutService)
 *   - src/api/sessions/captions.js          (toggleCaptions, ingestCaption)
 *   - src/api/sessions/captionCredentials.js (getCaptionCredentials)
 *   - src/api/sessions/inviteGroup.js       (inviteGroup)
 *   - src/api/sessions/promoClick.js        (promoClickHandler)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const breakoutRoutes = require('../src/api/sessions/breakouts');
const { toggleCaptions, ingestCaption } = require('../src/api/sessions/captions');
const { getCaptionCredentials } = require('../src/api/sessions/captionCredentials');
const { inviteGroup } = require('../src/api/sessions/inviteGroup');
const promoClickHandler = require('../src/api/sessions/promoClick');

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
  const r = {
    hSet: async (key, fields) => {
      let m = hashes.get(key); if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    set: async (key, val, _opts) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
    del: async (key) => { strings.delete(key); sets.delete(key); hashes.delete(key); },
    expire: async () => {},
    sAdd: async (key, val) => { if (!sets.has(key)) sets.set(key, new Set()); sets.get(key).add(val); },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
    rPush: async (key, val) => { if (!lists.has(key)) lists.set(key, []); lists.get(key).push(val); return lists.get(key).length; },
    lPush: async (key, val) => { if (!lists.has(key)) lists.set(key, []); lists.get(key).unshift(val); return lists.get(key).length; },
    lTrim: async () => {},
    multi: function() {
      const ops = [];
      const pipeline = {
        hSet: (key, fields) => { ops.push(['hSet', key, fields]); return pipeline; },
        expire: (key, ttl) => { ops.push(['expire', key, ttl]); return pipeline; },
        exec: async () => { for (const [method, ...args] of ops) { await r[method](...args); } return []; },
      };
      return pipeline;
    },
  };
  return r;
}

function mockSessionStore(sessions = {}) {
  return { get: async (id) => sessions[id] || null };
}

function makeSession(id = 'sess1', ownerId = 'owner1', status = 'LIVE', extra = {}) {
  return { id, ownerId, status, visibility: 'public', title: `Session ${id}`, ...extra };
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
const pt = require('../src/auth/participantTokens');
function ownerBearer(userId) {
  const tok = pt.signChat({ arn: 'arn:test', userId, capabilities: ['SEND_MESSAGE'] });
  return { Authorization: `Bearer ${tok}` };
}

async function main() {
  const results = [];

  // ---- breakouts ----
  function makeBreakoutApp(sessions = {}, redis = null) {
    const r = redis || mockRedis();
    const deps = {
      sessionStore: mockSessionStore(sessions),
      redisMesh: { client: r, connected: true },
    };
    const app = express();
    app.use('/sessions/:id/breakouts', breakoutRoutes(deps));
    return { app, redis: r };
  }

  results.push(await run('breakouts: GET 404 no active breakouts', async () => {
    const { app } = makeBreakoutApp({ sess1: makeSession() });
    const r = await appFetch(app, 'GET', '/sessions/sess1/breakouts', { headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('breakouts: POST 403 for non-owner', async () => {
    const { app } = makeBreakoutApp({ sess1: makeSession() });
    const r = await appFetch(app, 'POST', '/sessions/sess1/breakouts',
      { body: { count: 2, assignmentMode: 'random' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('breakouts: POST 409 when session not LIVE', async () => {
    const { app } = makeBreakoutApp({ sess1: makeSession('sess1', 'owner1', 'SCHEDULED') });
    const r = await appFetch(app, 'POST', '/sessions/sess1/breakouts',
      { body: { count: 2, userId: 'owner1' }, headers: admin() });
    assert.strictEqual(r.status, 409);
  }));

  results.push(await run('breakouts: POST 201 starts breakout rooms', async () => {
    const { app } = makeBreakoutApp({ sess1: makeSession() });
    const r = await appFetch(app, 'POST', '/sessions/sess1/breakouts',
      { body: { count: 3, assignmentMode: 'random' }, headers: admin() });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.rooms.length, 3);
    assert.ok(r.body.config, 'config present');
  }));

  results.push(await run('breakouts: GET 200 after start', async () => {
    const redis = mockRedis();
    const { app } = makeBreakoutApp({ sess1: makeSession() }, redis);
    await appFetch(app, 'POST', '/sessions/sess1/breakouts',
      { body: { count: 2 }, headers: admin() });
    const r = await appFetch(app, 'GET', '/sessions/sess1/breakouts', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.count, 2);
    assert.strictEqual(r.body.rooms.length, 2);
  }));

  results.push(await run('breakouts: POST /end 200 sets endedAt', async () => {
    const redis = mockRedis();
    const { app } = makeBreakoutApp({ sess1: makeSession() }, redis);
    await appFetch(app, 'POST', '/sessions/sess1/breakouts',
      { body: { count: 2 }, headers: admin() });
    const r = await appFetch(app, 'POST', '/sessions/sess1/breakouts/end',
      { body: {}, headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.endedAt, 'endedAt present');
  }));

  // ---- captions ----
  function makeCaptionApp(session = null) {
    const redis = mockRedis();
    const deps = {
      sessionStore: mockSessionStore(session ? { [session.id]: session } : {}),
      redisMesh: { client: redis, connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/captions/toggle', toggleCaptions(deps));
    app.post('/sessions/:id/captions', ingestCaption(deps));
    return { app, redis };
  }

  results.push(await run('captions: toggleCaptions 403 for non-owner', async () => {
    const { app } = makeCaptionApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/captions/toggle',
      { body: { enabled: true }, headers: { Authorization: 'Bearer nobody' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('captions: toggleCaptions 400 for non-boolean enabled', async () => {
    const { app } = makeCaptionApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/captions/toggle',
      { body: { enabled: 'yes' }, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('captions: toggleCaptions 200 sets enabled', async () => {
    const { app } = makeCaptionApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/captions/toggle',
      { body: { enabled: true }, headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.captionsEnabled, true);
  }));

  results.push(await run('captions: ingestCaption 400 for missing text', async () => {
    const { app } = makeCaptionApp(makeSession());
    const r = await appFetch(app, 'POST', '/sessions/sess1/captions',
      { body: { startSec: 0, endSec: 1 } });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('captions: ingestCaption 201 persists final segment', async () => {
    const sessionId = `cap_${Date.now()}`;
    const session = makeSession(sessionId, 'owner1');
    const { app, redis } = makeCaptionApp(session);
    const r = await appFetch(app, 'POST', `/sessions/${sessionId}/captions`,
      { body: { text: 'Hello world', startSec: 0, endSec: 2.5, isFinal: true } });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.text, 'Hello world');
    assert.strictEqual(r.body.isFinal, true);
  }));

  // ---- captionCredentials ----
  results.push(await run('captionCredentials: GET 404 for unknown session', async () => {
    const deps = { sessionStore: mockSessionStore() };
    const app = express();
    app.get('/sessions/:id/caption-credentials', getCaptionCredentials(deps));
    const r = await appFetch(app, 'GET', '/sessions/nope/caption-credentials', { headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('captionCredentials: GET 403 for non-owner', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'LIVE', { captionsEnabled: true }) };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.get('/sessions/:id/caption-credentials', getCaptionCredentials(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/caption-credentials',
      { headers: { Authorization: 'Bearer nobody' } });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('captionCredentials: GET 409 when captions not enabled', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'LIVE', { captionsEnabled: false }) };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.get('/sessions/:id/caption-credentials', getCaptionCredentials(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/caption-credentials', { headers: admin() });
    assert.strictEqual(r.status, 409);
  }));

  results.push(await run('captionCredentials: GET 200 returns token', async () => {
    const sessions = { sess1: makeSession('sess1', 'owner1', 'LIVE', { captionsEnabled: true }) };
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.get('/sessions/:id/caption-credentials', getCaptionCredentials(deps));
    const r = await appFetch(app, 'GET', '/sessions/sess1/caption-credentials', { headers: admin() });
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.token, 'token present');
    assert.ok(r.body.ingestUrl, 'ingestUrl present');
  }));

  // ---- inviteGroup ----
  function makeGroupService(groups = {}) {
    const members = {};
    return {
      get: async (id) => groups[id] || null,
      getMembers: async (id) => members[id] || [],
      _setMembers: (id, m) => { members[id] = m; },
    };
  }

  results.push(await run('inviteGroup: POST 404 for unknown session', async () => {
    const deps = {
      sessionStore: mockSessionStore(),
      groupService: makeGroupService(),
      redisMesh: { client: mockRedis(), connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/invite-group', inviteGroup(deps));
    const r = await appFetch(app, 'POST', '/sessions/nope/invite-group',
      { body: { groupId: 'grp1' }, headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('inviteGroup: POST 400 for missing groupId', async () => {
    const sessions = { sess1: makeSession() };
    const deps = {
      sessionStore: mockSessionStore(sessions),
      groupService: makeGroupService(),
      redisMesh: { client: mockRedis(), connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/invite-group', inviteGroup(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/invite-group',
      { body: {}, headers: admin() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('inviteGroup: POST 404 for unknown group', async () => {
    const sessions = { sess1: makeSession() };
    const deps = {
      sessionStore: mockSessionStore(sessions),
      groupService: makeGroupService(),
      redisMesh: { client: mockRedis(), connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/invite-group', inviteGroup(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/invite-group',
      { body: { groupId: 'grp_nope' }, headers: admin() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('inviteGroup: POST 200 sends invites to members', async () => {
    const redis = mockRedis();
    const sessions = { sess1: makeSession('sess1', 'owner1') };
    const groupSvc = makeGroupService({ 'grp1': { id: 'grp1', ownerId: 'owner1', name: 'G' } });
    groupSvc._setMembers('grp1', ['u2', 'u3']);
    const deps = {
      sessionStore: mockSessionStore(sessions),
      groupService: groupSvc,
      redisMesh: { client: redis, connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/invite-group', inviteGroup(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/invite-group',
      { body: { groupId: 'grp1' }, headers: ownerBearer('owner1') });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.invitedCount, 2);
    assert.strictEqual(r.body.skippedCount, 0);
  }));

  results.push(await run('inviteGroup: POST skips duplicate invites', async () => {
    const redis = mockRedis();
    const sessions = { sess1: makeSession('sess1', 'owner1') };
    const groupSvc = makeGroupService({ 'grp1': { id: 'grp1', ownerId: 'owner1', name: 'G' } });
    groupSvc._setMembers('grp1', ['u2', 'u3']);
    const deps = {
      sessionStore: mockSessionStore(sessions),
      groupService: groupSvc,
      redisMesh: { client: redis, connected: true },
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/invite-group', inviteGroup(deps));
    // First invite
    await appFetch(app, 'POST', '/sessions/sess1/invite-group',
      { body: { groupId: 'grp1' }, headers: ownerBearer('owner1') });
    // Second invite (duplicates)
    const r = await appFetch(app, 'POST', '/sessions/sess1/invite-group',
      { body: { groupId: 'grp1' }, headers: ownerBearer('owner1') });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.invitedCount, 0);
    assert.strictEqual(r.body.skippedCount, 2);
  }));

  // ---- promoClick ----
  function makePromoApp() {
    const redis = mockRedis();
    const deps = { redisMesh: { client: redis, connected: true } };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/promo/click', promoClickHandler(deps));
    return { app, redis };
  }

  results.push(await run('promoClick: POST 400 for missing creativeId', async () => {
    const { app } = makePromoApp();
    const r = await appFetch(app, 'POST', '/sessions/sess1/promo/click',
      { body: { userId: 'u1' } });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('promoClick: POST 200 records click', async () => {
    const { app } = makePromoApp();
    const r = await appFetch(app, 'POST', '/sessions/sess1/promo/click',
      { body: { creativeId: 'ad1', userId: 'u1', ctaUrl: 'https://example.com' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ctaUrl, 'https://example.com');
    assert.ok(!r.body.duplicate);
  }));

  results.push(await run('promoClick: POST 200 deduplicates second click', async () => {
    const { app } = makePromoApp();
    await appFetch(app, 'POST', '/sessions/sess1/promo/click',
      { body: { creativeId: 'ad2', userId: 'u2', ctaUrl: 'https://example.com' } });
    const r = await appFetch(app, 'POST', '/sessions/sess1/promo/click',
      { body: { creativeId: 'ad2', userId: 'u2', ctaUrl: 'https://example.com' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.duplicate, true);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
