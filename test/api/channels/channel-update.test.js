'use strict';
/**
 * PATCH /api/channels/:arn and channel tags, against a throwaway real
 * redis-server and the real ChannelStore.
 *
 * Before: no general update route (only PUT /type, /authorized, /webhook,
 * /thumbnail-config, /recording-config) and no tags on channels.
 *
 * Run: node --test test/api/channels/channel-update.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createClient } = require('redis');
const { findRedisServer, startRedis } = require('../../helpers/server-process');

const ADMIN = 'channel-update-admin';
const OPS = 'channel-update-ops';
process.env.ADMIN_TOKEN = ADMIN;
process.env.OPS_TOKEN = OPS;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const ChannelStore = require('../../../src/services/channelStore');
const { sign } = require('../../../src/auth/participantTokens');
const apiRouter = require('../../../src/handlers/api/index');

const haveRedis = Boolean(findRedisServer());
const enc = encodeURIComponent;

let redisProc;
let client;
let store;
let server;
let base;
let webhooks = [];
let thumbnailStops = [];

before(async () => {
  if (!haveRedis) return;
  redisProc = await startRedis();
  client = createClient({ url: redisProc.url });
  await client.connect();
  store = new ChannelStore({ redisMesh: { connected: true, client } });
  const app = express();
  app.use('/api', apiRouter({
    channelStore: store,
    redisMesh: { client, connected: false },
    metricsManager: {},
    webhookDispatcher: { emit: async (arn, type, data) => { webhooks.push({ arn, type, ...data }); } },
    thumbnailManager: { stop: async (arn) => { thumbnailStops.push(arn); } },
    // hooks.internal resolves to a private address; everything else public.
    webhookTargetLookup: async (host) => [{ address: host === 'hooks.internal' ? '10.0.0.5' : '93.184.216.34', family: 4 }],
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (client) await client.quit().catch(() => {});
  if (redisProc) await redisProc.stop();
});

beforeEach(() => { webhooks = []; thumbnailStops = []; });

async function call(method, path, token, body) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: res.status, body: json, text };
}

const patch = (ch, token, body) => call('PATCH', `/api/channels/${enc(ch.arn)}`, token, body);

describe('PATCH /api/channels/:arn', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  let ch;
  beforeEach(async () => { ch = await store.create({ name: 'original' }); });

  it('the stream key updates several fields in one call', async () => {
    const r = await patch(ch, ch.streamKey, {
      name: 'renamed', type: 'PRIVATE', authorized: true, tags: { team: 'video', env: 'prod' },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.name, 'renamed');
    assert.equal(r.body.type, 'PRIVATE');
    assert.equal(r.body.authorized, true);
    assert.deepEqual(r.body.tags, { team: 'video', env: 'prod' });
    assert.equal(r.body.streamKey, undefined);
    const stored = await store.get(ch.arn);
    assert.equal(stored.name, 'renamed');
    assert.deepEqual(stored.tags, { team: 'video', env: 'prod' });
    assert.deepEqual(webhooks.map((w) => w.field).sort(), ['authorized', 'name', 'tags', 'type']);
    assert.ok(webhooks.every((w) => w.type === 'channel.updated'));
  });

  it('tags replace the whole map; {} clears them', async () => {
    await patch(ch, ch.streamKey, { tags: { a: '1', b: '2' } });
    assert.deepEqual((await patch(ch, ch.streamKey, { tags: { c: '3' } })).body.tags, { c: '3' });
    assert.deepEqual((await patch(ch, ch.streamKey, { tags: {} })).body.tags, {});
  });

  it('the admin and ops tokens may update; the admin token sees the stream key', async () => {
    const a = await patch(ch, ADMIN, { name: 'by-admin' });
    assert.equal(a.status, 200);
    assert.equal(a.body.streamKey, ch.streamKey);
    const o = await patch(ch, OPS, { name: 'by-ops' });
    assert.equal(o.status, 200);
    assert.equal(o.body.streamKey, undefined);
  });

  it('refuses no credential (401), another channel\'s key and participant tokens (403)', async () => {
    const other = await store.create({ name: 'other' });
    assert.equal((await patch(ch, null, { name: 'x' })).status, 401);
    assert.equal((await patch(ch, other.streamKey, { name: 'x' })).status, 403);
    const publisher = sign({ arn: ch.arn, role: 'publisher', participantId: 'guest' });
    assert.equal((await patch(ch, publisher, { name: 'x' })).status, 403);
    assert.equal((await store.get(ch.arn)).name, 'original');
  });

  it('a missing channel is 404 for an operator', async () => {
    assert.equal((await call('PATCH', `/api/channels/${enc('arn:local:ivs:channel/none')}`, ADMIN, { name: 'x' })).status, 404);
  });

  it('uses the piecemeal routes\' rules (same messages)', async () => {
    const viaPut = await call('PUT', `/api/channels/${enc(ch.arn)}/type`, ch.streamKey, { type: 'LOW' });
    const viaPatch = await patch(ch, ch.streamKey, { type: 'LOW' });
    assert.equal(viaPut.status, 400);
    assert.equal(viaPatch.status, 400);
    assert.equal(viaPatch.body.error, `type: ${viaPut.body.error}`);

    const authPut = await call('PUT', `/api/channels/${enc(ch.arn)}/authorized`, ch.streamKey, { authorized: 'yes' });
    const authPatch = await patch(ch, ch.streamKey, { authorized: 'yes' });
    assert.equal(authPatch.body.error, `authorized: ${authPut.body.error}`);

    const hookPut = await call('PUT', `/api/channels/${enc(ch.arn)}/webhook`, ch.streamKey, { url: 'http://hooks.internal/x' });
    const hookPatch = await patch(ch, ch.streamKey, { webhookUrl: 'http://hooks.internal/x' });
    assert.equal(hookPut.status, 400);
    assert.equal(hookPatch.body.error, `webhookUrl: ${hookPut.body.error}`);

    const thumbPut = await call('PUT', `/api/channels/${enc(ch.arn)}/thumbnail-config`, ch.streamKey, { enabled: true, intervalSeconds: 0 });
    const thumbPatch = await patch(ch, ch.streamKey, { thumbnailConfig: { enabled: true, intervalSeconds: 0 } });
    assert.equal(thumbPatch.body.error, `thumbnailConfig: ${thumbPut.body.error}`);
  });

  it('one invalid field means nothing is written', async () => {
    const r = await patch(ch, ch.streamKey, { name: 'should-not-stick', type: 'NOPE' });
    assert.equal(r.status, 400);
    assert.equal((await store.get(ch.arn)).name, 'original');
  });

  it('refuses recordingConfiguration, unknown fields and an empty body', async () => {
    assert.match((await patch(ch, ch.streamKey, { recordingConfiguration: { enabled: false } })).body.error, /recordingConfiguration/);
    assert.match((await patch(ch, ch.streamKey, { latencyMode: 'LOW' })).body.error, /latencyMode/);
    assert.equal((await patch(ch, ch.streamKey, {})).status, 400);
    assert.equal((await patch(ch, ch.streamKey, [])).status, 400);
    assert.equal((await patch(ch, ch.streamKey, { name: '' })).status, 400);
    assert.equal((await patch(ch, ch.streamKey, { name: 'x'.repeat(129) })).status, 400);
  });

  it('webhookUrl and thumbnailConfig apply like their PUT routes', async () => {
    const r = await patch(ch, ch.streamKey, { webhookUrl: 'https://hooks.example.com/lvs', thumbnailConfig: { enabled: false, intervalSeconds: '30' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.webhookUrl, 'https://hooks.example.com/lvs');
    assert.deepEqual(r.body.thumbnailConfig, { enabled: false, intervalSeconds: 30 });
    assert.deepEqual(thumbnailStops, [ch.arn]);
    assert.equal((await patch(ch, ch.streamKey, { webhookUrl: '' })).body.webhookUrl, '');
  });
});

describe('tag limits (IVS: 50 tags, key 1-128, value up to 256)', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  let ch;
  before(async () => { ch = await store.create({ name: 'limits' }); });

  const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'v']));

  for (const [label, tags, ok] of [
    ['50 tags', many(50), true],
    ['51 tags', many(51), false],
    ['a 128-character key', { ['k'.repeat(128)]: 'v' }, true],
    ['a 129-character key', { ['k'.repeat(129)]: 'v' }, false],
    ['a 256-character value', { k: 'v'.repeat(256) }, true],
    ['a 257-character value', { k: 'v'.repeat(257) }, false],
    ['an empty value', { k: '' }, true],
    ['an empty key', { '': 'v' }, false],
    ['a non-string value', { k: 5 }, false],
    ['an aws: key', { 'aws:owner': 'v' }, false],
    ['an array', ['a'], false],
  ]) {
    it(`${label} → ${ok ? '200' : '400'}`, async () => {
      assert.equal((await patch(ch, ch.streamKey, { tags })).status, ok ? 200 : 400);
    });
  }
});

describe('tags at create and on reads', { skip: !haveRedis && 'redis-server not on PATH' }, () => {
  it('POST /api/channels accepts and returns tags; invalid tags are 400', async () => {
    const created = await call('POST', '/api/channels', OPS, { name: 'tagged', tags: { cost: 'a1' } });
    assert.equal(created.status, 201, created.text);
    assert.deepEqual(created.body.tags, { cost: 'a1' });
    assert.deepEqual((await store.get(created.body.arn)).tags, { cost: 'a1' });
    assert.equal((await call('POST', '/api/channels', OPS, { tags: { 'aws:x': 'y' } })).status, 400);
  });

  it('a channel created without tags reads as {}', async () => {
    const ch = await store.create({ name: 'plain' });
    assert.deepEqual((await store.get(ch.arn)).tags, {});
  });

  it('tags are owner-only: the stream key and admin token see them, participant tokens do not', async () => {
    const ch = await store.create({ name: 'visible', tags: { tenant: 't-9' } });
    assert.deepEqual((await call('GET', `/api/channels/${enc(ch.arn)}`, ch.streamKey)).body.tags, { tenant: 't-9' });
    assert.deepEqual((await call('GET', `/api/channels/${enc(ch.arn)}`, ADMIN)).body.tags, { tenant: 't-9' });
    const viewer = sign({ arn: ch.arn, role: 'subscriber', participantId: 'v1' });
    const asViewer = await call('GET', `/api/channels/${enc(ch.arn)}`, viewer);
    assert.equal(asViewer.status, 200);
    assert.equal(asViewer.body.tags, undefined);
  });

  it('the channel list carries tags', async () => {
    const ch = await store.create({ name: 'listed', tags: { k: 'v' } });
    const list = await call('GET', '/api/channels', ADMIN);
    assert.deepEqual(list.body.find((c) => c.arn === ch.arn).tags, { k: 'v' });
  });
});
