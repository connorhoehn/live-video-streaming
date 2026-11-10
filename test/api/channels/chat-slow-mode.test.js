'use strict';
/**
 * PUT / DELETE / GET /api/channels/:arn/chat/slow-mode
 *
 *   - set and clear take the channel's stream key or the admin token; a
 *     guest publisher JWT (which can ban) gets 403, as for key rotation
 *   - read takes any credential for the channel, like the ban list
 *   - the body is validated (integer, 0..3600) before the hub is called
 *   - the hub's errorCode becomes the HTTP status (503 when the shared chat
 *     store is down, so the setting is not silently per-pod)
 *   - the value set is what the hub enforces and what GET returns
 *   - the routes draw on the chat.ban rate-limit budget
 *
 * Run: node --test test/api/channels/chat-slow-mode.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'slow-mode-admin';
const STREAM_KEY = 'sk_slow_mode';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
delete process.env.RATE_LIMIT_PROFILE;
delete process.env.RATE_LIMIT_TRUSTED_HOPS;
delete process.env.RATE_LIMIT_TRUSTED_PROXIES;

const { sign } = require('../../../src/auth/participantTokens');
const ChatHub = require('../../../src/chat/ChatHub');
const { slowModeKey } = require('../../../src/chat/chatLimits');
const { production } = require('../../../src/middleware/rateLimitProfiles/profiles');
const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/slow-a';
const DOWN = 'arn:aws:ivs:us-east-1:000000000000:channel/slow-down';
const NOHUB = 'arn:aws:ivs:us-east-1:000000000000:channel/slow-nohub';
const enc = encodeURIComponent;
const path = (arn) => `/api/channels/${enc(arn)}/chat/slow-mode`;

// Minimal connected Redis mesh: the commands ChatHub's slow-mode store uses.
function fakeMesh() {
  const kv = new Map();
  return {
    connected: true,
    kv,
    client: {
      async get(k) { return kv.has(k) ? kv.get(k) : null; },
      async set(k, v) { kv.set(k, String(v)); return 'OK'; },
      async del(k) { return kv.delete(k) ? 1 : 0; },
    },
  };
}

const mesh = fakeMesh();
const hub = new ChatHub({ redisMesh: mesh });
// What the routes hand to the moderation log (this fake mesh has no list
// commands, so the log's own store is not exercised here).
const logged = [];
const recordModerationAction = hub.recordModerationAction.bind(hub);
hub.recordModerationAction = (arn, entry) => { logged.push({ arn, ...entry }); return recordModerationAction(arn, entry); };
// Same hub class with a mesh that exists but is disconnected.
const downHub = new ChatHub({ redisMesh: { connected: false, client: null } });

// handlers/api/index.js mounts onto one module-level router, so a process
// gets one server; the hub is swapped on the shared deps object instead
// (routes read deps.chatHub per request).
const deps = {
  channelStore: {
    get: async (arn) => ({ arn }),
    resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : null),
  },
  roomManager: { getRoom: () => null },
  transportManager: { transports: new Map(), getProducer: () => null },
  chatHub: hub,
  metricsManager: {},
};

let server;
let base;
before(async () => {
  const app = express();
  app.use('/api', apiRouter(deps));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  hub.closeAll();
  downHub.closeAll();
  await new Promise((r) => server.close(r));
});

async function withHub(chatHub, fn) {
  const prev = deps.chatHub;
  deps.chatHub = chatHub;
  try { await fn(); } finally { deps.chatHub = prev; }
}

async function call(b, method, p, { token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(b + p, {
    method, headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* empty */ }
  return { status: res.status, body: json, retryAfter: res.headers.get('retry-after') };
}

describe('auth', () => {
  it('no credential is 401 on all three routes', async () => {
    assert.equal((await call(base, 'PUT', path(ARN), { body: { intervalSeconds: 5 } })).status, 401);
    assert.equal((await call(base, 'DELETE', path(ARN))).status, 401);
    assert.equal((await call(base, 'GET', path(ARN))).status, 401);
  });

  it('a guest publisher JWT cannot change slow mode but can read it', async () => {
    const guest = sign({ arn: ARN, role: 'publisher', participantId: 'guest' });
    assert.equal((await call(base, 'PUT', path(ARN), { token: guest, body: { intervalSeconds: 5 } })).status, 403);
    assert.equal((await call(base, 'DELETE', path(ARN), { token: guest })).status, 403);
    assert.equal((await call(base, 'GET', path(ARN), { token: guest })).status, 200);
    assert.equal(mesh.kv.has(slowModeKey(ARN)), false, 'refused calls change nothing');
  });

  it('a subscriber JWT cannot change slow mode', async () => {
    const sub = sign({ arn: ARN, role: 'subscriber', participantId: 'v' });
    assert.equal((await call(base, 'PUT', path(ARN), { token: sub, body: { intervalSeconds: 5 } })).status, 403);
  });

  it("another channel's stream key is refused", async () => {
    const other = 'arn:aws:ivs:us-east-1:000000000000:channel/slow-other';
    assert.equal((await call(base, 'PUT', path(other), { token: STREAM_KEY, body: { intervalSeconds: 5 } })).status, 403);
  });
});

describe('set, read, clear', () => {
  it('the stream key sets slow mode; the hub enforces it and GET returns it', async () => {
    const r = await call(base, 'PUT', path(ARN), { token: STREAM_KEY, body: { intervalSeconds: 30 } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { arn: ARN, intervalSeconds: 30 });
    assert.equal(mesh.kv.get(slowModeKey(ARN)), '30', 'persisted for every pod');
    assert.equal(await hub.getSlowMode(ARN), 30);
    const g = await call(base, 'GET', path(ARN), { token: STREAM_KEY });
    assert.deepEqual(g.body, { arn: ARN, intervalSeconds: 30 });
  });

  it('the change lands in the moderation log with the caller as actor', async () => {
    const set = logged.find((e) => e.action === 'SET_SLOW_MODE');
    assert.ok(set, 'SET_SLOW_MODE logged');
    assert.deepEqual(set.actor, { userId: 'server', credential: 'streamKey' });
    assert.deepEqual(set.details, { intervalSeconds: 30 });
  });

  it('the admin token clears it', async () => {
    assert.equal((await call(base, 'DELETE', path(ARN), { token: ADMIN })).status, 204);
    assert.equal(mesh.kv.has(slowModeKey(ARN)), false);
    assert.equal((await call(base, 'GET', path(ARN), { token: ADMIN })).body.intervalSeconds, 0);
    assert.deepEqual(logged.find((e) => e.action === 'CLEAR_SLOW_MODE').actor, { userId: 'server', credential: 'admin' });
  });

  it('PUT 0 turns it off', async () => {
    await call(base, 'PUT', path(ARN), { token: ADMIN, body: { intervalSeconds: 10 } });
    const r = await call(base, 'PUT', path(ARN), { token: ADMIN, body: { intervalSeconds: 0 } });
    assert.equal(r.status, 200);
    assert.equal(await hub.getSlowMode(ARN), 0);
  });
});

describe('validation and hub errors', () => {
  for (const [label, body] of [
    ['missing', {}],
    ['a string', { intervalSeconds: '30' }],
    ['a fraction', { intervalSeconds: 1.5 }],
    ['negative', { intervalSeconds: -1 }],
    ['above 3600', { intervalSeconds: 3601 }],
  ]) {
    it(`intervalSeconds ${label} is 400`, async () => {
      const r = await call(base, 'PUT', path(ARN), { token: ADMIN, body });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /intervalSeconds/);
    });
  }

  it('3600 is accepted', async () => {
    assert.equal((await call(base, 'PUT', path(ARN), { token: ADMIN, body: { intervalSeconds: 3600 } })).status, 200);
    await call(base, 'DELETE', path(ARN), { token: ADMIN });
  });

  it("the hub's 503 (chat store down) is returned as 503", async () => {
    await withHub(downHub, async () => {
      assert.equal((await call(base, 'PUT', path(DOWN), { token: ADMIN, body: { intervalSeconds: 5 } })).status, 503);
      assert.equal((await call(base, 'DELETE', path(DOWN), { token: ADMIN })).status, 503);
    });
  });

  it('no chat hub is 503', async () => {
    await withHub(undefined, async () => {
      assert.equal((await call(base, 'PUT', path(NOHUB), { token: ADMIN, body: { intervalSeconds: 5 } })).status, 503);
      assert.equal((await call(base, 'GET', path(NOHUB), { token: ADMIN })).status, 503);
    });
  });
});

describe('rate limit', () => {
  it('set and clear draw on the chat.ban budget: failed auth is charged to the address', async () => {
    const { addressMax } = production.routes['chat.ban'];
    // The no-credential calls in the auth tests above already drew on this
    // address budget, so the 429 arrives within addressMax + 1 requests.
    let limited = null;
    for (let i = 0; i <= addressMax && !limited; i++) {
      const r = await call(base, i % 2 ? 'PUT' : 'DELETE', path(ARN), { token: 'forged', body: { intervalSeconds: 1 } });
      if (r.status === 429) limited = r;
      else assert.equal(r.status, 403, `request ${i + 1} is refused by auth until the budget runs out`);
    }
    assert.ok(limited, `no 429 within ${addressMax + 1} failing requests`);
    assert.ok(Number(limited.retryAfter) >= 1);
    assert.equal((await call(base, 'PUT', path(ARN), { body: { intervalSeconds: 1 } })).status, 429, 'no credential is limited too');
    // The admin token is exempt from the limiter.
    assert.equal((await call(base, 'GET', path(ARN), { token: ADMIN })).status, 200);
  });
});
