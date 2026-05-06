'use strict';

/**
 * Tests for session handlers with zero prior coverage:
 *   - src/api/sessions/invites.js   (createInvite, redeemInvite, sign/verifyToken)
 *   - src/api/sessions/list.js      (listSessions with cache, filter, cursor)
 *   - src/api/sessions/report.js    (submitReport)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pt = require('../src/auth/participantTokens');
const { createInvite, redeemInvite, signInviteToken, verifyInviteToken } = require('../src/api/sessions/invites');
const { listSessions, _clearCache } = require('../src/api/sessions/list');
const { submitReport } = require('../src/api/sessions/report');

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
  const strings = new Map();
  const lists = new Map();
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key); if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    set: async (key, val, _opts) => { strings.set(key, val); },
    get: async (key) => strings.get(key) || null,
    expire: async () => {},
    lPush: async (key, val) => {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).unshift(val);
    },
    lTrim: async () => {},
  };
}

function mockSessionStore(sessions = []) {
  const map = Object.fromEntries(sessions.map(s => [s.id, s]));
  return {
    get: async (id) => map[id] || null,
    listByStatus: async (status) => sessions.filter(s => s.status === status),
  };
}

function makeSession(id = 'sess1', ownerId = 'owner1', status = 'LIVE', visibility = 'public') {
  return { id, ownerId, status, visibility, title: `Session ${id}`, viewerCount: 0 };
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

  // ---- invite token utils ----
  results.push(await run('invites: signInviteToken / verifyInviteToken round-trip', () => {
    const nonce = 'abc123';
    const payload = { sessionId: 's1', expiresAt: Date.now() + 60_000, maxUses: 1, nonce };
    const token = signInviteToken(payload);
    const decoded = verifyInviteToken(token);
    assert.strictEqual(decoded.sessionId, 's1');
    assert.strictEqual(decoded.nonce, 'abc123');
  }));

  results.push(await run('invites: verifyInviteToken throws on tampered signature', () => {
    const token = signInviteToken({ sessionId: 's1', expiresAt: Date.now() + 60_000, maxUses: 1, nonce: 'n' });
    const [data, sig] = token.split('.');
    try {
      const fakeSig = 'A'.repeat(sig.length);
      verifyInviteToken(`${data}.${fakeSig}`);
      assert.fail('should have thrown');
    } catch (e) {
      assert.ok(e.message.includes('invalid'), `unexpected: ${e.message}`);
    }
  }));

  results.push(await run('invites: verifyInviteToken throws on expired token', () => {
    const token = signInviteToken({ sessionId: 's1', expiresAt: Date.now() - 1000, maxUses: 1, nonce: 'n2' });
    try {
      verifyInviteToken(token);
      assert.fail('should have thrown');
    } catch (e) {
      assert.ok(e.message.includes('expired'));
    }
  }));

  // ---- createInvite HTTP ----
  results.push(await run('invites: POST 403 for non-owner', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore([session]),
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/invites', createInvite(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/invites',
      { body: {}, headers: bearer('nobody') });
    assert.strictEqual(r.status, 403);
  }));

  results.push(await run('invites: POST 200 returns {inviteUrl, token}', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore([session]),
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/invites', createInvite(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/invites',
      { body: { maxUses: 5 }, headers: admin() });
    assert.strictEqual(r.status, 201);
    assert.ok(r.body.token, 'token present');
    assert.ok(r.body.inviteUrl.includes('redeem'), 'inviteUrl present');
  }));

  // ---- listSessions HTTP ----
  results.push(await run('listSessions: GET 200 returns {sessions, nextCursor}', async () => {
    _clearCache();
    const sessions = [
      makeSession('s1', 'o1', 'LIVE', 'public'),
      makeSession('s2', 'o2', 'LIVE', 'public'),
    ];
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.get('/sessions', listSessions(deps));
    const r = await appFetch(app, 'GET', '/sessions?status=LIVE', {});
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body.sessions));
    assert.ok('nextCursor' in r.body);
    assert.ok(typeof r.body.total === 'number');
  }));

  results.push(await run('listSessions: GET filters by visibility', async () => {
    _clearCache();
    const sessions = [
      { ...makeSession('pub', 'o1', 'LIVE', 'public') },
      { ...makeSession('priv', 'o2', 'LIVE', 'private') },
    ];
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.get('/sessions', listSessions(deps));
    // Use 'LIVE' but status differs from cached above — force new cache key
    const r = await appFetch(app, 'GET', '/sessions?status=LIVE&visibility=public', {});
    assert.strictEqual(r.status, 200);
    // All returned sessions should be public
    assert.ok(r.body.sessions.every(s => s.visibility === 'public'));
  }));

  results.push(await run('listSessions: GET cursor pagination', async () => {
    _clearCache();
    const sessions = Array.from({ length: 5 }, (_, i) =>
      makeSession(`pg${i}`, 'o1', 'LIVE', 'public')
    );
    const deps = { sessionStore: mockSessionStore(sessions) };
    const app = express();
    app.get('/sessions', listSessions(deps));
    const r1 = await appFetch(app, 'GET', '/sessions?status=LIVE&visibility=public&limit=2', {});
    assert.strictEqual(r1.body.sessions.length, 2);
    const cursor = r1.body.nextCursor;
    assert.ok(cursor, 'cursor returned');
    const r2 = await appFetch(app, 'GET', `/sessions?status=LIVE&visibility=public&limit=2&cursor=${cursor}`, {});
    assert.strictEqual(r2.body.sessions.length, 2);
    // No overlap
    const p1 = new Set(r1.body.sessions.map(s => s.id));
    assert.ok(!r2.body.sessions.some(s => p1.has(s.id)), 'no overlap');
  }));

  // ---- submitReport HTTP ----
  results.push(await run('report: POST 401 without auth', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore([session]),
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/report', submitReport(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/report',
      { body: { msgId: 'm1' } });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('report: POST 400 for missing msgId', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore([session]),
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/report', submitReport(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/report',
      { body: {}, headers: bearer(userToken('u1')) });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('report: POST 201 creates report with {reportId, status}', async () => {
    const redis = mockRedis();
    const session = makeSession();
    const deps = {
      redisMesh: { client: redis, connected: true },
      sessionStore: mockSessionStore([session]),
    };
    const app = express();
    app.use(express.json());
    app.post('/sessions/:id/report', submitReport(deps));
    const r = await appFetch(app, 'POST', '/sessions/sess1/report',
      { body: { msgId: 'msg42', reportedUserId: 'spammer', reason: 'spam' },
        headers: bearer(userToken('reporter1')) });
    assert.strictEqual(r.status, 201);
    assert.ok(r.body.reportId.startsWith('rpt_'));
    assert.strictEqual(r.body.status, 'pending');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
