'use strict';
/**
 * The channels router wires the thumbnail configuration, the playback
 * restriction policy, the viewer-session revoke route and the interval
 * thumbnail routes: each is validated and stored through the real router and
 * the real ChannelStore (in-memory Redis stand-in).
 *
 * Run: node --test test/api/channels/channel-router-feature-mounts.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'feature-mounts-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;

const ChannelStore = require('../../../src/services/channelStore');
const apiRouter = require('../../../src/handlers/api/index');

function memoryRedis() {
  const store = new Map();
  return {
    connected: true,
    client: {
      async hSet(key, fields) { store.set(key, { ...(store.get(key) || {}), ...fields }); },
      async hGetAll(key) { return { ...(store.get(key) || {}) }; },
      async set(key, value) { store.set(key, value); },
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async del(key) { store.delete(key); },
      async sAdd() {},
    },
  };
}

const enc = encodeURIComponent;
const auth = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
let channelStore;
let server;
let base;
let arn;

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, json };
}

before(async () => {
  channelStore = new ChannelStore({ redisMesh: memoryRedis() });
  const app = express();
  app.use('/api', apiRouter({
    channelStore,
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map(), getProducer: () => null },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
  arn = (await channelStore.create({ name: 'mounts', recordingConfiguration: { enabled: true, destination: 'local' } })).arn;
});
after(() => new Promise((r) => server.close(r)));

describe('recording thumbnailConfiguration', () => {
  it('is stored by PUT recording-config and kept by a later PUT that omits it', async () => {
    const put = await call('PUT', `/api/channels/${enc(arn)}/recording-config`, {
      enabled: true,
      thumbnailConfiguration: { recordingMode: 'INTERVAL', targetIntervalSeconds: 5, storage: ['SEQUENTIAL', 'LATEST'] },
    });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    let stored = (await channelStore.get(arn)).recordingConfiguration.thumbnailConfiguration;
    assert.equal(stored.recordingMode, 'INTERVAL');
    assert.equal(stored.targetIntervalSeconds, 5);

    const again = await call('PUT', `/api/channels/${enc(arn)}/recording-config`, { enabled: true });
    assert.equal(again.status, 200);
    stored = (await channelStore.get(arn)).recordingConfiguration.thumbnailConfiguration;
    assert.equal(stored.targetIntervalSeconds, 5);
  });

  it('rejects an out-of-range interval on PUT and on channel create', async () => {
    const bad = { recordingMode: 'INTERVAL', targetIntervalSeconds: 600 };
    const put = await call('PUT', `/api/channels/${enc(arn)}/recording-config`, { enabled: true, thumbnailConfiguration: bad });
    assert.equal(put.status, 400);
    const create = await call('POST', '/api/channels', {
      name: 'bad-thumbs',
      recordingConfiguration: { enabled: true, destination: 'local', thumbnailConfiguration: bad },
    });
    assert.equal(create.status, 400);
  });

  it('serves the interval thumbnail listing route', async () => {
    const res = await call('GET', `/api/channels/${enc(arn)}/recordings/rec_0000000000000_unknown/thumbnails`);
    assert.notEqual(res.status, 401);
    assert.ok([200, 400, 404, 503].includes(res.status), `unexpected ${res.status}`);
  });
});

describe('playbackRestrictionPolicy', () => {
  it('is validated and stored by PATCH channel', async () => {
    const bad = await call('PATCH', `/api/channels/${enc(arn)}`, { playbackRestrictionPolicy: { allowedOrigins: 'https://a.example' } });
    assert.equal(bad.status, 400);
    const ok = await call('PATCH', `/api/channels/${enc(arn)}`, {
      playbackRestrictionPolicy: { allowedOrigins: ['https://a.example'], enableStrictOriginEnforcement: true },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const stored = (await channelStore.get(arn)).playbackRestrictionPolicy;
    assert.deepEqual(stored.allowedOrigins, ['https://a.example']);
  });
});

describe('viewer sessions', () => {
  it('mounts the revoke route behind owner auth', async () => {
    const anon = await fetch(`${base}/api/channels/${enc(arn)}/viewer-sessions/revoke`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ viewerId: 'v1' }),
    });
    assert.ok([401, 403].includes(anon.status), `unexpected ${anon.status}`);
    const missing = await call('POST', `/api/channels/${enc(arn)}/viewer-sessions/revoke`, {});
    assert.equal(missing.status, 400);
  });
});
