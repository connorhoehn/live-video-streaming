'use strict';
/**
 * /api/admin/webhooks/dead-letters: listing needs the admin token, replay
 * needs the ops token (admin token only while OPS_TOKEN is unset).
 *
 * Run: node --test test/api/admin-webhook-dead-letters.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'dlq-admin-token';
const OPS = 'dlq-ops-token';
process.env.ADMIN_TOKEN = ADMIN;
process.env.OPS_TOKEN = OPS;

const webhooksAdmin = require('../../src/api/admin/webhooks');
const WebhookDispatcher = require('../../src/services/webhookDispatcher');
const { fakeWebhookRedis } = require('../helpers/fake-webhook-redis');

describe('admin dead-letter routes', () => {
  let server;
  let base;
  let dispatcher;
  const posts = [];

  before(async () => {
    dispatcher = new WebhookDispatcher({
      channelStore: { get: async () => null },
      redisMesh: fakeWebhookRedis(),
      targetLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      httpPost: async (opts, body) => { posts.push(JSON.parse(body)); return { status: 200, body: '' }; },
    });
    await dispatcher._deadLetter({
      url: 'https://hooks.example.com/x', channelArn: 'arn:c', attempts: 5,
      event: { id: 'evt-1', type: 'stream.started', channelArn: 'arn:c', data: {} },
      reason: 'max_attempts', lastError: 'receiver returned HTTP 503', httpStatus: 503,
    });
    const app = express();
    app.use('/api/admin/webhooks', webhooksAdmin({ webhookDispatcher: dispatcher }));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}/api/admin/webhooks`;
  });
  after(() => new Promise((r) => server.close(r)));

  async function call(method, p, token) {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    const res = await fetch(base + p, { method, headers });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  it('GET without a token → 401', async () => {
    assert.equal((await call('GET', '/dead-letters')).status, 401);
  });

  it('GET with the admin token lists entries', async () => {
    const res = await call('GET', '/dead-letters', ADMIN);
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 1);
    assert.equal(res.body.entries[0].event.id, 'evt-1');
    assert.equal(res.body.entries[0].httpStatus, 503);
  });

  it('replay with the admin token is refused while OPS_TOKEN is set', async () => {
    const id = (await call('GET', '/dead-letters', ADMIN)).body.entries[0].id;
    assert.equal((await call('POST', `/dead-letters/${id}/replay`, ADMIN)).status, 401);
    assert.equal(posts.length, 0);
  });

  it('replay with the ops token redelivers and removes the entry', async () => {
    const id = (await call('GET', '/dead-letters', ADMIN)).body.entries[0].id;
    const res = await call('POST', `/dead-letters/${id}/replay`, OPS);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { id, outcome: 'delivered' });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].id, 'evt-1');
    assert.equal((await call('GET', '/dead-letters', ADMIN)).body.count, 0);
  });

  it('replay of an unknown id → 404', async () => {
    assert.equal((await call('POST', '/dead-letters/nope/replay', OPS)).status, 404);
  });

  it('503 when no dispatcher is wired', async () => {
    const app = express();
    app.use('/', webhooksAdmin({}));
    const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    const res = await fetch(`http://127.0.0.1:${s.address().port}/dead-letters`, { headers: { authorization: `Bearer ${ADMIN}` } });
    await new Promise((r) => s.close(r));
    assert.equal(res.status, 503);
  });
});
