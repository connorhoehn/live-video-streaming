'use strict';
/**
 * Unit tests for src/api/event-subscriptions.js (hub#2133).
 * Tests the IVS EventBridge-compatible subscription CRUD endpoints.
 */

const assert = require('assert');
const express = require('express');
const http = require('http');

// The router is ops-only and resolves webhook hosts; these tests present the
// admin token (opsAuth's fallback while OPS_TOKEN is unset) and stub DNS.
// Auth and target validation are covered in event-subscriptions-auth.test.js.
const ADMIN = 'event-subs-crud-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;

const subscriptionsRouter = require('../../src/api/event-subscriptions');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeDispatcher(overrides = {}) {
  const subs = new Map();
  let idSeq = 1;
  return {
    subscribe(url, filter) {
      const sub = { id: `sub-${idSeq++}`, url, filter };
      subs.set(sub.id, sub);
      return sub;
    },
    unsubscribe(id) {
      if (!subs.has(id)) return false;
      subs.delete(id);
      return true;
    },
    getSubscriptions() { return [...subs.values()]; },
    _subs: subs,
    ...overrides,
  };
}

// ── HTTP test helper ──────────────────────────────────────────────────────────

function makeApp(deps) {
  const app = express();
  app.use('/', subscriptionsRouter({
    webhookTargetLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    ...deps,
  }));
  return app;
}

function req(app, { method, path = '/', body = null }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const opts = {
        hostname: '127.0.0.1', port, path, method,
        headers: { 'content-type': 'application/json', 'content-length': 0, authorization: `Bearer ${ADMIN}` },
      };
      const payload = body ? JSON.stringify(body) : null;
      if (payload) opts.headers['content-length'] = Buffer.byteLength(payload);
      const r = http.request(opts, (res) => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => {
          server.close();
          resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null });
        });
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  });
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(1, 3).join('\n'));
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('event-subscriptions.js — POST /');

  await test('POST 400 when url missing', async () => {
    const res = await req(makeApp({ webhookDispatcher: makeDispatcher() }),
      { method: 'POST', body: { filter: 'stream.*' } });
    assert.strictEqual(res.status, 400);
    assert.ok(res.body.error);
  });

  await test('POST 400 when url is not a valid URL', async () => {
    const res = await req(makeApp({ webhookDispatcher: makeDispatcher() }),
      { method: 'POST', body: { url: 'not-a-url' } });
    assert.strictEqual(res.status, 400);
    assert.ok(res.body.error);
  });

  await test('POST 503 when webhookDispatcher absent', async () => {
    const res = await req(makeApp({ webhookDispatcher: null }),
      { method: 'POST', body: { url: 'https://example.com/hook' } });
    assert.strictEqual(res.status, 503);
  });

  await test('POST 201 returns subscription with id, url, filter', async () => {
    const dispatcher = makeDispatcher();
    const res = await req(makeApp({ webhookDispatcher: dispatcher }),
      { method: 'POST', body: { url: 'https://example.com/hook', filter: 'stream.*' } });
    assert.strictEqual(res.status, 201);
    assert.ok(res.body.id);
    assert.strictEqual(res.body.url, 'https://example.com/hook');
    assert.strictEqual(res.body.filter, 'stream.*');
  });

  await test('POST defaults filter to * when omitted', async () => {
    const dispatcher = makeDispatcher();
    const res = await req(makeApp({ webhookDispatcher: dispatcher }),
      { method: 'POST', body: { url: 'https://example.com/hook' } });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.filter, '*');
  });

  console.log('\nevent-subscriptions.js — GET /');

  await test('GET returns empty array when no subscriptions', async () => {
    const res = await req(makeApp({ webhookDispatcher: makeDispatcher() }),
      { method: 'GET' });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, []);
  });

  await test('GET returns empty array when webhookDispatcher absent', async () => {
    const res = await req(makeApp({ webhookDispatcher: null }), { method: 'GET' });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, []);
  });

  await test('GET lists registered subscriptions', async () => {
    const dispatcher = makeDispatcher();
    dispatcher.subscribe('https://a.com', 'stream.*');
    dispatcher.subscribe('https://b.com', '*');
    const res = await req(makeApp({ webhookDispatcher: dispatcher }), { method: 'GET' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.length, 2);
  });

  console.log('\nevent-subscriptions.js — DELETE /:id');

  await test('DELETE 503 when webhookDispatcher absent', async () => {
    const res = await req(makeApp({ webhookDispatcher: null }),
      { method: 'DELETE', path: '/sub-1' });
    assert.strictEqual(res.status, 503);
  });

  await test('DELETE 404 for unknown id', async () => {
    const res = await req(makeApp({ webhookDispatcher: makeDispatcher() }),
      { method: 'DELETE', path: '/no-such-id' });
    assert.strictEqual(res.status, 404);
  });

  await test('DELETE 204 removes subscription', async () => {
    const dispatcher = makeDispatcher();
    const sub = dispatcher.subscribe('https://c.com', '*');
    const res = await req(makeApp({ webhookDispatcher: dispatcher }),
      { method: 'DELETE', path: `/${sub.id}` });
    assert.strictEqual(res.status, 204);
    assert.strictEqual(dispatcher.getSubscriptions().length, 0);
  });

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
