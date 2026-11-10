'use strict';
/**
 * The control-plane routes are rate limited with the production profile
 * (src/middleware/rateLimitProfiles/profiles.js), mounted in front of auth.
 *
 *   - once a route's budget is spent the next request gets 429 with
 *     Retry-After, whatever credential it carries
 *   - requests that fail auth are charged to the client address (the
 *     route's stricter addressMax), so a client spraying bad credentials
 *     is stopped before it can keep trying
 *   - a verified credential has its own bucket, separate from the address
 *   - server credentials (admin / service token) are exempt
 *   - WHEP trickle and layer requests have their own per-transport budget,
 *     separate from WHEP subscribe
 *   - the session lifecycle routes share one budget; end is not limited
 *   - timed metadata and clip creation are limited ahead of auth
 *   - the participant reads share one budget, publish revoke and grant another
 *
 * Every request in this file comes from 127.0.0.1, so each test uses a
 * route family no other test touches.
 *
 * Run: node --test test/api/channels/route-rate-limits.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'route-limits-admin';
const SERVICE = 'route-limits-service-token-0123456789';
const STREAM_KEY = 'sk_route_limits';
process.env.ADMIN_TOKEN = ADMIN;
process.env.LVS_SERVICE_TOKEN = SERVICE;
delete process.env.OPS_TOKEN;
delete process.env.RATE_LIMIT_PROFILE;
delete process.env.RATE_LIMIT_TRUSTED_HOPS;
delete process.env.RATE_LIMIT_TRUSTED_PROXIES;
delete process.env.LVS_AUTH_BYPASS;

const apiRouter = require('../../../src/handlers/api/index');
const { production } = require('../../../src/middleware/rateLimitProfiles/profiles');
const metrics = require('../../../src/observability/metrics');

async function limitedCount(labels) {
  const m = await metrics.register.getSingleMetric('lvs_http_rate_limited_total').get();
  return m.values
    .filter((v) => Object.entries(labels).every(([k, want]) => v.labels[k] === want))
    .reduce((a, v) => a + v.value, 0);
}

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/route-limits';
const enc = encodeURIComponent;
const A = `/api/channels/${enc(ARN)}`;

let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => (arn === ARN ? { arn: ARN, name: 'limits', streamKey: STREAM_KEY } : null),
      resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : null),
      delete: async () => true,
      rotateKey: async () => ({ arn: ARN, streamKey: STREAM_KEY }),
      wasDeleted: async () => false,
    },
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map(), getProducer: () => null },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

async function call(method, path, { token, body, contentType = 'application/json' } = {}) {
  const headers = { 'content-type': contentType };
  if (token) headers.authorization = `Bearer ${token}`;
  const payload = method === 'GET' || method === 'DELETE'
    ? undefined
    : (typeof body === 'string' ? body : JSON.stringify(body || {}));
  const res = await fetch(base + path, { method, headers, body: payload });
  await res.arrayBuffer();
  return { status: res.status, retryAfter: res.headers.get('retry-after') };
}

function assertLimited(r, what) {
  assert.equal(r.status, 429, `${what}: expected 429, got ${r.status}`);
  assert.ok(Number(r.retryAfter) >= 1, `${what}: Retry-After must be a positive number of seconds, got ${r.retryAfter}`);
}

async function spend(n, fn) {
  const statuses = [];
  for (let i = 0; i < n; i++) statuses.push((await fn(i)).status);
  return statuses;
}

describe('POST /:arn/keys/rotate (key.rotate)', () => {
  const route = production.routes['key.rotate'];

  it('failed auth draws from the address budget, then the address gets 429', async () => {
    const statuses = await spend(route.addressMax, () => call('POST', `${A}/keys/rotate`, { token: 'not-a-key' }));
    assert.ok(statuses.every((s) => s === 403), `bad credentials are refused by auth: ${statuses}`);
    const before = await limitedCount({ route: 'key.rotate', key_kind: 'address', backend: 'memory' });
    assertLimited(await call('POST', `${A}/keys/rotate`, { token: 'not-a-key' }), 'bad credential');
    assertLimited(await call('POST', `${A}/keys/rotate`), 'no credential');
    assert.equal(await limitedCount({ route: 'key.rotate', key_kind: 'address', backend: 'memory' }) - before, 2,
      'each 429 increments lvs_http_rate_limited_total');
  });

  it('the stream key has its own bucket and is limited at the route max', async () => {
    const statuses = await spend(route.max, () => call('POST', `${A}/keys/rotate`, { token: STREAM_KEY }));
    assert.ok(statuses.every((s) => s === 200), `stream key rotations within budget succeed: ${statuses}`);
    assertLimited(await call('POST', `${A}/keys/rotate`, { token: STREAM_KEY }), 'stream key');
  });

  it('the admin token is exempt', async () => {
    assert.equal((await call('POST', `${A}/keys/rotate`, { token: ADMIN })).status, 200);
  });
});

describe('POST /:arn/participant-tokens (token.participant)', () => {
  it('failed auth is charged to the address and stops at addressMax', async () => {
    const { addressMax } = production.routes['token.participant'];
    const statuses = await spend(addressMax, () => call('POST', `${A}/participant-tokens`, { token: 'forged' }));
    assert.ok(statuses.every((s) => s !== 429), `within budget: ${statuses}`);
    assertLimited(await call('POST', `${A}/participant-tokens`, { token: 'forged' }), 'forged credential');
  });
});

describe('chat bans (chat.ban)', () => {
  it('ban and unban share one budget', async () => {
    const { addressMax } = production.routes['chat.ban'];
    const half = Math.floor(addressMax / 2);
    const bans = await spend(half, () => call('POST', `${A}/chat/ban`, { body: { userId: 'u' } }));
    const unbans = await spend(addressMax - half, () => call('DELETE', `${A}/chat/ban/u`));
    assert.ok([...bans, ...unbans].every((s) => s === 401), `unauthenticated calls are refused by auth: ${bans} ${unbans}`);
    assertLimited(await call('DELETE', `${A}/chat/ban/u`), 'unban');
    assertLimited(await call('POST', `${A}/chat/ban`, { body: { userId: 'u' } }), 'ban');
  });
});

describe('channel create and delete (channel.create, channel.delete)', () => {
  it('POST /api/channels with failing credentials stops at addressMax', async () => {
    const { addressMax } = production.routes['channel.create'];
    const statuses = await spend(addressMax, () => call('POST', '/api/channels', { token: 'nope', body: { name: 'x' } }));
    assert.ok(statuses.every((s) => s === 401 || s === 403), `refused by auth: ${statuses}`);
    assertLimited(await call('POST', '/api/channels', { token: 'nope', body: { name: 'x' } }), 'create');
  });

  it('DELETE /api/channels/:arn with failing credentials stops at addressMax; admin is exempt', async () => {
    const { addressMax } = production.routes['channel.delete'];
    const statuses = await spend(addressMax, () => call('DELETE', A, { token: 'nope' }));
    assert.ok(statuses.every((s) => s === 403), `refused by auth: ${statuses}`);
    assertLimited(await call('DELETE', A, { token: 'nope' }), 'delete');
    assert.notEqual((await call('DELETE', `/api/channels/${enc('arn:unknown')}`, { token: ADMIN })).status, 429);
  });
});

describe('timed metadata and clips (timed.metadata, clip.create)', () => {
  it('POST /:arn/timed-metadata with failing credentials stops at addressMax', async () => {
    const { addressMax } = production.routes['timed.metadata'];
    const statuses = await spend(addressMax, () => call('POST', `${A}/timed-metadata`, { token: 'forged', body: { payload: 'x' } }));
    assert.ok(statuses.every((s) => s === 401 || s === 403), `refused by auth: ${statuses}`);
    assertLimited(await call('POST', `${A}/timed-metadata`, { token: 'forged', body: { payload: 'x' } }), 'timed metadata');
  });

  it('POST /:arn/clips with failing credentials stops at addressMax', async () => {
    const { addressMax } = production.routes['clip.create'];
    const statuses = await spend(addressMax, () => call('POST', `${A}/clips`, { token: 'forged', body: {} }));
    assert.ok(statuses.every((s) => s === 401 || s === 403), `refused by auth: ${statuses}`);
    assertLimited(await call('POST', `${A}/clips`, { token: 'forged', body: {} }), 'clip');
  });
});

describe('participants (participant.read, participant.control)', () => {
  it('GET /:arn/participants with failing credentials stops at addressMax', async () => {
    const { addressMax } = production.routes['participant.read'];
    const statuses = await spend(addressMax, () => call('GET', `${A}/participants`, { token: 'forged' }));
    assert.ok(statuses.every((s) => s === 403), `refused by auth: ${statuses}`);
    assertLimited(await call('GET', `${A}/participants/p1`, { token: 'forged' }), 'get participant');
  });

  it('revoke and grant share one budget; the service token is exempt', async () => {
    const { addressMax } = production.routes['participant.control'];
    const half = Math.floor(addressMax / 2);
    const revokes = await spend(half, () => call('POST', `${A}/participants/p1/revoke-publish`, { token: 'forged' }));
    const grants = await spend(addressMax - half, () => call('POST', `${A}/participants/p1/grant-publish`, { token: 'forged' }));
    assert.ok([...revokes, ...grants].every((s) => s === 403), `refused by auth: ${revokes} ${grants}`);
    assertLimited(await call('POST', `${A}/participants/p1/grant-publish`, { token: 'forged' }), 'grant');
    assert.notEqual((await call('POST', `${A}/participants/p1/revoke-publish`, { token: SERVICE })).status, 429);
  });
});

describe('WHEP trickle and layers (whep.patch)', () => {
  it('a transport is limited on its own budget, which does not draw on WHEP subscribe', async () => {
    const { max } = production.routes['whep.patch'];
    const patch = () => call('PATCH', `${A}/whep/t-limited`, { body: 'a=ice-ufrag:x', contentType: 'application/trickle-ice-sdpfrag' });
    const statuses = await spend(max, patch);
    assert.ok(statuses.every((s) => s !== 429), `within budget: ${statuses}`);
    assertLimited(await patch(), 'trickle');
    // Layer switches on the same transport share its budget.
    assertLimited(await call('POST', `${A}/whep/t-limited/layers`, { body: { layer: 'low' } }), 'layers');
    // Another transport is unaffected, and so is subscribe.
    assert.notEqual((await call('PATCH', `${A}/whep/t-other`, { body: 'a=ice-ufrag:x', contentType: 'application/trickle-ice-sdpfrag' })).status, 429);
    assert.notEqual((await call('POST', `${A}/whep`, { body: 'v=0', contentType: 'application/sdp' })).status, 429);
  });
});

describe('/api/sessions lifecycle (session.lifecycle)', () => {
  it('create, join and refresh-token share one address budget; end is not limited', async () => {
    const { addressMax } = production.routes['session.lifecycle'];
    const paths = ['/api/sessions', `/api/sessions/${enc(ARN)}/join`, `/api/sessions/${enc(ARN)}/refresh-token`];
    const statuses = await spend(addressMax, (i) => call('POST', paths[i % paths.length], { token: 'user-token' }));
    assert.ok(statuses.every((s) => s === 401), `refused by the service gate: ${statuses}`);
    for (const p of paths) assertLimited(await call('POST', p, { token: 'user-token' }), p);
    assert.equal((await call('POST', `/api/sessions/${enc(ARN)}/end`, { token: 'user-token' })).status, 401);
  });

  it('the service token is exempt', async () => {
    assert.notEqual((await call('POST', `/api/sessions/${enc(ARN)}/join`, { token: SERVICE, body: {} })).status, 429);
  });
});
