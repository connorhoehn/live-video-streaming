'use strict';
/**
 * Global webhook subscriptions are shared by every pod through Redis and
 * survive restarts.
 *
 * Before: WebhookDispatcher kept them in an in-process array, so a
 * subscription registered through one pod only received events emitted on
 * that pod, and vanished when it restarted.
 *
 * Each "pod" is a WebhookDispatcher on its own fake mesh; the meshes share one
 * store (one Redis).
 *
 * Run: node --test test/webhook-subscriptions-shared.test.js
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'webhook-subs-shared-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;

const WebhookDispatcher = require('../src/services/webhookDispatcher');
const subscriptionsRouter = require('../src/api/event-subscriptions');
const { fakeWebhookRedis, createStore } = require('./helpers/fake-webhook-redis');

const { SUBSCRIPTIONS_HASH, SUBSCRIPTION_CACHE_MS } = WebhookDispatcher;
const ARN = 'arn:aws:ivs:us-east-1:1:channel/shared';
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const settle = () => new Promise((r) => setTimeout(r, 20));

function pod(store, posts) {
  const mesh = fakeWebhookRedis(store);
  const d = new WebhookDispatcher({
    channelStore: { get: async () => ({ arn: ARN }) }, // no per-channel webhookUrl
    redisMesh: mesh,
    targetLookup: publicLookup,
    httpPost: async (opts, body) => { posts.push({ host: opts.hostname, path: opts.path, body: JSON.parse(body) }); return { status: 200, body: '' }; },
  });
  return { d, mesh };
}

function withClockAhead(ms, fn) {
  const real = Date.now;
  Date.now = () => real() + ms;
  return Promise.resolve().then(fn).finally(() => { Date.now = real; });
}

describe('global subscriptions across pods', () => {
  it('a subscription registered on pod A receives events emitted on pod B', async () => {
    const store = createStore();
    const posts = [];
    const a = pod(store, posts);
    const b = pod(store, posts);
    await a.d.subscribe('https://hooks.example.com/global', '*');
    await b.d.emit(ARN, 'stream.started', {});
    await settle();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].host, 'hooks.example.com');
    assert.equal(posts[0].body.type, 'stream.started');
  });

  it('a subscription survives a restart (a new dispatcher on the same Redis loads it)', async () => {
    const store = createStore();
    const posts = [];
    const { id } = await pod(store, []).d.subscribe('https://hooks.example.com/r', 'stream.started');
    const restarted = pod(store, posts);
    assert.deepEqual(await restarted.d.getSubscriptions(),
      [{ id, url: 'https://hooks.example.com/r', filter: 'stream.started' }]);
    await restarted.d.emit(ARN, 'stream.started', {});
    await settle();
    assert.equal(posts.length, 1);
  });

  it('startRetryWorker loads the stored set before the first event', async () => {
    const store = createStore();
    await pod(store, []).d.subscribe('https://hooks.example.com/boot', '*');
    const fresh = pod(store, []);
    fresh.d.startRetryWorker();
    fresh.d.stop();
    await settle();
    assert.equal(fresh.d._globalSubs.length, 1);
  });

  it('registering the same (url, filter) on two pods yields one subscription', async () => {
    const store = createStore();
    const a = pod(store, []);
    const b = pod(store, []);
    const [ra, rb] = await Promise.all([
      a.d.subscribe('https://hooks.example.com/dup', '*'),
      b.d.subscribe('https://hooks.example.com/dup', '*'),
    ]);
    assert.equal(ra.id, rb.id);
    assert.equal(store.hashes.get(SUBSCRIPTIONS_HASH).size, 1);
    assert.equal((await a.d.subscribe('https://hooks.example.com/dup', '*')).id, ra.id);
  });

  it('a delete on pod B stops delivery from pod A once A\'s cache expires', async () => {
    const store = createStore();
    const posts = [];
    const a = pod(store, posts);
    const b = pod(store, posts);
    const { id } = await a.d.subscribe('https://hooks.example.com/del', '*');
    assert.equal(await b.d.unsubscribe(id), true);
    assert.equal(store.hashes.get(SUBSCRIPTIONS_HASH).size, 0);
    // A still has it cached; past the cache window it re-reads Redis.
    await withClockAhead(SUBSCRIPTION_CACHE_MS + 1, () => a.d.emit(ARN, 'stream.started', {}));
    await settle();
    assert.equal(posts.length, 0);
    assert.equal(await a.d.unsubscribe(id), false);
  });

  it('a subscription created on pod B reaches pod A\'s emits within the cache window', async () => {
    const store = createStore();
    const posts = [];
    const a = pod(store, posts);
    const b = pod(store, posts);
    await a.d.emit(ARN, 'stream.started', {}); // A loads (empty) set now
    await b.d.subscribe('https://hooks.example.com/late', '*');
    await withClockAhead(SUBSCRIPTION_CACHE_MS + 1, () => a.d.emit(ARN, 'stream.started', {}));
    await settle();
    assert.equal(posts.length, 1);
  });
});

describe('without Redis', () => {
  it('a subscription is held in memory, delivered locally, and written through when Redis returns', async () => {
    const store = createStore();
    const posts = [];
    const a = pod(store, posts);
    a.mesh.connected = false;
    const { id } = await a.d.subscribe('https://hooks.example.com/offline', '*');
    await a.d.emit(ARN, 'stream.started', {});
    await settle();
    assert.equal(posts.length, 1, 'delivered from the pod that holds it');
    assert.equal(store.hashes.get(SUBSCRIPTIONS_HASH), undefined, 'nothing reached Redis');

    a.mesh.connected = true;
    await a.d._drain();
    const b = pod(store, []);
    assert.deepEqual((await b.d.getSubscriptions()).map((s) => s.id), [id]);
  });

  it('a delete made while Redis is down is applied when it returns', async () => {
    const store = createStore();
    const a = pod(store, []);
    const { id } = await a.d.subscribe('https://hooks.example.com/gone', '*');
    a.mesh.connected = false;
    assert.equal(await a.d.unsubscribe(id), true);
    assert.equal(store.hashes.get(SUBSCRIPTIONS_HASH).size, 1);
    a.mesh.connected = true;
    assert.deepEqual(await a.d.getSubscriptions(), []);
    assert.equal(store.hashes.get(SUBSCRIPTIONS_HASH).size, 0);
  });

  it('works with no Redis at all (single-pod dev)', async () => {
    const posts = [];
    const d = new WebhookDispatcher({
      channelStore: { get: async () => null },
      redisMesh: null,
      targetLookup: publicLookup,
      httpPost: async (opts, body) => { posts.push(body); return { status: 200, body: '' }; },
    });
    const { id } = await d.subscribe('https://hooks.example.com/dev', '*');
    assert.equal((await d.subscribe('https://hooks.example.com/dev', '*')).id, id);
    assert.equal((await d.getSubscriptions()).length, 1);
    await d.emit(ARN, 'stream.started', {});
    await settle();
    assert.equal(posts.length, 1);
    assert.equal(await d.unsubscribe(id), true);
    assert.equal(await d.unsubscribe(id), false);
  });
});

describe('the HTTP API across pods', () => {
  const servers = [];
  after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

  async function serve(dispatcher) {
    const app = express();
    app.use('/api/event-subscriptions', subscriptionsRouter({ webhookDispatcher: dispatcher, webhookTargetLookup: publicLookup }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}/api/event-subscriptions`;
  }

  async function call(base, method, p = '', body) {
    const res = await fetch(base + p, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  it('POST on one pod, GET and DELETE on another; shapes unchanged', async () => {
    const store = createStore();
    const baseA = await serve(pod(store, []).d);
    const baseB = await serve(pod(store, []).d);

    const created = await call(baseA, 'POST', '', { url: 'https://hooks.example.com/api', filter: 'stream.started' });
    assert.equal(created.status, 201);
    assert.deepEqual(Object.keys(created.body), ['id']);

    const listed = await call(baseB, 'GET');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body, [{ id: created.body.id, url: 'https://hooks.example.com/api', filter: 'stream.started' }]);

    assert.equal((await call(baseB, 'DELETE', `/${created.body.id}`)).status, 204);
    assert.deepEqual((await call(baseA, 'GET')).body, []);
    assert.equal((await call(baseA, 'DELETE', `/${created.body.id}`)).status, 404);
  });
});
