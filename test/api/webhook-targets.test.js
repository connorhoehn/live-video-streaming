'use strict';
/**
 * Every place a webhook URL enters LVS refuses internal targets, and the
 * dispatcher re-checks (and pins) the address at delivery time.
 *
 * Before: only /api/event-subscriptions validated targets. PUT
 * /:arn/webhook, POST /api/channels `webhookUrl` and POST /api/sessions
 * `metadata.webhookUrl` (which platform-api forwards from its client) stored
 * any URL, and the dispatcher POSTed to whatever the host resolved to at
 * delivery time — including 169.254.169.254 and the VPC.
 *
 * Run: node --test test/api/webhook-targets.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'webhook-targets-admin';
const SERVICE = 'webhook-targets-service';
process.env.ADMIN_TOKEN = ADMIN;
process.env.LVS_SERVICE_TOKEN = SERVICE;
delete process.env.OPS_TOKEN;
delete process.env.LVS_AUTH_BYPASS;
delete process.env.LVS_WEBHOOK_ALLOWED_HOSTS;

const apiRouter = require('../../src/handlers/api/index');
const WebhookDispatcher = require('../../src/services/webhookDispatcher');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/hooks';
const channels = new Map([[ARN, { arn: ARN, name: 'hooks' }]]);
let created = 0;
const channelStore = {
  async get(arn) { return channels.get(arn) || null; },
  async resolveByKey() { return null; },
  async create(opts) {
    created += 1;
    const ch = { arn: `${ARN}-${created}`, ...opts, createdAt: new Date().toISOString() };
    channels.set(ch.arn, ch);
    return ch;
  },
  async setWebhookUrl(arn, url) {
    const ch = channels.get(arn);
    if (!ch) return null;
    ch.webhookUrl = url;
    return ch;
  },
  async delete(arn) { return channels.delete(arn); },
};

const BAD = ['http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/hook', 'http://localhost:3001/hook'];
const GOOD = 'https://93.184.216.34/hook';

let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore,
    roomManager: { getRoom: () => null },
    transportManager: { transports: new Map() },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

async function call(method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return res.status;
}

describe('PUT /api/channels/:arn/webhook', () => {
  for (const url of BAD) {
    it(`refuses ${url}`, async () => {
      assert.equal(await call('PUT', `/api/channels/${encodeURIComponent(ARN)}/webhook`, ADMIN, { url }), 400);
      assert.equal(channels.get(ARN).webhookUrl, undefined);
    });
  }
  it('accepts a public target', async () => {
    assert.equal(await call('PUT', `/api/channels/${encodeURIComponent(ARN)}/webhook`, ADMIN, { url: GOOD }), 200);
    assert.equal(channels.get(ARN).webhookUrl, GOOD);
  });
  it('an empty url clears the webhook', async () => {
    assert.equal(await call('PUT', `/api/channels/${encodeURIComponent(ARN)}/webhook`, ADMIN, { url: '' }), 200);
    assert.equal(channels.get(ARN).webhookUrl, '');
  });
});

describe('POST /api/channels webhookUrl', () => {
  it('refuses a link-local target and creates nothing', async () => {
    const before = created;
    assert.equal(await call('POST', '/api/channels', ADMIN, { name: 'x', webhookUrl: BAD[0] }), 400);
    assert.equal(created, before);
  });
  it('accepts a public target', async () => {
    assert.equal(await call('POST', '/api/channels', ADMIN, { name: 'y', webhookUrl: GOOD }), 201);
  });
});

describe('POST /api/sessions metadata.webhookUrl', () => {
  it('refuses a private target and creates nothing', async () => {
    const before = created;
    assert.equal(await call('POST', '/api/sessions', SERVICE, { creatorId: 'a', metadata: { webhookUrl: BAD[1] } }), 400);
    assert.equal(created, before);
  });
  it('accepts a public target', async () => {
    assert.equal(await call('POST', '/api/sessions', SERVICE, { creatorId: 'a', metadata: { webhookUrl: GOOD } }), 201);
  });
});

describe('WebhookDispatcher re-checks at delivery time', () => {
  function make(lookup) {
    const posts = [];
    const store = { get: async () => ({ arn: ARN, webhookUrl: 'https://hooks.example.com/x' }) };
    const d = new WebhookDispatcher({
      channelStore: store,
      redisMesh: null,
      targetLookup: lookup,
      httpPost: async (opts, body) => { posts.push(opts); return { status: 200, body: '' }; },
    });
    return { d, posts };
  }

  it('does not POST when the host now resolves to the metadata address (DNS rebinding)', async () => {
    const { d, posts } = make(async () => [{ address: '169.254.169.254', family: 4 }]);
    await d.emit(ARN, 'stream.started', {});
    assert.equal(posts.length, 0);
  });

  it('does not POST to a global subscriber that now resolves privately', async () => {
    const { d, posts } = make(async () => [{ address: '10.0.0.7', family: 4 }]);
    d.subscribe('https://hooks.example.com/global', '*');
    await d.emit(ARN, 'stream.started', {});
    await new Promise((r) => setImmediate(r));
    assert.equal(posts.length, 0);
  });

  it('POSTs to a public address and pins the connection to it', async () => {
    const { d, posts } = make(async () => [{ address: '93.184.216.34', family: 4 }]);
    await d.emit(ARN, 'stream.started', {});
    assert.equal(posts.length, 1);
    assert.equal(posts[0].pinnedAddress, '93.184.216.34');
    assert.equal(posts[0].hostname, 'hooks.example.com');
  });
});
