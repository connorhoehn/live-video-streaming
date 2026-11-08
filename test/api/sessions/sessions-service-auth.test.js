'use strict';
/**
 * /api/sessions accepts only the service token (LVS_SERVICE_TOKEN).
 *
 * Before: any Cognito user could call POST /api/sessions/:id/join with a
 * body-supplied userId and get a publisher token for any session, skipping
 * platform-api's lobby checks (the ingress routes `/` straight to the SFU),
 * and POST /:id/end with `hard` ended anyone's call. LVS has no lobby rules
 * of its own, so these routes now take only platform-api's service
 * credential. The dev bypass (LVS_AUTH_BYPASS, never in production) still
 * opens the participant routes, but a hard end always needs the service
 * token.
 *
 * Run: node --test test/api/sessions/sessions-service-auth.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const SERVICE = 'svc-token-for-tests-0123456789';
const ADMIN = 'admin-token-for-tests';

const sessionsFactory = require('../../../src/api/sessions/index');

const ARN = 'arn:local:ivs:channel/svc-auth';
const enc = encodeURIComponent;

function makeChannelStore() {
  const channels = new Map();
  return {
    async create({ name }) {
      const ch = {
        arn: ARN, name, type: 'STANDARD', createdAt: new Date().toISOString(),
        ingestEndpoint: `http://sfu/api/channels/${enc(ARN)}/whip`,
        playbackUrl: `http://sfu/api/channels/${enc(ARN)}/whep`,
      };
      channels.set(ARN, ch);
      return ch;
    },
    async get(arn) { return channels.get(arn) || null; },
    async delete(arn) { return channels.delete(arn); },
    async wasDeleted() { return false; },
    _channels: channels,
  };
}

let server;
let base;
let channelStore;
const saved = {};

async function call(method, path, { token, body, headers = {} } = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers: h, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  let parsed = null;
  try { parsed = await res.json(); } catch (_) { /* empty */ }
  return { status: res.status, headers: res.headers, body: parsed };
}

before(async () => {
  for (const k of ['LVS_SERVICE_TOKEN', 'LVS_AUTH_BYPASS', 'INSECURE_DEV_MODE', 'NODE_ENV', 'ADMIN_TOKEN']) saved[k] = process.env[k];
  process.env.LVS_SERVICE_TOKEN = SERVICE;
  process.env.ADMIN_TOKEN = ADMIN;
  process.env.NODE_ENV = 'test';
  delete process.env.LVS_AUTH_BYPASS;
  channelStore = makeChannelStore();
  const app = express();
  app.use('/api/sessions', sessionsFactory({ channelStore }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  await new Promise((r) => server.close(r));
});

beforeEach(async () => {
  delete process.env.LVS_AUTH_BYPASS;
  delete process.env.INSECURE_DEV_MODE;
  process.env.NODE_ENV = 'test';
  await channelStore.create({ name: 'lobby' });
});

const ROUTES = [
  ['POST', '/api/sessions', { creatorId: 'mallory' }],
  ['GET', '/api/sessions/by-lobby/lobby', null],
  ['POST', `/api/sessions/${enc(ARN)}/join`, { userId: 'victim', role: 'publisher' }],
  ['POST', `/api/sessions/${enc(ARN)}/refresh-token`, { participantId: 'victim-1' }],
  ['POST', `/api/sessions/${enc(ARN)}/end`, { hard: true }],
];

describe('every /api/sessions lifecycle route needs the service token', () => {
  for (const [method, path, body] of ROUTES) {
    it(`${method} ${path} → 401 with no token`, async () => {
      const out = await call(method, path, { body });
      assert.equal(out.status, 401);
      assert.ok(channelStore._channels.has(ARN), 'session still exists');
    });

    it(`${method} ${path} → 401 with a user-style bearer`, async () => {
      const userJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJtYWxsb3J5In0.sig';
      const out = await call(method, path, { body, token: userJwt });
      assert.equal(out.status, 401);
    });
  }

  it('the admin token is not the service token', async () => {
    const out = await call('POST', `/api/sessions/${enc(ARN)}/join`, { token: ADMIN, body: { userId: 'u' } });
    assert.equal(out.status, 401);
  });

  it('the service token mints a join token', async () => {
    const out = await call('POST', `/api/sessions/${enc(ARN)}/join`, { token: SERVICE, body: { userId: 'alice' } });
    assert.equal(out.status, 200);
    assert.ok(out.body.token);
  });

  it('the service token can hard-end', async () => {
    const out = await call('POST', `/api/sessions/${enc(ARN)}/end`, { token: SERVICE, body: { hard: true } });
    assert.equal(out.status, 200);
    assert.equal(channelStore._channels.has(ARN), false);
  });

  it('/end no longer reflects the caller Origin into Access-Control-Allow-Origin', async () => {
    const out = await call('POST', `/api/sessions/${enc(ARN)}/end`, {
      token: SERVICE, body: { hard: true }, headers: { origin: 'https://evil.example' },
    });
    assert.equal(out.headers.get('access-control-allow-origin'), null);
  });
});

describe('dev bypass (LVS_AUTH_BYPASS, non-production)', () => {
  it('still opens join', async () => {
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.INSECURE_DEV_MODE = 'true';
    const out = await call('POST', `/api/sessions/${enc(ARN)}/join`, { body: { userId: 'dev' } });
    assert.equal(out.status, 200);
  });

  it('never opens a hard end (explicit hard)', async () => {
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.INSECURE_DEV_MODE = 'true';
    const out = await call('POST', `/api/sessions/${enc(ARN)}/end`, { body: { hard: true } });
    assert.equal(out.status, 403);
    assert.ok(channelStore._channels.has(ARN));
  });

  it('never opens a hard end (no participantId)', async () => {
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.INSECURE_DEV_MODE = 'true';
    const out = await call('POST', `/api/sessions/${enc(ARN)}/end`, { body: {} });
    assert.equal(out.status, 403);
    assert.ok(channelStore._channels.has(ARN));
  });

  it('is ignored without INSECURE_DEV_MODE', async () => {
    process.env.LVS_AUTH_BYPASS = 'true';
    const out = await call('POST', `/api/sessions/${enc(ARN)}/join`, { body: { userId: 'dev' } });
    assert.equal(out.status, 401);
  });

  it('is ignored in production', async () => {
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.INSECURE_DEV_MODE = 'true';
    process.env.NODE_ENV = 'production';
    const out = await call('POST', `/api/sessions/${enc(ARN)}/join`, { body: { userId: 'dev' } });
    assert.equal(out.status, 401);
  });
});
